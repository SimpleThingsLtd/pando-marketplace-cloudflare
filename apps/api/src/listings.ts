// Hub listings: an NFT holder lists here, and a buyer buys that listing here.
//
// Nothing in this file signs or sends. It reads the chain, builds the typed
// data a seller's wallet signs, checks a signature that comes back, and
// builds and simulates the buyer's transaction. Seaport 1.6 settles the
// trades, and no contract of our own is involved. The order has up to three
// payment lines: the price less the Hub fee and any creator royalty to the
// seller, the Hub fee to FEE_RECIPIENT, and the creator royalty the
// collection's royaltyInfo reports for this token at this price
// (royalties.ts; none when ROYALTIES_ENABLED is "false"). It names OpenSea's
// conduit, so a seller who has traded on OpenSea needs no new approval.
//
// Collections whose transfer validator refuses Seaport (Syzygy Bodies) get
// no Hub listings. They used to settle through Limit Break's Payment
// Processor v2, which was exploited on 24 September 2026 and cannot be fixed
// (packages/shared/src/compromised.ts); it was removed on 20 November 2026.
//
// A buyer's purchase is simulated from the buyer's real account at the
// latest block, and refused unless the NFT reaches the buyer.

import { shownCurrency } from "../public/chains.js";
import { orderClient, wrongChainMessage } from "./chain.ts";
import {
  buildNativeFill,
  buildNativeListing,
  checkNativeListing,
  compromisedIn,
  encodeFulfillment,
  nativeListingTerms,
  OPENSEA_CONDUIT_ADDRESS,
  OPENSEA_CONDUIT_KEY,
  orderHash,
  SEAPORT_ADDRESS,
  SignedListing,
  verifyOrderSignature,
  type HubEvent,
  type OrderComponentsJson,
} from "@hub/shared";
import { type Address, type Hex, createPublicClient, encodeFunctionData, http, parseAbi, toHex, zeroAddress } from "viem";
import { z } from "zod";
import { marketReferences, type CollectionRecord } from "./collections.ts";
import { venueEnabled, bookFor, type Env, feeBps, feeRecipient, rpcFor } from "./env.ts";
import { PurchaseInvalidRequest, PurchaseSimulationFailed, PurchaseUnavailable, seaportQuoteExpiry, simulatePurchase } from "./purchases.ts";
import { creatorRoyalty, recheckSignedRoyalty, royaltiesEnabled, royaltyJson, signedRoyaltyOf } from "./royalties.ts";
import { listingRoute, SEAPORT_REFUSED } from "./listing-route.ts";
export { listingRoute, purchasable, SEAPORT_REFUSED } from "./listing-route.ts";
import { admitListing, precheckListing, storedSubmission, afterPublish, listingPaymentProblem } from "./order-admission.ts";
import { requireDraftRoom } from "./order-limits.ts";
import { fateMessage, settleHubOrderById } from "./order-health.ts";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const lower = (value: string) => value.toLowerCase();

export class ListingError extends Error { override name = "ListingError"; }
const deny = (message: string): never => { throw new ListingError(message); };

export const SEAPORT_REFUSED_REASON =
  "Hub listings and offers are switched off for this collection. Its transfer rules allow only Limit Break's Payment Processor, which was exploited on 24 September 2026 and cannot be fixed. If you ever approved Payment Processor v2 (0x9A1D00bEd7CD04BCDA516d721A596eb22Aac6834) for your NFTs or WETH, revoke that approval now, for example at revoke.cash.";

/** Wallet steps for listing and buying Hub listings, on while the owner tests. */
export const listingWallet = (env: Env) => env.LISTING_WALLET_ENABLED === "true";

const abi = parseAbi([
  "function ownerOf(uint256) view returns(address)",
  "function getApproved(uint256) view returns(address)",
  "function isApprovedForAll(address,address) view returns(bool)",
  "function setApprovalForAll(address,bool)",
  "function approve(address,uint256)",
  "function royaltyInfo(uint256,uint256) view returns(address,uint256)",
  "function getCounter(address) view returns(uint256)",
]);

const client = (env: Env, chainId: number) => orderClient(env, chainId);
type Client = ReturnType<typeof client>;

const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => lower(s) as Address).refine((s) => s !== zeroAddress, "expected a nonzero address");

export const ListingInput = z.object({
  seller: address,
  tokenId: uint,
  priceWei: uint.refine((s) => BigInt(s) > 0n, "The price must be above zero."),
  durationSeconds: z.number().int().min(3_600).max(30 * 86_400).default(7 * 86_400),
});
export type ListingInput = z.infer<typeof ListingInput>;

// ------------------------------------------------------------ facts

/**
 * Whether `operator` may move this one NFT (`getApproved`), as order health
 * accepts. A token whose `getApproved` reverts reads as not approved, as in
 * `sell.ts`, so the seller is asked for the approval rather than refused.
 */
export async function approvedForToken(
  c: { readContract: (args: { blockNumber: bigint; address: Address; abi: typeof abi; functionName: "getApproved"; args: [bigint] }) => Promise<unknown> },
  blockNumber: bigint, token: Address, id: bigint, operator: Address,
): Promise<boolean> {
  const approved = await c.readContract({ blockNumber, address: token, abi, functionName: "getApproved", args: [id] }).catch(() => zeroAddress);
  return typeof approved === "string" && lower(approved) === lower(operator);
}

/** What the seller would receive, and what stands between them and a listing. */
async function sellerFacts(env: Env, record: CollectionRecord, input: ListingInput) {
  const c = client(env, record.chainId);
  if ((await c.getChainId()) !== record.chainId) throw new PurchaseUnavailable(wrongChainMessage(record.chainId));
  const block = await c.getBlock({ blockTag: "latest" });
  const at = { blockNumber: block.number };
  const token = record.address as Address;
  const id = BigInt(input.tokenId);
  const price = BigInt(input.priceWei);
  const operator = OPENSEA_CONDUIT_ADDRESS;
  const [owner, operatorApproved] = await Promise.all([
    c.readContract({ ...at, address: token, abi, functionName: "ownerOf", args: [id] }),
    c.readContract({ ...at, address: token, abi, functionName: "isApprovedForAll", args: [input.seller, operator] }),
  ]);
  if (lower(owner) !== input.seller) deny("Only the wallet that holds this NFT can list it. Connect the holder's wallet.");
  const bps = feeBps(env);
  const feeWei = (price * bps) / 10_000n;
  // The creator's line: what the collection reports for this token at this price, read at this block.
  const royalty = await creatorRoyalty(env, record, id, price, block.number, deny);
  const royaltyWei = royalty?.amountWei ?? 0n;
  const sellerWei = price - feeWei - royaltyWei;
  if (sellerWei <= 0n) deny(royaltyWei > 0n ? "The price does not cover the Hub fee and the creator royalty." : "The price does not cover the Hub fee.");
  const approved = operatorApproved || await approvedForToken(c, at.blockNumber, token, id, operator);
  return { c, block, operator, approved, feeBps: Number(bps), feeWei, royalty, royaltyWei, sellerWei };
}

/**
 * Step 1 of listing. Returns what the seller would receive and either the
 * approval transaction their wallet must send first or the typed data it signs.
 */
export async function prepareListingOrder(env: Env, record: CollectionRecord, input: ListingInput, selectedInCollection = 1) {
  const route = listingRoute(record) ?? deny(SEAPORT_REFUSED.has(lower(record.address)) ? SEAPORT_REFUSED_REASON : "Listing is not available for this collection.");
  const bps = feeBps(env);
  const recipient = feeRecipient(env);
  if (bps > 0n && !recipient) deny("The Hub fee recipient is not configured.");
  const f = await sellerFacts(env, record, input);
  const token = record.address as Address;
  await requireDraftRoom(env, record, input.seller, selectedInCollection, deny, { tokenId: f.approved ? input.tokenId : undefined });
  const now = Number(f.block.timestamp);
  const expiration = now + input.durationSeconds;
  const amounts = {
    ...marketReferences(record, venueEnabled(env, "opensea")), priceWei: input.priceWei, feeBps: f.feeBps, feeWei: f.feeWei.toString(), feeRecipient: f.feeWei > 0n ? recipient : null, ...royaltyJson(f.royalty),
    sellerWei: f.sellerWei.toString(), expiration,
  };
  const walletEnabled = listingWallet(env);
  // Approval goes to the exchange's transfer operator. Seaport's is OpenSea's
  // conduit, so it is already in place for anyone who has listed on OpenSea.
  const approval = f.approved ? null
    : { to: token, data: encodeFunctionData({ abi, functionName: "setApprovalForAll", args: [OPENSEA_CONDUIT_ADDRESS, true] }), value: "0", label: "Allow OpenSea's conduit to transfer this collection’s NFTs for orders signed here or on OpenSea" };
  {
    const counter = await f.c.readContract({ blockNumber: f.block.number, address: SEAPORT_ADDRESS, abi, functionName: "getCounter", args: [input.seller] });
    const salt = BigInt(toHex(crypto.getRandomValues(new Uint8Array(32))));
    const typedData = buildNativeListing({
      chainId: record.chainId, offerer: input.seller, token, tokenId: input.tokenId, priceWei: BigInt(input.priceWei),
      feeRecipient: recipient, feeBps: bps, royalty: f.royalty, startTime: now - 60, endTime: expiration, counter, salt, conduitKey: OPENSEA_CONDUIT_KEY,
    });
    if (compromisedIn(JSON.stringify(typedData.message)).length) deny("The order names a compromised contract.");
    await precheckListing(env, record, typedData.message, f.approved, deny);
    return { route, exchange: "Seaport 1.6", operator: f.operator, walletEnabled, amounts, approval, typedData, orderHash: orderHash(typedData.message) };
  }
}

export async function prepareListing(env: Env, record: CollectionRecord, input: ListingInput) {
  const prepared = await prepareListingOrder(env, record, input);
  return { ...prepared, typedData: prepared.approval ? null : prepared.typedData };
}

const Submission = z.discriminatedUnion("route", [
  z.object({ route: z.literal("seaport"), order: SignedListing.shape.order, signature: SignedListing.shape.signature }),
]);
export const ListingSubmission = Submission;

/**
 * Step 2 of listing: a signed listing goes on the book, once its signature,
 * holder and approval check out, and every payment line is the one the Hub
 * builds now: the seller, the Hub fee and the creator royalty the collection
 * reports for this token at this price, each in its own role.
 */
export async function submitListing(env: Env, record: CollectionRecord, body: z.infer<typeof Submission>) {
  const route = listingRoute(record) ?? deny(SEAPORT_REFUSED.has(lower(record.address)) ? SEAPORT_REFUSED_REASON : "Listing is not available for this collection.");
  if (body.route !== route) deny("This collection lists through a different exchange.");
  const bps = feeBps(env);
  const recipient = feeRecipient(env);
  if (bps > 0n && !recipient) deny("The Hub fee recipient is not configured.");
  const now = Math.floor(Date.now() / 1000);
  const terms = nativeListingTerms(body.order) ?? deny("The signed listing is not one the Hub built: it must offer one NFT for a positive price.");
  if (lower(body.order.offerer) === zeroAddress) deny("The signed listing names no seller.");
  // The signature first: it needs no chain read.
  // The domain carries the collection's chain: a listing signed for another chain does not verify here.
  if (!(await verifyOrderSignature(record.chainId, body.order, body.signature))) deny("The signature does not match the seller.");
  // A listing already on the book (or suspended) is answered from the book: no new reads or simulation
  // (order admission). Its id is its hash, so the book's row is this signed order, admitted with its royalty.
  const replay = await storedSubmission(env, record, `native:${orderHash(body.order)}`, deny); if (replay) return replay;
  await env.checkNewOrder?.(body.order.salt, deny);
  // The seller still holds it and has approved the exchange; and the creator royalty for this token at this price.
  const f = await sellerFacts(env, record, { seller: lower(body.order.offerer) as Address, tokenId: terms.tokenId, priceWei: terms.priceWei.toString(), durationSeconds: 3_600 });
  let id: string, tokenId: string, priceWei: string, seller: Address, expiresAt: number, payload: unknown;
  {
    const check = checkNativeListing(body.order, { collection: record.address, feeRecipient: recipient, feeBps: bps, royalty: f.royalty, nowSeconds: now });
    if (!check.ok) return deny(`The signed listing is not one the Hub built: ${check.reason}.`);
    if (lower(body.order.conduitKey) !== lower(OPENSEA_CONDUIT_KEY)) deny("The listing must use the conduit the Hub named.");
    id = `native:${orderHash(body.order)}`;
    tokenId = check.tokenId;
    priceWei = check.priceWei.toString();
    seller = lower(body.order.offerer) as Address;
    expiresAt = check.endTime;
    // The signed split, so the book shows it and not one worked out from today's settings.
    payload = {
      route: "seaport", order: body.order, signature: body.signature,
      hubFeeWei: check.feeWei.toString(), royaltyWei: check.royaltyWei.toString(), royaltyRecipient: check.royaltyRecipient, sellerWei: check.sellerWei.toString(),
      // Built after reading royaltyInfo: every fill is checked against the contract while it stands.
      royaltyRead: royaltiesEnabled(env),
    };
  }
  if (!f.approved) deny("Approve the exchange to transfer this NFT before listing it.");
  const currentCounter = await f.c.readContract({ blockNumber: f.block.number, address: SEAPORT_ADDRESS, abi, functionName: "getCounter", args: [seller] });
  if (currentCounter.toString() !== body.order.counter) deny("The seller’s Seaport counter changed. Review and sign a fresh listing.");
  const admission = await admitListing(env, record, body.order, body.signature, deny);
  const event: HubEvent = {
    type: "order.upsert",
    order: { id, source: "native", side: "ask", tokenId, priceWei, currency: "ETH", maker: seller, expiresAt, sourceTs: Date.now(), payload: { ...(payload as object), admission } },
  };
  const ident = { chainId: record.chainId, collection: lower(record.address) as Address };
  const result = await bookFor(env, ident).apply({ ...ident, events: [event], sentAt: Date.now() });
  // Written atomically only if the book held neither a live nor a suspended row for it; otherwise report what it holds.
  const published = await afterPublish(env, record, id, result, deny); if (published) return published;
  return { id, orderHash: id.slice("native:".length), tokenId, priceWei, expiresAt, seq: result.seq, amounts: { feeWei: f.feeWei.toString(), ...royaltyJson(f.royalty), sellerWei: f.sellerWei.toString() }, admission };
}

// ------------------------------------------------------------ buying a Hub listing

const Stored = z.discriminatedUnion("route", [
  z.object({ route: z.literal("seaport"), order: SignedListing.shape.order, signature: SignedListing.shape.signature }),
]);

/**
 * A Hub listing's stored order, or null. Listings from before routes have no
 * `route` and are Seaport orders. A Payment Processor listing is null: it
 * can no longer be bought here.
 */
export function parseStoredListing(raw: unknown) {
  const parsed = Stored.safeParse(raw && typeof raw === "object" && !("route" in raw) ? { route: "seaport", ...(raw as object) } : raw);
  return parsed.success ? parsed.data : null;
}

/**
 * A Hub order's stored payload, only from a row whose source is native: an
 * id in the native: namespace under any other source is not a Hub order.
 */
export async function hubOrderPayload(env: Env, record: CollectionRecord, id: string): Promise<unknown | null> {
  const row = await bookFor(env, { chainId: record.chainId, collection: lower(record.address) as Address }).hubOrder(id);
  if (!row?.payload) return null;
  try { return JSON.parse(row.payload); } catch { return null; }
}

/** Reads a Hub listing's stored order, and the raw payload with its signed split. */
export async function storedListing(env: Env, record: CollectionRecord, orderHashHex: string) {
  const raw = await hubOrderPayload(env, record, `native:${lower(orderHashHex)}`);
  const stored = parseStoredListing(raw);
  if (stored && previousFeeWallet(env, raw, stored.order)) deny("This listing pays a former fee wallet. Cancel it on Seaport before listing again.");
  return stored ? { ...stored, raw } : null;
}

/** Read the price and its recipients from the seller's signed consideration lines. */
export function listingSplit(raw: unknown, order: OrderComponentsJson) {
  const [seller, ...otherLines] = order.consideration;
  const { royalty } = signedRoyaltyOf(raw);
  if (royalty) {
    const creator = otherLines.pop();
    if (!creator || lower(creator.recipient) !== royalty.recipient || BigInt(creator.startAmount) !== royalty.amountWei) {
      throw new ListingError("The stored creator royalty does not match the signed payout. Refresh the listing.");
    }
  }
  if (!seller || lower(seller.recipient) !== lower(order.offerer) || otherLines.length > 1) {
    throw new ListingError("The signed listing's payout roles could not be verified.");
  }
  // Pre-royalty orders have just a seller line and, optionally, a fee line.
  // A creator and a fee recipient can be the same address. Keep their signed lines separate.
  const fee = otherLines[0];
  const feeWei = fee ? BigInt(fee.startAmount) : 0n;
  const sellerWei = BigInt(seller.startAmount);
  const royaltyWei = royalty?.amountWei ?? 0n;
  return {
    priceWei: (sellerWei + feeWei + royaltyWei).toString(), hubFeeWei: feeWei.toString(), feeRecipient: fee ? lower(fee.recipient) : null,
    royaltyWei: royaltyWei.toString(), royaltyRecipient: royalty?.recipient ?? null, sellerWei: sellerWei.toString(),
  };
}

export function previousFeeWallet(env: Env, raw: unknown, order: OrderComponentsJson): boolean {
  if (env.SUSPEND_PAST_FEE_LISTINGS !== "true") return false;
  const paid = listingSplit(raw, order).feeRecipient;
  return paid !== null && paid !== feeRecipient(env);
}

/** Only public payout values leave the book, including for orders admitted before a fee change. */
export function bookListingPayouts(payload: string, listedPrice: string) {
  try {
    const raw = JSON.parse(payload);
    const stored = parseStoredListing(raw);
    if (!stored) return null;
    const { priceWei, hubFeeWei, ...payouts } = listingSplit(raw, stored.order);
    return priceWei === listedPrice ? { ...payouts, feeWei: hubFeeWei } : null;
  } catch { return null; }
}

const ethText = (wei: bigint) => {
  const fraction = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return `${wei / 10n ** 18n}${fraction ? `.${fraction}` : ""} ${shownCurrency("ETH")}`;
};

/**
 * Before the Hub hands out a fill for a Hub listing (a purchase quote or the
 * low-level fill route): the collection's royalty for this NFT at this price,
 * read at `blockNumber`, must be the creator line the seller signed. If it
 * differs in amount, in either direction, or in recipient, the fill is
 * withheld and the seller must cancel and sign again. A failed read asks for
 * a retry. The signature itself stays fillable on its signed terms outside
 * the Hub until it expires or is cancelled on chain; this only stops the Hub
 * from handing it out.
 */
export async function checkListingRoyalty(env: Env, record: CollectionRecord, raw: unknown, order: OrderComponentsJson, blockNumber: bigint) {
  const terms = nativeListingTerms(order) ?? deny("The stored listing is not one the Hub built.");
  await recheckSignedRoyalty(env, record, raw, BigInt(terms.tokenId), terms.priceWei, blockNumber, deny, (now, signed) =>
    `For #${terms.tokenId} at this price the collection now reports a creator royalty of ${now ? `${ethText(now.amountWei)} to ${now.recipient}` : "nothing"}, and this listing was signed paying ${signed ? `${ethText(signed.amountWei)} to ${signed.recipient}` : "no royalty"}. The Hub will not hand out this fill: the seller must cancel this listing and sign it again.`);
}

/**
 * The fill route's checks, the same two a purchase quote makes and in the same
 * order: the one rule for a Hub order's health (order-health.ts), then the
 * stored listing's royalty at the latest block. A listing whose NFT has moved,
 * whose approval is gone or which has expired gets no calldata here, whether
 * or not a quote or a health pass has caught up with it yet.
 */
export async function hubListingForFill(env: Env, record: CollectionRecord, orderHashHex: string) {
  if (!listingRoute(record)) deny(SEAPORT_REFUSED.has(lower(record.address)) ? SEAPORT_REFUSED_REASON : "Hub listings are not offered on this collection.");
  const stored = await storedListing(env, record, orderHashHex);
  if (!stored) return null;
  const fate = fateMessage(await settleHubOrderById(env, record, `native:${lower(orderHashHex)}`), "listing");
  if (fate) throw new PurchaseUnavailable(fate);
  // A listing built without reading royalties (switch off, or before them) has nothing to check.
  if (signedRoyaltyOf(stored.raw).checked) await checkListingRoyalty(env, record, stored.raw, stored.order, await client(env, record.chainId).getBlockNumber());
  return stored;
}

/**
 * Require delivery from the seller to this buyer and trace each signed ETH payout.
 */
async function simulateDelivery(c: Client, buyer: Address, tx: { to: Hex; data: Hex; value: string }, token: string, tokenId: string, order: OrderComponentsJson, block: bigint) {
  const [result] = await c.request({
    method: "eth_simulateV1",
    params: [{ blockStateCalls: [{ calls: [{ from: buyer, to: tx.to, data: tx.data, value: toHex(BigInt(tx.value)) }] }], traceTransfers: true, validation: false }, toHex(block)],
  } as never) as { calls: { status: string; logs: { address: string; topics: Hex[]; data: Hex }[] }[] }[];
  const call = result?.calls?.[0];
  if (call?.status !== "0x1") throw new PurchaseUnavailable("The purchase would fail now. The listing may have sold, been cancelled or lost its approval.");
  checkDeliveryLogs(call.logs ?? [], { buyer, token, tokenId, order });
}

/**
 * The purchase's logs: the NFT goes from the seller to this buyer, and the buyer pays every signed
 * line exactly (listingPaymentProblem, which reads ether logs with src/ether-logs.ts). A set whose
 * two forms of ether log disagree is refused as unreadable. Exported for tests.
 */
export function checkDeliveryLogs(logs: readonly { address: string; topics: Hex[]; data: Hex }[], e: { buyer: string; token: string; tokenId: string; order: OrderComponentsJson }) {
  const topic = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
  const delivered = logs.some((log) => lower(log.address) === lower(e.token) && log.topics[0] === TRANSFER && log.topics.length === 4
    && log.topics[1] === topic(e.order.offerer) && log.topics[2] === topic(e.buyer) && BigInt(log.topics[3]!) === BigInt(e.tokenId));
  if (!delivered) throw new PurchaseUnavailable("The simulation did not deliver the NFT to your wallet.");
  const problem = listingPaymentProblem([...logs], e.order.consideration, e.buyer);
  if (problem?.code === "unreadable") throw new PurchaseUnavailable(`The simulation did not trace the signed ${shownCurrency("ETH")} payouts. Review a fresh quote.`);
  if (problem) throw new PurchaseSimulationFailed(`Could not verify the signed listing payment because ${problem.reason}.`);
}

/** A buyer's purchase of one Hub listing, in the same shape as the other purchase quotes. */
export async function quoteHubListing(env: Env, record: CollectionRecord, input: { buyer: string; tokenIds: string[]; orderHash?: string; maxValueWei?: string }) {
  const started = Date.now();
  if (!listingRoute(record)) throw new PurchaseInvalidRequest(SEAPORT_REFUSED.has(lower(record.address)) ? SEAPORT_REFUSED_REASON : "Hub listings are not offered on this collection.");
  if (!listingWallet(env)) throw new PurchaseUnavailable("Buying Hub listings is switched off.");
  if (input.tokenIds.length !== 1 || !input.orderHash) throw new PurchaseInvalidRequest("Buy one Hub listing per transaction.");
  const buyer = lower(input.buyer) as Address;
  const stored = await storedListing(env, record, input.orderHash);
  if (!stored) throw new PurchaseUnavailable("That Hub listing is no longer on the book.");
  const c = client(env, record.chainId);
  const encoded = encodeFulfillment(buildNativeFill({ chainId: record.chainId, order: stored.order, signature: stored.signature, fulfiller: buyer }));
  const tx = { to: encoded.to, data: encoded.data, value: BigInt(encoded.value).toString() };
  const tokenId = BigInt(stored.order.offer[0]!.identifierOrCriteria).toString();
  const seller = lower(stored.order.offerer);
  const split = listingSplit(stored.raw, stored.order);
  if (tokenId !== BigInt(input.tokenIds[0]!).toString()) throw new PurchaseInvalidRequest("That listing is for a different NFT.");
  if (seller === buyer) throw new PurchaseInvalidRequest("This is your own listing.");
  if (input.maxValueWei !== undefined && BigInt(tx.value) > BigInt(input.maxValueWei)) throw new PurchaseInvalidRequest("The listing exceeds the maximum spend you accepted. Review a new quote.");
  // Two checks, both required, each with its own message. First the one rule for a Hub order's health
  // (order-health.ts): removed only if dead on chain, suspended if it merely cannot fill now.
  const fate = fateMessage(await settleHubOrderById(env, record, `native:${lower(input.orderHash)}`), "listing"); if (fate) throw new PurchaseUnavailable(fate);
  // Then the creator line must still be what the collection reports, at the block the delivery is simulated at.
  const block = await c.getBlockNumber();
  await checkListingRoyalty(env, record, stored.raw, stored.order, block);
  // The buyer's balance and gas, as for every other purchase, then delivery and payment.
  const simulation = await simulatePurchase(env, buyer, { chainId: record.chainId, ...tx });
  await simulateDelivery(c, buyer, tx, record.address, tokenId, stored.order, block);
  return {
    transaction: { chainId: record.chainId, ...tx }, quotedValueWei: tx.value, maximumValueWei: tx.value,
    // feeWei is what the Hub adds to the buyer's payment: nothing. The Hub fee
    // and any creator royalty are inside the listed price, as listingSplit shows.
    expiresAt: seaportQuoteExpiry(started, [stored.order.endTime]), simulation, feeWei: "0" as const,
    listingSplit: split,
    label: `Hub listing · ${record.name} #${tokenId}`,
  };
}
