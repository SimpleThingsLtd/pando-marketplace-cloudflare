// Hub offers: a buyer offers WETH for any NFT in a collection, and a holder
// accepts it here.
//
// Nothing in this file signs or sends. It reads the chain, builds what the
// buyer's wallet signs, checks a signature that comes back, and builds and
// simulates the seller's acceptance. Seaport 1.6 settles
// (packages/shared/src/offer.ts): the Hub fee is a WETH line in the order, a
// creator royalty another (royalties.ts), and the seller receives the rest.
// The NFT is not known when an offer is signed, so its royalty is the one the
// collection reports for a representative NFT at the offer's price (the
// lowest ID in a trait's set; #1, #0 or the first NFT the book knows for the
// whole collection). Acceptance reads it again for the NFT sold and refuses
// if the answer differs from the signed line: the creator is never underpaid. Collections whose transfer validator refuses
// Seaport (Syzygy Bodies) take no Hub offers: their only allowed exchange,
// Limit Break's Payment Processor v2, was exploited on 24 September 2026 and
// was removed here on 20 November 2026 (packages/shared/src/compromised.ts).
//
// An offer has a scope: one NFT, the whole collection, or "tokens", the NFTs that
// carry one trait. A trait is resolved from the book's trait data to the set
// of token IDs that have it, and the offer is signed for the Merkle root of
// that set: Seaport takes it as the criteria root (leaf keccak256(id)).
// The book stores the IDs, and acceptance
// passes the seller's proof. A trait set is only offered once every NFT's
// traits are read, and it is checked again when the offer is submitted and
// accepted: the root must still match the trait's current set, and the NFT
// must be in it. A trait offer is never the collection's best offer
// (book.ts COLLECTION_BID); the depth chart and bids table show it apart.

import { MIN_OFFER_WEI, MIN_OFFER_MESSAGE, requireClearBids, requireClearOrders, requireDraftRoom } from "./order-limits.ts";
import { approvedForToken } from "./listings.ts";
import { orderClient, wrappedEtherOf, wrongChainMessage } from "./chain.ts";
import { currencyOf, wrappedCurrencyOf } from "../public/chains.js";
import {
  tokenSetProof,
  tokenSetRoot,
  buildOfferAcceptance,
  buildOfferOrder,
  checkOfferOrder,
  MAX_OFFER_QUANTITY,
  offerPerNft,
  offerQuantity,
  OPENSEA_CONDUIT_ADDRESS,
  OPENSEA_CONDUIT_KEY,
  orderHash,
  SEAPORT_ADDRESS,
  SignedListing,
  verifyOrderSignature,
  WETH_ADDRESS,
  type HubEvent,
  type OrderComponentsJson,
} from "@hub/shared";
import {
  type Address,
  type Hex,
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  hashTypedData,
  http,
  parseAbi,
  parseAbiParameters,
  parseSignature,
  recoverTypedDataAddress,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { z } from "zod";
import { marketReferences, type CollectionRecord } from "./collections.ts";
import { venueEnabled, bookFor, type Env, feeBps, feeRecipient, rpcFor } from "./env.ts";
import { hubOrderPayload, listingRoute, listingWallet, SEAPORT_REFUSED, SEAPORT_REFUSED_REASON } from "./listings.ts";
import { creatorRoyalty, recheckSignedRoyalty, royaltiesEnabled, royaltyJson, signedRoyaltyOf, type SignedRoyalty } from "./royalties.ts";
import { admitOffer, precheckOffer, storedSubmission, afterPublish } from "./order-admission.ts";
import { fateMessage, settleHubOrderById } from "./order-health.ts";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const MAX_SECONDS = 30 * 86_400;
const lower = (value: string) => value.toLowerCase();
const ident = (record: CollectionRecord) => ({ chainId: record.chainId, collection: lower(record.address) as Address });

export class HubOfferError extends Error { override name = "HubOfferError"; }
const deny = (message: string): never => { throw new HubOfferError(message); };

/** Hub offers use the same exchange as Hub listings on each collection, and the same wallet switch. */
// Functions, not aliases, so nothing here reads listings.ts while the modules are still loading (they import each other through order-health.ts).
export const offerRoute = (record: CollectionRecord) => listingRoute(record);
export const offerWalletEnabled = (env: Env) => listingWallet(env);

const abi = parseAbi([
  "function ownerOf(uint256) view returns(address)",
  "function getApproved(uint256) view returns(address)",
  "function isApprovedForAll(address,address) view returns(bool)",
  "function setApprovalForAll(address,bool)",
  "function approve(address,uint256)",
  "function royaltyInfo(uint256,uint256) view returns(address,uint256)",
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function deposit() payable",
  "function getCounter(address) view returns(uint256)",
  "function getOrderStatus(bytes32) view returns(bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)",
  "function masterNonces(address) view returns(uint256)",
  "function isNonceUsed(address,uint256) view returns(bool)",
  "function getDomainSeparator() view returns(bytes32)",
  "function acceptOffer(bytes) payable",
]);

const client = (env: Env, chainId: number) => orderClient(env, chainId);

const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => lower(s) as Address).refine((s) => s !== zeroAddress, "expected a nonzero address");
const signature = z.string().regex(/^0x[0-9a-fA-F]{130}$/).transform((s) => s as Hex);

const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => lower(s) as Hex);
const traitText = z.string().min(1).max(200);
/**
 * What an offer is for: one NFT, every NFT in the collection, or the NFTs
 * with one trait. `root` and `count` are the Hub's: absent when asking to prepare,
 * and checked against the trait's current set when a signed offer comes back.
 */
export const OfferScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("collection") }),
  z.object({ kind: z.literal("token"), tokenId: uint.refine((id) => BigInt(id) < 2n ** 256n, "Token ID must fit in uint256.") }),
  z.object({ kind: z.literal("tokens"), traitType: traitText, traitValue: z.string().max(200), root: bytes32.optional(), count: z.number().int().positive().optional() }),
]);
export type OfferScope = z.infer<typeof OfferScope>;
type TraitScope = Extract<OfferScope, { kind: "tokens" }>;

/** The Seaport criteria root for a scope: zero for any NFT, else the token set's root. */
const criteriaRoot = (scope: OfferScope) => (scope.kind === "tokens" && scope.root ? BigInt(scope.root).toString() : "0");
/** The token set's Seaport criteria root, as bytes32. */
const setRoot = (_route: Route, _token: string, tokenIds: string[]): Hex => toHex(BigInt(tokenSetRoot(tokenIds)), { size: 32 });
const setProof = (_route: Route, _token: string, tokenIds: string[], tokenId: string): Hex[] => tokenSetProof(tokenIds, tokenId);
const traitName = (scope: TraitScope) => `${scope.traitType}: ${scope.traitValue}`;

/**
 * A trait resolved to the NFTs that have it now, and that set's root for this
 * route. Refused until every NFT's traits are read, so the set is exact.
 */
async function resolveTrait(env: Env, record: CollectionRecord, route: Route, scope: TraitScope) {
  const set = await bookFor(env, ident(record)).traitSet(scope.traitType, scope.traitValue);
  if (!set.complete) {
    deny(set.total > 0
      ? `Trait offers open once every NFT's traits have been read: ${set.total - set.unread} of ${set.total} so far.`
      : "Trait offers open once the collection's NFTs and their traits have been read.");
  }
  if (!set.tokenIds.length) deny(`No NFT in this collection has ${traitName(scope)}.`);
  return { tokenIds: set.tokenIds, scope: { kind: "tokens" as const, traitType: scope.traitType, traitValue: scope.traitValue, root: setRoot(route, record.address, set.tokenIds), count: set.tokenIds.length } };
}
/** The scope with the Hub's root and count filled in, and the token IDs a trait offer covers (null for the whole collection). */
async function resolveScope(env: Env, record: CollectionRecord, route: Route, scope: OfferScope): Promise<{ scope: OfferScope; tokenIds: string[] | null }> {
  if (scope.kind === "collection") return { scope, tokenIds: null };
  if (scope.kind === "token") return { scope, tokenIds: [scope.tokenId] };
  return resolveTrait(env, record, route, scope);
}

export const OfferInput = z.object({
  buyer: address,
  priceWei: uint.refine((s) => BigInt(s) > 0n, "The offer must be above zero."),
  durationSeconds: z.number().int().min(3_600).max(MAX_SECONDS).default(7 * 86_400),
  scope: OfferScope.default({ kind: "collection" }),
  /** How many NFTs the offer buys at most, at `priceWei` each, one per acceptance. */
  quantity: z.number().int().min(1).max(MAX_OFFER_QUANTITY).default(1),
});
export type OfferInput = z.infer<typeof OfferInput>;

// ------------------------------------------------------------ the buyer

type Route = "seaport";
const operatorOf = (_route: Route) => OPENSEA_CONDUIT_ADDRESS as Address;

/** What a seller would receive, before gas: the offer less the Hub fee and the creator royalty. */
function amountsFor(price: bigint, feeWei: bigint, royalty: SignedRoyalty | null) {
  const royaltyWei = royalty?.amountWei ?? 0n;
  const sellerWei = price - feeWei - royaltyWei;
  if (sellerWei <= 0n) deny(royaltyWei > 0n ? "The offer does not cover the Hub fee and the creator royalty." : "The offer does not cover the Hub fee.");
  return { feeWei, royaltyWei, royaltyRecipient: (royalty?.recipient ?? zeroAddress) as Address, sellerWei };
}

/**
 * The NFT whose royalty an offer is signed with: the lowest ID in a trait's
 * set, or for the whole collection #1, else #0, else the first NFT the book
 * knows. Chosen the same way at prepare and submit.
 */
export async function representativeToken(env: Env, record: CollectionRecord, tokenIds: string[] | null): Promise<bigint> {
  if (tokenIds?.length) return tokenIds.map((id) => BigInt(id)).reduce((a, b) => (b < a ? b : a));
  const book = bookFor(env, ident(record));
  for (const id of ["1", "0"]) if ((await book.catalogue({ limit: 1, id })).data.length) return BigInt(id);
  const first = (await book.catalogue({ limit: 1 })).data[0]?.tokenId;
  return first === undefined ? deny("The creator royalty is read for one NFT in the collection, and the Hub has not read its NFTs yet. Try again later.") : BigInt(first);
}

/** The creator royalty an offer for this scope and price must carry, and the NFT it was read for. */
async function offerRoyalty(env: Env, c: ReturnType<typeof client>, record: CollectionRecord, tokenIds: string[] | null, price: bigint, blockNumber?: bigint) {
  if (!royaltiesEnabled(env)) return { royalty: null, tokenId: null };
  const tokenId = await representativeToken(env, record, tokenIds);
  return { royalty: await creatorRoyalty(env, record, tokenId, price, blockNumber, deny), tokenId: tokenId.toString() };
}
const refused = (record: CollectionRecord) => (SEAPORT_REFUSED.has(lower(record.address)) ? SEAPORT_REFUSED_REASON : "Offers are not available for this collection.");

/** The buyer's WETH, its allowance for the exchange, and their ETH (to wrap). */
async function buyerFunds(c: ReturnType<typeof client>, wrapped: Address, buyer: Address, route: Route, blockNumber?: bigint) {
  const at = blockNumber === undefined ? {} : { blockNumber };
  const [weth, allowance, eth] = await Promise.all([
    c.readContract({ ...at, address: wrapped, abi, functionName: "balanceOf", args: [buyer] }),
    c.readContract({ ...at, address: wrapped, abi, functionName: "allowance", args: [buyer, operatorOf(route)] }),
    c.getBalance({ ...at, address: buyer }),
  ]);
  return { weth, allowance, eth };
}

/**
 * Step 1 of an offer. Returns what a seller would receive and the next
 * wallet step: wrapping ETH into WETH, allowing the exchange to spend the
 * WETH, or signing the offer.
 */
export async function prepareOffer(env: Env, record: CollectionRecord, input: OfferInput) {
  const route = offerRoute(record) ?? deny(refused(record));
  const price = BigInt(input.priceWei);
  if (price < MIN_OFFER_WEI) deny(MIN_OFFER_MESSAGE);
  const bps = feeBps(env);
  const recipient = feeRecipient(env);
  if (bps > 0n && !recipient) deny("The Hub fee recipient is not configured.");
  // The trait's set first: it needs no chain read, and a trait that cannot be offered on stops here.
  const { scope, tokenIds } = await resolveScope(env, record, route, input.scope);
  const quantity = input.quantity;
  if (quantity > 1 && scope.kind === "token") deny("An offer on one NFT buys that NFT only, so its quantity is 1.");
  if (quantity > 1 && tokenIds && quantity > tokenIds.length) deny(`Only ${tokenIds.length} NFTs have ${traitName(scope as TraitScope)}, so an offer for them can buy at most ${tokenIds.length}.`);
  await requireDraftRoom(env, record, input.buyer, 1, deny);
  const c = client(env, record.chainId);
  if ((await c.getChainId()) !== record.chainId) deny(wrongChainMessage(record.chainId));
  const wrapped = wrappedEtherOf(record.chainId);
  const [eth, weth] = [currencyOf(record.chainId), wrappedCurrencyOf(record.chainId)];
  const block = await c.getBlock({ blockTag: "latest" });
  const now = Number(block.timestamp);
  // Everything the buyer must hold and allow: one NFT's price for each NFT the offer can buy.
  const total = price * BigInt(quantity);
  const r = await offerRoyalty(env, c, record, tokenIds, price, block.number);
  const a = amountsFor(price, (price * bps) / 10_000n, r.royalty);
  const funds = await buyerFunds(c, wrapped, input.buyer, route, block.number);
  await precheckOffer(env, record, scope, price, recipient, bps, deny, undefined, r.royalty, input.buyer, quantity);
  const expiration = now + input.durationSeconds;
  const amounts = {
    ...marketReferences(record, venueEnabled(env, "opensea")), priceWei: input.priceWei, quantity, totalWei: total.toString(), feeRecipient: a.feeWei > 0n ? recipient : null, feeBps: Number(bps), feeWei: a.feeWei.toString(), ...royaltyJson(r.royalty), royaltyTokenId: r.tokenId,
    sellerWei: a.sellerWei.toString(), expiration, wethWei: funds.weth.toString(),
  };
  const walletEnabled = offerWalletEnabled(env);
  const shortfall = total > funds.weth ? total - funds.weth : 0n;
  // Leave room for gas when wrapping: about what an approval and a wrap cost.
  if (shortfall > 0n && funds.eth < shortfall + 2_000_000_000_000_000n) {
    deny(`An offer is paid in ${weth}. This wallet has ${fmt(funds.weth)} ${weth} and ${fmt(funds.eth)} ${eth}, short of ${fmt(total)} ${weth} plus gas to wrap.`);
  }
  if (shortfall > 0n || funds.allowance < total) await requireClearBids(env, record, input.buyer, deny);
  const wrap = shortfall > 0n
    ? { to: wrapped, data: encodeFunctionData({ abi, functionName: "deposit" }), value: toHex(shortfall), label: `Wrap ${fmt(shortfall)} ${eth} into ${weth}` }
    : null;
  const approval = !wrap && funds.allowance < total
    ? { to: wrapped, data: encodeFunctionData({ abi, functionName: "approve", args: [operatorOf(route), total] }), value: "0x0", label: `Allow OpenSea’s conduit to spend up to ${fmt(total)} ${weth} for orders signed here or on OpenSea` }
    : null;
  const base = { route, exchange: "Seaport 1.6", scope, traitTokenIds: scope.kind === "tokens" ? tokenIds : null, walletEnabled, amounts, wrap, approval };
  if (wrap || approval) return { ...base, typedData: null };
  {
    const counter = await c.readContract({ blockNumber: block.number, address: SEAPORT_ADDRESS, abi, functionName: "getCounter", args: [input.buyer] });
    const typedData = buildOfferOrder({
      chainId: record.chainId, offerer: input.buyer, token: record.address, criteriaRoot: criteriaRoot(scope), tokenId: scope.kind === "token" ? scope.tokenId : undefined, priceWei: price, quantity,
      feeRecipient: recipient, feeBps: bps, royalty: r.royalty, startTime: now - 60, endTime: expiration, counter,
      salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(32)))), conduitKey: OPENSEA_CONDUIT_KEY,
    });
    return { ...base, typedData, orderHash: orderHash(typedData.message) };
  }
}

const fmt = (wei: bigint) => {
  const whole = wei / 10n ** 18n;
  const fraction = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "").slice(0, 6);
  return fraction ? `${whole}.${fraction}` : whole.toString();
};

export const OfferSubmission = z.discriminatedUnion("route", [
  z.object({ route: z.literal("seaport"), scope: OfferScope, order: SignedListing.shape.order, signature }),
]);
type Stored = z.infer<typeof OfferSubmission>;

/** Whether the offer can still be filled: not cancelled or spent, and the buyer still has the WETH and allowance. */
async function stillGood(c: ReturnType<typeof client>, wrapped: Address, stored: Stored, blockNumber?: bigint): Promise<string | null> {
  const at = blockNumber === undefined ? {} : { blockNumber };
  {
    const o = stored.order;
    const [counter, status, funds] = await Promise.all([
      c.readContract({ ...at, address: SEAPORT_ADDRESS, abi, functionName: "getCounter", args: [o.offerer as Address] }),
      c.readContract({ ...at, address: SEAPORT_ADDRESS, abi, functionName: "getOrderStatus", args: [orderHash(o)] }),
      buyerFunds(c, wrapped, lower(o.offerer) as Address, "seaport", blockNumber),
    ]);
    if (counter.toString() !== o.counter || status[1]) return "The buyer cancelled this offer.";
    if (status[3] > 0n && status[2] >= status[3]) return "This offer has already been accepted.";
    // What the NFTs it can still buy cost: the whole offer, less the share already filled.
    const total = BigInt(o.offer[0]!.startAmount);
    const owed = status[3] > 0n ? (total * (status[3] - status[2])) / status[3] : total;
    if (funds.weth < owed || funds.allowance < owed) return "The buyer no longer has the WETH, or the allowance, for this offer.";
    return null;
  }
}

/** Step 2 of an offer: a signed offer goes on the book, once its signature, terms and funds check out. */
export async function submitOffer(env: Env, record: CollectionRecord, body: Stored) {
  const route = offerRoute(record) ?? deny(refused(record));
  if (body.route !== route) deny("This collection takes offers through a different exchange.");
  const bps = feeBps(env);
  const recipient = feeRecipient(env);
  if (bps > 0n && !recipient) deny("The Hub fee recipient is not configured.");
  const now = Math.floor(Date.now() / 1000);
  // A trait offer's root must still be the root of the NFTs with that trait now.
  let tokenIds: string[] | null = body.scope.kind === "token" ? [body.scope.tokenId] : null;
  if (body.scope.kind === "tokens") {
    if (!body.scope.root) deny("A trait offer must name its token set's root.");
    const current = await resolveTrait(env, record, route, body.scope);
    if (current.scope.root !== body.scope.root) deny(`The NFTs with ${traitName(body.scope)} have changed since you reviewed this offer. Review it again.`);
    tokenIds = current.tokenIds;
    body = { ...body, scope: current.scope };
  }
  let hash: string, buyer: Address, price: bigint, expiresAt: number;
  const c = client(env, record.chainId);
  const offered = body.order.offer[0]?.startAmount;
  if (!offered || !/^\d{1,78}$/.test(offered) || BigInt(offered) <= 0n) deny("The signed offer is not one the Hub built: it must offer a positive amount of WETH.");
  let quantity = 1n;
  try { quantity = offerQuantity(body.order as OrderComponentsJson); } catch (error) { deny(`The signed offer is not one the Hub built: ${error instanceof Error ? error.message : "invalid quantity"}.`); }
  if (quantity > 1n && body.scope.kind === "token") deny("The signed offer is not one the Hub built: an offer on one NFT buys that NFT only.");
  if (quantity > 1n && tokenIds && quantity > BigInt(tokenIds.length)) deny(`Only ${tokenIds.length} NFTs have ${traitName(body.scope as TraitScope)}, so an offer for them can buy at most ${tokenIds.length}.`);
  // The domain carries the collection's chain: an offer signed for another chain does not verify here.
  if (!(await verifyOrderSignature(record.chainId, body.order, body.signature))) deny("The signature does not match the buyer.");
  // An offer already on the book (or suspended) is answered from the book: no new reads or simulation
  // (order admission). Its id is its hash, so the book's row is this signed offer, admitted with its royalty.
  const replay = await storedSubmission(env, record, `native:${lower(orderHash(body.order))}`, deny); if (replay) return replay;
  await env.checkNewOrder?.(body.order.salt, deny);
  // The creator royalty the order must carry, read now for the same representative NFT as when it was prepared.
  const offeredPerNft = BigInt(offered!) / quantity;
  if (offeredPerNft < MIN_OFFER_WEI) deny(MIN_OFFER_MESSAGE);
  const r = await offerRoyalty(env, c, record, tokenIds, offeredPerNft);
  {
    const check = checkOfferOrder(body.order, { chainId: record.chainId, collection: lower(record.address), criteriaRoot: criteriaRoot(body.scope), tokenId: body.scope.kind === "token" ? body.scope.tokenId : undefined, feeRecipient: recipient, feeBps: bps, royalty: r.royalty, nowSeconds: now, maxSeconds: MAX_SECONDS + 600 });
    if (!check.ok) return deny(`The signed offer is not one the Hub built: ${check.reason}. Every line is checked, including the creator royalty the collection reports now; if that changed since you reviewed the offer, review it again.`);
    if (lower(body.order.conduitKey) !== lower(OPENSEA_CONDUIT_KEY)) deny("The offer must use the conduit the Hub named.");
    hash = orderHash(body.order);
    buyer = lower(body.order.offerer) as Address;
    price = check.priceWei;
    expiresAt = check.endTime;
  }
  const problem = await stillGood(c, wrappedEtherOf(record.chainId), body);
  if (problem) deny(problem);
  const a = amountsFor(price, (price * bps) / 10_000n, r.royalty);
  const admission = await admitOffer(env, record, body.order as OrderComponentsJson, body.signature, tokenIds, deny);
  const id = `native:${lower(hash)}`;
  const event: HubEvent = {
    type: "order.upsert",
    order: {
      id, source: "native", side: "bid", tokenId: body.scope.kind === "token" ? body.scope.tokenId : null, priceWei: price.toString(), currency: "WETH", maker: buyer, expiresAt, sourceTs: Date.now(),
      // The book shows hubFeeWei and sellerWei as they are (book.ts hubOfferAmounts).
      payload: {
        // Every amount here is for one NFT; quantity is how many the signed order buys at most.
        ...body, priceKind: "offer", quantity: Number(quantity), grossPriceWei: price.toString(), venueFeeWei: a.royaltyWei.toString(),
        hubFeeWei: a.feeWei.toString(), sellerWei: a.sellerWei.toString(), admission,
        // The signed creator line, and whether it was read from the collection (so acceptance reads it again).
        ...royaltyJson(r.royalty), royaltyTokenId: r.tokenId, royaltyRead: r.tokenId !== null,
      },
    },
  };
  const result = await bookFor(env, ident(record)).apply({ ...ident(record), events: [event], sentAt: Date.now() }, { tokenSets: body.scope.kind === "tokens" && tokenIds ? [{ id, tokenIds }] : [] });
  // Written atomically only if the book held neither a live nor a suspended row for it; otherwise report what it holds.
  const published = await afterPublish(env, record, id, result, deny); if (published) return published;
  return { id, scope: body.scope, orderHash: lower(hash), priceWei: price.toString(), quantity: Number(quantity), expiresAt, seq: result.seq, amounts: { feeWei: a.feeWei.toString(), ...royaltyJson(r.royalty), sellerWei: a.sellerWei.toString() }, admission };
}

// ------------------------------------------------------------ the seller

export function storedOffer(raw: unknown): (Stored & { sellerWei?: string }) | null {
  const parsed = OfferSubmission.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** A creator or marketplace operator can receive signed fee lines in the same wallet that sells the NFT. */
function walletProceedsWithFees(perNft: OrderComponentsJson, seller: string | undefined, proceeds: string) {
  if (!seller) return undefined;
  const credit = perNft.consideration.slice(1).reduce((sum, line) =>
    lower(line.recipient) === seller ? sum + BigInt(line.startAmount) : sum, 0n);
  return credit > 0n ? (BigInt(proceeds) + credit).toString() : undefined;
}

export function compareSellerProceeds(a: { sellerWei: string; walletProceedsWei?: string }, b: { sellerWei: string; walletProceedsWei?: string }) {
  const x = BigInt(a.walletProceedsWei ?? a.sellerWei), y = BigInt(b.walletProceedsWei ?? b.sellerWei);
  return x > y ? -1 : x < y ? 1 : 0;
}

/**
 * The live Hub offers on a collection, best for the seller first. With a
 * token ID, each offer says whether it can buy that NFT: every collection
 * offer can, a trait offer only if the NFT is in its set, and an exact offer
 * only for its signed token ID.
 */
export async function listOffers(env: Env, record: CollectionRecord, tokenId?: string, coveringOnly = false, seller?: string) {
  const book = bookFor(env, ident(record));
  const [rows, containing] = await Promise.all([book.hubOffers(50, coveringOnly ? tokenId : undefined), tokenId === undefined ? null : book.setsContaining(tokenId)]);
  const inSet = new Set(containing ?? []);
  const wallet = feeRecipient(env);
  const offers = rows.flatMap((row) => {
    let payload: unknown = null;
    try { payload = row.payload ? JSON.parse(row.payload) : null; } catch { /* not an offer we stored */ }
    const stored = storedOffer(payload);
    if (!stored) return [];
    // An offer whose fee goes to a wallet this site no longer has (removed or changed) cannot be
    // accepted here (acceptOffer refuses it, saying why), so it is not offered to a seller.
    let perNft: OrderComponentsJson, lines: ReturnType<typeof signedLines>;
    try { perNft = offerPerNft(stored.order as OrderComponentsJson); lines = signedLines(payload, perNft); } catch { return []; }
    if (lines && lines.feeWei > 0n && (!wallet || lines.feeRecipients.some(paid => paid !== wallet))) return [];
    const royaltyWei = (payload as { venueFeeWei?: string }).venueFeeWei ?? "0";
    const royaltyRecipient = signedRoyaltyOf(payload).royalty?.recipient ?? null;
    let quantity: number;
    try { quantity = Number(offerQuantity(stored.order as OrderComponentsJson)); } catch { return []; }
    // How many it can still buy, as the last health read found (order-health.ts recordRemaining); until then, all of them.
    const left = (payload as { remainingQuantity?: unknown }).remainingQuantity;
    const remaining = Number.isSafeInteger(left) && (left as number) >= 1 && (left as number) <= quantity ? left as number : quantity;
    return [{
      id: row.id, orderHash: row.id.slice("native:".length), route: stored.route, scope: stored.scope, maker: row.maker, quantity, remaining,
      priceWei: row.priceWei, feeWei: row.feeWei, royaltyWei, royaltyRecipient, sellerWei: row.takerWei, currency: "WETH" as const, expiresAt: row.expiresAt,
      walletProceedsWei: walletProceedsWithFees(perNft, seller?.toLowerCase(), row.takerWei),
      ...(tokenId === undefined ? {} : { covers: stored.scope.kind === "collection" || (stored.scope.kind === "token" ? stored.scope.tokenId === tokenId : inSet.has(row.id)) }),
    }];
  });
  return seller ? offers.sort(compareSellerProceeds) : offers;
}

export const AcceptInput = z.object({ seller: address, tokenId: uint });

/** Current signed offer terms and calldata. The caller must prove delivery and payment. */
export async function hubOfferForFill(env: Env, record: CollectionRecord, hashHex: string, input: z.infer<typeof AcceptInput>) {
  const route = offerRoute(record) ?? deny(refused(record));
  if (!offerWalletEnabled(env)) deny("Accepting Hub offers is switched off.");
  const id = `native:${lower(hashHex)}`;
  const raw = await hubOrderPayload(env, record, id);
  const stored = storedOffer(raw);
  if (!stored || stored.route !== route) deny("That offer is no longer on the book.");
  const s = stored!;
  if (s.scope.kind === "token" && s.scope.tokenId !== input.tokenId) deny(`This offer is only for #${s.scope.tokenId}.`);
  const c = client(env, record.chainId);
  const tokenId = BigInt(input.tokenId);
  const seller = input.seller;
  const buyer = lower(s.order.offerer) as Address;
  // One acceptance moves one NFT and one NFT's share of every line (an offer for several is filled 1/quantity).
  let perNft: OrderComponentsJson;
  try { perNft = offerPerNft(s.order as OrderComponentsJson); } catch { return deny("This offer's signed order is not one the Hub settles."); }
  const price = BigInt(perNft.offer[0]!.startAmount);
  const expiry = Number(s.order.endTime);
  // The one rule (order-health.ts): removed only if dead on chain or expired, suspended if it merely cannot fill now.
  // Read once, applied once: the shared verdict covers status, counter, WETH and allowance (no second read at a block of its own).
  const verdict = await settleHubOrderById(env, record, id);
  const fate = fateMessage(verdict, "offer"); if (fate) deny(fate);
  if (verdict?.state === "unknown") deny("This offer's state could not be read just now, so it cannot be accepted yet. Nothing was changed. Try again in a few seconds.");
  // The block every later read and the simulation use is read after the verdict, and must be at or after the verdict's block.
  const block = await c.getBlock({ blockTag: "latest" });
  if (verdict?.block !== undefined && block.number < BigInt(verdict.block)) deny("The chain node checking this sale has not caught up with the block this offer was just read at. Nothing was changed. Try again in a few seconds.");
  const at = { blockNumber: block.number };
  if (expiry <= Number(block.timestamp)) deny("This offer has expired.");
  if (seller === buyer) deny("This is your own offer.");
  const nft = s.order.consideration[0]!;
  if (nft.itemType === 2 && BigInt(nft.identifierOrCriteria) !== tokenId) deny("This offer is for a different NFT.");
  const tokenSet = s.scope.kind === "tokens" ? await checkTokenSet(env, record, route, id, s.scope, tokenId.toString()) : null;
  // The fee and royalty the buyer signed, not today's FEE_BPS, so a rate change leaves standing offers valid.
  const signed = signedLines(raw, perNft);
  // A Hub order leaves the book only by the one rule (order-health.ts): finalized terminal state or expiry.
  // A stored payload that disagrees with its own signed lines is refused here and left alone (day-1 merge).
  if (!signed) deny("This offer's stored terms do not match its signed lines, so the Hub will not settle it.");
  await recheckRoyalty(env, record, raw, tokenId, price, block.number);
  const a = amountsFor(price, signed!.feeWei, signed!.royalty);
  const amounts = { priceWei: price.toString(), feeWei: a.feeWei.toString(), ...royaltyJson(signed!.royalty),
    sellerWei: a.sellerWei.toString(), walletProceedsWei: walletProceedsWithFees(perNft, seller, a.sellerWei.toString()), buyer };
  let tx: { to: Hex; data: Hex; value: string };
  {
    const built = buildOfferAcceptance({ order: s.order as OrderComponentsJson, signature: s.signature, seller, tokenId: tokenId.toString(), proof: tokenSet?.proof, nowSeconds: Number(block.timestamp), salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(32)))) });
    tx = { to: built.to, data: built.data, value: "0x0" };
  }
  return { order: s.order as OrderComponentsJson, signature: s.signature, proof: tokenSet?.proof, tx, amounts, block, price, a, feeRecipients: signed!.feeRecipients };
}

/** Bound a sale review from the start of its checks and by the underlying signed order. */
export function saleReviewExpiry(started: number, signedEnd?: string | bigint) {
  const expiry = Math.min(Math.floor(started / 1000) + 45, signedEnd === undefined ? Infinity : Number(signedEnd));
  if (expiry <= Math.floor(Date.now() / 1000)) deny("The sale review expired while it was checked. Review the sale again.");
  return expiry;
}

/**
 * A holder's acceptance of one Hub offer for one NFT they hold. Returns the
 * approval their wallet must send first, or the acceptance transaction once
 * a simulation from their account at the latest block delivers the NFT to
 * the buyer and pays the seller, the creator and the Hub exactly.
 */
export async function acceptOffer(env: Env, record: CollectionRecord, hashHex: string, input: z.infer<typeof AcceptInput>) {
  const started = Date.now();
  const { tx, amounts, block, price, a, feeRecipients, order } = await hubOfferForFill(env, record, hashHex, input);
  const { seller } = input;
  const buyer = amounts.buyer;
  const c = client(env, record.chainId);
  const token = record.address as Address;
  const tokenId = BigInt(input.tokenId);
  const at = { blockNumber: block.number };
  const owner = await c.readContract({ ...at, address: token, abi, functionName: "ownerOf", args: [tokenId] });
  if (lower(owner) !== seller) deny("Only the wallet that holds this NFT can accept an offer for it. Connect the holder's wallet.");
  const forAll = await c.readContract({ ...at, address: token, abi, functionName: "isApprovedForAll", args: [seller, OPENSEA_CONDUIT_ADDRESS] });
  const recipient = a.feeWei > 0n ? feeRecipient(env) ?? deny("This offer pays a marketplace fee, but no fee wallet is configured.") : null;
  // Said before simulating, so the refusal names the reason rather than an inexact payout.
  if (recipient && feeRecipients.some(paid => paid !== lower(recipient))) {
    deny("This offer pays its fee to a wallet this site no longer uses, so it cannot be accepted here. The offer is left as it is.");
  }
  const expected = { wrapped: wrappedEtherOf(record.chainId), token, tokenId, buyer, price, sellerWei: a.sellerWei, feeWei: a.feeWei, feeRecipient: recipient, royaltyWei: a.royaltyWei, royaltyRecipient: a.royaltyRecipient };
  if (!forAll && !await approvedForToken(c, block.number, token, tokenId, OPENSEA_CONDUIT_ADDRESS)) {
    await requireClearOrders(env, record.chainId, token, seller, "ask", input.tokenId, deny);
    const approval = { to: token, data: encodeFunctionData({ abi, functionName: "approve", args: [OPENSEA_CONDUIT_ADDRESS, tokenId] }), value: "0x0", label: `Allow OpenSea's conduit to transfer NFT #${input.tokenId}, including for signed OpenSea orders` };
    await simulateAcceptance(c, block.number, seller, tx, expected, approval);
    return { amounts, approval, transaction: null, reviewExpiresAt: saleReviewExpiry(started, order.endTime) };
  }
  await simulateAcceptance(c, block.number, seller, tx, expected);
  return { amounts, approval: null, transaction: { chainId: record.chainId, ...tx }, reviewExpiresAt: saleReviewExpiry(started, order.endTime) };
}

/**
 * The Hub fee and creator royalty an offer's signed lines pay for one NFT
 * (`order` is the per-NFT view, offerPerNft). The creator
 * line, when there is one, is the last, and must be exactly the one stored
 * beside the order; every other line after the NFT is Hub fee. Null when they
 * disagree. Offers from before royalties have no creator line.
 */
function signedLines(raw: unknown, order: OrderComponentsJson): { feeWei: bigint; feeRecipients: string[]; royalty: SignedRoyalty | null } | null {
  const lines = order.consideration.slice(1);
  const royalty = signedRoyaltyOf(raw).royalty;
  if (royalty) {
    const last = lines.at(-1);
    if (!last || lower(last.recipient) !== royalty.recipient || BigInt(last.startAmount) !== royalty.amountWei) return null;
    lines.pop();
  }
  return { feeWei: lines.reduce((t, l) => t + BigInt(l.startAmount), 0n), feeRecipients: lines.filter(l => BigInt(l.startAmount) > 0n).map(l => lower(l.recipient)), royalty };
}

/**
 * At acceptance, the collection's royalty for the NFT being sold must be the
 * line the buyer signed: same amount, same recipient (royalties.ts
 * recheckSignedRoyalty). A collection offer was signed with a representative
 * NFT's royalty, so another NFT may differ; then the acceptance is refused
 * with the reason, never paid short. This holds whatever ROYALTIES_ENABLED
 * says now: the switch governs offers built from now on, not what a signed
 * offer owes. Offers built without reading royalties are not checked.
 */
async function recheckRoyalty(env: Env, record: CollectionRecord, raw: unknown, tokenId: bigint, price: bigint, blockNumber: bigint) {
  await recheckSignedRoyalty(env, record, raw, tokenId, price, blockNumber, deny, (now, signed) => {
    const reported = now ? `${fmt(now.amountWei)} WETH to ${now.recipient}` : "no royalty";
    const pays = signed ? `${fmt(signed.amountWei)} WETH to ${signed.recipient}` : "no royalty";
    return `For #${tokenId}, the collection reports a creator royalty of ${reported}, and this offer was signed paying ${pays}. The Hub only settles the royalty the collection reports, so this offer cannot be accepted for this NFT.`;
  });
}

/**
 * A trait offer's acceptance: the NFT must be in the set the buyer signed
 * for, and that set must still be exactly the NFTs with the trait now (a
 * reveal or metadata change takes the offer off the book). Returns the root
 * and the NFT's proof for the exchange.
 */
async function checkTokenSet(env: Env, record: CollectionRecord, route: Route, id: string, scope: TraitScope, tokenId: string) {
  const book = bookFor(env, ident(record));
  const signedIds = await book.tokenSet(id);
  const root = scope.root;
  // None of these is a terminal state on chain, so the offer is refused here and left as it is.
  if (!signedIds || !root || setRoot(route, record.address, signedIds) !== root) {
    return deny("This trait offer's token set is missing here, so it cannot be accepted through the Hub. The offer is left as it is.");
  }
  if (!signedIds.includes(tokenId)) deny(`This offer is only for NFTs with ${traitName(scope)}, and #${tokenId} is not one of them.`);
  const current = await book.traitSet(scope.traitType, scope.traitValue);
  if (!current.complete) deny(`Trait offers can be accepted once every NFT's traits have been read again${current.total ? `: ${current.total - current.unread} of ${current.total} so far` : ""}. Try again shortly.`);
  if (!current.tokenIds.length || setRoot(route, record.address, current.tokenIds) !== root) {
    deny(`The NFTs with ${traitName(scope)} have changed since this offer was made, so it no longer names them exactly and cannot be accepted here.`);
  }
  return { root, proof: setProof(route, record.address, signedIds, tokenId) };
}

/** The acceptance, from the seller's account: the NFT reaches the buyer and the WETH lands exactly as reviewed. */
async function simulateAcceptance(
  c: ReturnType<typeof client>, blockNumber: bigint, seller: Address, tx: { to: Hex; data: Hex },
  e: { wrapped: Address; token: Address; tokenId: bigint; buyer: Address; price: bigint; sellerWei: bigint; feeWei: bigint; feeRecipient: string | null; royaltyWei: bigint; royaltyRecipient: string },
  approval?: { to: Address | Hex; data: Hex },
) {
  // With an approval still to send, it runs first in the same simulated block and the sale is checked behind it.
  const calls = [...(approval ? [{ from: seller, to: approval.to, data: approval.data }] : []), { from: seller, to: tx.to, data: tx.data }];
  const [result] = await c.request({
    method: "eth_simulateV1",
    params: [{ blockStateCalls: [{ calls }], validation: false }, toHex(blockNumber)],
  } as never) as { calls: { status: string; logs: { address: string; topics: Hex[]; data: Hex }[] }[] }[];
  const results = result?.calls ?? [];
  if (results.length !== calls.length) deny("The simulation did not answer for every step of this sale. Nothing was changed. Try again.");
  if (approval && results[0]!.status !== "0x1") deny("Approving the exchange for this collection would fail now, so this sale cannot go through.");
  const call = results[results.length - 1];
  if (call?.status !== "0x1") deny(approval
    ? "Even with the exchange approved, accepting this offer with this NFT would fail now, so no approval is asked for. The offer may have been accepted or cancelled, the buyer's WETH may have moved, or this NFT cannot be transferred this way."
    : "Accepting this offer would fail now. It may have been accepted or cancelled, or the buyer's WETH has moved.");
  const topic = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
  const delivered = call!.logs.some((l) => lower(l.address) === lower(e.token) && l.topics[0] === TRANSFER && l.topics.length === 4
    && l.topics[1] === topic(seller) && l.topics[2] === topic(e.buyer) && BigInt(l.topics[3]!) === e.tokenId);
  const net = new Map<string, bigint>();
  const add = (who: string, n: bigint) => net.set(lower(who), (net.get(lower(who)) ?? 0n) + n);
  for (const l of call!.logs) if (lower(l.address) === e.wrapped && l.topics[0] === TRANSFER && l.topics.length === 3) {
    const amount = BigInt(l.data);
    add(`0x${l.topics[1]!.slice(26)}`, -amount);
    add(`0x${l.topics[2]!.slice(26)}`, amount);
  }
  const expected = new Map<string, bigint>();
  const want = (who: string, n: bigint) => { if (n !== 0n) expected.set(lower(who), (expected.get(lower(who)) ?? 0n) + n); };
  want(seller, e.sellerWei);
  if (e.feeRecipient) want(e.feeRecipient, e.feeWei);
  want(e.royaltyRecipient, e.royaltyWei);
  want(e.buyer, -e.price);
  const who = new Set([...net.keys(), ...expected.keys()].filter((k) => (net.get(k) ?? 0n) !== 0n || expected.has(k)));
  const exact = [...who].every((k) => (net.get(k) ?? 0n) === (expected.get(k) ?? 0n));
  if (!delivered || !exact) deny("The simulation did not deliver the NFT and pay exactly the reviewed amounts.");
}
