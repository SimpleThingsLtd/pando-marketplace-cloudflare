// Admission of Hub orders: an order joins the book only if its fill works.
//
// Nothing in this file signs or sends. Before a Hub listing goes on the book,
// its purchase is simulated (eth_simulateV1, at the latest block) from a
// stand-in buyer: a fresh random address for each simulation, whose ETH
// balance is the only state overridden. Before a Hub offer goes on the book,
// its acceptance is simulated from a real current holder of an NFT it
// covers, approval then sale, as a seller's would be (sell.ts,
// hub-offers.ts). The checks are the same for every order, whatever lines it
// carries:
//
// - the NFT moves from the seller to the buyer, and an ownerOf read inside
//   the same simulation, after the fill, names the buyer;
// - every consideration line is paid: the traced transfers to its recipient
//   add up to exactly the line's amount (lines to one recipient summed), so a
//   recipient that forwards what it receives still passes; the payer pays
//   exactly the total and nothing else;
// - nothing else leaves the seller (no ETH, token, NFT or ERC-1155), and a
//   holder's approval call approves and does nothing else.
//
// ETH movements come from the simulation's transfer tracing
// (traceTransfers). If an order has ETH lines and the RPC traced none, the
// check cannot run: that is a retryable error, never an admission.
//
// The same simulation runs before any wallet action (precheckListing,
// precheckOffer): the owner's approval if needed, then Seaport's validate()
// in place of a signature, then the fill. validate() succeeding proves
// nothing by itself; only the simulated fill counts.
//
// A collection whose transfer rules refuse Seaport is refused here by the
// simulation itself, with SEAPORT_REFUSED's message where that list names it.

import { etherLogReader } from "./ether-logs.ts";
import { orderClient, wrappedEtherOf } from "./chain.ts";
import {
  buildNativeFill,
  buildOfferAcceptance,
  buildOfferOrder,
  encodeFulfillment,
  ItemType,
  offerPerNft,
  OPENSEA_CONDUIT_ADDRESS,
  OPENSEA_CONDUIT_KEY,
  SEAPORT_ADDRESS,
  tokenSetProof,
  WETH_ADDRESS,
  type CreatorRoyalty,
  type OrderComponentsJson,
} from "@hub/shared";
import { type Address, type Hex, createPublicClient, encodeFunctionData, http, parseAbi, toFunctionSelector, toHex } from "viem";
import type { CollectionRecord } from "./collections.ts";
import { bookFor, type Env, publicMessage, rpcFor } from "./env.ts";
import { SEAPORT_REFUSED, SEAPORT_REFUSED_REASON } from "./listings.ts";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
const APPROVAL_FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
const ZERO = "0x0000000000000000000000000000000000000000";
const ERC721_WITH_CRITERIA = 4;
/** How many current holders an offer's acceptance is tried with before it is refused. */
const HOLDER_TRIES = 3;
const CONDUIT = OPENSEA_CONDUIT_ADDRESS.toLowerCase() as Address;

const lower = (value: string) => value.toLowerCase();
const fromTopic = (t: string | undefined) => (t ? `0x${t.slice(26)}`.toLowerCase() : "");
/** A fresh stand-in address, so no simulation runs from a fixed, public account. */
const freshAddress = () => toHex(crypto.getRandomValues(new Uint8Array(20))) as Address;

const abi = parseAbi([
  "function ownerOf(uint256) view returns(address)",
  "function setApprovalForAll(address,bool)",
  "function deposit() payable",
  "function approve(address,uint256)",
]);
const validateAbi = parseAbi([
  "struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }",
  "struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }",
  "struct OrderParameters { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems; }",
  "struct Order { OrderParameters parameters; bytes signature; }",
  "function validate(Order[] orders) returns (bool)",
]);
/** Seaport's validate(Order[]): an offerer's own call stands in for their signature. */
export const VALIDATE_SELECTOR = toFunctionSelector(validateAbi.find((item) => item.type === "function")!);

/** Seaport's validate([order]), sent by the order's offerer in a simulation. */
export function validateCall(order: OrderComponentsJson): Hex {
  const { counter: _counter, ...p } = order;
  return encodeFunctionData({
    abi: validateAbi, functionName: "validate",
    args: [[{
      parameters: {
        offerer: p.offerer as Address, zone: p.zone as Address,
        offer: p.offer.map((i) => ({ itemType: i.itemType, token: i.token as Address, identifierOrCriteria: BigInt(i.identifierOrCriteria), startAmount: BigInt(i.startAmount), endAmount: BigInt(i.endAmount) })),
        consideration: p.consideration.map((i) => ({ itemType: i.itemType, token: i.token as Address, identifierOrCriteria: BigInt(i.identifierOrCriteria), startAmount: BigInt(i.startAmount), endAmount: BigInt(i.endAmount), recipient: i.recipient as Address })),
        orderType: p.orderType, startTime: BigInt(p.startTime), endTime: BigInt(p.endTime), zoneHash: p.zoneHash as Hex, salt: BigInt(p.salt), conduitKey: p.conduitKey as Hex,
        totalOriginalConsiderationItems: BigInt(p.consideration.length),
      },
      signature: "0x",
    }]],
  });
}

/**
 * The longest a Hub listing or offer may last: 30 days, the longest choice
 * both the listing form and the offer dialog offer (1, 7 or 30 days). It
 * bounds how long a gone record is kept. Checked at prepare and at submit,
 * with ten minutes' tolerance for clocks.
 */
export const MAX_ORDER_LIFETIME_SECONDS = 30 * 86_400;
const LIFETIME_TOLERANCE_SECONDS = 600;
function checkLifetime(order: OrderComponentsJson, refuse: (message: string) => never, nowSeconds = Math.floor(Date.now() / 1000)) {
  const lasts = Number(order.endTime) - nowSeconds;
  if (lasts > MAX_ORDER_LIFETIME_SECONDS + LIFETIME_TOLERANCE_SECONDS) {
    refuse(`A listing or offer can last at most ${MAX_ORDER_LIFETIME_SECONDS / 86_400} days here; this one would last about ${Math.round(lasts / 86_400)} days. Choose a shorter duration.`);
  }
}

/** The check could not run (an RPC failure, a read that failed, no transfer tracing). Retry; never an admission. */
export class AdmissionUnavailable extends Error { override name = "AdmissionUnavailable"; }

/** What a simulation needs from the chain. A viem client, or a test's stand-in. */
export type AdmissionChain = {
  getBlockNumber: (args?: { cacheTime?: number }) => Promise<bigint>;
  getBlock: (args: { blockNumber: bigint }) => Promise<{ timestamp: bigint }>;
  readContract: (args: { address: Address; abi: typeof abi; functionName: "ownerOf"; args: [bigint]; blockNumber?: bigint }) => Promise<Address>;
  request: (args: { method: string; params: unknown }) => Promise<unknown>;
};

export type Call = { from: Address; to: Address; data: Hex; value?: bigint };
type Log = { address: string; topics: Hex[]; data: Hex };
type SimCall = { status: string; returnData?: Hex; logs?: Log[]; gasUsed?: Hex; error?: { message?: string; data?: Hex } };

export type Verdict =
  | { ok: true; block: bigint; gasUsed: bigint | null; taker: Address }
  | { ok: false; block: bigint; code: "reverted" | "not-delivered" | "payment" | "leak" | "unsupported" | "unreadable" | "prelude"; reason: string };


/** The amounts each recipient is owed by a set of consideration lines, by currency ("eth" or a token address). */
function owed(lines: OrderComponentsJson["consideration"]) {
  const out = new Map<string, Map<string, bigint>>();
  for (const line of lines) {
    const currency = line.itemType === ItemType.NATIVE ? "eth" : line.itemType === ItemType.ERC20 ? lower(line.token) : null;
    if (!currency) continue;
    const forCurrency = out.get(currency) ?? new Map<string, bigint>();
    forCurrency.set(lower(line.recipient), (forCurrency.get(lower(line.recipient)) ?? 0n) + BigInt(line.startAmount));
    out.set(currency, forCurrency);
  }
  return out;
}

/** What admission says of a set whose two forms of ether log disagree (src/ether-logs.ts): the check could not run. */
const ETHER_FORMS_DISAGREE = "the simulation reported the ETH movements in two forms that do not agree";

/** Fungible movements in a call's logs (traced ETH as "eth", ERC-20 by token): what each address received and sent, summed. A readable set only. */
function flows(logs: Log[], ether: Extract<ReturnType<typeof etherLogReader>, { readable: true }>) {
  const into = new Map<string, Map<string, bigint>>();
  const outOf = new Map<string, Map<string, bigint>>();
  const add = (m: Map<string, Map<string, bigint>>, currency: string, who: string, n: bigint) => {
    const inner = m.get(currency) ?? new Map<string, bigint>();
    inner.set(who, (inner.get(who) ?? 0n) + n);
    m.set(currency, inner);
  };
  let tracedEth = false;
  // Traced ETH comes from 0xee…ee today and from EIP-7708's system address after the upgrade, on every chain (src/ether-logs.ts).
  for (const l of logs) {
    if (l.topics[0] !== TRANSFER || l.topics.length !== 3) continue;
    const kind = ether.kind(l);
    if (kind === "skip") continue;
    const currency = kind === "ether" ? "eth" : lower(l.address);
    if (currency === "eth") tracedEth = true;
    const amount = BigInt(l.data === "0x" ? 0 : l.data);
    add(into, currency, fromTopic(l.topics[2]), amount);
    add(outOf, currency, fromTopic(l.topics[1]), amount);
  }
  return { into, outOf, tracedEth };
}

/**
 * Every line paid: the transfers to each recipient add up to exactly what it
 * is owed. The payer sends exactly `pays` in each currency and nothing in any
 * other. Returns a reason, or null.
 */
function paymentProblem(logs: Log[], due: Map<string, Map<string, bigint>>, payer: string, pays: Map<string, bigint>): { code: "payment" | "unreadable"; reason: string } | null {
  const ether = etherLogReader(logs);
  if (!ether.readable) return { code: "unreadable", reason: ETHER_FORMS_DISAGREE };
  const f = flows(logs, ether);
  if (due.has("eth") && !f.tracedEth) return { code: "unreadable", reason: "the simulation did not trace the ETH payments" };
  for (const [currency, recipients] of due) {
    for (const [who, amount] of recipients) {
      const got = f.into.get(currency)?.get(who) ?? 0n;
      if (got !== amount) return { code: "payment", reason: `the trade pays ${got} (${currency === "eth" ? "wei" : `of token ${currency}`}) to ${who}, not the ${amount} the order names` };
    }
  }
  for (const [currency, senders] of f.outOf) {
    const sent = senders.get(payer) ?? 0n;
    const want = pays.get(currency) ?? 0n;
    if (sent !== want) return { code: "payment", reason: `the payer sends ${sent} (${currency === "eth" ? "wei" : `of token ${currency}`}), not the ${want} the order names` };
  }
  for (const [currency, want] of pays) if (want > 0n && !f.outOf.has(currency)) return { code: currency === "eth" && !f.tracedEth ? "unreadable" : "payment", reason: `the payer sends nothing (${currency}), not the ${want} the order names` };
  return null;
}

/** The buyer must fund the signed consideration and each recipient must receive its share. */
export function listingPaymentProblem(logs: Log[], consideration: OrderComponentsJson["consideration"], buyer: string) {
  const due = owed(consideration);
  const pays = new Map([...due].map(([currency, recipients]) => [currency, [...recipients.values()].reduce((a, b) => a + b, 0n)]));
  return paymentProblem(logs, due, buyer, pays);
}

/** Whether the logs show the NFT going from `from` to `to`, and whether anything else (ETH included) left `from`. */
function nftAndLeaks(logs: Log[], token: string, tokenId: bigint, from: string, to: string) {
  let delivered = false;
  let leaked = false;
  // With both forms of ether log present and agreeing, the older form is passed over (src/ether-logs.ts).
  // An unreadable set is refused before this runs.
  const ether = etherLogReader(logs);
  for (const l of logs) {
    if (ether.readable && ether.kind(l) === "skip") continue;
    const address = lower(l.address);
    if (l.topics[0] === TRANSFER && l.topics.length === 4) {
      const isNft = address === lower(token) && BigInt(l.topics[3]!) === tokenId;
      if (isNft && fromTopic(l.topics[1]) === lower(from) && fromTopic(l.topics[2]) === lower(to)) delivered = true;
      else if (fromTopic(l.topics[1]) === lower(from)) leaked = true;
    } else if (l.topics[0] === TRANSFER && l.topics.length === 3) {
      if (fromTopic(l.topics[1]) === lower(from) && BigInt(l.data === "0x" ? 0 : l.data) > 0n) leaked = true;
    } else if ((l.topics[0] === TRANSFER_SINGLE || l.topics[0] === TRANSFER_BATCH) && fromTopic(l.topics[2]) === lower(from)) {
      leaked = true;
    }
  }
  return { delivered, leaked };
}

/** The owner an in-simulation ownerOf call returned, or null. */
const ownerFrom = (call: SimCall | undefined) => (call?.status === "0x1" && call.returnData && call.returnData.length === 66 ? `0x${call.returnData.slice(26)}`.toLowerCase() : null);

/** Revert selectors worth naming: Limit Break's Creator Token Transfer Validator, which Syzygy and JPEGZ use. */
const KNOWN_ERRORS: Record<string, string> = {
  "0xe1f1d02e": "the collection's transfer validator does not allow Seaport's conduit to move its NFTs: CallerOrFromMustBeWhitelisted",
  "0xef28f901": "the collection's transfer validator does not allow Seaport's conduit to move its NFTs: CallerMustBeWhitelisted",
  "0x409e6e1e": "the collection's transfer validator blocks Seaport's conduit: OperatorIsBlacklisted",
};
const revertReason = (call: SimCall | undefined) => {
  const selector = (call?.error?.data ?? call?.returnData ?? "").slice(0, 10).toLowerCase();
  if (KNOWN_ERRORS[selector]) return KNOWN_ERRORS[selector];
  const message = call?.error?.message?.trim();
  return message ? publicMessage(new Error(message), "the exchange or the collection reverted") : "the exchange or the collection reverted";
};

async function simulate(c: Pick<AdmissionChain, "request">, block: bigint, calls: Call[], overrides: Record<string, { balance?: Hex; code?: Hex }>) {
  const zeroGas = { maxFeePerGas: "0x0", maxPriorityFeePerGas: "0x0" };
  let result: { calls: SimCall[] }[];
  try {
    result = await c.request({
      method: "eth_simulateV1",
      params: [{
        blockStateCalls: [{
          blockOverrides: { baseFeePerGas: "0x0" },
          stateOverrides: overrides,
          calls: calls.map((call) => ({ from: call.from, to: call.to, data: call.data, ...(call.value ? { value: toHex(call.value) } : {}), ...zeroGas })),
        }],
        traceTransfers: true,
        validation: false,
      }, toHex(block)],
    }) as { calls: SimCall[] }[];
  } catch (error) {
    throw new AdmissionUnavailable(`The fill could not be simulated just now: ${publicMessage(error)}`);
  }
  const out = result?.[0]?.calls ?? [];
  if (out.length !== calls.length) throw new AdmissionUnavailable("The simulation returned an unexpected result.");
  return out;
}

/** A setup call (an owner's validate or approval, a rehearsal's funding) must succeed, or the verdict would be about the setup. */
const preludeFailure = (out: SimCall[], count: number, block: bigint): Extract<Verdict, { ok: false }> | null => {
  const i = out.slice(0, count).findIndex((call) => call.status !== "0x1");
  return i < 0 ? null : { ok: false, block, code: "prelude", reason: `setup call ${i + 1} reverts (${revertReason(out[i])})` };
};

const ownerOfCall = (from: Address, token: string, id: bigint): Call => ({ from, to: lower(token) as Address, data: encodeFunctionData({ abi, functionName: "ownerOf", args: [id] }) });

/**
 * A Hub listing's purchase at `block` by a fresh stand-in buyer (or `buyer`).
 * `prelude` runs first in the same simulated block: the owner's approval and
 * validate() at prepare time, a rehearsal's setup; signed admission passes
 * none. Only the buyer is given ETH.
 */
export async function simulateListingFill(c: Pick<AdmissionChain, "request">, input: {
  order: OrderComponentsJson; signature: string; block: bigint; chainId?: number; buyer?: Address; useBuyerBalance?: boolean; prelude?: Call[]; overrides?: Record<string, { balance?: Hex; code?: Hex }>;
}): Promise<Verdict> {
  const { order, block } = input;
  const buyer = lower(input.buyer ?? freshAddress()) as Address;
  const seller = lower(order.offerer);
  const nft = order.offer[0];
  if (order.offer.length !== 1 || !nft || nft.itemType !== ItemType.ERC721) return { ok: false, block, code: "unsupported", reason: "the listing does not offer exactly one ERC-721 NFT" };
  if (order.consideration.some((l) => l.itemType !== ItemType.NATIVE && l.itemType !== ItemType.ERC20)) return { ok: false, block, code: "unsupported", reason: "the listing asks for something other than ETH or a token" };
  const tokenId = BigInt(nft.identifierOrCriteria);
  const fill = encodeFulfillment(buildNativeFill({ chainId: input.chainId ?? 1, order, signature: input.signature, fulfiller: buyer }));
  const prelude = input.prelude ?? [];
  const overrides = input.useBuyerBalance ? {} : { ...input.overrides, [buyer]: { balance: toHex(BigInt(fill.value) + 10n ** 18n) } };
  const out = await simulate(c, block, [...prelude, { from: buyer, to: fill.to as Address, data: fill.data as Hex, value: BigInt(fill.value) }, ownerOfCall(buyer, nft.token, tokenId)], overrides);
  const setup = preludeFailure(out, prelude.length, block);
  if (setup) return setup;
  const sale = out[prelude.length]!;
  if (sale.status !== "0x1") return { ok: false, block, code: "reverted", reason: `the purchase reverts (${revertReason(sale)})` };
  const logs = sale.logs ?? [];
  if (!etherLogReader(logs).readable) return { ok: false, block, code: "unreadable", reason: ETHER_FORMS_DISAGREE };
  const moved = nftAndLeaks(logs, nft.token, tokenId, seller, buyer);
  if (!moved.delivered || ownerFrom(out[prelude.length + 1]) !== buyer) return { ok: false, block, code: "not-delivered", reason: "the purchase does not leave the NFT with the buyer" };
  if (moved.leaked) return { ok: false, block, code: "leak", reason: "the purchase takes something else from the seller" };
  const problem = listingPaymentProblem(logs, order.consideration, buyer);
  if (problem) return { ok: false, block, ...problem };
  return { ok: true, block, gasUsed: sale.gasUsed ? BigInt(sale.gasUsed) : null, taker: buyer };
}

/**
 * A Hub offer's acceptance by `holder` for `tokenId` at `block`: the holder
 * approves OpenSea's conduit (a no-op if already approved), then accepts.
 * `prelude` runs first: the stand-in bidder's funding and validate() at
 * prepare time, a rehearsal's setup; signed admission passes none.
 */
export async function simulateOfferAcceptance(c: AdmissionChain, input: {
  order: OrderComponentsJson; signature: string; block: bigint; nowSeconds: number; holder: Address; tokenId: string; proof?: Hex[];
  prelude?: Call[]; overrides?: Record<string, { balance?: Hex; code?: Hex }>; chainId?: number;
}): Promise<Verdict> {
  const { order, block } = input;
  const holder = lower(input.holder) as Address;
  const buyer = lower(order.offerer);
  // What one acceptance moves: one NFT, and one NFT's share of each line of an offer for several.
  let perNft: OrderComponentsJson;
  try { perNft = offerPerNft(order); } catch (error) { return { ok: false, block, code: "unsupported", reason: error instanceof Error ? error.message : "the offer's quantity is malformed" }; }
  const pay = perNft.offer[0];
  const nft = perNft.consideration[0];
  if (order.offer.length !== 1 || !pay || pay.itemType !== ItemType.ERC20) return { ok: false, block, code: "unsupported", reason: "the offer does not pay in exactly one token" };
  if (!nft || (nft.itemType !== ItemType.ERC721 && nft.itemType !== ERC721_WITH_CRITERIA) || lower(nft.recipient) !== buyer) return { ok: false, block, code: "unsupported", reason: "the offer's first line is not the NFT to the buyer" };
  const lines = perNft.consideration.slice(1);
  if (lines.some((l) => l.itemType !== ItemType.ERC20 || lower(l.token) !== lower(pay.token))) return { ok: false, block, code: "unsupported", reason: "the offer has a line not paid in its own token" };
  const price = BigInt(pay.startAmount);
  const currency = lower(pay.token);
  const recipients = new Map(owed(lines).get(currency) ?? new Map<string, bigint>());
  const fees = [...recipients.values()].reduce((a, b) => a + b, 0n);
  if (fees >= price) return { ok: false, block, code: "payment", reason: "the offer's lines exceed its price" };
  recipients.set(holder, (recipients.get(holder) ?? 0n) + price - fees);
  const tokenId = BigInt(input.tokenId);
  const accept = buildOfferAcceptance({ order, signature: input.signature, seller: holder, tokenId: input.tokenId, proof: input.proof, nowSeconds: input.nowSeconds, salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(32)))) });
  const approval = { from: holder, to: lower(nft.token) as Address, data: encodeFunctionData({ abi, functionName: "setApprovalForAll", args: [CONDUIT, true] }) };
  const prelude = input.prelude ?? [];
  const out = await simulate(c, block, [...prelude, approval, { from: holder, to: accept.to as Address, data: accept.data as Hex }, ownerOfCall(holder, nft.token, tokenId)], input.overrides ?? {});
  const setup = preludeFailure(out, prelude.length, block);
  if (setup) return setup;
  const approved = out[prelude.length]!;
  if (approved.status !== "0x1") return { ok: false, block, code: "reverted", reason: `the holder's approval of OpenSea's conduit reverts (${revertReason(approved)})` };
  // The approval must emit exactly the approval it was built to make, granting and not revoking, and nothing else.
  const logs0 = approved.logs ?? [];
  const exact = logs0.length === 1 && lower(logs0[0]!.address) === lower(nft.token) && logs0[0]!.topics[0] === APPROVAL_FOR_ALL && logs0[0]!.topics.length === 3
    && fromTopic(logs0[0]!.topics[1]) === holder && fromTopic(logs0[0]!.topics[2]) === CONDUIT && logs0[0]!.data !== "0x" && BigInt(logs0[0]!.data) === 1n;
  if (!exact) return { ok: false, block, code: "leak", reason: "the holder's approval call does not emit exactly one approval granting OpenSea's conduit" };
  const sale = out[prelude.length + 1]!;
  if (sale.status !== "0x1") return { ok: false, block, code: "reverted", reason: `the acceptance reverts (${revertReason(sale)})` };
  const logs = sale.logs ?? [];
  if (!etherLogReader(logs).readable) return { ok: false, block, code: "unreadable", reason: ETHER_FORMS_DISAGREE };
  const moved = nftAndLeaks(logs, nft.token, tokenId, holder, buyer);
  if (!moved.delivered || ownerFrom(out[prelude.length + 2]) !== buyer) return { ok: false, block, code: "not-delivered", reason: "the acceptance does not leave the NFT with the buyer" };
  if (moved.leaked) return { ok: false, block, code: "leak", reason: "the acceptance takes something else from the holder" };
  const problem = paymentProblem(logs, new Map([[currency, recipients]]), buyer, new Map([[currency, price]]));
  if (problem) return { ok: false, block, ...problem };
  return { ok: true, block, gasUsed: sale.gasUsed ? BigInt(sale.gasUsed) : null, taker: holder };
}

// ------------------------------------------------------------ the Worker's entry points

function client(env: Env, chainId: number): AdmissionChain {
  return orderClient(env, chainId) as unknown as AdmissionChain;
}

/** A refusal's message, or an AdmissionUnavailable when the verdict is that the check could not run. */
function refusal(record: CollectionRecord, verdict: Extract<Verdict, { ok: false }>, what: string) {
  if (verdict.code === "unreadable") throw new AdmissionUnavailable(`The ${what} could not be checked just now: ${verdict.reason}. Try again.`);
  return SEAPORT_REFUSED.has(lower(record.address)) && verdict.code === "reverted"
    ? SEAPORT_REFUSED_REASON
    : `This ${what} would not fill, so it was not put on the book: ${verdict.reason}.`;
}

/** A failed read that is an answer (the call reverted: the NFT does not exist) rather than a failure to read. */
function isRevert(error: unknown) {
  for (let e = error as { name?: string; cause?: unknown; message?: string } | undefined, i = 0; e && i < 8; e = e.cause as typeof e, i += 1) {
    if (e.name === "ContractFunctionRevertedError") return true;
  }
  const text = String((error as { message?: string })?.message ?? error);
  return /execution reverted/i.test(text) && !/HTTP request failed|status|timed? ?out|fetch failed/i.test(text);
}

/**
 * Up to HOLDER_TRIES current holders of NFTs an offer covers, confirmed on
 * chain at `blockNumber`. Candidates come from the book's catalogue; where
 * the chain names a different owner, that owner is used. A read that fails
 * (not a revert) throws AdmissionUnavailable: it is never "no holder".
 */
async function confirmedHolders(env: Env, record: CollectionRecord, c: AdmissionChain, blockNumber: bigint, tokenIds: string[] | null, maker: string, exactTokenId?: string) {
  const candidates = exactTokenId === undefined
    ? await bookFor(env, { chainId: record.chainId, collection: lower(record.address) }).admissionHolders(tokenIds, lower(maker), HOLDER_TRIES * 3)
    : [{ tokenId: exactTokenId }];
  const out: { owner: Address; tokenId: string }[] = [];
  for (const candidate of candidates) {
    if (out.length >= HOLDER_TRIES) break;
    let owner: string;
    try {
      owner = lower(await c.readContract({ address: lower(record.address) as Address, abi, functionName: "ownerOf", args: [BigInt(candidate.tokenId)], blockNumber }));
    } catch (error) {
      if (isRevert(error)) continue;
      throw new AdmissionUnavailable(`A holder of #${candidate.tokenId} could not be read just now: ${publicMessage(error)}`);
    }
    if (owner === lower(maker) || owner === ZERO) continue;
    out.push({ owner: owner as Address, tokenId: candidate.tokenId });
  }
  return { holders: out, indexed: candidates.length };
}

/** Every admitted order was simulated: an order whose check could not run is refused, never admitted unchecked. */
export type Admission = { simulated: true; block: string; taker: string; tokenId: string; gasUsed: string | null };

/** No holder confirmed: a bounded sample of the catalogue cannot show that none exists, so this is a retryable refusal, never an unchecked admission. */
const NO_HOLDER = "No current holder of an NFT this offer covers could be confirmed on chain just now, so whether a holder could accept it was not checked. Nothing was published. Try again later.";
/** The catalogue has no holder for these NFTs yet: say so, so the bidder knows why trying later can help. */
const NOT_INDEXED = "This collection's holders have not been indexed here yet, so no holder could be found to check that the offer can be accepted. Nothing was published. Try again once the catalogue has been read, usually within a few minutes.";
const noHolder = (indexed: number) => (indexed === 0 ? NOT_INDEXED : NO_HOLDER);

/**
 * Admission of a signed Hub listing, after its signature, holder and
 * approval have been checked: its purchase must work from a stand-in buyer
 * at the latest block. Refuses through `refuse`, with the reason; throws
 * AdmissionUnavailable when the check cannot run.
 */
export async function admitListing(env: Env, record: CollectionRecord, order: OrderComponentsJson, signature: string, refuse: (message: string) => never, c: AdmissionChain = client(env, record.chainId)): Promise<Admission> {
  checkLifetime(order, refuse);
  const block = await c.getBlockNumber({ cacheTime: 0 });
  const verdict = await simulateListingFill(c, { order, signature, block, chainId: record.chainId });
  if (!verdict.ok) return refuse(refusal(record, verdict, "listing"));
  return { simulated: true, block: block.toString(), taker: verdict.taker, tokenId: BigInt(order.offer[0]!.identifierOrCriteria).toString(), gasUsed: verdict.gasUsed?.toString() ?? null };
}

/**
 * Admission of a signed Hub offer, after its terms, signature and funds have
 * been checked: its acceptance must work for a real current holder of an NFT
 * it covers (`tokenIds`, or any NFT when null). With no confirmed holder
 * the offer is refused, retryably: nothing is published unchecked.
 */
export async function admitOffer(env: Env, record: CollectionRecord, order: OrderComponentsJson, signature: string, tokenIds: string[] | null, refuse: (message: string) => never, c: AdmissionChain = client(env, record.chainId)): Promise<Admission> {
  checkLifetime(order, refuse);
  const blockNumber = await c.getBlockNumber({ cacheTime: 0 });
  const now = Number((await c.getBlock({ blockNumber })).timestamp);
  const nft = order.consideration[0];
  const exactTokenId = nft?.itemType === ItemType.ERC721 ? nft.identifierOrCriteria : undefined;
  const { holders, indexed } = await confirmedHolders(env, record, c, blockNumber, tokenIds, order.offerer, exactTokenId);
  let last: Extract<Verdict, { ok: false }> | null = null;
  for (const h of holders) {
    const proof = tokenIds && nft?.itemType === ERC721_WITH_CRITERIA ? tokenSetProof(tokenIds, h.tokenId) : undefined;
    const verdict = await simulateOfferAcceptance(c, { order, signature, block: blockNumber, nowSeconds: now, holder: h.owner, tokenId: h.tokenId, proof, chainId: record.chainId });
    if (verdict.ok) return { simulated: true, block: blockNumber.toString(), taker: h.owner, tokenId: h.tokenId, gasUsed: verdict.gasUsed?.toString() ?? null };
    last = verdict;
  }
  if (last) return refuse(refusal(record, last, "offer"));
  return refuse(exactTokenId === undefined ? noHolder(indexed) : `No other holder of #${exactTokenId} could accept this offer.`);
}

// ------------------------------------------------------------ before any wallet action

/**
 * Before a seller approves or signs anything: the exact proposed listing, in
 * one simulated block, from its actual owner. The owner approves OpenSea's
 * conduit if they have not, calls Seaport's validate([order]) in place of a
 * signature, then a stand-in buyer fills it, with every admission check.
 * Refuses with the reason when the fill fails (a collection whose transfer
 * rules block Seaport); throws AdmissionUnavailable when it cannot run.
 */
export async function precheckListing(env: Env, record: CollectionRecord, order: OrderComponentsJson, approved: boolean, refuse: (message: string) => never, c: AdmissionChain = client(env, record.chainId)) {
  checkLifetime(order, refuse);
  const owner = lower(order.offerer) as Address;
  const token = lower(order.offer[0]!.token) as Address;
  const prelude: Call[] = [
    ...(approved ? [] : [{ from: owner, to: token, data: encodeFunctionData({ abi, functionName: "setApprovalForAll", args: [CONDUIT, true] }) }]),
    { from: owner, to: SEAPORT_ADDRESS.toLowerCase() as Address, data: validateCall(order) },
  ];
  let block: bigint;
  try { block = await c.getBlockNumber({ cacheTime: 0 }); } catch (error) { throw new AdmissionUnavailable(`The chain could not be read just now: ${publicMessage(error)}`); }
  const verdict = await simulateListingFill(c, { order, signature: "0x", block, prelude, chainId: record.chainId });
  if (!verdict.ok) return refuse(refusal(record, verdict, "listing"));
  return { simulated: true as const, block: block.toString(), gasUsed: verdict.gasUsed?.toString() ?? null };
}

/**
 * Before a bidder wraps, approves or signs anything: the proposed offer's
 * terms, accepted by a real current holder. The bidder's own WETH may not be
 * in place yet, so a fresh stand-in bidder carries the same terms: it is
 * given ETH for the simulation, wraps and allows exactly the price, and
 * calls validate() in place of a signature; then the holder approves and
 * accepts, with every admission check. With no confirmed holder, prepare
 * refuses, retryably, before any wallet action.
 */
export async function precheckOffer(
  env: Env, record: CollectionRecord, scope: import("./hub-offers.ts").OfferScope,
  price: bigint, feeRecipient: string | null, bps: bigint, refuse: (message: string) => never, c: AdmissionChain = client(env, record.chainId),
  /** The creator line the offer will carry (royalties), so the proposed order simulated is the one the bidder signs. */
  royalty: CreatorRoyalty | null = null,
  maker?: Address,
  /** How many NFTs the offer buys at most; one acceptance is simulated, with the whole offer funded. */
  quantity = 1,
) {
  let blockNumber: bigint, now: number;
  try {
    blockNumber = await c.getBlockNumber({ cacheTime: 0 });
    now = Number((await c.getBlock({ blockNumber })).timestamp);
  } catch (error) {
    throw new AdmissionUnavailable(`The chain could not be read just now: ${publicMessage(error)}`);
  }
  const tokenIds = scope.kind === "tokens"
    ? (await bookFor(env, { chainId: record.chainId, collection: lower(record.address) }).traitSet(scope.traitType, scope.traitValue)).tokenIds
    : null;
  const exactTokenId = scope.kind === "token" ? scope.tokenId : undefined;
  const bidder = freshAddress();
  const order = buildOfferOrder({
    chainId: record.chainId, offerer: bidder, token: record.address, criteriaRoot: scope.kind === "tokens" && scope.root ? BigInt(scope.root).toString() : "0", tokenId: exactTokenId, priceWei: price, quantity,
    feeRecipient, feeBps: bps, royalty, startTime: now - 60, endTime: now + 3_600, counter: 0n, salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(32)))), conduitKey: OPENSEA_CONDUIT_KEY,
  }).message as OrderComponentsJson;
  const total = price * BigInt(quantity);
  const wrapped = wrappedEtherOf(record.chainId);
  const prelude: Call[] = [
    { from: bidder, to: wrapped, data: encodeFunctionData({ abi, functionName: "deposit" }), value: total },
    { from: bidder, to: wrapped, data: encodeFunctionData({ abi, functionName: "approve", args: [CONDUIT, total] }) },
    { from: bidder, to: SEAPORT_ADDRESS.toLowerCase() as Address, data: validateCall(order) },
  ];
  const { holders, indexed } = await confirmedHolders(env, record, c, blockNumber, tokenIds, exactTokenId === undefined ? bidder : maker ?? bidder, exactTokenId);
  let last: Extract<Verdict, { ok: false }> | null = null;
  for (const h of holders) {
    const proof = tokenIds ? tokenSetProof(tokenIds, h.tokenId) : undefined;
    const verdict = await simulateOfferAcceptance(c, { order, signature: "0x", block: blockNumber, nowSeconds: now, holder: h.owner, tokenId: h.tokenId, proof, prelude, overrides: { [bidder]: { balance: toHex(total + 10n ** 18n) } }, chainId: record.chainId });
    if (verdict.ok) return { simulated: true as const, block: blockNumber.toString(), taker: h.owner, tokenId: h.tokenId };
    last = verdict;
  }
  if (last) return refuse(refusal(record, last, "offer"));
  return refuse(exactTokenId === undefined ? noHolder(indexed) : `No other holder of #${exactTokenId} could accept this offer.`);
}

// ------------------------------------------------------------ a repeated submission

/**
 * A submission whose order is already on the book, live or suspended, is
 * answered from what the book holds: no chain read and no simulation, so a
 * repeated submit is not a free simulation, and a suspended order is not
 * moved back by being sent again. Null when the order is not held, or has
 * expired (the normal checks then refuse or admit it).
 */
export async function storedSubmission(env: Env, record: CollectionRecord, id: string, refuse: (message: string) => never) {
  const book = bookFor(env, { chainId: record.chainId, collection: lower(record.address) });
  // State and data in one read (a move between tables cannot make it look absent).
  const { state, row } = await book.hubOrderSnapshot(id);
  // gone → refused for good: the order reached a terminal state on chain (state machine in the record).
  if (state?.state === "gone") return refuse(goneMessage(state.reason ?? "gone"));
  if (!state || !row || (row.expiresAt !== null && row.expiresAt <= Math.floor(Date.now() / 1000))) return null;
  let payload: { admission?: Admission; hubFeeWei?: string; venueFeeWei?: string; royaltyWei?: string; royaltyRecipient?: string | null; sellerWei?: string; scope?: unknown } = {};
  try { payload = row.payload ? JSON.parse(row.payload) : {}; } catch { payload = {}; }
  return {
    id, orderHash: id.slice("native:".length), tokenId: row.tokenId, priceWei: row.priceWei, expiresAt: row.expiresAt,
    ...(payload.scope ? { scope: payload.scope } : {}),
    // The signed split as stored: a listing keeps its creator line as royaltyWei, an offer also as venueFeeWei (royalties).
    ...(payload.sellerWei ? { amounts: { feeWei: payload.hubFeeWei ?? "0", royaltyWei: payload.royaltyWei ?? payload.venueFeeWei ?? "0", royaltyRecipient: payload.royaltyRecipient ?? null, sellerWei: payload.sellerWei } } : {}),
    replayed: true as const, state: state.state === "suspended" ? "suspended" as const : "live" as const, reason: state.state === "suspended" ? state.reason : null, admission: payload.admission ?? null,
  };
}

const goneMessage = (reason: string) =>
  reason === "filled" ? "This order has already been filled on chain, so it cannot be put on the book again."
    : reason === "expired" ? "This order has expired, so it cannot be put on the book."
      : reason === "cancelled" ? "This order was cancelled on chain and cannot be put on the book again."
        : `This order was taken off the book for good (${reason}) and cannot be put on it again.`;

/**
 * After the book's write of an admitted order: the write's own outcome, not
 * a second look. A gone or expired order is refused with its reason; one
 * the book already held is answered from one snapshot of the book (refused,
 * retryably, if it moved meanwhile); null when the order was newly written.
 */
export async function afterPublish(env: Env, record: CollectionRecord, id: string, result: { refused?: { id: string; reason: string }[]; held?: string[]; gone?: { id: string; reason: string }[] }, refuse: (message: string) => never) {
  const refused = result.refused?.find(row => row.id === id);
  if (refused) return refuse(refused.reason);
  const gone = result.gone?.find((g) => g.id === id);
  if (gone) return refuse(goneMessage(gone.reason));
  if (!result.held?.includes(id)) return null;
  return (await storedSubmission(env, record, id, refuse)) ?? refuse("This order changed on the book while it was being submitted. Try again.");
}
