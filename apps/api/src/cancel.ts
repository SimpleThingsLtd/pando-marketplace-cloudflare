// Cancelling a Hub listing or a Hub offer, by the wallet that signed it.
//
// Nothing in this file signs or sends. It reads the maker's own orders off
// the book, builds the cancel transaction their wallet sends, simulates it
// from their account at the latest block, and afterwards reads the chain
// itself to confirm the order is dead before taking it off the book. The
// cancel is the exchange's own function; no contract of ours is involved:
// Seaport 1.6's cancel(OrderComponents[]) with the stored order. Only the
// offerer (or the order's zone, none here) may call it. Afterwards
// getOrderStatus(orderHash).isCancelled is true.
//
// Payment Processor v2 orders are no longer handled here: the contract was
// exploited on 24 September 2026 (packages/shared/src/compromised.ts), and
// the Hub asks no wallet to call it, even to cancel. Every such order was
// taken off the books on 20 November 2026 (book.ts).
//
// Seaport's own "cancel everything" (incrementCounter) would also cancel the
// wallet's OpenSea orders, so it is not offered.
//
// Withdrawing an approval (the WETH allowance behind an offer, or the NFT
// approval behind a listing) also stops an order filling, but the signed
// order stays valid and fills again if the approval comes back. It is
// offered as a second choice and described as exactly that.

import { orderClient, wrappedEtherOf } from "./chain.ts";
import { wrappedCurrencyOf } from "../public/chains.js";
import { OPENSEA_CONDUIT_ADDRESS, offerQuantity, seaportCancelAbi, SEAPORT_ADDRESS, toViemOrder, WETH_ADDRESS, orderHash as seaportHash, type OrderComponentsJson } from "@hub/shared";
import { type Address, type Hex, createPublicClient, decodeFunctionResult, encodeFunctionData, http, parseAbi, toHex, zeroAddress } from "viem";
import { z } from "zod";
import type { CollectionRecord } from "./collections.ts";
import { bookFor, type Env, rpcFor } from "./env.ts";
import { storedOffer } from "./hub-offers.ts";
import { listingRoute, parseStoredListing } from "./listings.ts";
import { asHealthChain, checkOrderHealth, FINALIZED } from "./order-health.ts";

const lower = (value: string) => value.toLowerCase();

export class CancelError extends Error { override name = "CancelError"; }
const deny = (message: string): never => { throw new CancelError(message); };

export { seaportCancelAbi } from "@hub/shared";
export const cancelAbi = parseAbi([
  "function getOrderStatus(bytes32) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)",
  "function getCounter(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function getApproved(uint256) view returns (address)",
  "function isApprovedForAll(address,address) view returns (bool)",
  "function setApprovalForAll(address,bool)",
  "function approve(address,uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => lower(s) as Address).refine((s) => s !== zeroAddress, "expected a nonzero address");
export const MakerQuery = z.object({ maker: address });
export const MakerOrdersQuery = MakerQuery.extend({
  // One token for a review or up to one displayed page for row status.
  tokenId: z.string().max(3950).regex(/^(?:0|[1-9]\d{0,77})(?:,(?:0|[1-9]\d{0,77})){0,49}$/).transform(ids => [...new Set(ids.split(","))]).optional(),
});
export const CancelInput = z.object({
  maker: address,
  /** "order" cancels this one order. ("all" was Payment Processor's master-nonce cancel, removed with it.) */
  mode: z.enum(["order"]).default("order"),
});
export type CancelInput = z.infer<typeof CancelInput>;

// ------------------------------------------------------------ the maker's orders

type Listing = NonNullable<ReturnType<typeof parseStoredListing>>;
type Offer = NonNullable<ReturnType<typeof storedOffer>>;
export type HubOrder = {
  id: string; orderHash: Hex; side: "ask" | "bid"; tokenId: string | null; maker: Address;
  route: "seaport"; exchange: string; priceWei: string; currency: string; expiresAt: number | null;
  /** The order's revision in the book's state machine, when read with it (order-health.ts). */
  revision?: number;
  stored: { side: "ask"; order: Listing } | { side: "bid"; order: Offer };
};

const exchangeName = (_route: "seaport") => "Seaport 1.6";

/** A book row as a Hub order the maker can cancel, or null if its stored order is not one the Hub signed. */
export function hubOrderFrom(row: { id: string; side: "ask" | "bid"; tokenId: string | null; priceWei: string; currency: string; expiresAt: number | null; payload: unknown; revision?: number }): HubOrder | null {
  let raw = row.payload;
  if (typeof raw === "string") { try { raw = JSON.parse(raw); } catch { return null; } }
  const hash = row.id.startsWith("native:") ? (row.id.slice("native:".length) as Hex) : null;
  if (!hash) return null;
  const base = { id: row.id, orderHash: hash, side: row.side, tokenId: row.tokenId, priceWei: row.priceWei, currency: row.currency, expiresAt: row.expiresAt, ...(row.revision === undefined ? {} : { revision: row.revision }) };
  if (row.side === "ask") {
    const order = parseStoredListing(raw);
    if (!order) return null;
    // The stored order must be the one the id names, so a cancel cancels what the book shows.
    const computed = seaportHash(order.order);
    if (lower(computed) !== lower(hash)) return null;
    const maker = lower(order.order.offerer) as Address;
    return { ...base, maker, route: order.route, exchange: exchangeName(order.route), stored: { side: "ask", order } };
  }
  const order = storedOffer(raw);
  if (!order) return null;
  const computed = seaportHash(order.order);
  if (lower(computed) !== lower(hash)) return null;
  const maker = lower(order.order.offerer) as Address;
  return { ...base, maker, route: order.route, exchange: exchangeName(order.route), stored: { side: "bid", order } };
}

const ident = (record: CollectionRecord) => ({ chainId: record.chainId, collection: lower(record.address) as Address });

/**
 * What the book holds for one maker, without the signed orders. A suspended
 * order (order-health.ts) is included with `suspended`: why it cannot fill
 * now. It can still be cancelled.
 */
export async function makerOrders(env: Env, record: CollectionRecord, maker: Address, tokenIds?: string[]) {
  const book = bookFor(env, ident(record));
  if (tokenIds) {
    const rows = await book.makerListingRows(maker, tokenIds);
    return rows.map(row => {
      const order = hubOrderFrom(row);
      if (!order || order.maker !== maker) throw new Error("Unreadable listing");
      return describeOrder(order, row.reason === null ? null : { reason: row.reason, since: row.since, pendingReason: row.pendingReason });
    });
  }
  const [rows, held] = await Promise.all([book.hubOrdersBy(maker), book.suspendedBy(maker)]);
  const suspended = new Map(held.map((row) => [row.id, { reason: row.reason, since: row.suspendedAt }]));
  return [...rows, ...held].flatMap((row) => {
    const o = hubOrderFrom(row);
    if (!o || o.maker !== maker) return [];
    return [describeOrder(o, suspended.get(o.id) ?? null)];
  });
}

function describeOrder(o: HubOrder, suspended: { reason: string; since: number | null; pendingReason?: "cancelled" | "filled" | null } | null) {
  return { id: o.id, orderHash: o.orderHash, side: o.side, tokenId: o.tokenId, route: o.route, exchange: o.exchange, priceWei: o.priceWei, currency: o.currency, expiresAt: o.expiresAt, scope: o.stored.side === "bid" ? o.stored.order.scope : null, quantity: o.side === "bid" ? signedQuantity(seaportOrder(o)) : 1, suspended };
}

async function orderOnBook(env: Env, record: CollectionRecord, hashHex: string): Promise<HubOrder | null> {
  const book = bookFor(env, ident(record));
  const id = `native:${lower(hashHex)}`;
  // One read of state and data together, so an order moving between the two tables is never reported absent.
  const { row } = await book.hubOrderSnapshot(id);
  return row ? hubOrderFrom(row) : null;
}

// ------------------------------------------------------------ the chain

function client(env: Env, chainId = 1) {
  return orderClient(env, chainId);
}
/** The chain. Only readContract, getBlockNumber and request (eth_simulateV1) are used, so a test can stand in for it. */
export type CancelChain = ReturnType<typeof client>;

const seaportOrder = (o: HubOrder) => (o.stored.order as { order: OrderComponentsJson }).order;

/** How many NFTs a signed offer buys at most (its NFT line's amount); 1 for anything unexpected. */
const signedQuantity = (order: OrderComponentsJson) => { try { return Number(offerQuantity(order)); } catch { return 1; } };

export type OrderState = "live" | "cancelled" | "filled";

/** What Seaport says about an order. */
export async function exchangeState(c: CancelChain, o: HubOrder): Promise<{ state: OrderState }> {
  {
    const order = seaportOrder(o);
    const [counter, status] = await Promise.all([
      c.readContract({ address: SEAPORT_ADDRESS, abi: cancelAbi, functionName: "getCounter", args: [o.maker] }),
      c.readContract({ address: SEAPORT_ADDRESS, abi: cancelAbi, functionName: "getOrderStatus", args: [o.orderHash] }),
    ]);
    if (status[1] || counter.toString() !== order.counter) return { state: "cancelled" };
    if (status[3] > 0n && status[2] >= status[3]) return { state: "filled" };
    return { state: "live" };
  }
}

type Tx = { to: Address; data: Hex; value: "0x0" };

/** The exchange's own cancel for this order, and the read that shows it worked. */
function cancelCall(o: HubOrder, _mode: "order"): { tx: Tx; check: { to: Address; data: Hex; ok: (ret: Hex) => boolean }; label: string; effect: string } {
  {
    return {
      tx: { to: SEAPORT_ADDRESS.toLowerCase() as Address, data: encodeFunctionData({ abi: seaportCancelAbi, functionName: "cancel", args: [[toViemOrder(seaportOrder(o))]] }), value: "0x0" },
      check: {
        to: SEAPORT_ADDRESS.toLowerCase() as Address,
        data: encodeFunctionData({ abi: cancelAbi, functionName: "getOrderStatus", args: [o.orderHash] }),
        ok: (ret) => decodeFunctionResult({ abi: cancelAbi, functionName: "getOrderStatus", data: ret })[1] === true,
      },
      label: `Cancel this ${o.side === "ask" ? "listing" : "offer"} in Seaport 1.6`,
      effect: `Seaport marks this one order cancelled for good. Your other orders, OpenSea's included, are untouched.`,
    };
  }
}

/**
 * The cancel, from the maker's account at the latest block, followed in the
 * same simulated block by the exchange's own read of the order. Refused
 * unless the cancel succeeds and the read shows the order dead.
 */
async function simulateCancel(c: CancelChain, maker: Address, call: ReturnType<typeof cancelCall>) {
  const block = await c.getBlockNumber();
  const [result] = await c.request({
    method: "eth_simulateV1",
    params: [{ blockStateCalls: [{ calls: [
      { from: maker, to: call.tx.to, data: call.tx.data },
      { from: maker, to: call.check.to, data: call.check.data },
    ] }], validation: false }, toHex(block)],
  } as never) as { calls: { status: string; returnData: Hex; gasUsed?: Hex }[] }[];
  const [sent, read] = result?.calls ?? [];
  if (sent?.status !== "0x1") deny("The cancel would fail now. The order may already be cancelled or filled.");
  let ok = false;
  try { ok = read?.status === "0x1" && call.check.ok(read.returnData); } catch { ok = false; }
  if (!ok) deny("The simulation did not show the order cancelled afterwards, so the Hub will not ask your wallet to send it.");
  return { block: block.toString(), gasUsed: sent?.gasUsed ? BigInt(sent.gasUsed).toString() : null };
}

/** The approval behind an order, and the transaction that withdraws it, or null if there is none to withdraw. */
async function withdrawal(c: CancelChain, record: CollectionRecord, o: HubOrder) {
  const operator = OPENSEA_CONDUIT_ADDRESS.toLowerCase() as Address;
  const exchange = "Seaport (through OpenSea's conduit)";
  const others = "OpenSea's included";
  if (o.side === "bid") {
    const wrapped = wrappedEtherOf(record.chainId);
    const weth = wrappedCurrencyOf(record.chainId);
    const allowance = await c.readContract({ address: wrapped, abi: cancelAbi, functionName: "allowance", args: [o.maker, operator] });
    if (allowance === 0n) return null;
    return {
      to: wrapped, data: encodeFunctionData({ abi: cancelAbi, functionName: "approve", args: [operator, 0n] }), value: "0x0" as const,
      label: `Remove ${exchange}'s ${weth} allowance`,
      note: `This also stops every other ${weth} offer this wallet has made through ${exchange}, ${others}. It does not cancel the offer: the signature stays valid until it expires, and the offer can fill again if you allow the ${weth} again. One transaction; you pay its gas.`,
    };
  }
  const token = record.address.toLowerCase() as Address;
  const forAll = await c.readContract({ address: token, abi: cancelAbi, functionName: "isApprovedForAll", args: [o.maker, operator] });
  if (forAll) {
    return {
      to: token, data: encodeFunctionData({ abi: cancelAbi, functionName: "setApprovalForAll", args: [operator, false] }), value: "0x0" as const,
      label: `Withdraw ${exchange}'s approval for ${record.name}`,
      note: `This removes the collection-wide approval, including for OpenSea orders. An NFT with its own token approval can still move. Cancel the signed listing on Seaport to prevent a later fill. You pay gas for the withdrawal.`,
    };
  }
  return null;
}

/** Plans the cancel of one order the maker signed: the transaction, simulated, and the weaker alternative. */
export async function planCancel(c: CancelChain, record: CollectionRecord, o: HubOrder, input: CancelInput) {
  if (o.maker !== input.maker) deny("Only the wallet that signed this order can cancel it. Connect that wallet.");
  const now = await exchangeState(c, o);
  const base = { orderHash: o.orderHash, side: o.side, route: o.route, exchange: o.exchange, mode: input.mode };
  if (now.state !== "live" && input.mode === "order") return { ...base, already: now.state, transaction: null, simulation: null, label: null, effect: null, alternative: null };
  const call = cancelCall(o, input.mode);
  const simulation = await simulateCancel(c, o.maker, call);
  const alternative = input.mode === "order" ? await withdrawal(c, record, o).catch(() => null) : null;
  return { ...base, already: null, transaction: { chainId: record.chainId, ...call.tx }, simulation, label: call.label, effect: call.effect, alternative };
}

/**
 * After the maker's wallet reports a receipt, or whenever anyone asks: the
 * one rule (order-health.ts checkOrderHealth), the same as the health pass,
 * a quote and an acceptance use. Removal is permanent only when Seaport
 * shows the order cancelled or fully filled, or it has expired. An order
 * that merely cannot fill now is suspended with its reason: it is still live
 * on chain, so it could fill again, and its maker must still see it and be
 * able to cancel it. A failed read changes nothing. Anyone may call this; it
 * acts only on what the chain shows.
 */
export async function settleCancel(c: CancelChain, record: CollectionRecord, o: HubOrder, others: HubOrder[], nowSeconds = Math.floor(Date.now() / 1000), blockTag?: typeof FINALIZED) {
  void others;
  const [verdict] = await checkOrderHealth(asHealthChain(c), record.address, [o], () => {}, nowSeconds, blockTag, record.chainId);
  const v = verdict!;
  const base = { orderHash: o.orderHash, verdict: v };
  if (v.state === "remove") {
    const detail = v.reason === "filled" ? "The exchange shows this order filled." : v.reason === "expired" ? "This order has expired. It can never fill again." : "The exchange shows this order cancelled. It can never fill again.";
    return { ...base, state: v.reason, removed: [{ id: o.id, reason: v.reason }], suspend: null, detail };
  }
  if (v.state === "suspend") {
    return {
      ...base, state: "suspended" as const, removed: [], suspend: { reason: v.reason },
      detail: `${v.reason} The order is still live on chain (Seaport shows it neither cancelled nor filled), so it is kept, hidden from ${o.side === "ask" ? "buyers" : "sellers"}, and you can still cancel it here.`,
    };
  }
  if (v.state === "unknown") return { ...base, state: "unreadable" as const, removed: [], suspend: null, detail: "The chain could not be read just now, so nothing was changed. Try again in a few seconds." };
  return { ...base, state: "live" as const, removed: [], suspend: null, detail: "The exchange still shows this order live. If you have just cancelled it, the chain may not have caught up yet; try again in a few seconds." };
}

// ------------------------------------------------------------ the API's entry points

const cancelable = (record: CollectionRecord) => listingRoute(record) !== null;

export async function prepareCancel(env: Env, record: CollectionRecord, hashHex: string, input: CancelInput, c: CancelChain = client(env, record.chainId)) {
  if (!cancelable(record)) deny("Hub orders are not taken on this collection.");
  const o = await orderOnBook(env, record, hashHex);
  if (!o) deny("That order is not on the book. It may already have been cancelled, filled or expired.");
  return planCancel(c, record, o!, input);
}

export async function confirmCancel(env: Env, record: CollectionRecord, hashHex: string, c: CancelChain = client(env, record.chainId)) {
  if (!cancelable(record)) deny("Hub orders are not taken on this collection.");
  const o = await orderOnBook(env, record, hashHex);
  if (!o) return { orderHash: lower(hashHex), state: "absent" as const, removed: [], detail: "That order is no longer on the book." };
  const book = bookFor(env, ident(record));
  const others = (await book.hubOrdersBy(o.maker, 200)).flatMap((row) => hubOrderFrom(row) ?? []);
  // The revision before the read goes with the verdict: if anything changed the order meanwhile, the verdict is not applied.
  const state = await book.hubOrderState(o.id);
  const revision = state?.revision;
  // A confirming order is read at the finalized block: only finalized state decides it.
  const result = await settleCancel(c, record, { ...o, revision }, others, Math.floor(Date.now() / 1000), state?.pendingReason ? FINALIZED : undefined);
  const changed = await book.applyHealth([result.verdict]);
  const { suspend: _suspend, verdict: _verdict, ...rest } = result;
  // The response reports what the book applied, by the state machine: terminal evidence is confirmed before removal.
  if (changed.awaiting.includes(o.id)) {
    return { orderHash: o.orderHash, state: "confirming" as const, removed: [], detail: "This order appears cancelled or filled on chain and is out of the book. That block is not finalized yet; it will be removed for good once it is (usually 13 to 20 minutes)." };
  }
  if (changed.ignored.includes(o.id)) {
    return { orderHash: o.orderHash, state: "unreadable" as const, removed: [], detail: "The chain answered from a block older than this order's last change, so nothing was changed. Try again in a few seconds." };
  }
  const gone = changed.removed.find((r) => r.id === o.id);
  if (gone) return { ...rest, state: gone.reason, removed: [o.id] };
  if (result.verdict.state === "remove") {
    return {
      orderHash: o.orderHash, state: "confirming" as const, removed: [],
      detail: `Seaport shows this order ${result.verdict.reason} on chain. It is out of the book now, and will be removed for good once that block is finalized (usually 13 to 20 minutes).`,
    };
  }
  if (rest.state === "live" && (await book.hubOrderState(o.id))?.state === "suspended")
    return { ...rest, state: "suspended" as const, detail: "This signed order stays hidden. Cancel it on Seaport before placing a replacement.", removed: [] };
  return { ...rest, removed: [] };
}
