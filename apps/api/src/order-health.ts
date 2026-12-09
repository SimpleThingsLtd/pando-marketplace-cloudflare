// The health of Hub orders already on the book, checked every sync.
//
// One Multicall3 read (eth_call, through the book's read RPC) covers every
// Hub order. For a listing: who holds the NFT, the maker's approval of
// OpenSea's conduit (for all, or for this NFT), Seaport's getOrderStatus and
// the maker's Seaport counter. For an offer: the maker's WETH balance and its
// allowance for the conduit, the status and the counter.
//
// - Cancelled (Seaport says so, or the counter moved) or filled: removed, as
//   confirm-cancel in cancel.ts does.
// - Cannot fill now (the NFT moved, an approval, the WETH or the allowance is
//   gone): suspended. The row moves to `suspended_orders`, with its reason,
//   so no read of `orders` (depth, items, the floor, the best offer) sees it,
//   and the maker must cancel it before issuing a replacement.
//
// This file holds the one rule for what happens to a Hub order, used by the
// health pass, confirm-cancel, a purchase quote and an offer's acceptance
// (checkOrderHealth, settleHubOrder):
//
// - Removed only in a terminal state: Seaport shows it cancelled (or the
//   counter moved) or fully filled, or it has expired.
// - Anything that merely cannot fill now suspends it with its reason.
// - A read that fails is not evidence. A transport failure or an undecodable
//   answer leaves the order as it was. A subcall that reverts inside a
//   successful aggregate3 answer is an answer at that block: an ownerOf that
//   reverts means the NFT no longer exists (or cannot be read), and the
//   listing is suspended.
// - A verdict is not applied to a row that changed after its read began.
//
// Multicall3 (0xcA11bde05977b3631167028862be2a173976CA11) is already used for
// the book's catalogue and media reads. It is read with eth_call only.

import { previousFeeWallet } from "./listings.ts";
import { orderClient, wrappedEtherOf } from "./chain.ts";
import { usesOrderBooks } from "../public/chains.js";
import { offerQuantity, OPENSEA_CONDUIT_ADDRESS, SEAPORT_ADDRESS, WETH_ADDRESS, type Depth, type HubEvent, type OrderComponentsJson } from "@hub/shared";
import { type Address, createPublicClient, http, parseAbi } from "viem";
import { hubOrderFrom, type HubOrder } from "./cancel.ts";
import { bookFor, type Env, publicMessage, rpcFor } from "./env.ts";

export const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11" as Address;
const CONDUIT = OPENSEA_CONDUIT_ADDRESS.toLowerCase() as Address;
const lower = (value: string) => value.toLowerCase();

export const healthAbi = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function getApproved(uint256) view returns (address)",
  "function isApprovedForAll(address,address) view returns (bool)",
  "function getOrderStatus(bytes32) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)",
  "function getCounter(address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  // Multicall3's own: the block the node answered at, read in the same aggregate3 call.
  "function getBlockNumber() view returns (uint256)",
]);

/**
 * Anything permanent about a Hub order, and any undoing of a terminal
 * sighting, is decided by finalized state: a second read at the block tag
 * `finalized` for orders that are confirming. A tip read can only hide an
 * order. See the record's state machine. (This replaced a 64-block count in
 * the fifth review: a count of blocks is not finality, and a height is not a
 * block's identity.)
 */
export const FINALIZED = "finalized" as const;

/** The suspended rows: an orders row, and why and since when. */
export function initOrderHealth(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS suspended_orders (
      id           TEXT PRIMARY KEY,
      source       TEXT NOT NULL,
      side         TEXT NOT NULL,
      token_id     TEXT,
      price_wei    TEXT NOT NULL,
      fee_wei      TEXT NOT NULL,
      taker_wei    TEXT NOT NULL,
      taker_sort   TEXT NOT NULL,
      currency     TEXT NOT NULL,
      maker        TEXT,
      expires_at   INTEGER,
      source_ts    INTEGER NOT NULL,
      book_ts      INTEGER NOT NULL,
      payload      TEXT,
      reason       TEXT NOT NULL,
      suspended_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS suspended_by_maker ON suspended_orders (maker);
    -- The state machine of each Hub order (docs/order-admission-2026-11-22.md):
    -- live, suspended or gone, with a revision bumped on every transition.
    -- A gone order keeps only this row, until its own expiry passes.
    CREATE TABLE IF NOT EXISTS hub_order_state (
      id             TEXT PRIMARY KEY,
      state          TEXT NOT NULL,
      revision       INTEGER NOT NULL,
      reason         TEXT,
      expires_at     INTEGER,
      changed_at     INTEGER NOT NULL,
      baseline_block INTEGER,
      pending_reason TEXT,
      pending_block  INTEGER
    );
    CREATE INDEX IF NOT EXISTS hub_order_state_expiry ON hub_order_state (expires_at);
  `);
  if (!sql.exec<{ name: string }>("PRAGMA table_info(hub_order_state)").toArray().some(c => c.name === "filled_bid_maker")) {
    sql.exec("ALTER TABLE hub_order_state ADD COLUMN filled_bid_maker TEXT");
  }
  if (!sql.exec<{ name: string }>("PRAGMA table_info(hub_order_state)").toArray().some(c => c.name === "fill_terms")) {
    sql.exec("ALTER TABLE hub_order_state ADD COLUMN fill_terms TEXT");
  }
  if (!sql.exec<{ name: string }>("PRAGMA table_info(hub_order_state)").toArray().some(c => c.name === "needs_cancel")) {
    sql.exec("ALTER TABLE hub_order_state ADD COLUMN needs_cancel INTEGER NOT NULL DEFAULT 0");
    sql.exec("UPDATE hub_order_state SET needs_cancel = 1 WHERE state = 'suspended'");
  }
  sql.exec("CREATE INDEX IF NOT EXISTS filled_bids_by_maker ON hub_order_state(filled_bid_maker) WHERE filled_bid_maker IS NOT NULL");
  // Orders on the book before the state table existed start at revision 1, with no baseline.
  const now = Date.now();
  sql.exec("INSERT OR IGNORE INTO hub_order_state (id, state, revision, expires_at, changed_at) SELECT id, 'live', 1, expires_at, ? FROM orders WHERE source = 'native'", now);
  sql.exec("INSERT OR IGNORE INTO hub_order_state (id, state, revision, reason, expires_at, changed_at, needs_cancel) SELECT id, 'suspended', 1, reason, expires_at, ?, 1 FROM suspended_orders", now);
}

export type HubOrderState = {
  needsCancel: boolean;
  state: "live" | "suspended" | "gone"; revision: number; reason: string | null; expiresAt: number | null;
  /** The block its admission was simulated at, moved forward by each read that changed its state. */
  baselineBlock: number | null;
  /** The first sighting of terminal evidence, while it is being confirmed. */
  pendingReason: "cancelled" | "filled" | null; pendingBlock: number | null;
};

/** A Hub order's state, or null when the book holds none (absent). */
export function hubOrderState(sql: SqlStorage, id: string): HubOrderState | null {
  const r = sql.exec<{ state: HubOrderState["state"]; revision: number; reason: string | null; expires_at: number | null; baseline_block: number | null; pending_reason: HubOrderState["pendingReason"]; pending_block: number | null; needs_cancel: number }>(
    "SELECT state, revision, reason, expires_at, baseline_block, pending_reason, pending_block, needs_cancel FROM hub_order_state WHERE id = ?", id,
  ).toArray()[0];
  return r ? { needsCancel: Boolean(r.needs_cancel), state: r.state, revision: r.revision, reason: r.reason, expiresAt: r.expires_at, baselineBlock: r.baseline_block, pendingReason: r.pending_reason, pendingBlock: r.pending_block } : null;
}

/** One transition: the state, a bumped revision, and (when the read knew its block) a baseline moved forward. */
function setState(sql: SqlStorage, id: string, state: HubOrderState["state"], reason: string | null, now = Date.now(), fields: { block?: number; pendingReason?: string | null; pendingBlock?: number | null } = {}) {
  sql.exec(
    `UPDATE hub_order_state SET state = ?, revision = revision + 1, reason = ?, changed_at = ?,
       baseline_block = CASE WHEN ? IS NULL THEN baseline_block ELSE MAX(COALESCE(baseline_block, 0), ?) END,
       pending_reason = ?, pending_block = ? WHERE id = ?`,
    state, reason, now, fields.block ?? null, fields.block ?? null, fields.pendingReason ?? null, fields.pendingBlock ?? null, id,
  );
}

/**
 * absent → live: the only way a Hub order is written. Inside the book's
 * write transaction: written only if the book holds no state for it and the
 * order has not expired. A live or suspended order is "held" (not written
 * over, never revived); a gone or expired one is refused for good, with its
 * reason. `baselineBlock` is the block admission simulated it at.
 */
export function publishHubOrder(sql: SqlStorage, id: string, expiresAt: number | null, baselineBlock: number | null = null, nowSeconds = Math.floor(Date.now() / 1000)): "new" | "held" | { gone: string } {
  const current = hubOrderState(sql, id);
  if (current?.state === "gone") return { gone: current.reason ?? "gone" };
  if (current) return "held";
  if (expiresAt !== null && expiresAt <= nowSeconds) return { gone: "expired" };
  sql.exec("INSERT INTO hub_order_state (id, state, revision, expires_at, changed_at, baseline_block) VALUES (?, 'live', 1, ?, ?, ?)", id, expiresAt, Date.now(), baselineBlock);
  return "new";
}

/**
 * → absent once an order's own expiry has passed: its data rows, its token
 * set and its state (gone records included), together. Synchronous SQL with
 * no await between, so no other request interleaves; callers run it inside
 * a transaction where they can (the alarm does).
 */
export function expireHubOrders(sql: SqlStorage, nowSeconds: number) {
  sql.exec("DELETE FROM offer_token_sets WHERE id IN (SELECT id FROM hub_order_state WHERE expires_at IS NOT NULL AND expires_at <= ?)", nowSeconds);
  sql.exec("DELETE FROM orders WHERE source = 'native' AND expires_at IS NOT NULL AND expires_at <= ?", nowSeconds);
  sql.exec("DELETE FROM suspended_orders WHERE expires_at IS NOT NULL AND expires_at <= ?", nowSeconds);
  sql.exec("DELETE FROM hub_order_state WHERE expires_at IS NOT NULL AND expires_at <= ?", nowSeconds);
}

/** A live or suspended state with no data row (after the constructor's Payment Processor purge) is absent, not held. */
export function reconcileHubOrders(sql: SqlStorage) {
  sql.exec("DELETE FROM hub_order_state WHERE state != 'gone' AND id NOT IN (SELECT id FROM orders) AND id NOT IN (SELECT id FROM suspended_orders)");
}

/** One Hub order as the book holds it, read in one go: its state and, while live or suspended, its data row. */
export function hubOrderSnapshot(sql: SqlStorage, id: string) {
  const state = hubOrderState(sql, id);
  const row = state?.state === "live"
    ? sql.exec<Row>("SELECT id, side, token_id, price_wei, currency, expires_at, payload FROM orders WHERE id = ?", id).toArray()[0]
    : state?.state === "suspended" ? sql.exec<Row>("SELECT id, side, token_id, price_wei, currency, expires_at, payload FROM suspended_orders WHERE id = ?", id).toArray()[0] : undefined;
  return { state, row: row ? toRow(row) : null };
}

/** Whether the book has any state for this Hub order: live, suspended or gone. */
export function hubOrderHeld(sql: SqlStorage, id: string) {
  return hubOrderState(sql, id) !== null;
}

/**
 * What one read says about one order. `block` is the block that answered
 * the read (Multicall3's getBlockNumber in the same call); `revision` the
 * order's revision when it was read. A "remove" for cancelled or filled is
 * terminal evidence: from a tip read it only makes the order confirming;
 * from a finalized read (`finalized`) it makes it gone. For expired it is
 * final.
 */
export type HealthVerdict =
  /** `remaining`, for an offer for several NFTs: how many it can buy now (unfilled on Seaport, and covered by the buyer's WETH and allowance). */
  | { id: string; state: "ok"; revision?: number; block?: number; finalized?: boolean; remaining?: number }
  /** A read failed: no change either way. */
  | { id: string; state: "unknown"; revision?: number; block?: number; finalized?: boolean }
  | { id: string; state: "suspend"; reason: string; revision?: number; block?: number; finalized?: boolean }
  | { id: string; state: "remove"; reason: "cancelled" | "filled" | "expired"; revision?: number; block?: number; finalized?: boolean };

/** What a multicall needs. A viem client, or a test's stand-in. */
export type HealthChain = {
  multicall: (args: { contracts: readonly { address: Address; abi: typeof healthAbi; functionName: string; args: readonly unknown[] }[]; allowFailure: true; multicallAddress: Address; batchSize?: number; blockTag?: typeof FINALIZED }) => Promise<{ status: "success" | "failure"; result?: unknown; error?: unknown }[]>;
};

export const CANCEL_BEFORE_RELISTING =
  "This signed order stays hidden here. Cancel it on Seaport before placing a replacement. Anyone who already has its signature may still fill it on chain.";
export const LISTING_MOVED =
  "The NFT has left the wallet that listed it. The site keeps the listing hidden. Anyone holding its signature can fill it on Seaport if the NFT comes back before expiry. Cancel it before relisting.";
export const LISTING_UNAPPROVED =
  "The approval for OpenSea's conduit to move this NFT was withdrawn. The site keeps the listing hidden. Cancel it on Seaport before approving the NFT again.";
export const OFFER_NO_WETH =
  "The wallet no longer has the WETH for this offer. The site keeps the offer hidden. Anyone holding its signature can fill it on Seaport if funds return before expiry. Cancel it before funding a new offer.";
export const LISTING_GONE =
  "This NFT no longer exists or cannot be read on chain (its ownerOf reverts), so this listing cannot fill. It is still signed. Cancel it to be sure it can never fill.";
/** The first sighting of terminal evidence: hidden at once, removed for good only once confirmed. */
export const confirmingReason = (reason: "cancelled" | "filled", side: "ask" | "bid") =>
  `This ${side === "ask" ? "listing" : "offer"} appears ${reason} on chain and is being confirmed. It is hidden while the site waits for finalized chain state, usually 13 to 20 minutes.`;
export const OFFER_NO_ALLOWANCE =
  "The WETH allowance for OpenSea's conduit is below this offer. The site keeps the offer hidden. Cancel it on Seaport before raising the allowance.";

/** Orders per multicall. Each chunk is its own request, and a chunk that fails leaves only its own orders unknown. */
export const ORDERS_PER_CHUNK = 50;

/**
 * Multicall reads over every order, chunked, and a verdict for each. A read
 * that fails, whether a whole chunk or one subcall, makes that order
 * "unknown": it keeps its previous state in both directions. `onError`
 * hears each failure (already passed through publicMessage).
 */
export async function checkOrderHealth(c: HealthChain, collection: string, orders: HubOrder[], onError: (message: string) => void = () => {}, nowSeconds = Math.floor(Date.now() / 1000), blockTag?: typeof FINALIZED, chainId = 1): Promise<HealthVerdict[]> {
  const verdicts: HealthVerdict[] = [];
  for (let i = 0; i < orders.length; i += ORDERS_PER_CHUNK) verdicts.push(...await checkChunk(c, collection, orders.slice(i, i + ORDERS_PER_CHUNK), onError, nowSeconds, blockTag, chainId));
  return verdicts;
}

/** A failed read that is an answer: the call reverted (viem's ContractFunctionRevertedError or RawContractError in its causes). */
export function isRevert(error: unknown) {
  for (let e = error as { name?: string; cause?: unknown } | undefined, i = 0; e && i < 10; e = e.cause as typeof e, i += 1) {
    if (e.name === "ContractFunctionRevertedError" || e.name === "RawContractError") return true;
    if (e.name === "HttpRequestError" || e.name === "TimeoutError" || e.name === "ContractFunctionZeroDataError" || e.name === "AbiDecodingZeroDataError") return false;
  }
  return false;
}

async function checkChunk(c: HealthChain, collection: string, orders: HubOrder[], onError: (message: string) => void, nowSeconds: number, blockTag?: typeof FINALIZED, chainId = 1): Promise<HealthVerdict[]> {
  const at_ = blockTag ? " at the finalized block" : "";
  const token = lower(collection) as Address;
  const WETH = wrappedEtherOf(chainId);
  // The first subcall is the node's block number, so every verdict knows the block that answered it.
  const contracts: { address: Address; abi: typeof healthAbi; functionName: string; args: readonly unknown[] }[] = [
    { address: MULTICALL3, abi: healthAbi, functionName: "getBlockNumber", args: [] },
  ];
  const at: number[] = [];
  for (const o of orders) {
    at.push(contracts.length);
    contracts.push(
      { address: SEAPORT_ADDRESS.toLowerCase() as Address, abi: healthAbi, functionName: "getOrderStatus", args: [o.orderHash] },
      { address: SEAPORT_ADDRESS.toLowerCase() as Address, abi: healthAbi, functionName: "getCounter", args: [o.maker] },
    );
    if (o.side === "ask") {
      const id = BigInt(o.tokenId ?? "0");
      contracts.push(
        { address: token, abi: healthAbi, functionName: "ownerOf", args: [id] },
        { address: token, abi: healthAbi, functionName: "isApprovedForAll", args: [o.maker, CONDUIT] },
        { address: token, abi: healthAbi, functionName: "getApproved", args: [id] },
      );
    } else {
      contracts.push(
        { address: WETH, abi: healthAbi, functionName: "balanceOf", args: [o.maker] },
        { address: WETH, abi: healthAbi, functionName: "allowance", args: [o.maker, CONDUIT] },
      );
    }
  }
  const unknown = () => orders.map((o): HealthVerdict => ({ id: o.id, state: "unknown", ...(o.revision === undefined ? {} : { revision: o.revision }) }));
  let results: Awaited<ReturnType<HealthChain["multicall"]>>;
  try {
    results = await c.multicall({ contracts, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 0, ...(blockTag ? { blockTag } : {}) });
  } catch (error) {
    onError(`${orders.length} Hub orders could not be read${at_}: ${publicMessage(error)}`);
    return unknown();
  }
  if (results.length !== contracts.length) {
    onError(`${orders.length} Hub orders could not be read${at_}: the multicall answered ${results.length} of ${contracts.length} reads`);
    return unknown();
  }
  const answered = results[0];
  if (answered?.status !== "success" || typeof answered.result !== "bigint") {
    onError(`${orders.length} Hub orders could not be read${at_}: the block number read failed, so the read counts for nothing`);
    return unknown();
  }
  const block = Number(answered.result);
  let failedReads = 0;
  const verdicts = orders.map((o, n): HealthVerdict => {
    const r = results.slice(at[n]!, at[n]! + (o.side === "ask" ? 5 : 4));
    const ok = (i: number) => r[i]?.status === "success";
    const unread = (): HealthVerdict => { failedReads += 1; return { id: o.id, state: "unknown" }; };
    if (o.expiresAt !== null && o.expiresAt <= nowSeconds) return { id: o.id, state: "remove", reason: "expired" };
    // The exchange's own record first: a dead order leaves for good.
    if (!ok(0) || !ok(1)) return unread();
    const status = r[0]!.result as readonly [boolean, boolean, bigint, bigint];
    const counter = r[1]!.result as bigint;
    const signedCounter = (o.stored.order as { order: { counter: string } }).order.counter;
    if (status[1] || counter.toString() !== signedCounter) return { id: o.id, state: "remove", reason: "cancelled" };
    if (status[3] > 0n && status[2] >= status[3]) return { id: o.id, state: "remove", reason: "filled" };
    if (o.side === "ask") {
      // ownerOf reverting inside a successful answer is an answer: the NFT is gone or unreadable.
      if (!ok(2)) return isRevert(r[2]?.error) ? { id: o.id, state: "suspend", reason: LISTING_GONE } : unread();
      if (!ok(3)) return unread();
      if (lower(String(r[2]!.result)) !== o.maker) return { id: o.id, state: "suspend", reason: LISTING_MOVED };
      if (r[3]!.result === true) return { id: o.id, state: "ok" };
      if (!ok(4)) return unread();
      return lower(String(r[4]!.result)) === CONDUIT ? { id: o.id, state: "ok" } : { id: o.id, state: "suspend", reason: LISTING_UNAPPROVED };
    }
    if (!ok(2) || !ok(3)) return unread();
    // priceWei is one NFT's price: an offer for several can fill while the buyer covers one.
    const price = BigInt(o.priceWei);
    if ((r[2]!.result as bigint) < price) return { id: o.id, state: "suspend", reason: OFFER_NO_WETH };
    if ((r[3]!.result as bigint) < price) return { id: o.id, state: "suspend", reason: OFFER_NO_ALLOWANCE };
    const quantity = signedQuantity(o);
    if (quantity <= 1n || price <= 0n) return { id: o.id, state: "ok" };
    // Unfilled on Seaport (totalFilled of totalSize), and no more than the WETH and allowance pay for.
    const unfilled = status[3] > 0n ? (quantity * (status[3] - status[2])) / status[3] : quantity;
    const covered = [r[2]!.result as bigint, r[3]!.result as bigint].reduce((a, b) => (b < a ? b : a)) / price;
    return { id: o.id, state: "ok", remaining: Number(unfilled < covered ? unfilled : covered) };
  });
  if (failedReads) onError(`${failedReads} Hub orders had a read that failed; they keep their state`);
  // Each verdict carries the block that answered it and the revision its order was read at (when known).
  return verdicts.map((v, n) => ({ ...v, block, ...(blockTag ? { finalized: true } : {}), ...(orders[n]!.revision === undefined ? {} : { revision: orders[n]!.revision }) }));
}

const COLUMNS = "id, source, side, token_id, price_wei, fee_wei, taker_wei, taker_sort, currency, maker, expires_at, source_ts, book_ts, payload";

const validBlock = (block: unknown): block is number => typeof block === "number" && Number.isSafeInteger(block) && block >= 0;

/**
 * Applies verdicts to the book's tables, by the state machine in the record.
 * A tip read can only hide an order: terminal evidence makes it confirming,
 * a non-terminal problem suspends it until cancellation or expiry. A
 * confirming order is decided only by a finalized read:
 * terminal evidence makes it gone, healthy evidence restores a previously live order, a
 * non-terminal problem leaves it plainly suspended. Every state-changing
 * write needs a valid block at or after the baseline and the order's current
 * revision; expiry alone needs neither. Returns what changed, which verdicts
 * were ignored, and which confirming orders are still awaiting finality.
 */
export function applyHealthVerdicts(sql: SqlStorage, verdicts: HealthVerdict[], now = Date.now()) {
  const changed = {
    clearedPending: [] as string[], suspended: [] as string[], restored: [] as string[], confirming: [] as string[], ignored: [] as string[], awaiting: [] as string[],
    removed: [] as { id: string; reason: "cancelled" | "filled" | "expired" }[],
  };
  for (const v of verdicts) {
    if (v.state === "unknown") continue;
    const current = hubOrderState(sql, v.id);
    if (!current || current.state === "gone") continue;
    // Expiry is known from the signed order itself: no block, revision or finality needed.
    if (v.state === "remove" && v.reason === "expired") {
      sql.exec("DELETE FROM orders WHERE id = ?", v.id);
      sql.exec("DELETE FROM suspended_orders WHERE id = ?", v.id);
      sql.exec("DELETE FROM offer_token_sets WHERE id = ?", v.id);
      sql.exec("DELETE FROM hub_order_state WHERE id = ?", v.id);
      changed.removed.push({ id: v.id, reason: "expired" });
      continue;
    }
    // No valid block, a block before the baseline, or an older revision: the verdict says nothing.
    if (!validBlock(v.block)) { changed.ignored.push(v.id); continue; }
    if (current.baselineBlock !== null && v.block < current.baselineBlock) { changed.ignored.push(v.id); continue; }
    if (v.revision !== undefined && v.revision !== current.revision) { changed.ignored.push(v.id); continue; }
    const side = sql.exec<{ side: "ask" | "bid" }>("SELECT side FROM orders WHERE id = ? UNION ALL SELECT side FROM suspended_orders WHERE id = ?", v.id, v.id).toArray()[0]?.side ?? "ask";
    const confirming = current.pendingReason !== null;
    if (confirming) {
      // Only finalized state decides a confirming order, in either direction.
      if (!v.finalized) { changed.awaiting.push(v.id); continue; }
      if (v.state === "remove") {
        if (side === "bid" && v.reason === "filled") {
          sql.exec("UPDATE hub_order_state SET (filled_bid_maker, fill_terms) = (SELECT maker, json_object('priceWei',price_wei,'scope',json_extract(payload,'$.scope'),'tokenId',token_id) FROM suspended_orders WHERE id = ?) WHERE id = ?", v.id, v.id);
        }
        sql.exec("DELETE FROM orders WHERE id = ?", v.id);
        sql.exec("DELETE FROM suspended_orders WHERE id = ?", v.id);
        sql.exec("DELETE FROM offer_token_sets WHERE id = ?", v.id);
        setState(sql, v.id, "gone", v.reason, now, { block: v.block });
        changed.removed.push({ id: v.id, reason: v.reason });
        continue;
      }
      // Undoing the terminal sighting needs finalized evidence from at or after it.
      if (current.pendingBlock !== null && v.block < current.pendingBlock) { changed.awaiting.push(v.id); continue; }
      changed.clearedPending.push(v.id);
      if (v.state === "ok" && !current.needsCancel) {
        sql.exec(`INSERT OR REPLACE INTO orders (${COLUMNS}) SELECT ${COLUMNS} FROM suspended_orders WHERE id = ?`, v.id);
        sql.exec("DELETE FROM suspended_orders WHERE id = ?", v.id);
        setState(sql, v.id, "live", null, now, { block: v.block });
        changed.restored.push(v.id);
        recordRemaining(sql, v);
      } else {
        const reason = v.state === "ok" ? CANCEL_BEFORE_RELISTING : v.reason;
        sql.exec("UPDATE suspended_orders SET reason = ? WHERE id = ?", reason, v.id);
        sql.exec("UPDATE hub_order_state SET needs_cancel = 1 WHERE id = ?", v.id);
        setState(sql, v.id, "suspended", reason, now, { block: v.block });
      }
      continue;
    }
    if (v.state === "remove") {
      // Terminal evidence at the tip: hide it and confirm against finalized state. Nothing is tombstoned.
      const reason = v.reason as "cancelled" | "filled";
      const text = confirmingReason(reason, side);
      if (current.state === "live") {
        sql.exec(`INSERT OR REPLACE INTO suspended_orders (${COLUMNS}, reason, suspended_at) SELECT ${COLUMNS}, ?, ? FROM orders WHERE id = ?`, text, now, v.id);
        sql.exec("DELETE FROM orders WHERE id = ?", v.id);
        changed.suspended.push(v.id);
      } else {
        sql.exec("UPDATE suspended_orders SET reason = ? WHERE id = ?", text, v.id);
      }
      setState(sql, v.id, "suspended", text, now, { block: v.block, pendingReason: reason, pendingBlock: v.block });
      changed.confirming.push(v.id);
      continue;
    }
    if (v.state === "suspend") {
      if (!current.needsCancel) sql.exec("UPDATE hub_order_state SET needs_cancel = 1 WHERE id = ?", v.id);
      if (current.state === "live") {
        sql.exec(`INSERT OR REPLACE INTO suspended_orders (${COLUMNS}, reason, suspended_at) SELECT ${COLUMNS}, ?, ? FROM orders WHERE id = ?`, v.reason, now, v.id);
        sql.exec("DELETE FROM orders WHERE id = ?", v.id);
        setState(sql, v.id, "suspended", v.reason, now, { block: v.block });
        changed.suspended.push(v.id);
      } else if (current.reason !== v.reason) {
        sql.exec("UPDATE suspended_orders SET reason = ? WHERE id = ?", v.reason, v.id);
        setState(sql, v.id, "suspended", v.reason, now, { block: v.block });
      }
    } else if (current.state === "suspended" && current.reason !== CANCEL_BEFORE_RELISTING) {
      sql.exec("UPDATE suspended_orders SET reason = ? WHERE id = ?", CANCEL_BEFORE_RELISTING, v.id);
      setState(sql, v.id, "suspended", CANCEL_BEFORE_RELISTING, now, { block: v.block });
    }
    if (v.state === "ok") recordRemaining(sql, v);
  }
  return changed;
}

/**
 * An offer for several NFTs shows how many it can still buy, from the
 * verdict that read it. Display only: every acceptance is still simulated,
 * so a count read a moment ago can never fill more than Seaport allows.
 * The block it was read at goes beside it, and a read from an earlier block
 * than the stored count's changes nothing, so reads finishing out of order
 * cannot bring back an older count.
 */
function recordRemaining(sql: SqlStorage, v: Extract<HealthVerdict, { state: "ok" }>) {
  if (v.remaining === undefined || !Number.isSafeInteger(v.remaining) || v.remaining < 1 || !validBlock(v.block)) return;
  sql.exec(
    `UPDATE orders SET payload = json_set(payload, '$.remainingQuantity', ?, '$.remainingBlock', ?)
      WHERE id = ? AND side = 'bid' AND json_valid(payload) AND coalesce(json_extract(payload, '$.remainingBlock'), -1) <= ?`,
    v.remaining, v.block, v.id, v.block,
  );
}

/** How many NFTs a stored Hub offer's signed order buys at most; 1 for anything that is not a Hub offer for several. */
function signedQuantity(o: HubOrder): bigint {
  try { return offerQuantity((o.stored.order as { order: OrderComponentsJson }).order); } catch { return 1n; }
}

type Row = { id: string; side: "ask" | "bid"; token_id: string | null; price_wei: string; currency: string; expires_at: number | null; payload: string | null };
export type SuspendedRow = { id: string; side: "ask" | "bid"; tokenId: string | null; priceWei: string; currency: string; expiresAt: number | null; payload: string | null; reason: string; suspendedAt: number };
const toRow = (r: Row & { reason?: string; suspended_at?: number }) => ({ id: r.id, side: r.side, tokenId: r.token_id, priceWei: r.price_wei, currency: r.currency, expiresAt: r.expires_at, payload: r.payload });

/** Every Hub order to check: the live ones and the suspended ones, unexpired. Expired suspended rows are dropped. */
export function healthCandidates(sql: SqlStorage, nowSeconds: number) {
  // Gone records past their expiry go now. Expired live or suspended orders are returned as expiry verdicts
  // instead, so their removal goes through applyHealth and its notice to subscribers.
  sql.exec("DELETE FROM hub_order_state WHERE state = 'gone' AND expires_at IS NOT NULL AND expires_at <= ?", nowSeconds);
  reconcileHubOrders(sql);
  sql.exec("DELETE FROM offer_token_sets WHERE id NOT IN (SELECT id FROM orders) AND id NOT IN (SELECT id FROM suspended_orders)");
  type Candidate = Row & { revision: number; pending_reason: string | null };
  const live = sql.exec<Candidate>(`SELECT o.id, o.side, o.token_id, o.price_wei, o.currency, o.expires_at, o.payload, s.revision, s.pending_reason FROM orders o JOIN hub_order_state s ON s.id = o.id WHERE o.source = 'native'`).toArray();
  const held = sql.exec<Candidate>(`SELECT o.id, o.side, o.token_id, o.price_wei, o.currency, o.expires_at, o.payload, s.revision, s.pending_reason FROM suspended_orders o JOIN hub_order_state s ON s.id = o.id`).toArray();
  const rows = [...live, ...held];
  const expired = rows.filter((r) => r.expires_at !== null && r.expires_at <= nowSeconds).map((r): HealthVerdict => ({ id: r.id, state: "remove", reason: "expired" }));
  const current = rows.filter((r) => r.expires_at === null || r.expires_at > nowSeconds).map((r) => ({ ...toRow(r), revision: r.revision, confirming: r.pending_reason !== null }));
  return Object.assign(current, { expired });
}

/** One maker's suspended orders, newest first. */
export function suspendedBy(sql: SqlStorage, maker: string, nowSeconds: number, limit = 100): SuspendedRow[] {
  return sql.exec<Row & { reason: string; suspended_at: number }>(
    `SELECT id, side, token_id, price_wei, currency, expires_at, payload, reason, suspended_at FROM suspended_orders
     WHERE maker = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY book_ts DESC LIMIT ?`,
    lower(maker), nowSeconds, Math.min(Math.max(1, Math.trunc(limit)), 200),
  ).toArray().map((r) => ({ ...toRow(r), reason: r.reason, suspendedAt: r.suspended_at }));
}

/** One suspended order by id, expired or not. */
export function suspendedOrder(sql: SqlStorage, id: string): SuspendedRow | null {
  const r = sql.exec<Row & { reason: string; suspended_at: number }>(
    "SELECT id, side, token_id, price_wei, currency, expires_at, payload, reason, suspended_at FROM suspended_orders WHERE id = ?", id,
  ).toArray()[0];
  return r ? { ...toRow(r), reason: r.reason, suspendedAt: r.suspended_at } : null;
}

/** The book's read RPC (eth_call only), for the health multicall. */
export function healthClient(env: Env, chainId = 1): HealthChain {
  return orderClient(env, chainId, "reads") as unknown as HealthChain;
}

/**
 * Holders the catalogue knows for the NFTs an offer covers (`tokenIds`, or
 * any when null), not the offer's maker. They are candidates only: admission
 * confirms each on chain before simulating.
 */
export function admissionHolders(sql: SqlStorage, tokenIds: string[] | null, exclude: string, limit: number): { tokenId: string; owner: string }[] {
  const n = Math.min(Math.max(1, Math.trunc(limit)), 50);
  const zero = "0x0000000000000000000000000000000000000000";
  const rows = tokenIds
    ? sql.exec<{ id: string; owner: string }>(
      `SELECT id, owner FROM catalogue WHERE active = 1 AND owner IS NOT NULL AND lower(owner) NOT IN (?, ?)
       AND id IN (SELECT value FROM json_each(?)) ORDER BY k LIMIT ?`, lower(exclude), zero, JSON.stringify(tokenIds), n).toArray()
    : sql.exec<{ id: string; owner: string }>(
      `SELECT id, owner FROM catalogue WHERE active = 1 AND owner IS NOT NULL AND lower(owner) NOT IN (?, ?) ORDER BY k LIMIT ?`, lower(exclude), zero, n).toArray();
  return rows.map((r) => ({ tokenId: r.id, owner: lower(r.owner) }));
}

/** The book's events for what a health pass changed: removals for what left the book, upserts for what came back. */
export function healthEvents(sql: SqlStorage, changed: ReturnType<typeof applyHealthVerdicts>): HubEvent[] {
  const sourceTs = Date.now();
  const events: HubEvent[] = [
    ...changed.removed.map((r) => ({ type: "order.remove" as const, id: r.id, reason: r.reason, sourceTs })),
    ...changed.suspended.map((id) => ({ type: "order.remove" as const, id, reason: "invalid" as const, sourceTs })),
  ];
  for (const id of changed.restored) {
    const r = sql.exec<{ id: string; side: "ask" | "bid"; token_id: string | null; price_wei: string; currency: string; maker: string | null; expires_at: number | null; source_ts: number; payload: string | null }>(
      "SELECT id, side, token_id, price_wei, currency, maker, expires_at, source_ts, payload FROM orders WHERE id = ?", id,
    ).toArray()[0];
    if (!r) continue;
    let payload: unknown;
    try { payload = r.payload ? JSON.parse(r.payload) : undefined; } catch { payload = undefined; }
    events.push({ type: "order.upsert", order: { id: r.id, source: "native", side: r.side, tokenId: r.token_id, priceWei: r.price_wei, currency: r.currency, maker: r.maker as Address | null, expiresAt: r.expires_at, sourceTs: r.source_ts, payload } });
  }
  return events;
}

/** How long one health pass may read before it stops and leaves the rest to the next. */
export const HEALTH_DEADLINE_MS = 5_000;
const CURSOR = "hub-order-health-cursor";
type PublicHealth = NonNullable<Depth["nativeOrderHealth"]>;
type PassCoverage = NonNullable<PublicHealth["coverage"]>;
type ApplyHealth = (verdicts: HealthVerdict[]) => Promise<{
  suspended: string[]; restored: string[]; removed: unknown[]; ignored?: string[]; awaiting?: string[];
}>;
type LastAdmissions = { ask: string | null; bid: string | null };
function lastAdmissions(sql: SqlStorage): LastAdmissions {
  return sql.exec<LastAdmissions>(`SELECT
    (SELECT v FROM meta WHERE k='native-health-last-ask') AS ask,
    (SELECT v FROM meta WHERE k='native-health-last-bid') AS bid`).one();
}

/** Public availability concerns both rows in the book and suspended orders that a successful read could restore. */
export function nativeOrderHealth(sql: SqlStorage, live: { asks: number; bids: number }, now: number): PublicHealth {
  const saved = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'native-health-coverage'").toArray()[0];
  const pass: { asOf: number | null; coverage: PassCoverage | null; admissions?: LastAdmissions } = saved ? JSON.parse(saved.v) : { asOf: null, coverage: null };
  const latest = lastAdmissions(sql);
  const validUntil = pass.asOf === null ? null : pass.asOf + 180_000;
  function status(side: "asks" | "bids"): PublicHealth["asks"] {
    const key = side === "asks" ? "ask" : "bid";
    // Two indexed existence checks distinguish a known empty side from a held
    // order whose availability is unknown. Depth never scans the suspended book.
    if (!live[side] && !sql.exec<{ held: number }>(`SELECT
      EXISTS(SELECT 1 FROM suspended_orders WHERE side = ?1 AND expires_at IS NULL)
      OR EXISTS(SELECT 1 FROM suspended_orders WHERE side = ?1 AND expires_at > ?2) AS held`,
      key, Math.floor(now / 1000)).one().held) return "empty";
    if (!validUntil || latest[key] !== pass.admissions?.[key]) return "pending";
    if (now >= validUntil) return "stale";
    const result = pass.coverage?.[side];
    if (!result || !result.checked || result.checked < result.total || live[side] > result.checked) return "partial";
    return "checked";
  }
  return { asOf: pass.asOf, coverage: pass.coverage, validUntil, asks: status("asks"), bids: status("bids") };
}

/**
 * One health pass for a book: the Hub orders, live or suspended, read in
 * chunked multicalls from where the last pass stopped, until a deadline
 * (`deadlineMs`). What is left is `deferred` and the next pass starts there,
 * so the pass never holds up the registry report or the next sync. `apply`
 * runs the table moves in the book's transaction and tells sockets
 * (CollectionBook.applyHealth), with the time the read started, so a row
 * changed during the read is not moved on stale data. Returns the sync
 * report's entry, or null when the book holds no Hub order.
 */
export async function hubOrderHealth(
  sql: SqlStorage, env: Env, config: { chainId: number; collection: string },
  apply: ApplyHealth, c?: HealthChain,
  options: { deadlineMs?: number } = {},
): Promise<{ events: number; deferred?: number; confirming?: number } | { error: string; deferred?: number; confirming?: number } | null> {
  if (!usesOrderBooks(config.chainId)) return null;
  const asOf = Date.now();
  const attempt = env.operatorMarket ? crypto.randomUUID() : null;
  const admissions = attempt ? lastAdmissions(sql) : undefined;
  if (attempt) sql.exec("INSERT OR REPLACE INTO meta VALUES ('native-health-attempt', ?)", attempt);
  let coverage: PassCoverage | null = null;
  try {
    return await readHealthPass(sql, env, config, apply, c, options.deadlineMs,
      attempt ? result => { coverage = result; } : undefined);
  } finally {
    // A timed-out or failed read never certifies the previous results. A slower
    // pass finishing after a newer attempt cannot replace the newer report.
    if (attempt) sql.exec(`INSERT OR REPLACE INTO meta SELECT 'native-health-coverage', ?
      WHERE EXISTS (SELECT 1 FROM meta WHERE k = 'native-health-attempt' AND v = ?)`, JSON.stringify({ asOf, coverage, admissions }), attempt);
  }
}

async function readHealthPass(sql: SqlStorage, env: Env, config: { chainId: number; collection: string }, apply: ApplyHealth, c: HealthChain | undefined,
  deadlineMs: number | undefined, onCoverage?: (coverage: PassCoverage) => void) {
  const candidates = healthCandidates(sql, Math.floor(Date.now() / 1000));
  const coverage = onCoverage ? { asks: { total: 0, checked: 0 }, bids: { total: 0, checked: 0 } } : null;
  if (coverage) for (const row of candidates) coverage[row.side === "ask" ? "asks" : "bids"].total++;
  const parsed = candidates.flatMap((row) => { const o = hubOrderFrom(row); return o ? [{ ...o, confirming: row.confirming }] : []; }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // Orders that are confirming are read at the finalized block only; the rest at the tip.
  const all = parsed.filter((o) => !o.confirming);
  const confirmingOrders = parsed.filter((o) => o.confirming);
  if (!all.length && !confirmingOrders.length && !candidates.expired.length) {
    sql.exec("DELETE FROM meta WHERE k = ?", CURSOR);
    if (coverage) onCoverage!(coverage);
    return null;
  }
  c ??= healthClient(env, config.chainId);
  const cursor = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", CURSOR).toArray()[0]?.v ?? "";
  const from = Math.max(0, all.findIndex((o) => o.id > cursor));
  const orders = [...all.slice(from), ...all.slice(0, from)];
  const errors: string[] = [];
  const deadline = Date.now() + (deadlineMs ?? HEALTH_DEADLINE_MS);
  const verdicts: HealthVerdict[] = [...candidates.expired];
  // `passed` counts orders the pass is done with this time: checked, or in a
  // chunk that timed out (those keep their state, and the cursor moves past
  // them so the next pass gives every other order its turn).
  let passed = 0;
  let checked = 0;
  for (let i = 0; i < orders.length; i += ORDERS_PER_CHUNK) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const chunk = orders.slice(i, i + ORDERS_PER_CHUNK);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); });
    const result = await Promise.race([checkChunk(c, config.collection, chunk, (message) => errors.push(message), Math.floor(Date.now() / 1000), undefined, config.chainId), timeout]);
    clearTimeout(timer);
    passed = i + chunk.length;
    if (!result) break;
    verdicts.push(...result);
    checked += chunk.length;
  }
  // The finalized read for orders being confirmed, within the same deadline.
  let finalChecked = 0;
  for (let i = 0; i < confirmingOrders.length; i += ORDERS_PER_CHUNK) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const chunk = confirmingOrders.slice(i, i + ORDERS_PER_CHUNK);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); });
    const result = await Promise.race([checkChunk(c, config.collection, chunk, (message) => errors.push(message), Math.floor(Date.now() / 1000), FINALIZED, config.chainId), timeout]);
    clearTimeout(timer);
    if (!result) { errors.push(`${chunk.length} Hub orders being confirmed were not read at the finalized block before the deadline`); break; }
    verdicts.push(...result);
    finalChecked += chunk.length;
  }
  if (env.SUSPEND_PAST_FEE_LISTINGS === "true") {
    const rows = new Map(candidates.map(row => [row.id, row]));
    for (const [i, v] of verdicts.entries()) {
      if (v.state !== "ok") continue;
      const row = rows.get(v.id);
      if (row?.side !== "ask" || !row.payload) continue;
      try {
        const raw = JSON.parse(row.payload);
        if (previousFeeWallet(env, raw, raw.order)) verdicts[i] = { ...v, state: "suspend", reason: "This listing pays a former fee wallet. Cancel it on Seaport before listing again." };
      } catch {
        verdicts[i] = { ...v, state: "suspend", reason: "The signed payout could not be verified. Cancel this listing on Seaport before listing again." };
      }
    }
  }
  const changed = await apply(verdicts);
  if (coverage) {
    const skipped = new Set([...(changed.ignored ?? []), ...(changed.awaiting ?? [])]);
    const checked = new Set(verdicts.filter(v => v.state !== "unknown" && !skipped.has(v.id)).map(v => v.id));
    for (const row of candidates) if (checked.has(row.id)) coverage[row.side === "ask" ? "asks" : "bids"].checked++;
    onCoverage!(coverage);
  }
  const deferred = orders.length - checked + (confirmingOrders.length - finalChecked);
  const stillConfirming = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hub_order_state WHERE state = 'suspended' AND pending_reason IS NOT NULL").one().n;
  if (passed > 0 && passed < orders.length) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", CURSOR, orders[passed - 1]!.id);
  else sql.exec("DELETE FROM meta WHERE k = ?", CURSOR);
  const events = changed.suspended.length + changed.restored.length + changed.removed.length;
  if (deferred > 0) console.warn(`order health: ${deferred} of ${orders.length} Hub orders not checked this pass`);
  // `confirming` counts orders hidden while their terminal evidence awaits finality, so an operator can see them.
  const extra = { ...(deferred > 0 ? { deferred } : {}), ...(stillConfirming > 0 ? { confirming: stillConfirming } : {}) };
  if (errors.length) {
    const error = errors.join("; ").slice(0, 300);
    console.warn("order health:", error);
    return { error, ...extra };
  }
  return { events, ...extra };
}

// ------------------------------------------------------------ the one rule, for one order

/** Lets a readContract-only chain (a test's stand-in, or a client without multicall) answer as a multicall. */
export function asHealthChain(c: { multicall?: unknown; readContract: (args: never) => Promise<unknown>; getBlockNumber?: () => Promise<bigint> }): HealthChain {
  if (typeof c.multicall === "function") return c as unknown as HealthChain;
  return {
    multicall: async ({ contracts }) => Promise.all(contracts.map(async (x) => {
      try {
        // A stand-in without multicall answers the block with its own getBlockNumber.
        if (x.functionName === "getBlockNumber" && c.getBlockNumber) return { status: "success" as const, result: await c.getBlockNumber() };
        return { status: "success" as const, result: await c.readContract({ address: x.address, abi: x.abi, functionName: x.functionName, args: x.args } as never) };
      } catch (error) { return { status: "failure" as const, error }; }
    })),
  };
}

/**
 * The one rule, for one order, now: read it as the health pass does and
 * apply the verdict to the book (removal only in a terminal state,
 * suspension otherwise, the stale-read guard, nothing on a failed read).
 * Used by confirm-cancel, a purchase quote and an offer's acceptance.
 */
export async function settleHubOrder(env: Env, record: { chainId: number; address: string }, o: HubOrder, c: HealthChain = healthClient(env, record.chainId)): Promise<HealthVerdict> {
  const book = bookFor(env, { chainId: record.chainId, collection: lower(record.address) });
  // The revision before the read: the verdict applies only if nothing changed the order meanwhile.
  // A confirming order is read at the finalized block: only finalized state can decide it.
  const state = await book.hubOrderState(o.id);
  const revision = state?.revision;
  const [verdict] = await checkOrderHealth(c, record.address, [{ ...o, revision }], () => {}, Math.floor(Date.now() / 1000), state?.pendingReason ? FINALIZED : undefined, record.chainId);
  const changed = await book.applyHealth([verdict!]);
  // Report what the book applied: a verdict it ignored (an older block or revision) says nothing.
  if (changed.ignored.includes(o.id) || changed.awaiting.includes(o.id)) return { id: o.id, state: "unknown" };
  if (verdict?.state === "ok" || verdict?.state === "unknown") {
    const held = await book.hubOrderState(o.id);
    if (!held || held.state === "gone") return { id: o.id, state: "unknown" };
    if (held.state === "suspended") return { id: o.id, state: "suspend", reason: held.reason ?? CANCEL_BEFORE_RELISTING };
  }
  return verdict!;
}

/** settleHubOrder for an order by id, live or suspended; null if the book holds no such Hub order. */
export async function settleHubOrderById(env: Env, record: { chainId: number; address: string }, id: string, c?: HealthChain) {
  const book = bookFor(env, { chainId: record.chainId, collection: lower(record.address) });
  // State and data in one read, so a move between the two tables cannot make it look absent.
  const { row } = await book.hubOrderSnapshot(id);
  const o = row ? hubOrderFrom(row) : null;
  return o ? settleHubOrder(env, record, o, c) : null;
}

/**
 * What to tell a buyer or seller when the rule says an order cannot be used
 * now, or null when it can be used. A missing order (null) fails
 * closed: it is no longer on the book.
 */
export function fateMessage(verdict: HealthVerdict | null, what: "listing" | "offer"): string | null {
  if (!verdict) return `This ${what} is no longer on the book.`;
  if (verdict.state === "ok") return null;
  if (verdict.state === "unknown") return `The chain state for this ${what} could not be read. Review it again.`;
  if (verdict.state === "suspend") return verdict.reason;
  return verdict.reason === "expired" ? `This ${what} has expired. It has been taken off the book.`
    : `This ${what} appears ${verdict.reason} on chain. It is out of the book while that is confirmed.`;
}
