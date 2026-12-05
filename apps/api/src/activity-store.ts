import { type ActivityEvent, type ActivitySink, type ActivityState, type ActivityType, type ActivityVenue, MAX_ATTEMPTS } from "./activity.ts";
import type { BookSummary } from "./collections.ts";

/**
 * The book's own record of what happened: the activity log (activity.ts reads
 * it from the chain) and the floor's history.
 *
 * The floor can only be recorded as it happens. Listings are signed off chain,
 * so yesterday's cheapest listing cannot be read back from anywhere: the
 * history begins the day a book starts keeping it.
 */
export function initHistory(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS activity (
      block     INTEGER NOT NULL,
      idx       INTEGER NOT NULL,
      tx        TEXT NOT NULL,
      ts        INTEGER NOT NULL,
      token_id  TEXT NOT NULL,
      type      TEXT NOT NULL,
      from_addr TEXT NOT NULL,
      to_addr   TEXT NOT NULL,
      venue     TEXT,
      side      TEXT,
      price_wei TEXT,
      currency  TEXT,
      quantity  INTEGER NOT NULL,
      PRIMARY KEY (block, idx)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS activity_by_type ON activity (type, block, idx);
    CREATE INDEX IF NOT EXISTS activity_by_token ON activity (token_id, block, idx);
    CREATE INDEX IF NOT EXISTS activity_by_tx ON activity (tx);
    CREATE TABLE IF NOT EXISTS activity_pending (
      tx       TEXT PRIMARY KEY,
      block    INTEGER NOT NULL,
      ts       INTEGER NOT NULL,
      attempts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS activity_pending_newest ON activity_pending (block DESC);
    CREATE TABLE IF NOT EXISTS activity_seen (tx TEXT PRIMARY KEY, block INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS floor_history (
      ts           INTEGER PRIMARY KEY,
      floor_wei    TEXT,
      floor_source TEXT,
      offer_wei    TEXT,
      offer_source TEXT,
      listed       INTEGER NOT NULL
    );
  `);
}

/** Forget the transactions seen this long ago: the cursor never re-reads that far back. */
const SEEN_FOR_BLOCKS = 5_000;

export function activitySink(sql: SqlStorage, transaction: (work: () => void) => void, saveState: (state: ActivityState) => void): ActivitySink {
  const insert = (event: ActivityEvent) =>
    sql.exec(
      `INSERT OR REPLACE INTO activity (block, idx, tx, ts, token_id, type, from_addr, to_addr, venue, side, price_wei, currency, quantity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event.block, event.logIndex, event.tx, event.ts, event.tokenId, event.type, event.from, event.to,
      event.venue, event.side, event.priceWei, event.currency, event.quantity,
    );
  const seen = (tx: string, block: number) => sql.exec("INSERT OR REPLACE INTO activity_seen (tx, block) VALUES (?, ?)", tx, block);
  return {
    // A transaction that produced no events is remembered too, so the
    // re-read behind the cursor does not fetch its receipt again.
    known: (tx) => sql.exec("SELECT 1 FROM activity_seen WHERE tx = ? UNION ALL SELECT 1 FROM activity_pending WHERE tx = ? LIMIT 1", tx, tx).toArray().length > 0,
    add: (events) => transaction(() => {
      for (const event of events) {
        insert(event);
        seen(event.tx, event.block);
      }
    }),
    defer: (tx, block, ts) => {
      sql.exec("INSERT OR IGNORE INTO activity_pending (tx, block, ts, attempts) VALUES (?, ?, ?, 0)", tx, block, ts);
    },
    pending: (limit) => sql.exec<{ tx: string; block: number; ts: number; attempts: number }>(
      "SELECT tx, block, ts, attempts FROM activity_pending ORDER BY block DESC LIMIT ?", limit,
    ).toArray(),
    resolve: (tx, events) => transaction(() => {
      const waiting = sql.exec<{ block: number }>("SELECT block FROM activity_pending WHERE tx = ?", tx).toArray()[0];
      sql.exec("DELETE FROM activity_pending WHERE tx = ?", tx);
      // The receipt is the whole account of the transaction: replace whatever was held for it.
      sql.exec("DELETE FROM activity WHERE tx = ?", tx);
      for (const event of events) insert(event);
      seen(tx, events[0]?.block ?? waiting?.block ?? 0);
    }),
    retry: (tx) => {
      sql.exec("UPDATE activity_pending SET attempts = attempts + 1 WHERE tx = ?", tx);
      sql.exec("DELETE FROM activity_pending WHERE tx = ? AND attempts >= ?", tx, MAX_ATTEMPTS);
    },
    save: (state) => transaction(() => {
      saveState(state);
      sql.exec("DELETE FROM activity_seen WHERE block < ?", state.next - SEEN_FOR_BLOCKS);
    }),
  };
}

export interface ActivityQuery {
  limit: number;
  types?: ActivityType[];
  tokenId?: string;
  /** Events before this one, newest first. */
  cursor?: { block: number; logIndex: number };
  /** Unix seconds: nothing older. */
  since?: number;
}

export interface ActivityItem {
  object: "activity";
  /** `${blockNumber}:${logIndex}`, the cursor that continues after this event. */
  id: string;
  type: ActivityType;
  tokenId: string;
  from: string;
  to: string;
  venue: ActivityVenue | null;
  side: "buy" | "sell" | null;
  priceWei: string | null;
  currency: string | null;
  quantity: number;
  blockNumber: number;
  logIndex: number;
  transaction: string;
  /** Unix seconds. */
  timestamp: number;
}

export interface ActivityIndex {
  /** The oldest and newest blocks read. Null before the first read. */
  fromBlock: number | null;
  throughBlock: number | null;
  /** True once the read has caught up with the chain. */
  caughtUp: boolean;
  /** Transactions seen but not yet priced from their receipts. */
  pending: number;
  /** Why the last read failed, when it did. */
  issue: string | null;
  /** Blocks not read because the RPC no longer keeps their logs (a chain whose public node prunes them). */
  gap?: { from: number; to: number };
}

export interface ActivityPage {
  object: "list";
  data: ActivityItem[];
  hasMore: boolean;
  nextCursor: string | null;
  index: ActivityIndex;
}

type ActivityRow = {
  block: number; idx: number; tx: string; ts: number; token_id: string; type: ActivityType; from_addr: string; to_addr: string;
  venue: ActivityVenue | null; side: "buy" | "sell" | null; price_wei: string | null; currency: string | null; quantity: number;
};

export function readActivity(sql: SqlStorage, query: ActivityQuery, state: ActivityState | null, issue: string | null): ActivityPage {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (query.types?.length) {
    where.push(`type IN (${query.types.map(() => "?").join(",")})`);
    args.push(...query.types);
  }
  if (query.tokenId !== undefined) {
    where.push("token_id = ?");
    args.push(query.tokenId);
  }
  if (query.cursor) {
    where.push("(block, idx) < (?, ?)");
    args.push(query.cursor.block, query.cursor.logIndex);
  }
  if (query.since !== undefined) {
    where.push("ts >= ?");
    args.push(query.since);
  }
  const rows = sql.exec<ActivityRow>(
    `SELECT * FROM activity${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY block DESC, idx DESC LIMIT ?`,
    ...args, query.limit + 1,
  ).toArray();
  const hasMore = rows.length > query.limit;
  if (hasMore) rows.pop();
  const data = rows.map((row): ActivityItem => ({
    object: "activity", id: `${row.block}:${row.idx}`, type: row.type, tokenId: row.token_id, from: row.from_addr, to: row.to_addr,
    venue: row.venue, side: row.side, priceWei: row.price_wei, currency: row.currency, quantity: row.quantity,
    blockNumber: row.block, logIndex: row.idx, transaction: row.tx, timestamp: row.ts,
  }));
  const pending = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM activity_pending").one().n;
  return {
    object: "list", data, hasMore, nextCursor: hasMore ? data.at(-1)!.id : null,
    index: {
      fromBlock: state?.start ?? null,
      throughBlock: state ? state.next - 1 : null,
      caughtUp: state !== null && state.head - state.next < 50,
      pending,
      issue,
      ...(state?.gap ? { gap: { ...state.gap } } : {}),
    },
  };
}

// ---------------------------------------------------------------- floor history

/** One row when the floor or the best offer changes, and at least one an hour while a book syncs. */
const HEARTBEAT_SECONDS = 3600;
/** How long a venue's last offer stands while that venue cannot be read. */
const CARRY_SECONDS = 1800;

/**
 * Records the floor and best collection offer if either moved since the last
 * record.
 *
 * A venue that could not be read this minute has not withdrawn its offer.
 * `unreadable` names the sell venues whose last read failed or went stale:
 * when the recorded best offer was one of theirs and nothing better has
 * appeared, it is kept, for up to thirty minutes, and no fall is recorded.
 * After that the venue is taken to be gone and whatever is left is recorded.
 */
export function recordFloor(sql: SqlStorage, nowMs: number, summary: Pick<BookSummary, "floor" | "bestBid" | "listed">, unreadable: readonly string[] = []): boolean {
  const ts = Math.floor(nowMs / 1000);
  const offerSource = summary.bestBid ? (summary.bestBid.venueVersion ? `nftx-${summary.bestBid.venueVersion}` : summary.bestBid.source) : null;
  const next = {
    floor_wei: summary.floor?.takerWei ?? null, floor_source: summary.floor?.source ?? null,
    offer_wei: summary.bestBid?.takerWei ?? null, offer_source: offerSource,
  };
  const last = sql.exec<typeof next & { ts: number }>(
    "SELECT ts, floor_wei, floor_source, offer_wei, offer_source FROM floor_history ORDER BY ts DESC LIMIT 1",
  ).toArray()[0];
  if (last && last.ts >= ts) return false;
  const missing = last?.offer_wei != null && last.offer_source !== null && unreadable.includes(last.offer_source)
    && (next.offer_wei === null || BigInt(next.offer_wei) < BigInt(last.offer_wei));
  if (missing) {
    // When this venue's offer began standing in for it. Another venue's turn starts its own clock.
    const [venue, began] = (sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'floorCarry'").toArray()[0]?.v ?? "").split("@");
    const since = venue === last!.offer_source && began ? Number(began) : ts;
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('floorCarry', ?)", `${last!.offer_source}@${since}`);
    if (ts - since <= CARRY_SECONDS) {
      next.offer_wei = last!.offer_wei;
      next.offer_source = last!.offer_source;
    }
  } else {
    sql.exec("DELETE FROM meta WHERE k = 'floorCarry'");
  }
  const moved = !last || last.floor_wei !== next.floor_wei || last.floor_source !== next.floor_source
    || last.offer_wei !== next.offer_wei || last.offer_source !== next.offer_source;
  if (!moved && ts - last.ts < HEARTBEAT_SECONDS) return false;
  sql.exec(
    "INSERT INTO floor_history (ts, floor_wei, floor_source, offer_wei, offer_source, listed) VALUES (?, ?, ?, ?, ?, ?)",
    ts, next.floor_wei, next.floor_source, next.offer_wei, next.offer_source, summary.listed,
  );
  return true;
}

export interface FloorPoint {
  /** Unix seconds. */
  timestamp: number;
  /** What the cheapest NFT cost a buyer, after venue fees. Null when nothing was for sale. */
  floorWei: string | null;
  floorSource: string | null;
  /** The best collection offer or pool sell estimate, net to a seller. Null when there was none. */
  bestOfferWei: string | null;
  bestOfferSource: string | null;
  listed: number;
}

export interface FloorHistory {
  object: "floor_history";
  /** Unix seconds: the first record this book ever made. Null when it has made none. */
  recordingSince: number | null;
  /** The value in force at `since`, when a record older than it exists. */
  before: FloorPoint | null;
  points: FloorPoint[];
}

const MAX_POINTS = 2_000;

export function readFloor(sql: SqlStorage, since: number): FloorHistory {
  type Row = { ts: number; floor_wei: string | null; floor_source: string | null; offer_wei: string | null; offer_source: string | null; listed: number };
  const point = (row: Row): FloorPoint => ({
    timestamp: row.ts, floorWei: row.floor_wei, floorSource: row.floor_source,
    bestOfferWei: row.offer_wei, bestOfferSource: row.offer_source, listed: row.listed,
  });
  const first = sql.exec<{ ts: number | null }>("SELECT MIN(ts) AS ts FROM floor_history").one().ts;
  const before = sql.exec<Row>("SELECT * FROM floor_history WHERE ts < ? ORDER BY ts DESC LIMIT 1", since).toArray()[0];
  // The newest rows, if a range holds more than a chart can use.
  const rows = sql.exec<Row>("SELECT * FROM floor_history WHERE ts >= ? ORDER BY ts DESC LIMIT ?", since, MAX_POINTS).toArray().reverse();
  return { object: "floor_history", recordingSince: first, before: before ? point(before) : null, points: rows.map(point) };
}
