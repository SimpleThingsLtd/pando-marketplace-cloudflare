// Creator royalties on Hub orders.
//
// The owner's decision, 22 November 2026: "Royalties should be adhered to. If
// the collection wants a fee, they should get it. We should have this as an
// option to switch off." The creator line follows the collection's ERC-2981
// `royaltyInfo(tokenId, price)`, which answers a recipient and an amount in
// the sale currency. ROYALTIES_ENABLED="false" turns it off for the whole Hub
// (not per seller); orders already signed keep the split they were signed with.
//
// The read goes through Multicall3's aggregate3 with allowFailure, so the
// chain itself says what each question returned: a contract that reverts,
// hits an invalid opcode (the 2017 punk contract) or runs out of gas is a
// `success: false` entry inside a successful result. The Hub never classifies
// an RPC error by its code or text: any failure of the request itself is a
// retry. The call carries an explicit gas limit (ROYALTY_READ_GAS), under the
// 50,000,000 cap both public nodes enforce, so it is honoured, not clamped.
//
// Two questions, in this order, so the first runs with the full gas:
// supportsInterface(0x2a55205a), the ERC-2981 interface id, then
// royaltyInfo(tokenId, price).
//
// - Transport, checked strictly: HTTP 200 only (redirects are not followed),
//   a JSON-RPC 2.0 response to this id with a hex `result` and no `error`,
//   and a result that decodes to exactly two (success, returnData) entries
//   and re-encodes to the same bytes. Anything else: retry.
// - royaltyInfo succeeds with exactly 64 bytes: that answer (clean address
//   and uint256; a zero amount is no royalty; dirty address bytes are a retry).
// - royaltyInfo fails, or succeeds with anything other than 64 bytes: absence
//   needs a second sign. If supportsInterface succeeded with exactly 32 bytes
//   meaning true, the contract says it has royalties and did not answer:
//   retry, never "none". Otherwise (it failed, returned false, or returned
//   anything else): no royalty.
// - Never a hold for any of that: only a complete, implausible answer holds.
// - A complete answer that is implausible (more than 10% of the price, or an
//   amount with no recipient): the Hub holds the collection, building no
//   orders on it until someone has looked (GET and DELETE
//   /v1/internal/collections/:chainId/:collection/royalty-hold, and /ops).
//
// Orders already signed are checked against the contract for as long as they
// stand, whatever the switch says now (recheckSignedRoyalty).
//
// Nothing here signs or sends. Multicall3 (0xcA11bde05977b3631167028862bE2a173976CA11)
// is the deployment the catalogue already reads through; see
// docs/contract-vetting-2026-11-20.md.

import { readRetryFetch } from "./chain.ts";
import { usesOrderBooks } from "../public/chains.js";
import { type Address, type Hex, decodeFunctionResult, encodeFunctionData, encodeFunctionResult, parseAbi, toHex, zeroAddress } from "viem";
import type { CollectionRecord } from "./collections.ts";
import { bookFor, type Env, registryFor, rpcFor } from "./env.ts";
import { PurchaseUnavailable } from "./purchases.ts";

const abi = parseAbi(["function royaltyInfo(uint256,uint256) view returns(address,uint256)", "function supportsInterface(bytes4) view returns(bool)"]);
/** ERC-2981's interface id. */
const ERC2981 = "0x2a55205a";
/** The supportsInterface answer that means true: exactly one clean word, 1. */
const TRUE_WORD = `0x${"0".repeat(63)}1`;
/**
 * The gas the read may use. Both public nodes honour any limit up to their
 * 50,000,000 cap and silently clamp above it, so this stays under it. The
 * whole read normally takes about 38,000; the punk contract burns 63/64 of
 * what each failing subcall is given, and this leaves the multicall ample to finish.
 */
export const ROYALTY_READ_GAS = 30_000_000n;
const multicallAbi = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** A royalty above this share of the price is held for review. 1000 = 10%. */
export const MAX_ROYALTY_BPS = 1_000n;
const HOLD_NOTE = "royaltyHold";
const TIMEOUT_MS = 12_000;
const MAX_BODY = 65_536;

/** Creator royalties on Hub orders, on unless ROYALTIES_ENABLED is "false". */
export const royaltiesEnabled = (env: Env) => (env.ROYALTIES_ENABLED ?? "true").trim().toLowerCase() !== "false";

export type RoyaltyAnswer =
  | { kind: "none"; why: "reverted" | "empty" | "zero" | "unanswered" }
  | { kind: "royalty"; recipient: Address; amountWei: bigint }
  | { kind: "implausible"; reason: string }
  | { kind: "unavailable"; reason: string };

/**
 * What royaltyInfo's own return data means for an order at this price. Pure.
 * Only "0x" or exactly two ABI words, a clean address and a uint256, are answers.
 */
export function classifyRoyalty(data: unknown, priceWei: bigint): RoyaltyAnswer {
  if (data === "0x") return { kind: "none", why: "empty" };
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{128}$/.test(data)) {
    return { kind: "unavailable", reason: "royaltyInfo's answer was not a complete result" };
  }
  const body = data.slice(2);
  if (!/^0{24}$/.test(body.slice(0, 24))) return { kind: "unavailable", reason: "royaltyInfo's answer did not encode an address" };
  const recipient = `0x${body.slice(24, 64).toLowerCase()}` as Address;
  const amountWei = BigInt(`0x${body.slice(64, 128)}`);
  if (amountWei === 0n) return { kind: "none", why: "zero" };
  if (recipient === zeroAddress) return { kind: "implausible", reason: "its royaltyInfo names an amount with no recipient" };
  if (amountWei * 10_000n > priceWei * MAX_ROYALTY_BPS) {
    return { kind: "implausible", reason: `its royaltyInfo asks for ${amountWei} wei of a ${priceWei} wei sale, more than ${Number(MAX_ROYALTY_BPS) / 100}%` };
  }
  return { kind: "royalty", recipient, amountWei };
}

/**
 * The collection's answer for one token at one price, at a block, read from
 * this RPC through Multicall3. A subcall that failed is the chain's answer
 * (no royalty); a request that failed is "unavailable", whatever it says.
 */
export async function readRoyalty(rpcUrl: string, token: string, tokenId: bigint, priceWei: bigint, blockNumber?: bigint, fetcher: typeof fetch = fetch): Promise<RoyaltyAnswer> {
  const unavailable = (reason: string): RoyaltyAnswer => ({ kind: "unavailable", reason });
  const id = Math.floor(Math.random() * 1e9);
  const supports = encodeFunctionData({ abi, functionName: "supportsInterface", args: [ERC2981] });
  const callData = encodeFunctionData({ abi, functionName: "royaltyInfo", args: [tokenId, priceWei] });
  const data = encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [[
    { target: token as Address, allowFailure: true, callData: supports },
    { target: token as Address, allowFailure: true, callData },
  ]] });
  let text: string;
  try {
    const response = await fetcher(rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "eth_call", params: [{ to: MULTICALL3, data, gas: toHex(ROYALTY_READ_GAS) }, blockNumber === undefined ? "latest" : toHex(blockNumber)] }),
    });
    if (response.status !== 200) return unavailable(`the RPC answered HTTP ${response.status}`);
    text = await response.text();
  } catch {
    return unavailable("the RPC did not answer");
  }
  if (text.length > MAX_BODY) return unavailable("the RPC's answer was too large");
  let envelope: unknown;
  try { envelope = JSON.parse(text); } catch { return unavailable("the RPC's answer was not JSON"); }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return unavailable("the RPC's answer was not a JSON-RPC response");
  const e = envelope as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown };
  if (e.jsonrpc !== "2.0" || e.id !== id || "error" in e || typeof e.result !== "string") return unavailable("the RPC did not return a result for this call");
  const result = e.result;
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(result)) return unavailable("the RPC's result was not hex bytes");
  let entries: readonly { success: boolean; returnData: Hex }[];
  try {
    entries = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: result as Hex });
    // Exact: the bytes must be precisely the encoding of what was decoded.
    if (encodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", result: entries as never }).toLowerCase() !== result.toLowerCase()) throw new Error("trailing bytes");
  } catch {
    return unavailable("the RPC's result was not a Multicall3 answer");
  }
  if (entries.length !== 2) return unavailable("the RPC's result did not answer both calls");
  const [erc165, info] = entries as [RoyaltySubcall, RoyaltySubcall];
  return decideRoyalty(claimsErc2981(erc165), info, priceWei);
}

/** One question's answer as the chain gave it: whether the call succeeded, and what it returned. */
export type RoyaltySubcall = { success: boolean; returnData: Hex };

/** Whether supportsInterface(0x2a55205a) said true: it succeeded with exactly one clean word, 1. */
export const claimsErc2981 = (erc165: RoyaltySubcall) => erc165.success && erc165.returnData.toLowerCase() === TRUE_WORD;

/**
 * What the two answers mean together, in readRoyalty's order. Pure. The builder
 * (apps/site/src/lookup/checks.ts) shows its royalty line from this same function,
 * so the builder and the marketplace cannot disagree about what a contract reported.
 */
export function decideRoyalty(claims: boolean, info: RoyaltySubcall, priceWei: bigint): RoyaltyAnswer {
  // A complete answer from royaltyInfo is the answer.
  if (info.success && /^0x[0-9a-fA-F]{128}$/.test(info.returnData)) return classifyRoyalty(info.returnData, priceWei);
  // No complete answer. A contract that says it implements ERC-2981 and did not answer: retry.
  if (claims) return { kind: "unavailable", reason: "the collection says it implements ERC-2981 but royaltyInfo did not answer" };
  // Two signs of absence: no complete answer, and no claim to ERC-2981.
  return { kind: "none", why: !info.success ? "reverted" : info.returnData === "0x" ? "empty" : "unanswered" };
}

const rpcUrl = (env: Env, chainId: number) => {
  const endpoint = rpcFor(env, chainId);
  if (!endpoint) throw new Error(`No RPC is configured for chain ${chainId}.`);
  return endpoint.url;
};

export interface RoyaltyHold { reason: string; tokenId: string; priceWei: string; blockNumber: string | null; at: number }

const bookOf = (env: Env, record: CollectionRecord) => bookFor(env, { chainId: record.chainId, collection: record.address.toLowerCase() });

/** The hold on a collection's Hub orders, if an implausible royalty answer put one there. */
export async function royaltyHold(env: Env, record: CollectionRecord): Promise<RoyaltyHold | null> {
  const raw = await bookOf(env, record).note(HOLD_NOTE);
  if (!raw) return null;
  try { const hold = JSON.parse(raw) as RoyaltyHold; return { ...hold, blockNumber: hold.blockNumber ?? null }; } catch { return { reason: "unreadable hold", tokenId: "", priceWei: "", blockNumber: null, at: 0 }; }
}

/** Lifts the hold, once someone has looked at the collection's royalty. */
export async function releaseRoyaltyHold(env: Env, record: CollectionRecord): Promise<RoyaltyHold | null> {
  const before = await royaltyHold(env, record);
  await bookOf(env, record).setNote(HOLD_NOTE, "");
  return before;
}

/**
 * Every registered collection's hold, for the operator's page, and the
 * collections whose hold could not be read (unknown, never "none"). Throws
 * when the registry itself cannot be read.
 */
export async function royaltyHolds(env: Env): Promise<{ holds: { record: CollectionRecord; hold: RoyaltyHold }[]; unread: CollectionRecord[] }> {
  const records: CollectionRecord[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const listed = await registryFor(env).list({ limit: 100, includeHidden: true, cursor });
    records.push(...listed.data.filter((r) => usesOrderBooks(r.chainId)));
    if (!listed.nextCursor) break;
    cursor = listed.nextCursor;
  }
  const read = await Promise.all(records.map(async (record) => {
    try { return { record, hold: await royaltyHold(env, record), ok: true as const }; } catch { return { record, hold: null, ok: false as const }; }
  }));
  return {
    holds: read.flatMap((r) => (r.ok && r.hold ? [{ record: r.record, hold: r.hold }] : [])),
    unread: read.filter((r) => !r.ok).map((r) => r.record),
  };
}

export const heldMessage = (record: CollectionRecord, hold: RoyaltyHold) =>
  `The Hub is building no orders for ${record.name} until its creator royalty has been reviewed: ${hold.reason}.`;

export interface SignedRoyalty { recipient: Address; amountWei: bigint }

/**
 * The creator royalty an order for this token at this price must pay: null
 * when royalties are switched off or the collection reports none. Throws
 * `deny(message)` while the collection is held, and holds it on an
 * implausible answer; throws PurchaseUnavailable (a retry) when the read fails.
 */
export async function creatorRoyalty(
  env: Env, record: CollectionRecord, tokenId: bigint, priceWei: bigint, blockNumber: bigint | undefined, deny: (message: string) => never,
): Promise<SignedRoyalty | null> {
  if (!royaltiesEnabled(env)) return null;
  const held = await royaltyHold(env, record);
  if (held) deny(heldMessage(record, held));
  const answer = await readRoyalty(rpcUrl(env, record.chainId), record.address, tokenId, priceWei, blockNumber, readRetryFetch(record.chainId));
  return royaltyFrom(env, record, tokenId, priceWei, blockNumber, answer, deny);
}

/** Turns an answer into the line an order must carry, holding the collection or asking for a retry where it must. */
export async function royaltyFrom(
  env: Env, record: CollectionRecord, tokenId: bigint, priceWei: bigint, blockNumber: bigint | undefined, answer: RoyaltyAnswer, deny: (message: string) => never,
): Promise<SignedRoyalty | null> {
  switch (answer.kind) {
    case "none": return null;
    case "royalty": return { recipient: answer.recipient, amountWei: answer.amountWei };
    case "unavailable":
      throw new PurchaseUnavailable("The collection's creator royalty could not be read just now, so nothing was built. Try again in a moment.");
    case "implausible": {
      const hold: RoyaltyHold = { reason: answer.reason, tokenId: tokenId.toString(), priceWei: priceWei.toString(), blockNumber: blockNumber?.toString() ?? null, at: Date.now() };
      await bookOf(env, record).setNote(HOLD_NOTE, JSON.stringify(hold));
      // One line an operator can search the Worker's logs for.
      console.log(JSON.stringify({ event: "royalty_hold", chainId: record.chainId, collection: record.address.toLowerCase(), name: record.name, ...hold }));
      return deny(heldMessage(record, hold));
    }
  }
}

/**
 * The creator line an order was signed with, and whether the Hub read the
 * collection's royalty when it was built, from what was stored beside it.
 * `checked` is true when the order must be held to the contract's answer for
 * as long as it stands: it carries a creator line, or it was built after
 * reading royaltyInfo (a zero answer then is a signed "no royalty").
 */
export function signedRoyaltyOf(payload: unknown): { royalty: SignedRoyalty | null; checked: boolean } {
  const p = payload as { royaltyWei?: unknown; royaltyRecipient?: unknown; royaltyRead?: unknown } | null;
  let royalty: SignedRoyalty | null = null;
  if (p && typeof p.royaltyWei === "string" && /^\d{1,78}$/.test(p.royaltyWei) && BigInt(p.royaltyWei) > 0n
    && typeof p.royaltyRecipient === "string" && /^0x[0-9a-fA-F]{40}$/.test(p.royaltyRecipient)) {
    royalty = { recipient: p.royaltyRecipient.toLowerCase() as Address, amountWei: BigInt(p.royaltyWei) };
  }
  return { royalty, checked: royalty !== null || p?.royaltyRead === true };
}

/**
 * Before the Hub hands out a fill or an acceptance for a signed order: the
 * contract's answer for this NFT at this price, at this block, must be the
 * signed creator line, same amount and same recipient. The switch does not
 * enter into it: it governs orders built from now on, not what a signed
 * order owes. Throws `deny(differs(now))` on a difference, PurchaseUnavailable
 * (a retry) when the read fails, and holds the collection on an implausible
 * answer. Orders signed without reading royalties are not checked.
 */
export async function recheckSignedRoyalty(
  env: Env, record: CollectionRecord, payload: unknown, tokenId: bigint, priceWei: bigint, blockNumber: bigint,
  deny: (message: string) => never, differs: (now: SignedRoyalty | null, signed: SignedRoyalty | null) => string,
): Promise<void> {
  const { royalty: signed, checked } = signedRoyaltyOf(payload);
  if (!checked) return;
  const answer = await readRoyalty(rpcUrl(env, record.chainId), record.address, tokenId, priceWei, blockNumber, readRetryFetch(record.chainId));
  const now = await royaltyFrom(env, record, tokenId, priceWei, blockNumber, answer, deny);
  const same = (now?.amountWei ?? 0n) === (signed?.amountWei ?? 0n) && (now === null || now.recipient === signed?.recipient);
  if (!same) deny(differs(now, signed));
}

/** The amounts a Hub order states, as JSON-safe strings, for responses and the book. */
export const royaltyJson = (royalty: SignedRoyalty | null) => ({
  royaltyWei: (royalty?.amountWei ?? 0n).toString(),
  royaltyRecipient: royalty?.recipient ?? null,
});

/**
 * The Hub fee a stored Hub listing was signed with, from what submitListing
 * wrote beside it. Null for listings stored before royalties, whose fee the
 * book still works out from the rate.
 */
export function hubListingAmounts(payload: unknown, price: bigint): { feeWei: bigint; takerWei: bigint } | null {
  const p = payload as { hubFeeWei?: unknown; royaltyWei?: unknown } | null;
  if (!p || typeof p.hubFeeWei !== "string" || !/^\d{1,78}$/.test(p.hubFeeWei)) return null;
  const feeWei = BigInt(p.hubFeeWei);
  const royaltyWei = typeof p.royaltyWei === "string" && /^\d{1,78}$/.test(p.royaltyWei) ? BigInt(p.royaltyWei) : 0n;
  // A listing's taker pays the listed price; the fee and the royalty are inside it.
  return feeWei + royaltyWei < price ? { feeWei, takerWei: price } : null;
}

/**
 * A Hub listing's signed split for its depth entry: the creator's amount and
 * recipient and the seller's proceeds, from what submitListing stored beside
 * the signed order. The Hub fee is the entry's feeWei. Empty for listings
 * stored before royalties.
 */
export function hubListingSplit(payloadText: string): { royaltyWei?: string; royaltyRecipient?: string | null; sellerWei?: string } {
  try {
    const p = JSON.parse(payloadText) as { royaltyWei?: unknown; royaltyRecipient?: unknown; sellerWei?: unknown };
    if (typeof p.sellerWei !== "string" || !/^\d{1,78}$/.test(p.sellerWei)) return {};
    const { royalty } = signedRoyaltyOf(p);
    return { royaltyWei: (royalty?.amountWei ?? 0n).toString(), royaltyRecipient: royalty?.recipient ?? null, sellerWei: p.sellerWei };
  } catch { return {}; }
}
