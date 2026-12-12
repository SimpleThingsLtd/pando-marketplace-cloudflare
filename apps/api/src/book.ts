import { socketFull, visitorSocketTag } from "./socket-limit.ts";
import { isTestnet, usesOrderBooks } from "../public/chains.js";
import { advanceIndex, chainReader, type IndexState } from "./catalogue.ts";
import { applyCatalogue, type Browse, type ItemSort, initCatalogue, readCatalogue, resetCatalogue, variableAskSql } from "./catalogue-store.ts";
import { readWalletHoldings, type WalletBookRead } from "./wallet-store.ts";
import { type ActivityState, activityChain, advanceActivity } from "./activity.ts";
import { type ActivityPage, type ActivityQuery, activitySink, type FloorHistory, initHistory, readActivity, readFloor, recordFloor } from "./activity-store.ts";
import { DurableObject } from "cloudflare:workers";
import {
  type BookMessage,
  type Depth,
  type DepthLevel,
  type HubEvent,
  type SellSource,
  type Side,
  type Source,
  takerAmounts,
} from "@hub/shared";
import type { BookSummary, PricePoint, ReportAnswer, SyncConfig } from "./collections.ts";
import { collectionKey, type Env, feeBps, nftxFeeBps, publicMessage, registryFor, venueEnabled, withAbort } from "./env.ts";
import { depthUntil, earliest } from "./http.ts";
import { inventoryStatus, inventoryValidUntil } from "../public/venue-pages.js";
import { sellReadState } from "../public/render.js";
import { hubListingAmounts, hubListingSplit } from "./royalties.ts";
import { bookListingPayouts } from "./listings.ts";
import { publicEvents } from "./public-events.ts";
import { OPENSEA_DETAILS_EVERY_MS, OPENSEA_ITEM_PAGE_SIZE, OPENSEA_ITEM_PAGES_PER_SYNC, OPENSEA_ITEMS_EVERY_MS, OPENSEA_RETENTION_MS, OpenSeaGone, type PurgeEntry, type PurgeReason } from "./opensea-retention.ts";
import { keepsOpenSeaPrivate, WITHHELD_BOOK_READS, WITHHELD_SOCKET_HEADER, type WithheldBookRead, withheldMarket } from "./opensea-sharing.ts";
import { LEGACY_POOL_QUOTE_IDS, nftxTakerAmounts, type PendingQuoteRead, pendingQuote, type PoolQuote, poolAskEvents, poolAsksKey, poolQuotes, v4PoolQuoteBlocker } from "./pool-quotes.ts";
import { byLikeness, facetCounts, itemMatches, itemQueryMatcher, type ItemFilter, likeness, traitWeights, venueOf } from "../public/filter.js";
import { fetchImage, MediaError, readTokenPointers, type ResolvedTraits, resolveTokenImageOrCopy, resolveTokenTraits } from "./media/resolve.ts";
import { getFirst, logoKey, makeThumb, putImage, tokenImageKey, writeDisplayImage } from "./media/store.ts";
import { rowKeys, writeRowImages } from "./media/rows.ts";
import { type LiquidityResource, type LiquiditySnapshot, readLiquiditySnapshot } from "./sources/liquidity.ts";
import { buildV2Curves, CURVE_MAX, type PoolCurve } from "./sources/pool-curve.ts";
import { extendV4Curve, onChainSizeQuote, readOnChainV4Head, readV4Head, v4HeadCurve, v4CurveNow, v4SizesCarried, type V4Head } from "./sources/pool-impact.ts";
import { v4OnChain } from "./nftx-v4-onchain.ts";
import { collectionCapabilities, hasRowThumbnails, supportsPoolImpact } from "../public/capabilities.js";
import { fetchCollection, fetchCollectionNftsPage, fetchCollectionStats, fetchContractCollection, openseaChain } from "./sources/opensea.ts";
import { normaliseTraits } from "./media/resolve.ts";
import { isSellEstimate, type LoadedSource, loadSellEstimates, loadSources, SELL_SOURCE_VENUES, sellVenues, type SyncReport } from "./sync.ts";
import { makerExposure, MAX_MAKER_ORDERS } from "./order-limits.ts";
import { admissionHolders, applyHealthVerdicts, expireHubOrders, healthEvents, type HealthVerdict, hubOrderHealth, hubOrderHeld, hubOrderSnapshot, hubOrderState, initOrderHealth, nativeOrderHealth, publishHubOrder, reconcileHubOrders, suspendedBy, suspendedOrder } from "./order-health.ts";

export interface BookIdent {
  chainId: number;
  collection: string;
}

export interface ApplyInput extends BookIdent {
  events: HubEvent[];
  /** Unix milliseconds: when the listener sent the batch. */
  sentAt: number;
  /**
   * Treat this batch as the complete current set for one source and side:
   * after applying it, every older order in that scope is dropped. Used when a
   * source is re-read in full, so orders that have gone do not linger.
   */
  replace?: { source: Source; side: Side; collectionOnly?: boolean };
}

export interface ApplyResult {
  seq: number;
  applied: number;
  bookTs: number;
  /** Hub orders not written because the book already holds them, live or suspended. */
  held?: string[];
  refused?: { id: string; reason: string }[];
  /** Hub orders refused for good: they reached a terminal state (cancelled, filled). */
  gone?: { id: string; reason: string }[];
}

export interface BookStats {
  seq: number;
  orders: number;
  sockets: number;
  /** Milliseconds from the source's own timestamp to the book applying it. */
  sourceToBook: Percentiles;
  /** Milliseconds from the listener sending a batch to the book applying it. */
  listenerToBook: Percentiles;
}

export interface Percentiles {
  samples: number;
  p50: number | null;
  p95: number | null;
}

/** Traits of the NFTs that are listed or held by a pool, as far as they have been read. */
export interface TraitIndex {
  object: "traits";
  chainId: number;
  collection: string;
  asOf: number;
  /** tokenId → [type, value] pairs. A token absent here has not been read yet (or could not be). */
  tokens: Record<string, [string, string][]>;
  /** Listed or pooled NFTs whose traits have been read. */
  read: number;
  /** Listed or pooled NFTs not read yet. */
  pending: number;
  /** Listed or pooled NFTs whose metadata could not be read; retried later. */
  failed: number;
}

/** One entry of the /items list: a listing or an NFT held by a pool. */
export interface BookItem {
  object: "item";
  id: string;
  venue: string;
  source: Source;
  tokenId: string;
  poolId: string | null;
  priceWei: string | null;
  feeWei: string | null;
  takerWei: string | null;
  currency: string;
  variablePrice?: true;
  priorObservation?: true;
  /**
   * listing: a signed order's price. estimate: a stored pool curve, fees
   * included. unavailable: a pool NFT whose pool has no current quote; its
   * price is null, never the pool's spot price.
   */
  priceKind: "listing" | "estimate" | "unavailable";
  expiresAt: number | null;
  traits: { type: string; value: string }[] | null;
  /** With `like`: how closely this NFT's traits match that token's (score 0–1, rarer traits weigh more). */
  maker?: string | null;
  sellerWei?: string;
  royaltyWei?: string;
  match?: { score: number; matched: number; of: number };
}

export interface BookItemList {
  object: "list";
  data: BookItem[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
  facets: { venues: Record<string, number>; traits: Record<string, Record<string, number>>; unknown: number };
  asOf: number;
  /** When the first pool price in the list stops being valid (Unix ms), or null with none. */
  validUntil: number | null;
}

/** What a collection page needs from its book, read in one call. */
export interface BookPage {
  depth: Depth;
  liquidity: LiquiditySnapshot | null;
  curves: PoolCurve[];
  /** The newest sales, or the newest events of any kind where there are no sales, so the page can show them before its script loads. */
  activity: ActivityPage & { filter: "sale" | "" };
}

/** `ok`: the image is stored. `miss`: it could not be found, and is not retried for a while. `off`: this collection serves no images. */
export type MediaState = "ok" | "miss" | "off";

/** How often a configured book re-reads its sources. */
export const SYNC_EVERY_MS = 60_000;
/** Minimum interval between listener-triggered OpenSea collection-offer reads per book. */
export const OFFERS_RESYNC_MIN_INTERVAL_MS = 20_000;
/** Lease while an offers resync is in flight; longer than the slowest offers read (page timeouts add up to about 28 s). */
const OFFERS_RESYNC_LEASE_MS = 35_000;
/** Minimum interval between listener-triggered full resyncs per book, counting the minute poll. */
export const FULL_RESYNC_MIN_INTERVAL_MS = 60_000;
const STATS_EVERY_MS = 30 * 60_000;

export interface AbsorbOptions {
  /** Ignore a poll overtaken by an operator removal or a streamed order. */
  openSeaEpoch?: number;
  /** Advance `syncAt` (true for the minute poll `sync()`, false for external/listener resyncs). */
  advanceSyncAt?: boolean;
  /** Offers-only resync: skips pool-quote commits, Hub health pass, and afterSync; reports only if shown prices changed. */
  offersOnly?: boolean;
  /** Preserve still-fresh OpenSea offers on a failed offers read instead of wiping them. */
  preserveOffersOnError?: boolean;
}
/** A poll confirms stable rows through one scope timestamp; update only material order changes. */
const POLL_UPDATE = `ON CONFLICT(id) DO UPDATE SET
  (source, side, token_id, price_wei, fee_wei, taker_wei, taker_sort, currency, maker, expires_at, source_ts, book_ts, payload, poll_member) =
  (excluded.source, excluded.side, excluded.token_id, excluded.price_wei, excluded.fee_wei, excluded.taker_wei, excluded.taker_sort,
   excluded.currency, excluded.maker, excluded.expires_at, excluded.source_ts, excluded.book_ts, excluded.payload, 1)
  WHERE (source, side, token_id, price_wei, fee_wei, taker_wei, currency, maker, expires_at, payload, poll_member) IS NOT
  (excluded.source, excluded.side, excluded.token_id, excluded.price_wei, excluded.fee_wei, excluded.taker_wei,
   excluded.currency, excluded.maker, excluded.expires_at, excluded.payload, 1)`;

/** How often the heavy sources are read. See sync.ts. */
const SLOW_EVERY_MS = 5 * 60_000;
/** An image that cannot exist is not looked for again for a day. One that merely failed, for twenty minutes. */
const RETRY_IMPOSSIBLE_IMAGE_MS = 24 * 60 * 60_000;
const RETRY_FAILED_IMAGE_MS = 20 * 60_000;
/** Books start their loops up to this far apart, so they do not all call a source in the same second. */
const SYNC_SPREAD_MS = 40_000;
/** Images fetched ahead of anyone asking, per sync, for the cheapest listings. */
const PREWARM_LOOK = 12;
const PREWARM_PER_SYNC = 4;
const LOGO = "@logo";
/** Tokens whose stored name and traits are OpenSea's copy, not the chain's (token_meta.note holds the origin). */
const COPIED_META = "(SELECT token_id FROM token_meta WHERE state = 'ok' AND note = 'opensea')";
/** An event about an OpenSea order: an upsert of one, or a removal by its id. */
const openSeaEvent = (event: HubEvent) =>
  event.type === "order.upsert" ? event.order.source === "opensea" : "id" in event && typeof event.id === "string" && event.id.startsWith("opensea:");
/** NFTX's V4 API can take seconds or time out, so V4 inventory is re-read at most this often. */
const V4_INVENTORY_EVERY_MS = 5 * 60_000;
const V4_INVENTORY_RETRY_MS = 2 * 60_000;
/**
 * A pool refresh (inventory, V2 curves, V4 curve) runs after the market reads
 * are published, in the background. It starts no new stage after this long,
 * and is waited for no longer than this: under a sync interval, so it
 * normally ends before the next sync begins.
 */
const POOL_REFRESH_DEADLINE_MS = 50_000;
/**
 * A listing counts in the thin check only while its feed was read
 * successfully this recently: OpenSea is read every minute, the punk market
 * every five (SLOW_EVERY_MS). Hub listings are the book's own and always count.
 */
const LISTING_FEED_FRESH_MS: Record<"opensea" | "punks", number> = { opensea: 3 * 60_000, punks: 11 * 60_000 };
/** Bumped when the summary a book reports changes meaning, so each book reports once on new code. */
const SUMMARY_VERSION = "comparison-1";
/** A stage's result: one write, applied only while its refresh is live. */
type PoolWrite = (() => void) | void;
/**
 * What a stage is handed besides its abort signal: whether the refresh is
 * still live, and `apply`, which makes a write now only if it is (for a stage
 * that keeps what it has fetched as it goes, the V4 sizes).
 */
interface PoolRun {
  live(): boolean;
  apply(write: () => void): boolean;
  /** The V4 head read by this refresh, for the V4 sizes stage that follows it. */
  v4Head?: V4Head;
}
/** Legacy NFTX spot-price rows: excluded from every read, and purged when the book starts. */
const NOT_LEGACY = `id NOT IN (${LEGACY_POOL_QUOTE_IDS.map((id) => `'${id}'`).join(", ")})`;
/** A collection with no V2 pool is checked for a new one this often, not every minute. */
const V2_EMPTY_EVERY_MS = 10 * 60_000;
/** Token traits read per sync, how many of those may use OpenSea's copy, and how many run at once. */
const TRAITS_PER_SYNC = 30;
const TRAITS_COPY_PER_SYNC = 5;
const TRAITS_CONCURRENCY = 6;
const RETRY_FAILED_TRAITS_MS = 20 * 60_000;
const RETRY_IMPOSSIBLE_TRAITS_MS = 24 * 60 * 60_000;
/** After a collection's metadata fails on chain, its traits come from OpenSea's copy first for this long. */
const TRAITS_COPY_FIRST_MS = 60 * 60_000;
const MAX_ITEMS_PAGE = 1000;
/** The chain is read for activity at most this often. A new block arrives every twelve seconds. */
const ACTIVITY_EVERY_MS = 45_000;
/** Sales a collection page is sent with. */
const PAGE_ACTIVITY = 30;
const byTokenId = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

// What a live update carries: at least the 50 rows a collection page first shows.
const DEFAULT_DEPTH = 50;
const MAX_DEPTH = 250;
/** How many times in a row the reporter tries the registry before leaving it to the next change or sync, and the pause between tries. */
const REPORT_ATTEMPTS = 2;
const REPORT_RETRY_MS = 200;
/** How many times one run of the reporter will renumber above a higher number the registry holds. One is enough; more means something else is wrong. */
const REPORT_RENUMBERS = 2;
/** `reportedShown` while the registry may or may not hold the book's last report: equal to no summary, so the next check reports. */
const REPORT_UNKNOWN = "unknown";
const LATENCY_SAMPLES_KEPT = 1000;
/** uint256 has at most 78 decimal digits. Padded, it sorts correctly as text. */
const PAD = 78;
/**
 * Whether an event belongs to a kind of order that only its own writer may touch, so an ordinary
 * apply ignores it: anything NFTX (commitPoolQuotes writes those), any removal of a Hub order (the one
 * rule in order-health.ts removes those), and any upsert into the Hub's id namespace from another source,
 * which would write over a Hub order's row.
 */
function reservedForAnotherWriter(event: HubEvent): boolean {
  if (event.type === "order.upsert") {
    const o = event.order;
    return o.source === "nftx" || o.id.startsWith("nftx:") || (o.source !== "native" && o.id.startsWith("native:"));
  }
  return event.id.startsWith("nftx:") || event.id.startsWith("native:");
}

const pad = (wei: bigint) => wei.toString().padStart(PAD, "0");
// Legacy NFTX sellWei was never verified as net NFT sale proceeds. Only the
// explicit adapters below participate in the collection sell comparison.
// A Hub offer counts only when its scope is the whole collection; a trait
// offer (scope "tokens") is for some NFTs, so it is never the collection's best offer.
const COLLECTION_BID = "token_id IS NULL AND currency IN ('ETH', 'WETH') AND (source != 'nftx' OR id IN ('nftx:v2:bid', 'nftx:v2-174:bid', 'nftx:v4:bid')) AND (source != 'native' OR json_extract(payload, '$.scope.kind') = 'collection')";

/** The Hub fee and the seller's proceeds a Hub offer states, if they are whole and add up. */
function hubOfferAmounts(payload: unknown, price: bigint): { feeWei: bigint; takerWei: bigint } | null {
  const p = payload as { hubFeeWei?: unknown; sellerWei?: unknown } | null;
  if (!p || typeof p.hubFeeWei !== "string" || typeof p.sellerWei !== "string" || !/^\d{1,78}$/.test(p.hubFeeWei) || !/^\d{1,78}$/.test(p.sellerWei)) return null;
  const feeWei = BigInt(p.hubFeeWei), takerWei = BigInt(p.sellerWei);
  return feeWei + takerWei <= price ? { feeWei, takerWei } : null;
}

/**
 * True for a listing that is the cheapest one for its token. A listing for
 * any token (a pool price) always passes. Takes one bound value: the time.
 */
function bestForToken(venueListings = false, fixedOnly = false, enabled = "1") {
  return `(o.token_id IS NULL ${venueListings ? "OR o.source = 'native'" : ""} OR NOT EXISTS (
  SELECT 1 FROM orders b
  WHERE b.side = 'ask' AND b.token_id = o.token_id AND (b.expires_at IS NULL OR b.expires_at > ?)
    ${venueListings ? `AND b.source = o.source AND b.currency = o.currency AND (${variableAskSql("b.")}) = (${variableAskSql("o.")})` : ""}
    AND ${enabled}
    ${fixedOnly ? `AND NOT (${variableAskSql("b.")})` : ""}
    AND (b.taker_sort < o.taker_sort OR (b.taker_sort = o.taker_sort AND ${venueListings ? "b.id < o.id" : "b.rowid < o.rowid"}))
))`;
}

type Row = {
  id: string;
  source: Source;
  side: Side;
  token_id: string | null;
  maker?: string | null;
  price_wei: string;
  variable_price?: number;
  fee_wei: string;
  taker_wei: string;
  currency: string;
  expires_at: number | null;
  payload?: string | null;
};

/**
 * The live order book for one collection.
 *
 * One instance exists per collection, and a Durable Object handles one event
 * at a time, so two updates to the same collection can never interleave.
 * State is in the object's own SQLite database. Connected clients are held
 * with the hibernation API, so an idle book costs nothing while they wait.
 *
 * Once configured, a book also keeps itself current: an alarm re-reads its
 * sources every minute, reports a summary to the registry, and fetches the
 * images of its cheapest listings. Each collection therefore has its own
 * loop, its own request budget, and fails alone.
 */
export class CollectionBook extends DurableObject<Env> {
  protected readonly sql: SqlStorage;
  private readonly operatorBook: boolean;
  private openSeaMutation = 0;
  private readonly incarnation = crypto.randomUUID();
  private browseClock?: { changes: number; until: number };
  private readonly listingViews = new Map<string, { revision: string; until: number; list: BookItemList }>();
  private readonly depthViews = new Map<string, { revision: string; until: number; depth: Depth }>();

  /** Per-object validator. total_changes() reads the SQLite connection counter, without scanning a table. */
  browseRevision(): string {
    const changes = this.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    if (this.browseClock?.changes !== changes || this.browseClock.until <= Date.now()) {
      this.browseClock = { changes, until: this.nextOrderExpiry() ?? Infinity };
    }
    return this.incarnation + "/" + changes + "/" + this.browseClock.until;
  }
  /** Image fetches under way, so two requests for one token share one fetch. */
  private readonly fetching = new Map<string, Promise<MediaState>>();
  // Encode one original at a time so a page of cold images cannot exhaust the book's memory.
  private readonly queuedThumbnails = new Set<string>();
  private thumbnailQueue = Promise.resolve();
  /** Expiry timestamp (ms) of an in-flight offers-only resync lease so bursts coalesce. */
  private offersResyncInFlightUntil = 0;

  constructor(ctx: DurableObjectState, env: Env, operator = false) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.operatorBook = operator || Boolean(env.operatorMarket);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        id         TEXT PRIMARY KEY,
        source     TEXT NOT NULL,
        side       TEXT NOT NULL,
        token_id   TEXT,
        price_wei  TEXT NOT NULL,
        fee_wei    TEXT NOT NULL,
        taker_wei  TEXT NOT NULL,
        taker_sort TEXT NOT NULL,
        currency   TEXT NOT NULL,
        maker      TEXT,
        expires_at INTEGER,
        source_ts  INTEGER NOT NULL,
        book_ts    INTEGER NOT NULL,
        payload    TEXT
      );
      CREATE INDEX IF NOT EXISTS orders_by_side ON orders (side, taker_sort);
      CREATE INDEX IF NOT EXISTS orders_by_expiry ON orders (expires_at) WHERE expires_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS orders_by_token ON orders (token_id, side, taker_sort);
      CREATE INDEX IF NOT EXISTS native_orders_by_maker ON orders (maker, side, token_id) WHERE source = 'native';
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS latency (
        n    INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        ms   INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS media (
        token_id TEXT PRIMARY KEY,
        state    TEXT NOT NULL,
        at       INTEGER NOT NULL,
        note     TEXT
      );
      CREATE TABLE IF NOT EXISTS pool_tokens (
        pool_id  TEXT NOT NULL,
        token_id TEXT NOT NULL,
        PRIMARY KEY (pool_id, token_id)
      );
      CREATE INDEX IF NOT EXISTS pool_tokens_by_token ON pool_tokens (token_id);
      CREATE TABLE IF NOT EXISTS token_meta (
        token_id TEXT PRIMARY KEY,
        name     TEXT,
        state    TEXT NOT NULL,
        at       INTEGER NOT NULL,
        retry_at INTEGER,
        note     TEXT
      );
      CREATE TABLE IF NOT EXISTS traits (
        token_id   TEXT NOT NULL,
        trait_type TEXT NOT NULL,
        value      TEXT NOT NULL,
        PRIMARY KEY (token_id, trait_type, value)
      );
      -- The token IDs a Hub trait offer was signed for, kept out of the
      -- order's payload because bid payloads travel with every depth read.
      CREATE TABLE IF NOT EXISTS offer_token_sets (
        id        TEXT PRIMARY KEY,
        token_ids TEXT NOT NULL
      );
    `);
    initCatalogue(this.sql);
    initHistory(this.sql);
    initOrderHealth(this.sql);
    this.initOpenSeaRetention();
    if (this.operatorBook) {
      // NULL identifies rows from before the template recorded membership. Old polling adapters
      // used source_ts=0. New stream writes explicitly set membership to zero, even without a timestamp.
      if (!this.sql.exec<{ name: string }>("PRAGMA table_info(orders)").toArray().some(row => row.name === "poll_member")) {
        this.sql.exec("ALTER TABLE orders ADD COLUMN poll_member INTEGER");
      }
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS suspended_by_side_expiry ON suspended_orders(side, expires_at);
        CREATE INDEX IF NOT EXISTS opensea_meta_confirmation ON token_meta(confirmed_at) WHERE note='opensea';
        CREATE INDEX IF NOT EXISTS opensea_media_confirmation ON media(confirmed_at) WHERE source='opensea';
        CREATE INDEX IF NOT EXISTS unclassified_media ON media(token_id) WHERE state='ok' AND source IS NULL;
        CREATE INDEX IF NOT EXISTS opensea_floor_time ON floor_history(ts) WHERE floor_source='opensea' OR offer_source='opensea';
      `);
    }
    // Limit Break's Payment Processor v2 was exploited on 24 September 2026
    // (packages/shared/src/compromised.ts). Every order signed through it, and
    // every single-token offer (which settled only through it), leaves the book.
    this.sql.exec("DELETE FROM orders WHERE source = 'native' AND json_extract(payload, '$.route') = 'processor'");
    this.sql.exec("DELETE FROM offer_token_sets WHERE id NOT IN (SELECT id FROM orders) AND id NOT IN (SELECT id FROM suspended_orders)");
    this.sql.exec("DELETE FROM token_offers");
    // The purge above can leave state rows with no data: reconcile them now, not at the next health pass.
    reconcileHubOrders(this.sql);
    this.purgeLegacyPoolQuotes();
    if (!operator) this.startReports();
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ------------------------------------------------------------ OpenSea retention (opensea-retention.ts)

  /**
   * Where each stored thing from OpenSea's API came from and when OpenSea last confirmed it: orders by
   * their `source` and `book_ts` (each successful read writes them again); names and traits by
   * token_meta.note = 'opensea' and `confirmed_at`; pictures by media.source = 'opensea', `confirmed_at`
   * and the address OpenSea gave (`source_url`). State written before this existed has none of these:
   * it is counted as confirmed when this code first started, so it is given one full retention period
   * to be confirmed again, not deleted on the spot.
   */
  private initOpenSeaRetention(): void {
    const columns = (table: string) => this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(row => row.name);
    if (!columns("token_meta").includes("confirmed_at")) this.sql.exec("ALTER TABLE token_meta ADD COLUMN confirmed_at INTEGER");
    const media = columns("media");
    if (!media.includes("source")) this.sql.exec("ALTER TABLE media ADD COLUMN source TEXT");
    if (!media.includes("confirmed_at")) this.sql.exec("ALTER TABLE media ADD COLUMN confirmed_at INTEGER");
    if (!media.includes("source_url")) this.sql.exec("ALTER TABLE media ADD COLUMN source_url TEXT");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS opensea_purges (
      n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, scope TEXT NOT NULL, token_id TEXT, reason TEXT NOT NULL, removed TEXT NOT NULL)`);
    if (this.meta("openSeaRetentionFrom") === null) {
      const now = Date.now();
      this.setMeta("openSeaRetentionFrom", String(now));
      this.sql.exec("UPDATE token_meta SET confirmed_at = ? WHERE note = 'opensea' AND confirmed_at IS NULL", now);
      this.sql.exec("UPDATE media SET confirmed_at = ? WHERE state = 'ok' AND confirmed_at IS NULL", now);
    }
  }

  /** The moment state written before provenance was recorded counts as confirmed. */
  private retentionFrom(): number {
    return Number(this.meta("openSeaRetentionFrom") ?? 0);
  }

  /** Whether OpenSea has said this collection no longer exists, since a read of it last succeeded. */
  private openSeaGone(): boolean {
    return this.meta("openSeaGone") !== null;
  }

  private logPurge(entry: Omit<PurgeEntry, "collection" | "at">, at = Date.now()): void {
    // An automatic pass that found nothing is not logged; a purge by hand always is, with what it found.
    if (entry.reason !== "byHand" && !Object.values(entry.removed).some(Boolean)) return;
    this.sql.exec("INSERT INTO opensea_purges (at, scope, token_id, reason, removed) VALUES (?, ?, ?, ?, ?)",
      at, entry.scope, entry.tokenId, entry.reason, JSON.stringify(entry.removed));
    // A long log is not needed to show what happened: the newest thousand lines are kept.
    this.sql.exec("DELETE FROM opensea_purges WHERE n <= (SELECT MAX(n) FROM opensea_purges) - 1000");
  }

  /** The newest purges of OpenSea's data in this book, newest first. */
  async openSeaPurgeLog(limit = 100): Promise<PurgeEntry[]> {
    const collection = (this.syncConfig() ?? this.ident()).collection;
    return this.sql.exec<{ at: number; scope: PurgeEntry["scope"]; token_id: string | null; reason: PurgeReason; removed: string }>(
      "SELECT at, scope, token_id, reason, removed FROM opensea_purges ORDER BY n DESC LIMIT ?", Math.min(Math.max(1, limit), 1000),
    ).toArray().map(row => ({ at: row.at, collection, scope: row.scope, tokenId: row.token_id, reason: row.reason, removed: JSON.parse(row.removed) }));
  }

  /** The keys of every stored copy of one token's picture: the original and every resized copy. */
  private imageKeys(tokenId: string, { chainId, collection }: BookIdent = this.syncConfig() ?? this.ident()): string[] {
    if (tokenId === LOGO) return [logoKey(chainId, collection, "orig"), logoKey(chainId, collection, "thumb")];
    return [tokenImageKey(chainId, collection, tokenId, "orig"), tokenImageKey(chainId, collection, tokenId, "thumb"),
      ...(hasRowThumbnails(chainId, collection) ? rowKeys({ chainId, collection }, tokenId) : [])];
  }

  /** R2 accepts at most 1,000 keys per delete. Keep provenance until every batch succeeds. */
  private async deletePictureCopies(bucket: R2Bucket, pictures: string[]): Promise<void> {
    const ident = this.syncConfig() ?? this.ident();
    let keys: string[] = [];
    for (const id of pictures) {
      const copies = this.imageKeys(id, ident);
      if (keys.length + copies.length > 1_000) {
        await bucket.delete(keys);
        keys = [];
      }
      keys.push(...copies);
    }
    if (keys.length) await bucket.delete(keys);
  }

  /**
   * Removes the OpenSea-derived data of some tokens (or, with `tokenIds` null, of the whole collection):
   * their OpenSea orders, names and traits from OpenSea's copy, and pictures from OpenSea's copy with every
   * resized copy. Hub orders, NFTX rows and anything read from the chain are never touched.
   */
  private async purgeOpenSeaData(tokenIds: string[] | null, bucket: R2Bucket = this.env.MEDIA): Promise<Record<string, number>> {
    const inList = (column: string) => tokenIds === null ? "1" : `${column} IN (SELECT value FROM json_each(?))`;
    const args = tokenIds === null ? [] : [JSON.stringify(tokenIds)];
    const pictures = this.sql.exec<{ token_id: string }>(
      `SELECT token_id FROM media WHERE source = 'opensea' AND ${inList("token_id")}`, ...args).toArray().map(row => row.token_id);
    if (pictures.length && bucket) await this.deletePictureCopies(bucket, pictures);
    const removed = this.ctx.storage.transactionSync(() => {
      const orders = this.sql.exec(`DELETE FROM orders WHERE source = 'opensea' AND ${inList("token_id")}`, ...args).rowsWritten;
      const copied = this.sql.exec<{ token_id: string }>(
        `SELECT token_id FROM token_meta WHERE note = 'opensea' AND ${inList("token_id")}`, ...args).toArray().map(row => row.token_id);
      for (const id of copied) {
        this.sql.exec("DELETE FROM traits WHERE token_id = ?", id);
        this.sql.exec("DELETE FROM token_meta WHERE token_id = ?", id);
        // Read again from the chain, or from OpenSea while it confirms the item, at the next trait read.
        this.sql.exec("INSERT OR IGNORE INTO catalogue_metadata SELECT ?, 0 WHERE EXISTS (SELECT 1 FROM catalogue WHERE id = ?)", id, id);
      }
      for (const id of pictures) this.sql.exec("DELETE FROM media WHERE token_id = ? AND source = 'opensea'", id);
      // A trait counted only on copied tokens leaves no name behind in the facet counts.
      this.sql.exec("DELETE FROM catalogue_facets WHERE n <= 0");
      return { orders, namesAndTraits: copied.length, pictures: pictures.length };
    });
    if (removed.orders) this.announceRemoval();
    return removed;
  }

  /** A change to the orders made outside apply, told to every socket and to the registry. */
  private announceRemoval(): void {
    const seq = this.bumpSeq();
    const now = Date.now();
    // A book whose settings cannot be read still deletes; it just cannot announce it (no venue rules to read).
    try {
      this.broadcast({ type: "delta", seq, bookTs: now, sentAt: now, events: [], depth: this.readDepth(DEFAULT_DEPTH) });
      this.reportIfShownChanged();
    } catch (error) { console.warn("OpenSea removal not announced:", publicMessage(error)); }
  }

  /**
   * The retention pass for a book whose settings cannot be read (an operator's site switched to Ink,
   * settings that no longer pass, storage that cannot be read): OpenSea's data still goes on time, with
   * the bucket passed in, and the alarm is set again while anything is left (objects.ts).
   */
  protected async retainWithoutSettings(bucket: R2Bucket): Promise<void> {
    await this.tryRetention(bucket);
    const due = this.openSeaPurgeAt();
    if (due !== null) await this.ctx.storage.setAlarm(Math.max(due, Date.now() + 1000));
  }

  /** An overdue copy must not turn an R2 outage into an alarm every second. */
  private async tryRetention(bucket?: R2Bucket): Promise<void> {
    const now = Date.now();
    if (this.operatorBook && Number(this.meta("purgeRetryAt")) > now) return;
    try {
      await this.retainOpenSea(now, bucket);
    } catch (error) {
      console.error("OpenSea retention:", publicMessage(error));
      if (this.operatorBook) this.setMeta("purgeRetryAt", String(Date.now() + 60_000));
    }
  }

  /** Purges everything OpenSea-derived for one item, now, and logs it. */
  async purgeOpenSeaItem(tokenId: string, reason: PurgeReason): Promise<Record<string, number>> {
    this.openSeaMutation++;
    const removed = await this.purgeOpenSeaData([tokenId]);
    this.logPurge({ scope: "item", tokenId, reason, removed });
    return removed;
  }

  /**
   * Purges everything OpenSea-derived for the collection, now, and logs it: every OpenSea order, every
   * name, trait and picture from OpenSea's copy (the collection's own picture too, when OpenSea supplied
   * it), and the floor-history points that came from OpenSea. With `gone`, OpenSea is not used for this
   * collection again until a read of it succeeds.
   */
  async purgeOpenSeaCollection(reason: PurgeReason, gone = reason === "gone" || reason === "disabled"): Promise<Record<string, number>> {
    this.openSeaMutation++;
    const removed = await this.purgeOpenSeaData(null);
    removed.floorHistoryPoints = this.clearOpenSeaFloorHistory(Number.MAX_SAFE_INTEGER);
    if (gone) this.setMeta("openSeaGone", reason);
    this.logPurge({ scope: "collection", tokenId: null, reason, removed });
    return removed;
  }

  /** Clears the OpenSea floor and offer of history points before `beforeSeconds`. Returns how many points changed. */
  private clearOpenSeaFloorHistory(beforeSeconds: number): number {
    return this.sql.exec("UPDATE floor_history SET floor_wei = NULL, floor_source = NULL WHERE floor_source = 'opensea' AND ts < ?", beforeSeconds).rowsWritten +
      this.sql.exec("UPDATE floor_history SET offer_wei = NULL, offer_source = NULL WHERE offer_source = 'opensea' AND ts < ?", beforeSeconds).rowsWritten;
  }

  /**
   * The retention pass, run at every alarm whether or not the book syncs: everything from OpenSea last
   * confirmed more than OPENSEA_RETENTION_MS ago is deleted. `bucket` is passed when the book's settings
   * cannot be read (objects.ts), so pictures still go.
   */
  protected async retainOpenSea(now = Date.now(), bucket?: R2Bucket): Promise<void> {
    const cutoff = now - OPENSEA_RETENTION_MS;
    await this.backfillPictureSources(bucket);
    if (this.retentionFrom() > cutoff) return;
    const expiredTokens = (sql: string) => this.sql.exec<{ token_id: string }>(sql, cutoff).toArray().map(row => row.token_id);
    // A confirmed poll covers exactly its current members. Stream-only and legacy rows
    // retain their own last-seen time. A failed poll never advances the shared confirmation.
    const orders = this.operatorBook
      ? this.sql.exec(`DELETE FROM orders WHERE source='opensea' AND book_ts < ? AND
          (poll_member IS NOT 1 OR (side='ask' AND ? < ?) OR (side='bid' AND ? < ?))`,
          cutoff, this.windowConfirmation("ask"), cutoff, this.windowConfirmation("bid"), cutoff).rowsWritten
      : this.sql.exec("DELETE FROM orders WHERE source = 'opensea' AND book_ts < ?", cutoff).rowsWritten;
    if (orders) this.announceRemoval();
    // Bound each alarm. Remaining expired rows keep their original deadlines and schedule another pass.
    const limit = this.operatorBook ? " LIMIT 1000" : "";
    const pictures = expiredTokens("SELECT token_id FROM media WHERE source = 'opensea' AND confirmed_at < ?" + limit);
    const target = bucket ?? this.env.MEDIA;
    if (pictures.length && target) await this.deletePictureCopies(target, pictures);
    const copied = expiredTokens("SELECT token_id FROM token_meta WHERE note = 'opensea' AND confirmed_at < ?" + limit);
    let removed: Record<string, number> = { orders, namesAndTraits: 0, pictures: 0 };
    if (copied.length || pictures.length) {
      // Only what has expired: a token's fresher OpenSea listing stays.
      let deletedPictures = 0;
      this.ctx.storage.transactionSync(() => {
        for (const id of copied) {
          this.sql.exec("DELETE FROM traits WHERE token_id = ?", id);
          this.sql.exec("DELETE FROM token_meta WHERE token_id = ?", id);
          this.sql.exec("INSERT OR IGNORE INTO catalogue_metadata SELECT ?, 0 WHERE EXISTS (SELECT 1 FROM catalogue WHERE id = ?)", id, id);
        }
        for (const id of pictures) deletedPictures += this.sql.exec(
          "DELETE FROM media WHERE token_id = ? AND source = 'opensea' AND confirmed_at < ?", id, cutoff).rowsWritten;
        this.sql.exec("DELETE FROM catalogue_facets WHERE n <= 0");
      });
      removed = { ...removed, namesAndTraits: copied.length, pictures: deletedPictures };
    }
    removed.floorHistoryPoints = this.clearOpenSeaFloorHistory(Math.floor(cutoff / 1000));
    this.logPurge({ scope: "expired", tokenId: null, reason: "expired", removed }, now);
  }

  /**
   * Pictures stored before media rows recorded their source say where they came from in their own
   * record; a few are read each pass and the row filled in (a collection picture from OpenSea's address,
   * or a stand-in token picture that was OpenSea's copy, counts as OpenSea's).
   */
  private async backfillPictureSources(bucket?: R2Bucket): Promise<void> {
    // Tokens first, so a stand-in logo is classified after the token it stands in for.
    const rows = this.sql.exec<{ token_id: string }>(`SELECT token_id FROM media WHERE state = 'ok' AND source IS NULL ORDER BY token_id = '${LOGO}' LIMIT 50`).toArray();
    const target = bucket ?? this.env.MEDIA;
    if (!rows.length || !target) return;
    for (const { token_id: id } of rows) {
      const head = await target.head(this.imageKeys(id)[0]!);
      const meta = head?.customMetadata ?? {};
      const origin = meta.origin ?? "";
      const stand = /^token (\d+), standing in/.exec(origin)?.[1];
      const copied = meta.source === "opensea" || /^OpenSea's copy/.test(origin) || (id === LOGO && !stand && Boolean(origin))
        || (stand !== undefined && this.sql.exec("SELECT 1 FROM media WHERE token_id = ? AND source = 'opensea'", stand).toArray().length > 0);
      const url = /: (https:\/\/\S+)$/.exec(origin)?.[1] ?? (id === LOGO && !stand && origin ? origin : null);
      this.sql.exec("UPDATE media SET source = ?, source_url = ? WHERE token_id = ?", head ? (copied ? "opensea" : "chain") : "none", url, id);
    }
  }

  /** When the retention pass next has something to delete, or null when the book holds nothing from OpenSea. */
  private windowConfirmation(side: "ask" | "bid"): number {
    return Number(this.meta("windowConfirmed:" + side) ?? 0);
  }

  private openSeaPurgeAt(): number | null {
    const orderTimes = this.operatorBook
      ? `SELECT MIN(CASE WHEN poll_member=1 THEN MAX(book_ts, CASE WHEN side='ask' THEN ? ELSE ? END) ELSE book_ts END) AS t
           FROM orders WHERE source='opensea'`
      : "SELECT MIN(book_ts) AS t FROM orders WHERE source='opensea'";
    const oldest = this.sql.exec<{ t: number | null }>(
      `SELECT MIN(t) AS t FROM (
         ${orderTimes}
         UNION ALL SELECT MIN(confirmed_at) FROM token_meta WHERE note = 'opensea'
         UNION ALL SELECT MIN(confirmed_at) FROM media WHERE source = 'opensea'
         UNION ALL SELECT MIN(ts) * 1000 FROM floor_history WHERE floor_source = 'opensea' OR offer_source = 'opensea')`,
      ...(this.operatorBook ? [this.windowConfirmation("ask"), this.windowConfirmation("bid")] : []),
    ).one().t;
    const unknown = this.sql.exec("SELECT 1 FROM media WHERE state = 'ok' AND source IS NULL LIMIT 1").toArray().length > 0;
    if (oldest === null) return unknown ? Date.now() + 60_000 : null;
    const due = Math.max(oldest, this.retentionFrom()) + OPENSEA_RETENTION_MS + 1000;
    return this.operatorBook && due <= Date.now() ? Math.max(due, Number(this.meta("purgeRetryAt"))) : due;
  }

  /**
   * Confirms the names, traits and pictures held from OpenSea's copy against OpenSea's list of the
   * collection's NFTs, a page per sync, a round at least every OPENSEA_ITEMS_EVERY_MS. A changed name or
   * trait is updated now; a changed picture is dropped (and read again from the chain first); a disabled
   * item is purged; and an item still held from OpenSea's copy that a complete round did not see is purged.
   */
  private async confirmOpenSeaItems(config: SyncConfig): Promise<void> {
    if (!config.openseaSlug || !this.env.OPENSEA_API_KEY || this.openSeaGone() || !this.slugTrusted(config)) return;
    const held = this.sql.exec("SELECT 1 FROM token_meta WHERE note = 'opensea' UNION ALL SELECT 1 FROM media WHERE source = 'opensea' LIMIT 1").toArray().length > 0;
    const now = Date.now();
    type Round = { startedAt: number; next: string | null; done: boolean };
    let round = JSON.parse(this.meta("openSeaItemRound") ?? "null") as Round | null;
    if (!held) return;
    if (!round || (round.done && now - round.startedAt >= OPENSEA_ITEMS_EVERY_MS)) round = { startedAt: now, next: null, done: false };
    if (round.done) return;
    for (let page = 0; page < OPENSEA_ITEM_PAGES_PER_SYNC && !round.done; page += 1) {
      let read;
      try { read = await fetchCollectionNftsPage(this.env, config.openseaSlug, round.next, OPENSEA_ITEM_PAGE_SIZE); }
      catch (error) {
        if (error instanceof OpenSeaGone) { await this.purgeOpenSeaCollection("gone"); this.sql.exec("DELETE FROM meta WHERE k = 'openSeaItemRound'"); return; }
        console.warn("OpenSea item confirmation:", publicMessage(error));
        break;
      }
      for (const item of read.items) {
        if (item.contract !== config.collection) continue;
        const meta = this.sql.exec<{ name: string | null }>("SELECT name FROM token_meta WHERE token_id = ? AND note = 'opensea'", item.tokenId).toArray()[0];
        const picture = this.sql.exec<{ source_url: string | null }>("SELECT source_url FROM media WHERE token_id = ? AND source = 'opensea'", item.tokenId).toArray()[0];
        if (!meta && !picture) continue;
        if (item.disabled) { await this.purgeOpenSeaItem(item.tokenId, "disabled"); continue; }
        if (meta) {
          const traits = normaliseTraits(item.traits);
          const stored = this.sql.exec<{ trait_type: string; value: string }>("SELECT trait_type, value FROM traits WHERE token_id = ? ORDER BY rowid", item.tokenId).toArray();
          const same = meta.name === item.name && JSON.stringify(stored.map(t => [t.trait_type, t.value])) === JSON.stringify(traits.map(t => [t.type, t.value]));
          if (same) this.sql.exec("UPDATE token_meta SET confirmed_at = ? WHERE token_id = ?", now, item.tokenId);
          else {
            this.storeTraits(item.tokenId, { name: item.name, traits, origin: "opensea" });
            this.logPurge({ scope: "item", tokenId: item.tokenId, reason: "changed", removed: { namesAndTraits: 1 } }, now);
          }
        }
        if (picture) {
          if (picture.source_url && item.imageUrl && picture.source_url !== item.imageUrl) {
            await this.env.MEDIA.delete(this.imageKeys(item.tokenId));
            this.sql.exec("DELETE FROM media WHERE token_id = ?", item.tokenId);
            this.logPurge({ scope: "item", tokenId: item.tokenId, reason: "changed", removed: { pictures: 1 } }, now);
          } else if (item.imageUrl) {
            this.sql.exec("UPDATE media SET confirmed_at = ?, source_url = COALESCE(source_url, ?) WHERE token_id = ?", now, item.imageUrl, item.tokenId);
          }
        }
      }
      round = { ...round, next: read.next, done: read.next === null };
      if (round.done) {
        // Held from OpenSea's copy, not in OpenSea's complete list, and not stored since the round began.
        const absent = this.sql.exec<{ token_id: string }>(
          `SELECT token_id FROM token_meta WHERE note = 'opensea' AND confirmed_at < ?1
           UNION SELECT token_id FROM media WHERE source = 'opensea' AND confirmed_at < ?1 AND token_id != ?2`, round.startedAt, LOGO,
        ).toArray().map(row => row.token_id);
        for (const id of absent) await this.purgeOpenSeaItem(id, "absent");
      }
    }
    this.setMeta("openSeaItemRound", JSON.stringify(round));
  }

  /**
   * Reads the collection's details (description, picture address, supply) from OpenSea again at least
   * every OPENSEA_DETAILS_EVERY_MS, and sets them to exactly what OpenSea answers. A slug that no longer
   * names this contract, a disabled collection, or a 404 clears them, the last two with everything else.
   */
  private async confirmOpenSeaDetails(config: SyncConfig, key: string): Promise<void> {
    if (!config.openseaSlug || !this.env.OPENSEA_API_KEY || !this.slugTrusted(config)) return;
    const now = Date.now();
    // The first read is the site's startup seed (marketplace-scheduled.ts); this book re-reads after it.
    if (this.meta("openSeaDetailsAt") === null) { this.setMeta("openSeaDetailsAt", String(now)); return; }
    if (now - Number(this.meta("openSeaDetailsAt")) < OPENSEA_DETAILS_EVERY_MS) return;
    // A failed read is tried again in ten minutes, not in six hours.
    this.setMeta("openSeaDetailsAt", String(now - OPENSEA_DETAILS_EVERY_MS + 10 * 60_000));
    const registry = registryFor(this.env);
    let info;
    try { info = await fetchCollection(this.env, config.openseaSlug); }
    catch (error) {
      if (!(error instanceof OpenSeaGone)) throw error;
      await this.purgeOpenSeaCollection("gone");
      await registry.clearOpenSea(key, "gone");
      return;
    }
    this.setMeta("openSeaDetailsAt", String(now));
    if (!info.contracts.some(contract => contract.chain === openseaChain(config.chainId) && contract.address === config.collection)) {
      await registry.clearOpenSea(key, "absent");
      return;
    }
    if (info.disabled) {
      await this.purgeOpenSeaCollection("disabled");
      await registry.clearOpenSea(key, "disabled");
      return;
    }
    this.sql.exec("DELETE FROM meta WHERE k = 'openSeaGone'");
    const confirmed = await registry.confirmOpenSeaDetails(key, { description: info.description, imageSource: info.imageUrl, totalSupply: info.totalSupply });
    if (confirmed?.pictureChanged) {
      // The old picture goes now; the new one is fetched from the new address when next asked for.
      const media = this.sql.exec<{ source: string | null }>("SELECT source FROM media WHERE token_id = ?", LOGO).toArray()[0];
      if (media?.source !== "chain") {
        await this.env.MEDIA.delete(this.imageKeys(LOGO));
        this.sql.exec("DELETE FROM media WHERE token_id = ?", LOGO);
      }
      this.setMeta("sync", JSON.stringify({ ...config, imageSource: info.imageUrl }));
      this.logPurge({ scope: "collection", tokenId: null, reason: "changed", removed: { pictures: 1 } }, now);
    }
  }

  /**
   * Whether OpenSea has confirmed `slug` as this contract's (openSeaSlugConfirmed below). Asks OpenSea
   * nothing: the book's own sync makes the check, once per slug. The operator's OpenSea listing relay
   * waits for it (marketplace.ts), as the book's own reads do. A slug changed in the settings is a slug
   * this answers false for until the book has checked it.
   */
  async hasConfirmedOpenSeaSlug(slug: string): Promise<boolean> {
    return slug !== "" && this.meta("openSeaSlugConfirmed") === slug;
  }

  /** Pando's own books read the slugs Pando chose; an operator's book only one OpenSea has confirmed. */
  private slugTrusted(config: SyncConfig): boolean {
    return !this.env.operatorMarket || (config.openseaSlug !== null && this.meta("openSeaSlugConfirmed") === config.openseaSlug);
  }

  /**
   * Whether the collection's OpenSea slug belongs to this contract, as OpenSea says with the site's own
   * key. Asked once per slug, before any listings read, and again ten minutes after a failed or refused
   * check. A slug from Alchemy or typed by hand is only a hint until then (apps/site/src/lookup/providers.ts).
   */
  private async openSeaSlugConfirmed(config: SyncConfig): Promise<boolean> {
    const slug = config.openseaSlug;
    if (!slug || !this.env.OPENSEA_API_KEY || !venueEnabled(this.env, "opensea")) return false;
    if (this.meta("openSeaSlugConfirmed") === slug) return true;
    const now = Date.now();
    const tried = JSON.parse(this.meta("openSeaSlugTried") ?? "null") as { slug: string; at: number } | null;
    if (tried?.slug === slug && now - tried.at < 10 * 60_000) return false;
    this.setMeta("openSeaSlugTried", JSON.stringify({ slug, at: now }));
    try {
      // OpenSea's own answer to "which collection is this contract in" (null: OpenSea does not know it).
      const found = await fetchContractCollection(this.env, config.chainId, config.collection);
      if (found?.slug === slug) {
        this.setMeta("openSeaSlugConfirmed", slug);
        this.sql.exec("DELETE FROM meta WHERE k = 'openSeaSlugMismatch'");
        return true;
      }
      this.setMeta("openSeaSlugMismatch", slug);
    } catch (error) {
      console.warn("OpenSea slug check:", publicMessage(error));
    }
    return false;
  }

  /** The operator book starts reporting after it has loaded its effective settings. */
  protected startReports(): void {
    this.reportOnNewCode();
    this.reportIfUnsure();
  }

  /** Operator books load a fresh configuration for each queued report or retry. */
  protected withReportSettings<T>(work: () => T): T | Promise<T> {
    return work();
  }

  /**
   * The NFTX collection read used to book a spot price as `nftx:pool:ask`. No
   * spot price is an ask, so a book that still holds one drops it on start.
   */
  private purgeLegacyPoolQuotes(): void {
    this.sql.exec(`DELETE FROM orders WHERE NOT (${NOT_LEGACY})`);
  }

  /**
   * The registry may still hold a summary from older code (a spot floor).
   * Reports a fresh one once, the first time this book starts on this code.
   */
  private reportOnNewCode(): void {
    if (this.meta("summaryVersion") === SUMMARY_VERSION) return;
    this.setMeta("summaryVersion", SUMMARY_VERSION);
    const config = this.syncConfig();
    if (config) this.ctx.waitUntil(this.reportSummary(config));
  }

  /**
   * A book stopped with a report on its way does not know what the registry holds (runReports records
   * that before each send). It reports as it starts, not at its next change or sync.
   */
  private reportIfUnsure(): void {
    if (this.meta("reportedShown") !== REPORT_UNKNOWN) return;
    const config = this.syncConfig();
    if (config) this.ctx.waitUntil(this.reportSummary(config));
  }

  private indexWork?: Promise<void>;
  private operatorSync: Promise<SyncReport> | null = null;
  private poolRefresh: Promise<void> | null = null;
  /**
   * Inventory read by the current refresh and not yet committed. It is
   * published by the next commit, in the same transaction as the quotes built
   * from it, so no reader sees one without the other. Lost if the object is
   * evicted first; the next read fetches it again.
   */
  private pendingInventory: LiquiditySnapshot | null = null;
  /** What the reporter has been asked for and not yet done: nothing, a report if the floor or best offer changed, or a report whatever they are. */
  private reportWanted: "none" | "ifChanged" | "always" = "none";
  /** Which collection the reporter reports for: the configuration of the latest request. */
  private reportFor: SyncConfig | null = null;
  /** Whether the reporter is running (runReports). At most one does. */
  private reporterRunning = false;
  /** The reporter's latest run: what a caller waits on to know its report has been dealt with. */
  private reporting: Promise<void> = Promise.resolve();

  private catalogueState(): IndexState | null {
    return JSON.parse(this.meta("catalogueState") ?? "null") as IndexState | null;
  }

  private async indexCatalogue(config: SyncConfig) {
    if (!config.media || !usesOrderBooks(config.chainId)) return;
    if (this.indexWork || Date.now() - Number(this.meta("catalogueAttempt") ?? "0") < 45_000) return;
    this.setMeta("catalogueAttempt", String(Date.now()));
    this.indexWork = this.advanceCatalogue(config)
      .then(() => this.setMeta("catalogueIssue", ""))
      .catch((e) => this.setMeta("catalogueIssue", publicMessage(e)))
      .finally(() => {
        this.indexWork = undefined;
      });
    return this.indexWork;
  }

  private async advanceCatalogue(config: SyncConfig) {
    const chain = chainReader(this.env, config);
    const previous = this.meta("catalogueState");
    await advanceIndex(
      chain,
      this.catalogueState(),
      (state, changes) =>
        this.ctx.storage.transactionSync(() => {
          applyCatalogue(this.sql, changes);
          this.setMeta("catalogueState", JSON.stringify(state));
        }),
      () => this.ctx.storage.transactionSync(() => resetCatalogue(this.sql)),
      config.chainId,
    );
    if (previous !== this.meta("catalogueState")) this.notifyCatalogue();
    const range = this.sql
      .exec<{ start: string; end: string }>("SELECT * FROM catalogue_reveal ORDER BY start LIMIT 1")
      .toArray()[0];
    if (range) {
      const rows = this.sql
        .exec<{
          id: string;
          k: string;
        }>(
          "SELECT id,k FROM catalogue WHERE active=1 AND k BETWEEN ? AND ? ORDER BY k LIMIT 20",
          range.start,
          range.end,
        )
        .toArray();
      const keys = rows.flatMap((r) => [
        tokenImageKey(config.chainId, config.collection, r.id, "orig"),
        tokenImageKey(config.chainId, config.collection, r.id, "thumb"),
        ...(hasRowThumbnails(config.chainId, config.collection) ? rowKeys(config, r.id) : []),
      ]);
      if (keys.length) await this.env.MEDIA.delete(keys);
      this.ctx.storage.transactionSync(() => {
        for (const r of rows) {
          this.sql.exec("DELETE FROM token_meta WHERE token_id=?", r.id);
          this.sql.exec("DELETE FROM traits WHERE token_id=?", r.id);
          this.sql.exec("DELETE FROM media WHERE token_id=?", r.id);
          this.sql.exec("INSERT OR REPLACE INTO catalogue_metadata VALUES(?,0)", r.id);
        }
        this.sql.exec("DELETE FROM catalogue_reveal WHERE start=?", range.start);
        if (rows.length === 20 && rows[19]!.k < range.end)
          this.sql.exec(
            "INSERT OR IGNORE INTO catalogue_reveal VALUES(?,?)",
            (BigInt(rows[19]!.k) + 1n).toString().padStart(78, "0"),
            range.end,
          );
      });
    }
  }

  // ------------------------------------------------------------ activity

  private activityWork?: Promise<void>;

  private activityState(): ActivityState | null {
    return JSON.parse(this.meta("activityState") ?? "null") as ActivityState | null;
  }

  /**
   * Reads the chain for this collection's sales, mints and transfers. Reviewed
   * Ethereum ERC-721 collections and CryptoPunks only: an ERC-1155 token can
   * have many holders, which this log does not model.
   */
  private async indexActivity(config: SyncConfig) {
    // Ethereum and Sepolia. On Sepolia only Seaport (the same address) and transfers can appear: no other venue exists there.
    if (!config.media || !usesOrderBooks(config.chainId) || config.standard === "erc1155") return;
    if (this.activityWork || Date.now() - Number(this.meta("activityAttempt") ?? "0") < ACTIVITY_EVERY_MS) return;
    this.setMeta("activityAttempt", String(Date.now()));
    const sink = activitySink(
      this.sql,
      (work) => this.ctx.storage.transactionSync(work),
      (state) => this.setMeta("activityState", JSON.stringify(state)),
    );
    this.activityWork = (async () => advanceActivity(activityChain(this.env, config), config, this.activityState(), sink))()
      .then(() => this.setMeta("activityIssue", ""))
      .catch((error) => this.setMeta("activityIssue", publicMessage(error)))
      .finally(() => {
        this.activityWork = undefined;
      });
    return this.activityWork;
  }

  /** Sales, mints, transfers and burns, newest first. */
  activity(query: ActivityQuery): ActivityPage {
    return readActivity(this.sql, query, this.activityState(), this.meta("activityIssue") || null);
  }

  /** What a page opens its activity list on: sales, or everything for a collection that has had none. */
  recentActivity(limit: number): ActivityPage & { filter: "sale" | "" } {
    const sales = this.activity({ limit, types: ["sale"] });
    return sales.data.length > 0 ? { ...sales, filter: "sale" } : { ...this.activity({ limit }), filter: "" };
  }

  /** The floor and best collection offer over time, from when this book began recording them. */
  floorHistory(since: number): FloorHistory {
    const history = readFloor(this.sql, since);
    if (this.copiesShown()) return history;
    // With OpenSea off for this reader, no point says what OpenSea's floor or offer was.
    const hide = <T extends { floorSource: string | null; floorWei: string | null; bestOfferSource: string | null; bestOfferWei: string | null }>(point: T): T => ({
      ...point,
      ...(point.floorSource === "opensea" ? { floorWei: null, floorSource: null } : {}),
      ...(point.bestOfferSource === "opensea" ? { bestOfferWei: null, bestOfferSource: null } : {}),
    });
    return { ...history, before: history.before && hide(history.before), points: history.points.map(hide) };
  }

  // Venue predicates are built exclusively from fixed SQL and the validated venue switches.
  // Stored orders stay in their original tables and under their existing writers.
  private orderVenueSql(alias = ""): string {
    const clauses = [];
    for (const venue of ["native", "opensea"] as const) {
      if (!venueEnabled(this.env, venue)) clauses.push(`${alias}source != '${venue}'`);
    }
    for (const version of ["v2", "v4"] as const) {
      if (!venueEnabled(this.env, `nftx-${version}`)) {
        clauses.push(`(${alias}source != 'nftx' OR ${alias}id NOT GLOB 'nftx:${version}*')`);
      }
    }
    return clauses.join(" AND ") || "1";
  }

  private poolVenueSql(alias = ""): string {
    const v2 = venueEnabled(this.env, "nftx-v2");
    const v4 = venueEnabled(this.env, "nftx-v4");
    if (v2 && v4) return "1";
    if (!v2 && !v4) return "0";
    return `${alias}pool_id ${v4 ? "=" : "!="} 'v4'`;
  }

  /** Listed or pooled token IDs. Takes the time in seconds. */
  private purchasableSql(): string {
    return `SELECT token_id FROM orders WHERE side = 'ask' AND token_id IS NOT NULL
      AND (expires_at IS NULL OR expires_at > ?) AND ${this.orderVenueSql()}
      UNION SELECT token_id FROM pool_tokens WHERE ${this.poolVenueSql()}`;
  }

  catalogue(query: Browse) {
    const snapshot = this.storedLiquidity();
    const curves = snapshot ? this.poolCurves() : [];
    // Only a pool with a current quote prices its NFTs, and never at spot.
    const priced = this.pricedPools();
    const prices = (snapshot?.pools ?? []).flatMap((pool) => {
      if (pool.status !== "available" || !priced.has(pool.id)) return [];
      const estimate = curves.find((c) => c.poolId === pool.id && c.kind === "specific")?.totalsWei[0];
      return estimate ? [{ poolId: pool.id, priceWei: estimate, kind: "estimate" as const, asOf: snapshot!.asOf }] : [];
    });
    const ident = this.ident();
    const market = this.env.operatorMarket;
    const pin = market?.pins.find(pin => pin.chainId === ident.chainId && pin.address === ident.collection);
    const checkoutPools = market ? collectionCapabilities({
      chainId: ident.chainId, address: ident.collection, status: pin?.status, standard: pin?.standard, operatorFee: market,
    }).nftxPurchasePoolIds : undefined;
    const page = readCatalogue(this.sql, this.catalogueState(), query, this.meta("catalogueIssue") || null, prices, checkoutPools, this.orderVenueSql(), this.poolVenueSql("pt."), !this.copiesShown());
    if (page.data.length) {
      const missing = page.data.filter((row) => row.traits === null).map((row) => row.tokenId);
      if (missing.length)
        this.sql.exec(
          `UPDATE catalogue_metadata SET due=-1 WHERE due=0 AND id IN (${missing.map(() => "?").join(",")})`,
          ...missing,
        );
    }
    return { ...page, version: this.meta("catalogueVersion") ?? "0", validUntil: earliest(this.pricesValidUntil(), ...page.data.map((t) => t.ask?.expiresAt ? t.ask.expiresAt * 1000 : null)) };
  }

  async findToken(config: SyncConfig, id: string) {
    const query = { limit: 1, id };
    const page = this.catalogue(query);
    if (page.data.length) return { item: page.data[0], status: "found" as const };
    const state = this.catalogueState();
    if (!state) return { item: null, status: "indexing" as const };
    if (state.complete && state.mode !== "erc721-events") return { item: null, status: "missing" as const };
    if (state.mode === "erc1155-events")
      return { item: null, status: state.complete ? ("missing" as const) : ("indexing" as const) };
    const chain = chainReader(this.env, config);
    try {
      const holding = await chain.exact(state, id);
      if (
        (await chain.block(state.tip.n)).hash !== state.tip.hash ||
        this.meta("catalogueState") !== JSON.stringify(state)
      )
        return { item: null, status: "indexing" as const };
      if (!holding?.owner) return { item: null, status: "missing" as const };
      this.ctx.storage.transactionSync(() => applyCatalogue(this.sql, { holdings: [holding], reveals: [] }));
      return { item: this.catalogue(query).data[0], status: "found" as const };
    } catch {
      return { item: null, status: "unknown" as const };
    }
  }

  /** Applies a batch of events, then pushes the new depth to every socket. */
  async apply(input: ApplyInput, extra: { tokenSets?: { id: string; tokenIds: string[] }[]; fromListener?: boolean; openSeaListingsRead?: true; openSeaNextCursor?: string | null; sellRead?: SellSource } = {}): Promise<ApplyResult> {
    const bookTs = Date.now();
    const bps = feeBps(this.env);
    const held: string[] = [];
    const refused: { id: string; reason: string }[] = [];
    const gone: { id: string; reason: string }[] = [];
    // Events this apply did not carry out: they are not announced.
    const ignored = new Set<HubEvent>();
    const acceptedForLatency: HubEvent[] = [];
    // Whether this apply admitted a Hub listing: the one write outside a sync that the thin check reads.
    let admittedListing = false;
    let applied = 0;
    let seq = 0;
    const poll = this.operatorBook && input.replace?.source === "opensea" &&
      ((input.replace.side === "ask" && extra.openSeaListingsRead) ||
       (input.replace.side === "bid" && input.replace.collectionOnly && extra.sellRead?.status === "ok"));
    let droppedFromWindow = false;
    if (this.operatorBook && !poll && input.events.some(openSeaEvent)) this.openSeaMutation++;

    this.ctx.storage.transactionSync(() => {
      this.rememberIdent(input);
      if (extra.openSeaListingsRead !== undefined) {
        this.recordOpenSeaListingsRead(extra.openSeaListingsRead, bookTs);
        if (this.env.operatorMarket) this.setMeta("openSeaWindow", JSON.stringify({ nextCursor: extra.openSeaNextCursor }));
      }
      if (extra.sellRead) {
        const previous = this.sellSourceStatus().filter(status => status.venue !== extra.sellRead!.venue);
        this.setMeta("sell-sources", JSON.stringify([...previous, extra.sellRead]));
      }
      // A trait offer's token set, in the same transaction as the offer (order-health.ts cleans up orphans).
      for (const set of extra.tokenSets ?? []) if (!hubOrderHeld(this.sql, set.id)) this.sql.exec("INSERT OR REPLACE INTO offer_token_sets (id, token_ids) VALUES (?, ?)", set.id, JSON.stringify(set.tokenIds));
      // Two kinds of order have one writer each, and an ordinary apply cannot add, replace or remove either:
      // NFTX asks and sell estimates (commitPoolQuotes, with their stored quotes) and Hub orders (admission
      // through publishHubOrder below, and the one rule in order-health.ts for leaving). Neither is replaced
      // by source, written over by id, or removed by id.
      if (poll && input.replace) {
        const ids = input.events.flatMap(event => event.type === "order.upsert" ? [event.order.id] : []);
        // The entire *returned window* succeeded, even when a cursor continues beyond it.
        // Dropping membership says nothing about cancellation outside that window.
        const removed = this.sql.exec(`DELETE FROM orders WHERE source='opensea' AND side=?
          AND (poll_member=1 OR (poll_member IS NULL AND source_ts=0))
          ${input.replace.collectionOnly ? "AND token_id IS NULL" : ""}
          AND id NOT IN (SELECT value FROM json_each(?))`, input.replace.side, JSON.stringify(ids)).rowsWritten;
        droppedFromWindow = input.replace.side === "ask" && removed > 0;
        applied += removed;
        this.setMeta("windowConfirmed:" + input.replace.side, String(bookTs));
      } else if (input.replace && input.replace.source !== "nftx" && input.replace.source !== "native") {
        // Replace the scope atomically. Timestamp comparison cannot distinguish
        // two snapshots applied in the same millisecond.
        applied += this.sql.exec(
          `DELETE FROM orders WHERE source = ? AND side = ?${input.replace.collectionOnly ? " AND token_id IS NULL" : ""}`,
          input.replace.source, input.replace.side,
        ).rowsWritten;
      }
      for (const event of input.events) {
        // absent → live is the only write of a Hub order (order-health.ts publishHubOrder): a held order is never
        // written over (a suspended one would turn live), and a gone one is refused for good.
        if (event.type === "order.upsert" && (event.order.source === "native" || event.order.source === "opensea")
            && !venueEnabled(this.env, event.order.source)) { ignored.add(event); continue; }
        if (reservedForAnotherWriter(event)) { ignored.add(event); continue; }
        if (event.type === "order.upsert" && event.order.source === "native") {
          const order = event.order;
          if (order.maker && !hubOrderState(this.sql, order.id)) {
            const existing = makerExposure(this.sql, order.maker);
            const duplicate = order.side === "ask" && makerExposure(this.sql, order.maker, "ask", order.tokenId ?? undefined).length > 0;
            if (duplicate || existing.length >= MAX_MAKER_ORDERS) {
              refused.push({ id: order.id, reason: duplicate
                ? "Cancel your existing listing for this NFT before listing it again."
                : `Cancel an existing order first. One maker can have up to ${MAX_MAKER_ORDERS} unexpired orders per collection.` });
              this.sql.exec("DELETE FROM offer_token_sets WHERE id = ?", order.id);
              ignored.add(event);
              continue;
            }
          }
          const admittedAt = Number((event.order.payload as { admission?: { block?: string } } | undefined)?.admission?.block);
          const outcome = publishHubOrder(this.sql, event.order.id, event.order.expiresAt, Number.isSafeInteger(admittedAt) ? admittedAt : null);
          if (outcome === "held") { held.push(event.order.id); continue; }
          if (outcome !== "new") { gone.push({ id: event.order.id, reason: outcome.gone }); continue; }
          if (this.env.operatorMarket) this.setMeta("native-health-last-" + event.order.side, event.order.id);
          if (event.order.side === "ask") admittedListing = true;
        }
        // A Hub order leaves the book only by the one rule (order-health.ts: finalized terminal state, expiry,
        // reconciliation), never by an order.remove event. Ingest refuses them; the book ignores any that arrive.
        if (event.type === "order.upsert") {
          const o = event.order;
          const price = BigInt(o.priceWei);
          // Written OpenSea commercial permission is absent. Keep displayed
          // mainnet amounts consistent with the fee-free purchase builder.
          // Other sells (NFTX, punk bids) show the Hub fee the seller's batch
          // would pay; see takerAmounts.
          const chargedBps = input.chainId === 1 && o.source === "opensea" ? 0n : bps;
          let { feeWei, takerWei } = takerAmounts(o.source, o.side, price, chargedBps);
          // A Hub offer carries its exact amounts, as hub-offers.ts computed
          // and checked them (the fee the buyer signed, not today's rate).
          // So does a Hub listing (listings.ts): its signed fee, not FEE_BPS now.
          const exact = o.source === "native" && o.side === "bid" ? hubOfferAmounts(o.payload, price)
            : o.source === "native" ? hubListingAmounts(o.payload, price) : null;
          if (exact) ({ feeWei, takerWei } = exact);
          const payload = o.payload === undefined ? null : JSON.stringify(o.payload);
          // A new offer read refreshes quoteAsOf and the 90-second deadline even at the same price.
          // Leave the side and token indexes alone when the sortable terms are unchanged.
          const renewed = poll && o.source === "opensea" && o.side === "bid" && o.tokenId === null &&
            this.sql.exec(`UPDATE orders SET expires_at=?, source_ts=?, book_ts=?, payload=?
              WHERE id=? AND source='opensea' AND side='bid' AND token_id IS NULL AND poll_member=1
                AND (price_wei, fee_wei, taker_wei, currency, maker) IS (?, ?, ?, ?, ?)
                AND (expires_at, payload) IS NOT (?, ?)`,
              o.expiresAt, o.sourceTs, bookTs, payload, o.id, o.priceWei, feeWei.toString(), takerWei.toString(),
              o.currency, o.maker, o.expiresAt, payload);
          const result = renewed && renewed.rowsWritten ? renewed : this.sql.exec(
            `INSERT ${poll ? "" : "OR REPLACE"} INTO orders
               (id, source, side, token_id, price_wei, fee_wei, taker_wei, taker_sort,
                currency, maker, expires_at, source_ts, book_ts, payload${this.operatorBook ? ", poll_member" : ""})
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${this.operatorBook ? (poll ? ", 1" : ", 0") : ""})
             ${poll ? POLL_UPDATE : ""}`,
            o.id,
            o.source,
            o.side,
            o.tokenId,
            o.priceWei,
            feeWei.toString(),
            takerWei.toString(),
            pad(takerWei),
            o.currency,
            o.maker,
            o.expiresAt,
            o.sourceTs,
            bookTs,
            payload,
          );
          if (poll && !result.rowsWritten) { ignored.add(event); continue; }
          applied += 1;
          if (extra.fromListener || o.source !== "native") this.sample("source", bookTs - o.sourceTs);
          if (extra.fromListener) acceptedForLatency.push(event);
        } else {
          applied += this.sql.exec("DELETE FROM orders WHERE id = ?", event.id).rowsWritten;
          this.sql.exec("DELETE FROM offer_token_sets WHERE id = ?", event.id);
          if (extra.fromListener) {
            if (event.sourceTs > 0) this.sample("source", bookTs - event.sourceTs);
            acceptedForLatency.push(event);
          }
        }
      }
      if (extra.fromListener) {
        this.sample("listener", bookTs - input.sentAt);
        this.afterListenerApply(bookTs, input.sentAt, acceptedForLatency);
      }
      this.sql.exec("DELETE FROM latency WHERE n <= (SELECT MAX(n) FROM latency) - ?", LATENCY_SAMPLES_KEPT);
      seq = this.bumpSeq();
    });

    if (admittedListing) {
      // An admitted Hub listing can be the cheapest listing the thin check reads (pool-quotes.ts), so a
      // pool it leaves more than the limit above the market loses its ask now, as it would at the next
      // sync. The quotes are worked out again from what is stored (no network; commitPoolQuotes stays the
      // only writer), as after a health verdict. That comes before this apply is announced, with nothing
      // awaited since the write above, so no reader and no delta sees the new listing beside an ask it has
      // just taken away.
      const config = this.syncConfig();
      if (config) await this.commitPoolQuotes(config).catch((error) => console.warn("pool quotes after admission:", publicMessage(error)));
      // A commit that changed the pools announced itself under the number after this apply's. This
      // apply's own announcement follows it on the wire, so it takes the next: numbers only ever rise.
      // The book's own count says whether that happened, whatever became of the commit afterwards (it
      // sets the alarm last, and that can fail).
      if (this.seq() !== seq) seq = this.bumpSeq();
    }
    if (!this.operatorBook || this.ctx.getWebSockets().length) this.broadcast({
      type: "delta",
      seq,
      bookTs,
      sentAt: input.sentAt,
      ...(droppedFromWindow ? { listingWindowChanged: true } : {}),
      // A Hub order's signed payload stays in the Worker (public-events.ts). An event the book did not carry
      // out is not announced: a Hub upsert already held or gone (order admission), and any event the book
      // ignored above (an NFTX price, a removal of a Hub order, a write into either's ids).
      events: publicEvents(input.events.filter((e) => !ignored.has(e) && !(e.type === "order.upsert" && (held.includes(e.order.id) || gone.some((g) => g.id === e.order.id))))),
      depth: this.readDepth(DEFAULT_DEPTH),
    });
    await this.scheduleNext();
    // A cancel, a fill, a new cheaper listing, an admitted Hub listing or a new best offer can change what
    // the registry shows between syncs; it hears of it now, never keeping a price the book no longer holds.
    this.reportIfShownChanged();
    return { seq, applied, bookTs, ...(refused.length ? { refused } : {}), ...(held.length ? { held } : {}), ...(gone.length ? { gone } : {}) };
  }

  // ---------------------------------------------------------------- sync

  /**
   * Tells the book what it is and starts its sync loop. May be called as often
   * as you like: it only writes when something changed, and it restarts a
   * loop that has stopped.
   */
  async configure(config: SyncConfig, registryName?: string): Promise<void> {
    // A cron or image request started before a configuration change can arrive
    // at a book after the new Worker removed this collection.
    if (!this.inMarket(config) || (registryName !== undefined && registryName !== this.env.operatorMarket?.registryName)) return;
    const next = JSON.stringify({ ...config, collection: config.collection.toLowerCase() });
    const stored = next !== this.meta("sync");
    if (stored) this.setMeta("sync", next);
    this.rememberIdent(config);
    this.ctx.waitUntil(this.indexCatalogue(config));
    if (this.meta("syncAt") === null) {
      // First time: pretend the last sync was a while ago, by an amount that
      // depends on the address, so the first real one falls somewhere in the
      // next forty seconds and each collection keeps its own slot after that.
      const slot = Number.parseInt(config.collection.slice(2, 10), 16) % SYNC_SPREAD_MS;
      this.setMeta("syncAt", String(Date.now() - SYNC_EVERY_MS + slot));
    }
    await this.scheduleNext();
    // Report on first configuration and when the destination changes. The next sync can be
    // most of a minute away, and the registry may already hold a previous summary.
    const registryKey = this.reportRegistryKey();
    if (stored || (registryKey && !this.meta("reportedShown")?.startsWith(registryKey))) {
      this.ctx.waitUntil(this.reportSummary(JSON.parse(next) as SyncConfig));
    }
  }

  /** One short lease per collection, shared by visitors. Sockets also count as continuing interest. */
  async watchMarket(config: SyncConfig, registryName: string): Promise<void> {
    if (!this.operatorBook || !this.inMarket(config) || this.env.operatorMarket?.registryName !== registryName) return;
    const now = Date.now();
    const until = Number(this.meta("watchUntil") ?? 0);
    if (until <= now + SYNC_EVERY_MS) this.setMeta("watchUntil", String(now + 2 * SYNC_EVERY_MS));
    // A long retention alarm can already exist when a visitor wakes a dormant book.
    if (until <= now || !(await this.loopAlive())) await this.startFirstSync(config, registryName);
  }

  async loopAlive(): Promise<boolean> {
    return (await this.ctx.storage.getAlarm()) !== null;
  }

  /** Stops the sync loop. The book keeps what it holds and still expires orders. */
  async unconfigure(registryName?: string): Promise<void> {
    if (registryName !== undefined && registryName !== this.env.operatorMarket?.registryName) return;
    // The book still knows which collection it is, so its alarm can delete what it holds from OpenSea.
    const config = this.syncConfig();
    if (config) this.sql.exec("INSERT OR IGNORE INTO meta (k, v) VALUES ('ident', ?)", JSON.stringify({ chainId: config.chainId, collection: config.collection.toLowerCase() }));
    this.sql.exec("DELETE FROM meta WHERE k IN ('sync', 'syncAt', 'watchUntil')");
  }

  /** Re-reads every source now, with the book's own settings and credentials. */
  async sync(): Promise<SyncReport> {
    return this.env.operatorMarket ? this.singleOperatorSync(() => this.readMarket()) : this.readMarket();
  }

  private singleOperatorSync(read: () => Promise<SyncReport>): Promise<SyncReport> {
    this.operatorSync ??= Promise.resolve().then(read).finally(() => { this.operatorSync = null; });
    return this.operatorSync;
  }

  /** Confirm configuration and queue the first read without waiting on venues. */
  async startFirstSync(config: SyncConfig, registryName?: string): Promise<void> {
    const market = this.env.operatorMarket;
    if (!market || !this.inMarket(config) || (registryName !== undefined && registryName !== market.registryName)) return;
    await this.configure(config, registryName);
    if (this.operatorSync) return;
    const state = this.firstReadState();
    if (state === "pools") this.startPoolRefresh(config);
    if (state !== "book") return;
    this.ctx.waitUntil(this.singleOperatorSync(() => this.readMarket())
      .catch(error => console.warn("first book sync:", publicMessage(error))));
  }

  firstReadState(): "book" | "pools" | "complete" {
    if (!this.env.operatorMarket) return "book";
    // Older books recorded the floor after a real sync, even when it was empty.
    // configure() alone only wrote a staggered syncAt and cannot satisfy this check.
    if (this.meta("firstMarketRead") === null && !this.sql.exec("SELECT 1 FROM floor_history LIMIT 1").toArray().length) {
      return "book";
    }
    const unread = (["v2", "v4"] as const).filter(version =>
      venueEnabled(this.env, `nftx-${version}`) && this.meta(`firstPoolRead:${version}`) === null);
    if (!unread.length) return "complete";
    // A previous publication can serve a pool that is switched back on.
    const triedAt = this.meta("poolQuotes") !== null ? this.storedLiquidity()?.triedAt : undefined;
    return unread.some(version => triedAt?.[version] == null) ? "pools" : "complete";
  }

  private async readMarket(): Promise<SyncReport> {
    const config = this.syncConfig();
    if (!config || !this.inMarket(config)) return { seq: null, sources: {} };
    const slow = this.env.FORCE_TESTING === "true" || Date.now() - Number(this.meta("slowAt") ?? 0) >= SLOW_EVERY_MS;
    if (slow) this.setMeta("slowAt", String(Date.now()));
    this.ctx.waitUntil(this.indexCatalogue(config));
    this.ctx.waitUntil(this.indexActivity(config));
    // The order, and why (docs/day-1-prices-integration-2026-11-23.md):
    // 1. absorb: market reads applied and published at once, each as it is
    //    applied; the pool asks from stored curves (no network); the registry
    //    told the floor; then the Hub-order health pass, bounded by its own
    //    deadline, so nothing below sees an order it found unfillable.
    // 2. The pool refresh, started in the background and never awaited, so
    //    NFTX cannot hold up a listing read or the next sync. It cannot commit
    //    before its first network read, so it changes nothing the detector reads.
    // 3. Deployment-specific observation of the asks and native orders absorb left.
    // 4. Trait reads.
    // OpenSea is read only for a slug OpenSea has said belongs to this contract (openSeaSlugConfirmed).
    // On an operator's site; Pando's own books read the slugs it chose, as before.
    const sources = this.env.operatorMarket && !(await this.openSeaSlugConfirmed(config)) ? { ...config, openseaSlug: null } : config;
    const epoch = this.openSeaMutation;
    const loaded = await loadSources(this.env, sources, { slow });
    const report = await this.absorb(config, loaded, true, this.operatorBook ? { openSeaEpoch: epoch } : {});
    if (this.env.operatorMarket && this.meta("firstMarketRead") === null) this.setMeta("firstMarketRead", "1");
    this.startPoolRefresh(config);
    this.afterMarketSync(report);
    await this.indexTraits(config).catch((error) => console.warn("traits:", error instanceof Error ? error.message : error));
    return report;
  }

  protected afterMarketSync(_report: SyncReport): void {}

  // ------------------------------------------------------------ pool inventory

  /**
   * Starts a pool refresh unless one is running. Never awaited by the sync,
   * so a slow NFTX or RPC read cannot hold up the next listing read. The
   * guard is held until the refresh has settled, however long that takes.
   */
  private startPoolRefresh(config: SyncConfig): void {
    if (this.poolRefresh || (!venueEnabled(this.env, "nftx-v2") && !venueEnabled(this.env, "nftx-v4"))) return;
    const run: Promise<void> = this.refreshPools(config)
      .catch((error) => console.warn("pool refresh:", publicMessage(error)))
      .finally(() => {
        if (this.poolRefresh === run) this.poolRefresh = null;
      });
    this.poolRefresh = run;
    // Keeps the refresh alive until it settles. Measured locally, it does not
    // delay the next alarm: syncs stayed 60 s apart through a 2-minute refresh.
    this.ctx.waitUntil(run);
  }

  /**
   * Inventory, V2 curves, the V4 head (one NFT), the NFTX sell estimates, then
   * the rest of the V4 curve. Each stage fetches and hands back one write,
   * applied only while the refresh is live; the V4 sizes stage keeps what it
   * fetches batch by batch through `run.apply`. At the deadline the abort
   * signal stops every request in flight and any new one, and a write that
   * comes back later is discarded. The refresh commits once, when the stages
   * end or at the deadline, whichever is first, and then writes nothing more.
   * It settles once its stages have.
   */
  private async refreshPools(config: SyncConfig, deadline = Date.now() + POOL_REFRESH_DEADLINE_MS): Promise<void> {
    const controller = new AbortController();
    const signal = controller.signal;
    const live = () => !signal.aborted && Date.now() <= deadline;
    const run: PoolRun = { live, apply: (write) => { if (!live()) return false; write(); return true; } };
    const stages: [string, (config: SyncConfig, signal: AbortSignal, run: PoolRun) => Promise<PoolWrite>][] = [
      ["pool inventory", (c, s) => this.refreshInventory(c, s)],
      ["pool curves", (c, s) => this.refreshCurves(c, s)],
      ["V4 head", (c, s, r) => this.refreshV4Curve(c, s, r)],
      ["sell estimates", (c, s) => this.refreshSellEstimates(c, s)],
      ["V4 sizes", (c, s, r) => this.extendV4Sizes(c, s, r)],
    ];
    const work = (async () => {
      for (const [name, stage] of stages) {
        if (!live()) {
          console.warn(`pool refresh: deadline passed before ${name}; the next sync tries again`);
          return;
        }
        const write = await stage(config, signal, run).catch((error) => {
          if (live()) console.warn(`${name}:`, publicMessage(error));
          else console.warn(`pool refresh: ${name} stopped at the deadline; nothing written`);
        });
        // Checked and applied with no await between: a write past the deadline is discarded.
        if (typeof write === "function") {
          if (live()) write();
          else console.warn(`pool refresh: ${name} came back after the deadline; discarded`);
        }
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]);
    clearTimeout(timer);
    // From here the refresh is over: nothing it fetches is written.
    controller.abort(new Error("The pool refresh reached its deadline."));
    const seq = await this.commitPoolQuotes(config);
    if (this.env.operatorMarket) {
      for (const version of ["v2", "v4"] as const) {
        const key = `firstPoolRead:${version}`;
        if (venueEnabled(this.env, `nftx-${version}`) && this.meta(key) === null) this.setMeta(key, "1");
      }
    }
    if (seq !== null && this.meta("sync") !== null) await this.reportSummary(config);
    // The single-flight guard is held until the stages have settled.
    await work;
  }

  /** The stored pool summary, without tokens. Null until the first read. */
  private storedLiquidity(includeDisabled = false): Omit<LiquiditySnapshot, "tokens"> | null {
    const raw = this.meta("liquidity");
    if (!raw) return null;
    try {
      const snapshot = JSON.parse(raw) as Omit<LiquiditySnapshot, "tokens">;
      if (includeDisabled || !this.env.operatorMarket) return snapshot;
      return {
        ...snapshot,
        pools: snapshot.pools.filter(pool => venueEnabled(this.env, `nftx-${pool.version}`)),
        errors: snapshot.errors.filter(error => venueEnabled(this.env, `nftx-${error.version}`)),
      };
    } catch {
      return null;
    }
  }

  protected snapshot(includeDisabled = false): LiquiditySnapshot | null {
    const stored = this.storedLiquidity(includeDisabled);
    if (!stored) return null;
    const tokens: Record<string, string[]> = Object.fromEntries(stored.pools.map((pool) => [pool.id, [] as string[]]));
    for (const row of this.sql.exec<{ pool_id: string; token_id: string }>(`SELECT pool_id, token_id FROM pool_tokens WHERE ${includeDisabled ? "1" : this.poolVenueSql()}`)) {
      (tokens[row.pool_id] ??= []).push(row.token_id);
    }
    for (const ids of Object.values(tokens)) ids.sort(byTokenId);
    return { ...stored, tokens };
  }

  /**
   * Re-reads NFTX pools: V2 every sync (every ten minutes while there is no
   * V2 pool), V4 every five minutes (two after a failure). Only tokens that
   * moved are written, so a quiet vault costs nothing beyond the read.
   */
  private async refreshInventory(config: SyncConfig, signal?: AbortSignal): Promise<PoolWrite> {
    // The source carries versions it did not read forward from this inventory.
    const previous = this.pendingInventory ?? this.snapshot(true);
    const now = Date.now();
    const v4Failed = previous?.errors.some((error) => error.version === "v4") ?? false;
    const v4Due = venueEnabled(this.env, "nftx-v4") && (previous?.triedAt.v4 == null || now - previous.triedAt.v4 >= (v4Failed ? V4_INVENTORY_RETRY_MS : V4_INVENTORY_EVERY_MS));
    const noV2 = previous !== null && !previous.pools.some((pool) => pool.version === "v2") && !previous.errors.some((error) => error.version === "v2");
    const v2Due = venueEnabled(this.env, "nftx-v2") && (!noV2 || previous.triedAt.v2 == null || now - previous.triedAt.v2 >= V2_EMPTY_EVERY_MS);
    if (!v2Due && !v4Due) return;
    const next = await readLiquiditySnapshot(withAbort(this.env, signal), config.chainId, config.collection, { v2: v2Due, v4: v4Due, previous });
    // Held until the commit publishes it with the quotes built from it.
    return () => { this.pendingInventory = next; };
  }

  /** The inventory the refresh works from: what it has read and not yet committed, else what is published. */
  private workingLiquidity(): Omit<LiquiditySnapshot, "tokens"> | null {
    if (this.pendingInventory) {
      const { tokens: _tokens, ...summary } = this.pendingInventory;
      return summary;
    }
    return this.storedLiquidity();
  }

  /** Publishes pending inventory: the pool summary and only the token rows that changed. Inside the commit's transaction. */
  private publishInventory(next: LiquiditySnapshot): void {
    const previous = this.snapshot(true);
    const { tokens, ...summary } = next;
    const poolIds = new Set([...Object.keys(previous?.tokens ?? {}), ...Object.keys(tokens)]);
    for (const poolId of poolIds) {
      const before = new Set(previous?.tokens[poolId] ?? []);
      const after = new Set(tokens[poolId] ?? []);
      for (const id of before) if (!after.has(id)) this.sql.exec("DELETE FROM pool_tokens WHERE pool_id = ? AND token_id = ?", poolId, id);
      for (const id of after) if (!before.has(id)) this.sql.exec("INSERT OR IGNORE INTO pool_tokens (pool_id, token_id) VALUES (?, ?)", poolId, id);
    }
    this.setMeta("liquidity", JSON.stringify(summary));
  }

  /**
   * The pool summary the /liquidity API returns, from the last read. With
   * `tokens`, each pool's token IDs are included. Null before the first read.
   */
  async liquidity(options: { tokens?: boolean; curves?: boolean } = {}): Promise<LiquiditySnapshot | LiquidityResource | null> {
    // One publication: inventory, quotes, the revision and (on request) the
    // curves, so a page never pairs a price with another publication's expiry.
    const extra = { revision: this.poolRevision(), ...(options.curves ? { curves: this.poolCurves() } : {}) };
    if (options.tokens) {
      const snapshot = this.withQuotes(this.snapshot());
      return snapshot ? { ...snapshot, ...extra } : null;
    }
    const stored = this.storedLiquidity();
    if (!stored) return null;
    const { object, chainId, collection, asOf, pools, errors } = stored;
    return { ...this.withQuotes({ object, chainId, collection, asOf, pools, errors })!, ...extra };
  }

  /** One page of a pool's stored tokens, or null when the book holds no such pool. */
  async poolTokenPage(poolId: string, offset: number, limit: number): Promise<{ tokenIds: string[]; total: number; asOf: number; priorObservation?: true; nextVenueCursor?: string | null } | null> {
    const stored = this.storedLiquidity();
    const pool = stored?.pools.find(pool => pool.id === poolId);
    if (!stored || !pool) return null;
    const ids = this.sql.exec<{ token_id: string }>("SELECT token_id FROM pool_tokens WHERE pool_id = ?", poolId).toArray().map((row) => row.token_id).sort(byTokenId);
    return { tokenIds: ids.slice(offset, offset + limit), total: ids.length, asOf: pool.priorInventoryAsOf ?? stored.asOf,
      ...(pool.priorInventoryAsOf === undefined ? {} : { priorObservation: true }),
      nextVenueCursor: pool.inventoryNextCursor };
  }

  /** The depth, pool snapshot and V2 curves a collection page is drawn from. */
  async page(ident: BookIdent, limit: number = DEFAULT_DEPTH): Promise<BookPage> {
    this.rememberIdent(ident);
    return {
      depth: this.readDepth(Math.min(Math.max(1, Math.trunc(limit)), MAX_DEPTH)),
      liquidity: this.withQuotes(this.snapshot()),
      curves: this.poolCurves(),
      activity: this.recentActivity(PAGE_ACTIVITY),
    };
  }

  // ------------------------------------------------------------ traits

  /**
   * Reads the traits of listed and pooled NFTs that have none stored yet:
   * the cheapest listings first, then vault inventory. Reviewed collections
   * only, like images. OpenSea's copy is limited per sync so trait reads
   * never crowd out the order book's own OpenSea requests.
   */
  private async indexTraits(config: SyncConfig): Promise<void> {
    if (!config.media) return;
    const now = Date.now();
    const copyFirst = Number(this.meta("traitsCopyUntil") ?? 0) > now;
    const canCopy = Boolean(this.env.OPENSEA_API_KEY) && !this.openSeaGone();
    const wanted = this.sql
      .exec<{ token_id: string }>(
        `SELECT c.token_id FROM (
           SELECT token_id, MIN(taker_sort) AS sort, 0 AS pooled FROM orders
             WHERE side = 'ask' AND token_id IS NOT NULL AND (expires_at IS NULL OR expires_at > ?) AND ${this.orderVenueSql()} GROUP BY token_id
           UNION ALL
           SELECT token_id, NULL AS sort, 1 AS pooled FROM pool_tokens WHERE ${this.poolVenueSql()}
         ) c LEFT JOIN token_meta m ON m.token_id = c.token_id
         WHERE m.token_id IS NULL OR (m.state = 'miss' AND m.retry_at <= ?)
         GROUP BY c.token_id ORDER BY MIN(c.pooled), MIN(c.sort) LIMIT ?`,
        Math.floor(now / 1000),
        now,
        copyFirst && canCopy ? TRAITS_COPY_PER_SYNC : TRAITS_PER_SYNC,
      )
      .toArray()
      .map((row) => row.token_id);
    const budget = copyFirst && canCopy ? TRAITS_COPY_PER_SYNC : TRAITS_PER_SYNC;
    // Reserve a share for the catalogue even when the trading queue stays full.
    const capacity = Math.max(budget - wanted.length, Math.ceil(budget / 3));
    if (capacity > 0) {
      for (const row of this.sql.exec<{ id: string }>(
        "SELECT id FROM catalogue_metadata WHERE due<=? ORDER BY due LIMIT ?",
        now,
        capacity,
      )) {
        if (!wanted.includes(row.id)) {
          if (wanted.length >= budget) wanted.pop();
          wanted.unshift(row.id);
        }
      }
    }
    if (wanted.length === 0) return;
    const collection = { chainId: config.chainId, collection: config.collection, standard: config.standard };
    // One RPC request for every pointer in the batch, not one per token.
    const pointers = copyFirst && canCopy && config.standard !== "punks"
      ? new Map<string, string>()
      : await readTokenPointers(this.env, collection, wanted).catch(() => new Map<string, string>());
    let copies = 0;
    let chainOk = 0;
    let chainFailed = 0;
    const queue = [...wanted];
    const worker = async () => {
      for (let tokenId = queue.shift(); tokenId !== undefined; tokenId = queue.shift()) {
        // A copy is reserved before asking, and released if the chain answered.
        const allowCopy = canCopy && copies < TRAITS_COPY_PER_SYNC;
        if (allowCopy) copies += 1;
        try {
          const result = await resolveTokenTraits(this.env, collection, tokenId, { copyFirst, allowCopy, pointer: pointers.get(tokenId) });
          if (result.origin !== "opensea" && allowCopy) copies -= 1;
          if (result.origin === "chain") chainOk += 1;
          else if (result.origin === "opensea" && !copyFirst) chainFailed += 1;
          this.storeTraits(tokenId, result);
          this.sql.exec("DELETE FROM catalogue_metadata WHERE id=?",tokenId);
        } catch (error) {
          // OpenSea says the item is gone: everything OpenSea-derived for it goes now.
          if (error instanceof OpenSeaGone) await this.purgeOpenSeaItem(tokenId, "gone");
          if (!copyFirst) chainFailed += 1;
          // The copy budget ran out: leave it for the next sync, unrecorded.
          if (canCopy && !allowCopy) continue;
          const permanent = error instanceof MediaError && error.permanent;
          this.sql.exec("UPDATE catalogue_metadata SET due=? WHERE id=?", Date.now() + (permanent ? RETRY_IMPOSSIBLE_TRAITS_MS : RETRY_FAILED_TRAITS_MS),tokenId);
          const note = publicMessage(error);
          this.sql.exec(
            "INSERT OR REPLACE INTO token_meta (token_id, name, state, at, retry_at, note) VALUES (?, NULL, 'miss', ?, ?, ?)",
            tokenId, Date.now(), Date.now() + (permanent ? RETRY_IMPOSSIBLE_TRAITS_MS : RETRY_FAILED_TRAITS_MS), note,
          );
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(TRAITS_CONCURRENCY, wanted.length) }, worker));
    if (!copyFirst && canCopy && chainOk === 0 && chainFailed >= 3) this.setMeta("traitsCopyUntil", String(now + TRAITS_COPY_FIRST_MS));
  }

  private storeTraits(tokenId: string, result: ResolvedTraits): void {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM traits WHERE token_id = ?", tokenId);
      for (const trait of result.traits) {
        this.sql.exec("INSERT OR IGNORE INTO traits (token_id, trait_type, value) VALUES (?, ?, ?)", tokenId, trait.type, trait.value);
      }
      this.sql.exec(
        "INSERT OR REPLACE INTO token_meta (token_id, name, state, at, retry_at, note, confirmed_at) VALUES (?, ?, 'ok', ?, NULL, ?, ?)",
        tokenId, result.name, Date.now(), result.origin, Date.now(),
      );
    });
  }

  /** tokenId → [type, value] pairs for the given purchasable tokens. */
  private traitsByToken(nowSeconds: number): Map<string, [string, string][]> {
    const byToken = new Map<string, [string, string][]>();
    const hidden = this.copiesShown() ? "" : ` AND token_id NOT IN ${COPIED_META}`;
    const read = this.sql.exec<{ token_id: string }>(
      `SELECT token_id FROM token_meta WHERE state = 'ok' AND token_id IN (${this.purchasableSql()})${hidden}`, nowSeconds,
    );
    for (const row of read) byToken.set(row.token_id, []);
    const rows = this.sql.exec<{ token_id: string; trait_type: string; value: string }>(
      `SELECT token_id, trait_type, value FROM traits WHERE token_id IN (${this.purchasableSql()})${hidden} ORDER BY token_id, rowid`, nowSeconds,
    );
    for (const row of rows) byToken.get(row.token_id)?.push([row.trait_type, row.value]);
    return byToken;
  }

  async traitIndex(): Promise<TraitIndex> {
    const ident = this.ident();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const tokens = this.traitsByToken(nowSeconds);
    const counts = this.sql.exec<{ total: number; failed: number }>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN m.state = 'miss' THEN 1 ELSE 0 END), 0) AS failed
       FROM (${this.purchasableSql()}) p LEFT JOIN token_meta m ON m.token_id = p.token_id`, nowSeconds,
    ).one();
    return {
      object: "traits", chainId: ident.chainId, collection: ident.collection, asOf: Date.now(),
      tokens: Object.fromEntries(tokens), read: tokens.size,
      pending: Math.max(0, counts.total - tokens.size - counts.failed), failed: counts.failed,
    };
  }

  // ------------------------------------------------------------ trait offers

  /**
   * Whether every NFT in the collection has had its traits read, so a trait
   * names an exact set. A Hub trait offer is signed for a fixed set of token
   * IDs; an incomplete read would leave NFTs out without the buyer knowing.
   */
  private traitCoverage(): { complete: boolean; total: number; unread: number } {
    const state = this.catalogueState();
    const total = this.sql.exec<{ total: number }>("SELECT total FROM catalogue_stats WHERE id=1").one().total;
    const unread = this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM catalogue c WHERE c.active=1 AND NOT EXISTS (SELECT 1 FROM token_meta m WHERE m.token_id=c.id AND m.state='ok'${this.copiesShown() ? "" : " AND m.note IS NOT 'opensea'"})`,
    ).one().n;
    return { complete: Boolean(state?.complete) && total > 0 && unread === 0, total, unread };
  }

  /** Every trait and how many NFTs in the collection carry it, for the offer form's picker. */
  async offerTraits(): Promise<{ complete: boolean; total: number; unread: number; traits: { type: string; value: string; count: number }[] }> {
    const coverage = this.traitCoverage();
    const traits = this.sql.exec<{ type: string; value: string; n: number }>(
      `SELECT t.trait_type AS type, t.value AS value, COUNT(*) AS n FROM traits t JOIN catalogue c ON c.id = t.token_id
       ${this.copiesShown() ? "" : `WHERE t.token_id NOT IN ${COPIED_META}`}
       GROUP BY t.trait_type, t.value ORDER BY t.trait_type, n DESC, t.value LIMIT 2000`,
    ).toArray().map((r) => ({ type: r.type, value: r.value, count: r.n }));
    return { ...coverage, traits };
  }

  /**
   * The NFTs with one trait, in ID order, as a trait offer names them: every
   * NFT the catalogue has seen, burned ones included, so a burn does not
   * change the set (a burned NFT cannot be sold anyway).
   */
  async traitSet(traitType: string, traitValue: string): Promise<{ complete: boolean; total: number; unread: number; tokenIds: string[] }> {
    const tokenIds = this.sql.exec<{ token_id: string }>(
      `SELECT t.token_id FROM traits t JOIN catalogue c ON c.id = t.token_id WHERE t.trait_type = ? AND t.value = ?${this.copiesShown() ? "" : ` AND t.token_id NOT IN ${COPIED_META}`}`,
      traitType, traitValue,
    ).toArray().map((r) => r.token_id).sort(byTokenId);
    return { ...this.traitCoverage(), tokenIds };
  }

  /** Stores the token IDs a trait offer was signed for. Call before the offer's upsert. */
  async putTokenSet(id: string, tokenIds: string[]): Promise<void> {
    // Only before an order is published: never over the set of an order the book holds (live, suspended or gone).
    if (hubOrderHeld(this.sql, id)) return;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO offer_token_sets (id, token_ids) VALUES (?, ?)", id, JSON.stringify(tokenIds));
      // Sets whose offer has since left the book (expired, replaced), except the one just written.
      this.sql.exec("DELETE FROM offer_token_sets WHERE id != ? AND id NOT IN (SELECT id FROM orders) AND id NOT IN (SELECT id FROM suspended_orders)", id);
    });
  }

  /** The token IDs a trait offer was signed for, or null. */
  async tokenSet(id: string): Promise<string[] | null> {
    const row = this.sql.exec<{ token_ids: string }>("SELECT token_ids FROM offer_token_sets WHERE id = ?", id).toArray()[0];
    return row ? (JSON.parse(row.token_ids) as string[]) : null;
  }

  /** Which of these trait offers can buy this NFT. */
  async setsContaining(tokenId: string): Promise<string[]> {
    return this.sql.exec<{ id: string }>(
      "SELECT s.id FROM offer_token_sets s WHERE EXISTS (SELECT 1 FROM json_each(s.token_ids) j WHERE j.value = ?)",
      tokenId,
    ).toArray().map((r) => r.id);
  }

  /**
   * Listings and pooled NFTs in one list, cheapest first, narrowed by venue,
   * trait and text. Pool estimates require a current chosen-NFT curve.
   */
  async items(filter: ItemFilter, options: { limit: number; offset: number; sort?: ItemSort }): Promise<BookItemList> {
    if (!this.operatorBook || options.offset || options.limit > 100 || filter.q || filter.like) return this.readItems(filter, options);
    const key = JSON.stringify([this.env.operatorMarket, filter, options]);
    const revision = this.browseRevision();
    const cached = this.listingViews.get(key);
    if (cached?.revision === revision && cached.until > Date.now()) return cached.list;
    const list = this.readItems(filter, options);
    if (this.listingViews.size >= 16) this.listingViews.clear();
    this.listingViews.set(key, { revision, list, until: Math.min(Date.now() + 30_000, list.validUntil ?? Infinity) });
    return list;
  }

  private readItems(filter: ItemFilter, options: { limit: number; offset: number; sort?: ItemSort }): BookItemList {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const traits = this.traitsByToken(nowSeconds);
    const listings = this.sql
      .exec<Row>(
        `SELECT id, source, side, token_id, price_wei, fee_wei, taker_wei, currency, expires_at, maker,
         CASE WHEN source='native' THEN payload END AS payload, (${variableAskSql()}) AS variable_price FROM orders o
         WHERE side = 'ask' AND token_id IS NOT NULL AND source != 'nftx' AND (expires_at IS NULL OR expires_at > ?) AND ${this.orderVenueSql('o.')} AND ${bestForToken(Boolean(this.env.operatorMarket), false, this.orderVenueSql('b.'))}
         ORDER BY taker_sort ASC, id ASC`,
        nowSeconds,
        nowSeconds,
      )
      .toArray();
    const all: BookItem[] = listings.map((row) => ({
      ...toLevel(row), object: "item", venue: row.source, tokenId: row.token_id!, poolId: null,
      priceKind: "listing", expiresAt: row.expires_at, traits: null,
    }));
    const snapshot = this.snapshot();
    const curves = this.poolCurves();
    // Only a pool with a current quote prices its NFTs, and never at spot.
    const priced = this.pricedPools();
    for (const pool of snapshot?.pools ?? []) {
      if (pool.status !== "available") continue;
      const price = pool.priorInventoryAsOf === undefined && priced.has(pool.id) ? curves.find((curve) => curve.poolId === pool.id && curve.kind === "specific")?.totalsWei[0] ?? null : null;
      for (const tokenId of snapshot?.tokens[pool.id] ?? []) {
        all.push({
          object: "item", id: `${pool.id}:${tokenId}`, venue: "", source: "nftx", tokenId, poolId: pool.id,
          priceWei: price, feeWei: null, takerWei: price, currency: "ETH",
          priceKind: price ? "estimate" : "unavailable", expiresAt: null, traits: null,
          ...(pool.priorInventoryAsOf === undefined ? {} : { priorObservation: true }),
        });
      }
    }
    for (const item of all) item.venue = venueOf({ source: item.source, poolId: item.poolId, version: item.poolId === "v4" ? "v4" : item.poolId ? "v2" : null });
    const traitsOf = (item: BookItem) => traits.get(item.tokenId);
    const matchesQuery = itemQueryMatcher(filter.q, (id) => all.some((item) => item.tokenId === id));
    const matching = all.filter((item) => itemMatches(item, traitsOf(item), filter, "", null, matchesQuery));
    matching.sort((a, b) => {
      if (options.sort === "token") return byTokenId(a.tokenId, b.tokenId);
      if (a.variablePrice !== b.variablePrice) return a.variablePrice ? 1 : -1;
      if (a.takerWei === null) return b.takerWei === null ? byTokenId(a.tokenId, b.tokenId) : 1;
      if (b.takerWei === null) return -1;
      const x = BigInt(a.takerWei);
      const y = BigInt(b.takerWei);
      return x === y ? byTokenId(a.tokenId, b.tokenId) : (x < y ? -1 : 1) * (options.sort === "high" ? -1 : 1);
    });
    let ranked: BookItem[] = matching;
    if (filter.like) {
      // Most traits shared, then rarer ones, then cheapest; NFTs sharing nothing, or unread, are left out.
      const weights = traitWeights(all.map((item) => traitsOf(item)));
      const target = traits.get(filter.like);
      ranked = [];
      for (const item of matching) {
        if (item.tokenId === filter.like) continue;
        const match = likeness(target, traitsOf(item), weights);
        if (match && match.score > 0) ranked.push({ ...item, match: { ...match, score: Math.round(match.score * 1000) / 1000 } });
      }
      ranked.sort((a, b) => byLikeness(a.match!, b.match!));
    }
    const limit = Math.min(Math.max(1, Math.trunc(options.limit)), MAX_ITEMS_PAGE);
    const offset = Math.max(0, Math.trunc(options.offset));
    const data = ranked.slice(offset, offset + limit).map((item) => {
      const pairs = traitsOf(item);
      return { ...item, traits: pairs ? pairs.map(([type, value]) => ({ type, value })) : null };
    });
    const hasMore = offset + data.length < ranked.length;
    return {
      object: "list", data, total: ranked.length, hasMore, nextCursor: hasMore ? `o:${offset + data.length}` : null,
      facets: facetCounts(all, traitsOf, filter, matchesQuery),
      asOf: Date.now(),
      validUntil: this.pricesValidUntil(),
    };
  }

  /**
   * The buy curves the stored quotes were built from, written with them.
   * Everything a visitor sees (items, catalogue, `/pool-curves`, the page's
   * tiles and sweep) prices from these, so it agrees with `/liquidity` and
   * `/depth`. Empty until the first commit.
   */
  poolCurves(): PoolCurve[] {
    const priced = this.pricedPools();
    return this.curvesFrom("publishedCurves").filter((curve) => priced.has(curve.poolId));
  }

  /**
   * `/pool-curves`: the curves of pools whose stored quote may price them now,
   * the earliest `validUntil` among them, and the publication's revision.
   */
  poolCurveResource(): { curves: PoolCurve[]; validUntil: number | null; revision: number } {
    const quotes = this.storedQuotes();
    const curves = this.poolCurves();
    const until = quotes.filter((quote) => curves.some((curve) => curve.poolId === quote.poolId)).map((quote) => quote.validUntil).filter((at): at is number => at !== null);
    return { curves, validUntil: until.length ? Math.min(...until) : null, revision: this.poolRevision() };
  }

  /** The curves the refresh keeps (its inputs). Never shown until a commit publishes them. */
  private workingCurves(includeDisabled = false): PoolCurve[] {
    return this.curvesFrom("poolCurves", includeDisabled);
  }

  /**
   * Stored curves, working or published, as they may be used now: a V4 curve
   * whose sizes were accepted under other rules, or are too old, is read as
   * its head alone (`v4CurveNow`). This is the one place curves are read from
   * storage, so that holds for the refresh, the commit and every response.
   */
  private curvesFrom(key: string, includeDisabled = false): PoolCurve[] {
    const raw = this.meta(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as PoolCurve[];
      const now = Date.now();
      return Array.isArray(parsed) ? parsed.flatMap(curve =>
        venueEnabled(this.env, `nftx-${curve.version}`) ? [v4CurveNow(curve, now)] : includeDisabled ? [curve] : []) : [];
    } catch {
      return [];
    }
  }

  /**
   * Reads every V2 vault's curve inputs (holdings, both reserves, both fees)
   * at one block, and rebuilds a curve only where they changed. An unchanged
   * vault keeps its previous totals and timestamp. Either way the read
   * succeeded, so the V2 quotes are validated now, in the same write as the
   * curves. Nothing is renewed on the inventory read's spot price alone, and
   * nothing is written when the read fails.
   */
  private async refreshCurves(config: SyncConfig, signal?: AbortSignal): Promise<PoolWrite> {
    if (config.chainId !== 1 || !venueEnabled(this.env, "nftx-v2")) return;
    const stored = this.workingLiquidity();
    const noV2 = stored !== null && !stored.pools.some((pool) => pool.version === "v2") && !this.workingCurves().some((curve) => curve.version === "v2");
    if (noV2 && Date.now() - Number(this.meta("curvesAt") ?? 0) < V2_EMPTY_EVERY_MS) return;
    const short: string[] = [];
    const next = await buildV2Curves(withAbort(this.env, signal), config.chainId, config.collection, this.workingCurves(), short);
    if (next === null) return;
    const validatedAt = Date.now();
    return () => this.ctx.storage.transactionSync(() => {
      this.setMeta("curvesAt", String(validatedAt));
      this.setMeta("poolCurvesShort", JSON.stringify(short));
      this.writeWorkingCurves("v2", next);
      this.markValidated("v2", validatedAt);
    });
  }

  /**
   * The V4 head: NFTX's pool record and one quote for one NFT, the only thing
   * the pool's ask (and so the floor) depends on. It is read after each fresh
   * V4 inventory read (every five minutes) while the curve is complete, and
   * every pass while it is not, so the sizes carry on from it. Validated and
   * written on its own, without waiting for the rest of the curve.
   *
   * The stored curve is carried on, with the head's baseline, when three
   * things hold: the head's state (pool record and one-NFT cost) matches it,
   * its sizes were accepted under today's rules, and it was begun recently
   * enough (`V4_SIZES_REFRESH_MS`). Otherwise the pool has traded, or the
   * curve is from a Worker that kept sizes unchecked, or its sizes are due to
   * be read again, and a new curve is begun from the head. Either way the
   * one-NFT price is written here, from the head alone.
   */
  private async refreshV4Curve(config: SyncConfig, signal?: AbortSignal, run?: PoolRun): Promise<PoolWrite> {
    if (!venueEnabled(this.env, "nftx-v4")) return;
    const stored = this.workingLiquidity();
    const previous = this.workingCurves().find((curve) => curve.poolId === "v4") ?? null;
    const pool = stored?.pools.find((candidate) => candidate.id === "v4" && candidate.status === "available" && candidate.inventoryCount > 0);
    const capabilities = collectionCapabilities({
      chainId: config.chainId, address: config.collection, standard: config.standard, media: config.media,
      forceTesting: this.env.FORCE_TESTING === "true",
    });
    if (!pool || !supportsPoolImpact(capabilities, "v4")) {
      if (previous) return () => this.writeV4Curve(null);
      return;
    }
    const checked = String(stored?.checkedAt.v4 ?? "");
    // A complete curve waits for the next inventory read. One from other rules, or too old to use, reads
    // as incomplete (`v4CurveNow`), so it is looked at on this pass.
    if (previous?.complete && checked === this.meta("v4CurveChecked")) return;
    if (Date.now() < Number(this.meta("v4RetryAt") ?? 0)) return;
    let head: V4Head | null;
    try {
      // Sepolia's pools are priced from the chain (nftx-v4-onchain.ts); Ethereum's by NFTX's quotes, as before.
      head = v4OnChain(config.chainId)
        ? await readOnChainV4Head(withAbort(this.env, signal), config.chainId, config.collection)
        : await readV4Head(withAbort(this.env, signal), config.collection);
    } catch (error) {
      // Up to a minute of spread, so books that failed together (NFTX limits
      // bursts) do not all try again in the same second.
      if (!signal?.aborted) this.setMeta("v4RetryAt", String(Date.now() + V4_INVENTORY_RETRY_MS + Math.floor(Math.random() * 60_000)));
      throw error;
    }
    const validatedAt = Date.now();
    return () => this.ctx.storage.transactionSync(() => {
      if (head === null) {
        // NFTX found no route for even one NFT: the pool cannot supply one.
        this.writeV4Curve(null);
        this.setMeta("v4NoRoute", "1");
      } else {
        const sameState = previous !== null && previous.fingerprint === head.state && previous.totalsWei[0] === head.oneWei;
        // The sizes are carried on only if they were accepted under today's
        // rules and the curve was begun recently enough. A curve stored by an
        // earlier Worker is begun again: the Worker of 23 November's first
        // deploy kept sizes without checking the blocks they were quoted at,
        // and the one before it stored no baseline, so that every V4 pool
        // read "unavailable" after that deploy and would have until it next
        // traded. An old curve is begun again because the head cannot vouch
        // for its sizes for long (`v4SizesCarried`).
        const carried = sameState && v4SizesCarried(previous, Date.now());
        // The baseline is the one read with this head, every time. NFTX's
        // spot price is not among the fields a curve is matched on, so a
        // curve carried on with its old baseline could stay usable, or thin,
        // against a spot price that had moved. The stored one is kept only
        // when the head brings none and the pool's state is the same, whether
        // or not the sizes are carried on.
        const baseWei = head.baseWei ?? (sameState ? previous.baseWei : undefined);
        this.writeV4Curve(carried ? { ...previous, ...(baseWei === undefined ? {} : { baseWei }) } : v4HeadCurve(head, baseWei));
        // A new curve owes nothing to what stopped the last one's sizes.
        if (!carried) this.setMeta("v4SizesRetryAt", "");
        this.setMeta("v4NoRoute", "");
        if (run) run.v4Head = head;
      }
      this.setMeta("v4CurveChecked", checked);
      this.markValidated("v4", validatedAt);
    });
  }

  /**
   * The rest of the V4 curve, carried on from the sizes already held for the
   * head's state, kept batch by batch while the refresh is live. A slow NFTX
   * therefore never restarts the curve from nothing, and never holds up the
   * one-NFT price, which the head stage has already written.
   *
   * When NFTX's answers cannot be vouched for (`extendV4Curve`), or it fails,
   * nothing more is kept and the sizes are left alone for a few minutes, so
   * that a disagreement that lasts is not asked about on every pass.
   */
  private async extendV4Sizes(config: SyncConfig, signal?: AbortSignal, run?: PoolRun): Promise<PoolWrite> {
    const head = run?.v4Head;
    const held = () => this.workingCurves().find((known) => known.poolId === "v4" && known.fingerprint === head?.state);
    const curve = held();
    if (!run || !head || !curve || curve.complete) return;
    if (Date.now() < Number(this.meta("v4SizesRetryAt") ?? 0)) return;
    try {
      const env = withAbort(this.env, signal);
      await extendV4Curve(env, head, curve.totalsWei, Math.min(head.count, CURVE_MAX), (kept, done) =>
        run.apply(() => {
          const current = held();
          if (current) this.writeV4Curve({ ...current, totalsWei: kept, complete: done });
        }), ...(v4OnChain(config.chainId) ? [onChainSizeQuote(env, config.chainId, config.collection, head)] : []));
    } catch (error) {
      // With the same spread as the head's, so books refused together do not all return together.
      if (!signal?.aborted) this.setMeta("v4SizesRetryAt", String(Date.now() + V4_INVENTORY_RETRY_MS + Math.floor(Math.random() * 60_000)));
      throw error;
    }
  }

  /** Replaces the stored V4 curve at the point where its head or sizes are accepted. */
  private writeV4Curve(curve: PoolCurve | null): void {
    this.writeWorkingCurves("v4", curve ? [curve] : []);
  }

  /** Replaces only the version that was read, keeping other stored inputs. */
  private writeWorkingCurves(version: PoolCurve["version"], next: PoolCurve[]): void {
    const previous = this.workingCurves(true);
    this.setMeta("poolCurves", JSON.stringify(
      version === "v2" ? [...next, ...previous.filter(curve => curve.version === "v4")]
        : [...previous.filter(curve => curve.version === "v2"), ...next],
    ));
  }

  /** NFTX sell estimates, read in the pool refresh, never on the market path. */
  private async refreshSellEstimates(config: SyncConfig, signal?: AbortSignal): Promise<PoolWrite> {
    const results = await loadSellEstimates(withAbort(this.env, signal), config);
    if (results.length === 0) return;
    return this.sellEstimatesWrite(results);
  }

  /**
   * The write for sell results: each venue's estimates (with their own
   * expiry) and its status, stored as inputs for commitPoolQuotes. A venue
   * that failed keeps no estimate, so its previous price never looks live.
   */
  private sellEstimatesWrite(results: LoadedSource[]): () => void {
    return () => this.ctx.storage.transactionSync(() => {
      const stored = this.storedSellEstimates();
      const statuses = this.sellSourceStatus();
      for (const result of results) {
        const venue = SELL_SOURCE_VENUES[result.name];
        if (result.events === undefined) delete stored[result.name];
        else stored[result.name] = result.events;
        if (!venue) continue;
        const state: SellSource = { venue, status: result.events === undefined ? "unavailable" : "ok", asOf: Date.now() };
        if (result.events === undefined) state.message = result.error ?? "The venue could not be read.";
        const index = statuses.findIndex((known) => known.venue === venue);
        if (index >= 0) statuses[index] = state;
        else statuses.push(state);
      }
      this.setMeta("sellEstimates", JSON.stringify(stored));
      if (this.env.operatorMarket) {
        this.setMeta("pending-pool-sell-sources", JSON.stringify(statuses.filter(status => status.venue !== "opensea")));
      } else this.setMeta("sell-sources", JSON.stringify(statuses));
    });
  }

  protected storedSellEstimates(): Record<string, HubEvent[]> {
    try {
      const parsed = JSON.parse(this.meta("sellEstimates") ?? "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  /**
   * Claims the per-book offers-resync slot unless offers were read or resynced
   * within `OFFERS_RESYNC_MIN_INTERVAL_MS` (including by the minute poll), or
   * another offers resync is already in flight.
   */
  async reserveOffersResync(): Promise<{ allowed: true } | { allowed: false; seq: number; retryAfterMs: number }> {
    const now = Date.now();
    if (this.offersResyncInFlightUntil > now) {
      return { allowed: false, seq: this.seq(), retryAfterMs: Math.max(1_000, this.offersResyncInFlightUntil - now) };
    }
    const lastRead = Math.max(Number(this.meta("offersReadAt") ?? 0), Number(this.meta("offersResyncAt") ?? 0));
    const elapsed = now - lastRead;
    if (lastRead > 0 && elapsed < OFFERS_RESYNC_MIN_INTERVAL_MS) {
      return { allowed: false, seq: this.seq(), retryAfterMs: OFFERS_RESYNC_MIN_INTERVAL_MS - elapsed };
    }
    this.offersResyncInFlightUntil = now + OFFERS_RESYNC_LEASE_MS;
    this.setMeta("offersResyncAt", String(now));
    return { allowed: true };
  }

  /**
   * Claims the per-book slot for a listener-triggered full resync unless the
   * minute poll or another listener full resync ran within
   * `FULL_RESYNC_MIN_INTERVAL_MS`. Reconnects and `order_revalidate` bursts
   * across all books are thereby bounded by the Worker, not only the listener.
   */
  async reserveFullResync(): Promise<{ allowed: true } | { allowed: false; seq: number; retryAfterMs: number }> {
    const now = Date.now();
    const last = Math.max(Number(this.meta("syncAt") ?? 0), Number(this.meta("fullResyncAt") ?? 0));
    const elapsed = now - last;
    if (last > 0 && elapsed >= 0 && elapsed < FULL_RESYNC_MIN_INTERVAL_MS) {
      return { allowed: false, seq: this.seq(), retryAfterMs: FULL_RESYNC_MIN_INTERVAL_MS - elapsed };
    }
    this.setMeta("fullResyncAt", String(now));
    return { allowed: true };
  }

  /** Releases the in-flight lease once an offers resync settles. */
  async releaseOffersResync(): Promise<void> {
    this.offersResyncInFlightUntil = 0;
  }

  /**
   * Applies what was read from each source. `registered` is false for a
   * collection read by hand that the registry does not hold: its book is
   * filled, and nothing is reported or fetched on its behalf.
   *
   * Listener-triggered resyncs pass `advanceSyncAt: false` so they never hold
   * off the minute poll (`sync()` and its pool refresh and
   * trait reads), `offersOnly: true` for offers-only resyncs to skip unrelated
   * pool/health/afterSync work, and `preserveOffersOnError: true` so a
   * transient 429 on a resync does not wipe still-fresh offers.
   */
  async absorb(
    config: SyncConfig,
    loadedSources: LoadedSource[],
    registered: boolean,
    options: AbsorbOptions = {},
  ): Promise<SyncReport> {
    const advanceSyncAt = options.advanceSyncAt ?? true;
    const offersOnly = options.offersOnly ?? false;
    const preserveOffersOnError = options.preserveOffersOnError ?? false;
    const overtaken = () => options.openSeaEpoch !== undefined && options.openSeaEpoch !== this.openSeaMutation;
    let loaded = overtaken() ? loadedSources.filter(source => !source.name.startsWith("opensea")) : loadedSources;
    if (registered && advanceSyncAt) this.setMeta("syncAt", String(Date.now()));
    const report: SyncReport = { seq: null, sources: {} };
    // NFTX sell estimates are pool reads: stored as inputs and written into the
    // book only by commitPoolQuotes (normally from the pool refresh).
    const sells = loaded.filter((source) => isSellEstimate(source.name));
    if (sells.length) this.sellEstimatesWrite(sells)();
    for (const sell of sells) report.sources[sell.name] = sell.events === undefined ? { error: sell.error ?? "failed" } : { events: sell.events.length };
    loaded = loaded.filter((source) => !isSellEstimate(source.name));
    const statuses = this.sellSourceStatus();
    const preservedVenues = new Set<SellSource["venue"]>();
    let operatorOfferRead: SellSource | undefined;
    let statusUpdated = false;
    for (const source of loaded) {
      const venue = SELL_SOURCE_VENUES[source.name];
      if (!venue) continue;
      const index = statuses.findIndex((known) => known.venue === venue);
      const existing = index >= 0 ? statuses[index] : undefined;
      if (!this.env.operatorMarket && preserveOffersOnError && source.name === "opensea-offers" && source.events === undefined && existing?.status === "ok") {
        // Keep the last good offers and original `asOf` untouched while still
        // within their normal freshness window; if refreshes stay broken past
        // 90 s, `sellSourceStatus()` marks them stale and the minute poll wipes.
        preservedVenues.add(venue);
        continue;
      }
      const state: SellSource = { venue, status: source.events === undefined ? "unavailable" : "ok", asOf: Date.now() };
      if (source.events === undefined) state.message = source.error ?? "The venue could not be read.";
      if (this.env.operatorMarket && source.name === "opensea-offers") {
        operatorOfferRead = state;
        continue;
      }
      if (index >= 0) statuses[index] = state;
      else statuses.push(state);
      statusUpdated = true;
    }
    if (statusUpdated) this.setMeta("sell-sources", JSON.stringify(statuses));

    // OpenSea said the collection is gone: everything OpenSea-derived for it goes now. A read that
    // succeeds again lets OpenSea's copy be used again.
    if (loaded.some(source => source.gone)) {
      await this.purgeOpenSeaCollection("gone");
      await registryFor(this.env).clearOpenSea(collectionKey(config), "gone").catch(() => undefined);
      if (this.operatorBook) loaded = loaded.filter(source => !source.name.startsWith("opensea"));
    } else if (loaded.some(source => source.name === "opensea" && source.events !== undefined)) {
      this.sql.exec("DELETE FROM meta WHERE k = 'openSeaGone'");
    }
    for (const source of loaded) {
      if (overtaken() && source.name.startsWith("opensea")) continue;
      if (source.events === undefined) {
        report.sources[source.name] = { error: source.error ?? "failed" };
        if (source.name === "opensea") {
          this.recordOpenSeaListingsRead(false, Date.now());
          // A read failure changes the feed status without applying an order batch.
          if (this.ctx.getWebSockets().length > 0) this.broadcast({ type: "snapshot", depth: this.readDepth(DEFAULT_DEPTH) });
        }
        if (source.name === "opensea-offers" && !preservedVenues.has("opensea")) {
          // A failed offer feed must not leave its previous offers looking live.
          const removed = await this.apply({
            chainId: config.chainId, collection: config.collection, sentAt: Date.now(), events: [],
            replace: { source: "opensea", side: "bid", collectionOnly: true },
          }, { sellRead: operatorOfferRead });
          report.seq = removed.seq;
        }
        continue;
      }
      const applied = await this.apply({
        chainId: config.chainId,
        collection: config.collection,
        events: source.events,
        sentAt: Date.now(),
        replace: source.replace,
      }, { openSeaListingsRead: source.name === "opensea" ? true : undefined, openSeaNextCursor: source.nextCursor,
        sellRead: source.name === "opensea-offers" ? operatorOfferRead : undefined });
      // Publish freshness only after replacing this feed’s orders.
      if (source.name === "punks") {
        this.setMeta("feedReadAt", JSON.stringify({ ...this.feedReadAt(), [source.name]: Date.now() }));
      }
      if (source.name === "opensea-offers") {
        this.setMeta("offersReadAt", String(Date.now()));
      }
      report.seq = applied.seq;
      report.sources[source.name] = { events: source.events.length };
    }

    if (!offersOnly) {
      const asks = await this.commitPoolQuotes(config);
      if (asks !== null) report.seq = asks;
    }

    if (registered) {
      if (offersOnly) {
        // Offers-only resyncs skip the Hub-order health pass and afterSync
        // (stats/floor history/media prewarm) and report only when shown prices changed.
        await this.requestReport("ifChanged", config).catch((error) => console.error("summary report:", error));
      } else {
        // The registry hears this read's floor at once: the health pass below never delays it. A suspended
        // Hub order is never counted (it is not in `orders`); one this pass is about to suspend can be, for at
        // most the pass's deadline, and its suspension then reaches the registry through applyHealth.
        await this.reportSummary(config).catch((error) => console.error("summary report:", error));
        // Hub order health (order-health.ts), bounded by its own deadline. Before market observers and the
        // pool refresh (sync), so neither sees an order this pass finds can no longer fill.
        const health = venueEnabled(this.env, "native") && await hubOrderHealth(this.sql, this.env, config, (verdicts) => this.applyHealth(verdicts))
          .catch((error) => { const message = publicMessage(error); console.warn("order health:", message); return { error: message }; });
        if (health) report.sources["hub-orders"] = health;
        // An unread pass can leave every order untouched while changing what a
        // visitor knows about the last recorded floor and available inventory.
        if (this.env.operatorMarket && this.ctx.getWebSockets().length) {
          this.broadcast({ type: "snapshot", depth: this.readDepth(DEFAULT_DEPTH) });
        }
        await this.afterSync(config).catch((error) => console.error("after sync:", error));
      }
    }
    return report;
  }

  private async afterSync(config: SyncConfig): Promise<void> {
    const key = collectionKey(config);
    const registry = registryFor(this.env);
    const summary = this.summary();
    // Once every source has been applied and the Hub-order health pass has run, so a half-read book, or a
    // Hub listing that pass found unfillable, is never recorded. The floor is the header's: the cheapest
    // ask. The offer is collection-wide. A venue that failed this minute keeps its last offer; see recordFloor.
    const unreadable = this.sellSourceStatus().filter((state) => state.status === "unavailable" || state.status === "stale").map((state) => state.venue);
    recordFloor(this.sql, Date.now(), summary, unreadable);

    const statsAt = Number(this.meta("statsAt") ?? 0);
    if (config.openseaSlug && this.env.OPENSEA_API_KEY && this.slugTrusted(config) && Date.now() - statsAt > STATS_EVERY_MS) {
      this.setMeta("statsAt", String(Date.now()));
      try {
        const stats = await fetchCollectionStats(this.env, config.openseaSlug);
        await registry.reportStats(key, { ...stats, statsAt: Date.now() });
      } catch (error) {
        if (error instanceof OpenSeaGone) {
          await this.purgeOpenSeaCollection("gone");
          await registry.clearOpenSea(key, "gone");
        }
        console.warn(`statistics for ${config.openseaSlug}:`, error instanceof Error ? error.message : error);
      }
    }
    await this.confirmOpenSeaDetails(config, key).catch((error) => console.warn("OpenSea details:", publicMessage(error)));
    // Names, traits and pictures held from OpenSea's copy are confirmed against OpenSea's own list.
    await this.confirmOpenSeaItems(config).catch((error) => console.warn("OpenSea item confirmation:", publicMessage(error)));

    if (!config.media) return;
    this.forgiveMissesIfGatewaysChanged();
    const wanted = this.sql
      .exec<{ token_id: string }>(
        `SELECT o.token_id FROM orders o LEFT JOIN media m ON m.token_id = o.token_id
         WHERE o.side = 'ask' AND o.token_id IS NOT NULL AND m.token_id IS NULL AND ${this.orderVenueSql('o.')}
         GROUP BY o.token_id ORDER BY MIN(o.taker_sort) ASC LIMIT ?`,
        PREWARM_LOOK,
      )
      .toArray()
      .slice(0, PREWARM_PER_SYNC)
      .map((row) => row.token_id);
    await Promise.allSettled([...wanted.map((tokenId) => this.ensureImage(tokenId)), this.ensureLogo()]);
  }

  /** Records when a version's stored curves were last confirmed or rebuilt. Called only inside a stage's write. */
  private markValidated(version: "v2" | "v4", at: number): void {
    this.setMeta("poolValidatedAt", JSON.stringify({ ...this.validatedAt(), [version]: at }));
  }

  private validatedAt(): { v2: number | null; v4: number | null } {
    try {
      const parsed = JSON.parse(this.meta("poolValidatedAt") ?? "{}") as { v2?: unknown; v4?: unknown };
      const read = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);
      return { v2: read(parsed.v2), v4: read(parsed.v4) };
    } catch {
      return { v2: null, v4: null };
    }
  }

  /**
   * Every stored pool's one-NFT quote, worked out from what is stored (no
   * network): curves, baselines, when they were last validated, the cheapest
   * live listing and the NFTX fee. A book with no configuration quotes no V4 pool.
   */
  private computeQuotes(config: SyncConfig | null = this.syncConfig()): PoolQuote[] {
    const stored = this.workingLiquidity();
    if (!stored) return [];
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    // Only listings from a feed read successfully a short while ago (and the
    // book's own Hub listings) can mark a pool thin. During a feed outage that
    // check is skipped and the pool's own baseline decides.
    const feeds = this.feedReadAt();
    const fresh = (Object.keys(LISTING_FEED_FRESH_MS) as ("opensea" | "punks")[]).filter((feed) => now - (feeds[feed] ?? 0) <= LISTING_FEED_FRESH_MS[feed]);
    const cheapest = this.sql.exec<{ taker_wei: string }>(
      `SELECT taker_wei FROM orders WHERE side = 'ask' AND (source = 'native' OR source IN (${fresh.map(() => "?").join(", ") || "''"}))
         AND (expires_at IS NULL OR expires_at > ?) AND ${NOT_LEGACY} AND ${this.orderVenueSql()} AND NOT (${variableAskSql()})
       ORDER BY taker_sort ASC LIMIT 1`, ...fresh, nowSeconds,
    ).toArray()[0];
    const capabilities = config ? collectionCapabilities({
      chainId: config.chainId, address: config.collection, standard: config.standard, media: config.media,
      forceTesting: this.env.FORCE_TESTING === "true",
    }) : null;
    let short: string[] = [];
    try {
      short = JSON.parse(this.meta("poolCurvesShort") ?? "[]");
    } catch { /* Treated as none. */ }
    if (this.meta("v4NoRoute") === "1") short = [...short, "v4"];
    const quotes = poolQuotes({
      pools: stored.pools.filter(pool => venueEnabled(this.env, `nftx-${pool.version}`)),
      curves: this.workingCurves(), short,
      cheapestListingWei: cheapest ? BigInt(cheapest.taker_wei) : null,
      // A test network's listings are the operator's demonstration prices, not a market (pool-quotes.ts).
      ...(config && isTestnet(config.chainId) ? { listingComparison: false } : {}),
      nftxFeeBps: nftxFeeBps(this.env),
      validatedAt: this.validatedAt(), now,
      notQuoted: pool => v4PoolQuoteBlocker(pool, capabilities, config?.standard, Boolean(this.env.operatorMarket)),
    });
    if (!this.env.operatorMarket) return quotes;
    return this.inventoryBoundQuotes(quotes, stored, now);
  }

  private inventoryBoundQuotes(quotes: PoolQuote[], inventory: Omit<LiquiditySnapshot, "tokens"> | null, now: number): PoolQuote[] {
    return quotes.map(q => {
      if (q.validUntil === null) return q;
      if (inventoryStatus(inventory, q.version, now) !== "ok") {
        return { ...q, status: "unavailable", oneWei: null, takerWei: null, validUntil: null,
          reason: "A current pool inventory is required to compare prices." };
      }
      return { ...q, validUntil: Math.min(q.validUntil, inventoryValidUntil(inventory, q.version)) };
    });
  }

  /** When each listing feed was last read successfully (Unix ms). */
  private feedReadAt(): Partial<Record<"opensea" | "punks", number>> {
    try {
      return JSON.parse(this.meta("feedReadAt") ?? "{}");
    } catch {
      return {};
    }
  }

  /**
   * The stored quotes, as the last commit wrote them, with the one rule
   * applied on read: a quote past its `validUntil` is served as unavailable
   * (stale). Its ask expired at the same instant.
   */
  private storedQuotes(now = Date.now()): PoolQuote[] {
    let quotes: PoolQuote[] = [];
    try {
      const parsed = JSON.parse(this.meta("poolQuotes") ?? "[]");
      if (Array.isArray(parsed)) quotes = parsed;
    } catch { /* None stored. */ }
    if (this.env.operatorMarket) quotes = this.inventoryBoundQuotes(quotes.filter(quote => venueEnabled(this.env, `nftx-${quote.version}`)), this.storedLiquidity(), now);
    // On an operator's site a V4 quote says, while the head waits to retry, that its latest head read
    // failed: the page then says the read failed rather than that it is still being read, and names
    // no floor from it even while the previous quote has time left.
    const v4Failed = Boolean(this.env.operatorMarket) && Number(this.meta("v4RetryAt") ?? 0) > now;
    return quotes.map((quote): PendingQuoteRead => {
      const shown = quote.validUntil !== null && quote.validUntil <= now
        ? { ...quote, status: "unavailable" as const, oneWei: null, takerWei: null, validUntil: null, reason: `The pool's quote is stale: it was valid until ${new Date(quote.validUntil).toISOString()}.` }
        : quote;
      return v4Failed && quote.version === "v4" ? { ...shown, readFailed: true } : shown;
    });
  }

  private nextOrderExpiry(): number | null {
    return this.sql.exec<{ at: number | null }>("SELECT MIN(expires_at) * 1000 AS at FROM orders WHERE expires_at > ?", Math.floor(Date.now() / 1000)).one().at;
  }

  private pricesValidUntil(): number | null {
    const until = this.browsingQuotes().map(quote => quote.validUntil).filter((at): at is number => at !== null);
    return earliest(this.operatorBook ? this.nextOrderExpiry() : null, ...until);
  }

  private browsingQuotes(): PoolQuote[] {
    return this.storedQuotes().filter(q => q.status === "usable" || (!this.env.operatorMarket && q.status === "thin"));
  }

  private pricedPools(): Set<string> {
    return new Set(this.browsingQuotes().map(quote => quote.poolId));
  }

  /** A selected-token basket can be compared only with the specific-redemption price. */
  basketComparison(poolId: string) {
    const quote = this.browsingQuotes().find(q => q.poolId === poolId && q.kind === "specific");
    return quote ? { priceWei: quote.takerWei, validUntil: quote.validUntil } : undefined;
  }

  /** Adds each pool's stored `quote`. Every pool has one: `pending` before its first commit. */
  private withQuotes<T extends { pools: LiquiditySnapshot["pools"] }>(resource: T | null): T | null {
    if (!resource) return null;
    const quotes = this.storedQuotes();
    return { ...resource, pools: resource.pools.map((pool) => ({ ...pool, quote: quotes.find((known) => known.poolId === pool.id) ?? pendingQuote(pool) })) };
  }

  /**
   * The only writer of the stored quotes, the published curves and the NFTX
   * asks. It works them out from the stored inputs (no network) and writes
   * all three in one transaction, so `/liquidity`, `/depth` and everything
   * priced from the published curves agree. Returns the new sequence number,
   * or null when nothing changed.
   */
  private async commitPoolQuotes(config: SyncConfig): Promise<number | null> {
    const inventory = this.pendingInventory;
    const quotes = this.computeQuotes(config);
    const curves = this.workingCurves();
    const nowSeconds = Math.floor(Date.now() / 1000);
    // The NFTX sell estimates, each until its own expiry.
    const storedSells = Object.entries(this.storedSellEstimates())
      .filter(([name]) => venueEnabled(this.env, SELL_SOURCE_VENUES[name]!))
      .flatMap(([, events]) => events);
    const sells = storedSells.filter((event): event is Extract<HubEvent, { type: "order.upsert" }> =>
      event.type === "order.upsert" && event.order.source === "nftx" && event.order.side === "bid" && (event.order.expiresAt === null || event.order.expiresAt > nowSeconds));
    const events: HubEvent[] = [...poolAskEvents(quotes), ...sells];
    const nftxBps = nftxFeeBps(this.env);
    const asksKey = poolAsksKey(events, nftxBps);
    const key = asksKey + JSON.stringify({ quotes, curves, inventory: inventory?.asOf ?? null });
    const held = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM orders WHERE source = 'nftx'").one().n;
    // A book that has never written NFTX orders holds none: the same as an empty set.
    const asksChanged = asksKey !== (this.meta("poolAsksKey") ?? poolAsksKey([], nftxBps)) || held !== events.length;
    const pendingSells = this.env.operatorMarket ? this.meta("pending-pool-sell-sources") : null;
    if (!asksChanged && key === this.meta("poolQuotesKey") && !inventory && pendingSells === null) return null;
    const publish = () => {
      if (inventory) this.publishInventory(inventory);
      if (pendingSells) {
        // Sell status and the orders it describes become visible together.
        const openSea = this.sellSourceStatus().filter(status => status.venue === "opensea");
        this.setMeta("sell-sources", JSON.stringify([...openSea, ...JSON.parse(pendingSells) as SellSource[]]));
        this.sql.exec("DELETE FROM meta WHERE k = 'pending-pool-sell-sources'");
      }
      this.setMeta("poolQuotes", JSON.stringify(quotes));
      this.setMeta("publishedCurves", JSON.stringify(curves));
      this.setMeta("poolQuotesKey", key);
      // Bumped with every publication, so a page can pair two responses only from the same one.
      this.setMeta("poolRevision", String(Number(this.meta("poolRevision") ?? 0) + 1));
    };
    if (!asksChanged) {
      // The quotes or inventory moved but no order did: one write, no depth change.
      this.ctx.storage.transactionSync(publish);
      this.pendingInventory = null;
      if (this.env.operatorMarket && (inventory || pendingSells)) {
        this.broadcast({ type: "snapshot", depth: this.readDepth(DEFAULT_DEPTH) });
      }
      return null;
    }
    const bookTs = Date.now();
    let seq = 0;
    this.ctx.storage.transactionSync(() => {
      publish();
      this.sql.exec("DELETE FROM orders WHERE source = 'nftx'");
      for (const event of events) {
        if (event.type !== "order.upsert") continue;
        const o = event.order;
        const { feeWei, takerWei } = nftxTakerAmounts(o.side, BigInt(o.priceWei), nftxBps);
        this.sql.exec(
          `INSERT OR REPLACE INTO orders
             (id, source, side, token_id, price_wei, fee_wei, taker_wei, taker_sort,
              currency, maker, expires_at, source_ts, book_ts, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          o.id, o.source, o.side, o.tokenId, o.priceWei, feeWei.toString(), takerWei.toString(), pad(takerWei),
          o.currency, o.maker, o.expiresAt, o.sourceTs, bookTs, JSON.stringify(o.payload ?? null),
        );
      }
      this.setMeta("poolAsksKey", asksKey);
      seq = this.bumpSeq();
    });
    this.pendingInventory = null;
    this.broadcast({ type: "delta", seq, bookTs, sentAt: bookTs, events, depth: this.readDepth(DEFAULT_DEPTH) });
    await this.scheduleNext();
    return seq;
  }

  /** The revision of the last publication, which /liquidity and /pool-curves both carry. */
  private poolRevision(): number {
    return Number(this.meta("poolRevision") ?? 0);
  }

  /**
   * The prices the registry shows from a summary, including venue comparisons and the best collection-wide
   * offer, each whole, so nothing the registry shows of either (its amount, its currency, its expiry,
   * when its quote was read) can change without the key changing.
   */
  private shownKey(summary: Pick<BookSummary, "floor" | "bestBid" | "openSeaFloor" | "otherFloor" | "otherBestBid">): string {
    return JSON.stringify([summary.floor ?? null, summary.bestBid ?? null, summary.openSeaFloor ?? null, summary.otherFloor ?? null,
      ...(summary.otherBestBid === undefined ? [] : [summary.otherBestBid])]);
  }

  private reportRegistryKey(): string {
    const market = this.env.operatorMarket;
    return market ? this.env.REGISTRY.idFromName(market.registryName).toString() + ":" : "";
  }

  /**
   * The number of the next report: higher than every one this book has sent, and no lower than the clock,
   * so a book whose storage was emptied still numbers above its old reports. The registry keeps the
   * highest-numbered report it has seen (registry.ts report).
   */
  private nextReportRev(): number {
    const next = Math.max(Date.now(), Number(this.meta("reportRev") ?? 0) + 1);
    this.setMeta("reportRev", String(next));
    return next;
  }

  /**
   * Tells the registry this book's summary, whatever it holds: after a sync, a pool refresh, an expiry
   * and at start. Resolves when the reporter has nothing left to do.
   */
  private reportSummary(config: SyncConfig): Promise<void> {
    return this.requestReport("always", config);
  }

  /**
   * Tells the registry when the floor or the best offer differs from what it last took, so it never keeps
   * a price the book no longer holds: a suspended Hub offer leaves the collection resource when it leaves
   * depth, not at the next sync.
   */
  private reportIfShownChanged(): void {
    const config = this.syncConfig();
    if (config) this.ctx.waitUntil(this.requestReport("ifChanged", config));
  }

  /**
   * Asks the reporter for a report and starts it if it is not running. `always` outranks `ifChanged`.
   * The promise settles once the reporter has dealt with this request, and never rejects.
   */
  private requestReport(kind: "ifChanged" | "always", config: SyncConfig): Promise<void> {
    if (kind === "always" || this.reportWanted === "none") this.reportWanted = kind;
    this.reportFor = config;
    // A running reporter looks at what is wanted again before it stops, with nothing awaited between
    // that look and clearing `reporterRunning`, so a request made while it runs is never missed.
    if (!this.reporterRunning) {
      this.reporterRunning = true;
      this.reporting = this.runReports().catch((error) => console.warn("summary report:", publicMessage(error)));
    }
    return this.reporting;
  }

  /**
   * The reporter: the one place a book's summary is sent to the registry from. It runs until nothing
   * more is wanted, and only one runs at a time, so two of a book's reports are never on their way
   * together and none can pass another.
   *
   * Each report is the summary as it is when it is sent, never one taken earlier. A second try after a
   * failure, and a report asked for while another was on its way, therefore carry what the book holds
   * then: a price withdrawn in the meantime is never sent.
   *
   * `reportedShown` is the floor and best offer the registry last took, and "unknown" from the moment a
   * report is sent until the registry says it took it. A report wanted only "if changed" is skipped when
   * the book still shows what the registry took. After a call fails, or a book restarts with a report on
   * its way, nobody knows what the registry holds, so the next report is sent whatever it carries.
   */
  private async runReports(): Promise<void> {
    let failures = 0;
    let renumbered = 0;
    // The look at what is wanted and the clearing of `reporterRunning` are in this one function with
    // nothing awaited between them, so a request made while the reporter runs is always seen.
    try {
      while (this.reportWanted !== "none") {
        const wanted = this.reportWanted;
        this.reportWanted = "none";
        const config = this.reportFor;
        if (!config) return;
        let sent: { answer: ReportAnswer | undefined; shown: string; reportRev: number } | null;
        try {
          sent = await this.withReportSettings(async () => {
            const current = this.env.operatorMarket ? this.syncConfig() ?? config : config;
            if (!this.inMarket(current)) return null;
            const summary = this.summary();
            const registryKey = this.reportRegistryKey();
            const shown = registryKey + this.shownKey(summary);
            const previous = this.meta("reportedShown") ?? registryKey + this.shownKey({ floor: null, bestBid: null });
            if (wanted === "ifChanged" && shown === previous) return null;
            const reportRev = this.nextReportRev();
            // Until the registry answers, what it holds is unknown. A restarted book
            // sees this marker and sends a fresh summary.
            this.setMeta("reportedShown", REPORT_UNKNOWN);
            const answer = await registryFor(this.env).report(collectionKey(current), { ...summary, reportRev });
            return { answer, shown, reportRev };
          });
        } catch (error) {
          failures += 1;
          if (failures >= REPORT_ATTEMPTS) {
            // Left to the next change (reportedShown now equals no summary) and the next sync.
            console.warn("summary report:", publicMessage(error));
            return;
          }
          this.reportWanted = "always";
          await new Promise((resolve) => setTimeout(resolve, REPORT_RETRY_MS));
          continue;
        }
        if (!sent) continue;
        const { answer, shown, reportRev } = sent;
        failures = 0;
        // A registry still on older code, for the minute or two of a deploy, takes every report and
        // answers nothing.
        if (!answer || answer.accepted) {
          this.setMeta("reportedShown", shown);
          continue;
        }
        // Not taken, so nothing is remembered as reported.
        if (answer.reason === "older" && renumbered < REPORT_RENUMBERS) {
          // The registry holds a number above this book's. Reports go one at a time and their numbers
          // are kept in the book, so that number came from another life of this book: its storage was
          // emptied, or an earlier clock ran ahead. Number above it and say it again.
          renumbered += 1;
          this.setMeta("reportRev", String(Math.max(answer.heldRev, reportRev)));
          this.reportWanted = "always";
          continue;
        }
        if (answer.reason === "older") console.warn("summary report: the registry still holds a higher-numbered report");
      }
    } finally {
      this.reporterRunning = false;
    }
  }

  /** What the registry shows for this collection without asking the book. */
  private summary(): BookSummary {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const live = `(expires_at IS NULL OR expires_at > ?) AND ${NOT_LEGACY} AND ${this.orderVenueSql()}`;
    const best = (side: Side, order: "ASC" | "DESC", sourceFilter = ""): PricePoint | null => {
      const row = this.sql
        .exec<Row>(
          `SELECT id, source, side, token_id, price_wei, fee_wei, taker_wei, currency, expires_at,
             CASE WHEN side = 'bid' OR source IN ('native', 'nftx') THEN payload ELSE NULL END AS payload
           FROM orders WHERE side = ? AND ${live} ${sourceFilter}${side === "bid" ? ` AND ${COLLECTION_BID}` : ` AND NOT (${variableAskSql()})`}
           ORDER BY taker_sort ${order}, book_ts ASC LIMIT 1`,
          side,
          nowSeconds,
        )
        .toArray()[0];
      return row ? toLevel(row) : null;
    };
    const asks = this.sql
      .exec<{ source: Source; n: number }>(`SELECT source, COUNT(*) AS n FROM orders WHERE side = 'ask' AND ${live} GROUP BY source`, nowSeconds)
      .toArray();
    const feedUntil = Math.floor(((this.feedReadAt().opensea ?? 0) + LISTING_FEED_FRESH_MS.opensea) / 1000);
    const openSea = feedUntil > nowSeconds ? best("ask", "ASC", "AND source = 'opensea'") : null;
    return {
      openSeaFloor: openSea && { ...openSea, expiresAt: Math.min(feedUntil, openSea.expiresAt ?? feedUntil) },
      otherFloor: best("ask", "ASC", "AND source != 'opensea'"),
      floor: best("ask", "ASC"),
      bestBid: best("bid", "DESC"),
      // What the public API shows when the site keeps OpenSea's data out of it (opensea-sharing.ts).
      otherBestBid: best("bid", "DESC", "AND source != 'opensea'"),
      otherListed: this.listed(nowSeconds, "AND source != 'opensea'"),
      listed: this.listed(nowSeconds),
      sources: asks.map((row) => row.source),
      bookSeq: this.seq(),
      bookAt: Date.now(),
    };
  }

  // ---------------------------------------------------------------- images

  prepareRowImages(ident: BookIdent, tokenId: string, etag: string): void {
    if (!hasRowThumbnails(ident.chainId, ident.collection)) return;
    this.queueThumbnail(`rowRetry:${tokenId}`, etag, () => writeRowImages(this.env, ident, tokenId, etag));
  }

  prepareDisplayImage(ident: BookIdent, tokenId: string, etag: string): void {
    if (!this.env.operatorMarket || !this.inMarket(ident)) return;
    this.queueThumbnail(`thumbRetry:${tokenId}`, etag, () => writeDisplayImage(this.env, ident, tokenId, etag));
  }

  private queueThumbnail(key: string, etag: string, write: () => Promise<void>): void {
    if (this.queuedThumbnails.has(key) || this.queuedThumbnails.size >= 50) return;
    const retry = this.meta(key);
    if (retry) {
      const [source, at] = retry.split(":");
      if (source === etag && Number(at) > Date.now()) return;
    }
    this.queuedThumbnails.add(key);
    this.thumbnailQueue = this.thumbnailQueue.then(write)
      .then(() => { if (retry) this.sql.exec("DELETE FROM meta WHERE k=?", key); })
      .catch((err) => {
        this.setMeta(key, `${etag}:${Date.now() + RETRY_FAILED_IMAGE_MS}`);
        console.warn("thumbnail:", publicMessage(err));
      })
      .finally(() => { this.queuedThumbnails.delete(key); });
    this.ctx.waitUntil(this.thumbnailQueue);
  }

  /**
   * Makes sure one token's image is in storage, fetching it from the chain
   * if it is not. The book does this, not the Worker, so that many requests
   * for one image become one fetch.
   */
  async ensureImage(tokenId: string): Promise<MediaState> {
    const config = this.syncConfig();
    if (!config?.media) return "off";
    this.forgiveMissesIfGatewaysChanged();
    const known = this.mediaRow(tokenId);
    if (known?.state === "ok") return "ok";
    if (known?.state === "miss" && Date.now() < known.at) return "miss";
    // A public picture request may start a network fetch only for an NFT the book actually knows.
    const exists = this.sql.exec(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM catalogue WHERE id = ?1 AND active = 1)
         OR EXISTS (SELECT 1 FROM orders WHERE token_id = ?1 AND side = 'ask' AND ${this.orderVenueSql()})
         OR EXISTS (SELECT 1 FROM pool_tokens WHERE token_id = ?1 AND ${this.poolVenueSql()})`, tokenId,
    ).toArray().length > 0;
    if (!exists) return "miss";
    return this.once(tokenId, async () => {
      let image;
      try { image = await resolveTokenImageOrCopy(this.env, config, tokenId, !this.openSeaGone()); }
      catch (error) {
        // OpenSea says the item is gone: everything OpenSea-derived for it goes now (opensea-retention.ts).
        if (error instanceof OpenSeaGone) await this.purgeOpenSeaItem(tokenId, "gone");
        throw error;
      }
      const source = image.source ?? "chain";
      try {
        await putImage(this.env, tokenImageKey(config.chainId, config.collection, tokenId, "orig"), image, image.origin, source, image.sourceUrl);
        const thumb = await makeThumb(this.env, image);
        if (thumb) await putImage(this.env, tokenImageKey(config.chainId, config.collection, tokenId, "thumb"), thumb, image.origin, source, image.sourceUrl);
      } catch (error) {
        // No stored copy without a media row that records where it came from (and so can expire).
        await this.env.MEDIA.delete(this.imageKeys(tokenId)).catch(() => undefined);
        throw error;
      }
      return { source, sourceUrl: image.sourceUrl ?? null };
    });
  }

  /** The collection's own picture: its logo, or failing that its cheapest token. */
  async ensureLogo(): Promise<MediaState> {
    const config = this.syncConfig();
    if (!config?.media) return "off";
    const known = this.mediaRow(LOGO);
    if (known?.state === "ok") return "ok";
    if (known?.state === "miss" && Date.now() < known.at) return "miss";
    return this.once(LOGO, async () => {
      const store = async (image: { bytes: Uint8Array; contentType: string }, origin: string, source: "opensea" | "chain", sourceUrl?: string) => {
        await putImage(this.env, logoKey(config.chainId, config.collection, "orig"), image, origin, source, sourceUrl);
        const thumb = await makeThumb(this.env, image);
        if (thumb) await putImage(this.env, logoKey(config.chainId, config.collection, "thumb"), thumb, origin, source, sourceUrl);
        return { source, sourceUrl: sourceUrl ?? null };
      };
      // The collection's picture address is OpenSea's (marketplace-scheduled.ts, seed.ts), so its copy is
      // kept only while OpenSea confirms it.
      // OpenSea's picture address is used only while OpenSea has confirmed it within the retention period.
      const confirmedAt = Number(this.meta("openSeaDetailsAt") ?? this.retentionFrom());
      if (config.imageSource && !this.openSeaGone() && Date.now() - confirmedAt < OPENSEA_RETENTION_MS) {
        try {
          const image = await fetchImage(this.env, config.imageSource);
          return await store(image, image.origin, "opensea", config.imageSource);
        } catch {
          // Fall through to a token's image.
        }
      }
      const tokenId = this.summary().floor?.tokenId ??
        this.sql.exec<{ id: string }>("SELECT id FROM catalogue WHERE active = 1 ORDER BY k LIMIT 1").toArray()[0]?.id;
      if (!tokenId) throw new Error("no logo or catalogued token image yet");
      if ((await this.ensureImage(tokenId)) !== "ok") throw new Error("no logo and no token image to stand in for it");
      const stand = await getFirst(this.env, [
        tokenImageKey(config.chainId, config.collection, tokenId, "thumb"),
        tokenImageKey(config.chainId, config.collection, tokenId, "orig"),
      ]);
      if (!stand) throw new Error("the stand-in image vanished");
      const standSource = this.sql.exec<{ source: string | null; source_url: string | null }>("SELECT source, source_url FROM media WHERE token_id = ?", tokenId).toArray()[0];
      return await store(
        { bytes: new Uint8Array(await stand.arrayBuffer()), contentType: stand.httpMetadata?.contentType ?? "image/png" },
        `token ${tokenId}, standing in for a logo`, standSource?.source === "opensea" ? "opensea" : "chain", standSource?.source_url ?? undefined,
      );
    });
  }

  /**
   * A change to where IPFS is read from, or to MEDIA_EPOCH, is a reason to
   * try again everything that could not be found before.
   */
  private forgiveMissesIfGatewaysChanged(): void {
    const now = `${this.env.IPFS_GATEWAYS ?? ""}|${this.env.MEDIA_EPOCH ?? ""}`;
    if (this.meta("gateways") === now) return;
    this.sql.exec("DELETE FROM media WHERE state = 'miss'");
    this.setMeta("gateways", now);
  }

  private once(id: string, work: () => Promise<{ source: string; sourceUrl: string | null }>): Promise<MediaState> {
    const running = this.fetching.get(id);
    if (running) return running;
    const started = (async (): Promise<MediaState> => {
      try {
        const { source, sourceUrl } = await work();
        this.sql.exec("INSERT OR REPLACE INTO media (token_id, state, at, note, source, confirmed_at, source_url) VALUES (?, 'ok', ?, NULL, ?, ?, ?)",
          id, Date.now(), source, Date.now(), sourceUrl);
        return "ok";
      } catch (error) {
        const note = publicMessage(error);
        const wait = error instanceof MediaError && error.permanent ? RETRY_IMPOSSIBLE_IMAGE_MS : RETRY_FAILED_IMAGE_MS;
        console.warn(`image ${id} for ${this.ident().collection}: ${note}`);
        // For a miss, `at` is when it may next be tried.
        this.sql.exec("INSERT OR REPLACE INTO media (token_id, state, at, note) VALUES (?, 'miss', ?, ?)", id, Date.now() + wait, note);
        return "miss";
      } finally {
        this.fetching.delete(id);
      }
    })();
    this.fetching.set(id, started);
    return started;
  }

  private mediaRow(id: string): { state: MediaState; at: number } | null {
    return this.sql.exec<{ state: MediaState; at: number }>("SELECT state, at FROM media WHERE token_id = ?", id).toArray()[0] ?? null;
  }

  /** Why images could not be found, and when each may next be tried. */
  async mediaMisses(limit = 20): Promise<{ tokenId: string; retryAt: number; note: string | null }[]> {
    return this.sql
      .exec<{ token_id: string; at: number; note: string | null }>(
        "SELECT token_id, at, note FROM media WHERE state = 'miss' ORDER BY at DESC LIMIT ?",
        Math.min(Math.max(1, limit), 100),
      )
      .toArray()
      .map((row) => ({ tokenId: row.token_id, retryAt: row.at, note: row.note }));
  }

  /** The merged book, best prices first. */
  async depth(ident: BookIdent, limit: number = DEFAULT_DEPTH): Promise<Depth> {
    this.rememberIdent(ident);
    limit = Math.min(Math.max(1, Math.trunc(limit)), MAX_DEPTH);
    if (!this.operatorBook) return this.readDepth(limit);
    const key = JSON.stringify([this.env.operatorMarket, limit]);
    const revision = this.browseRevision();
    const cached = this.depthViews.get(key);
    if (cached?.revision === revision && cached.until > Date.now()) return cached.depth;
    const depth = this.readDepth(limit);
    if (this.depthViews.size >= 16) this.depthViews.clear();
    this.depthViews.set(key, { revision, depth, until: Math.min(Date.now() + 30_000, depthUntil(depth) ?? Infinity, this.nextOrderExpiry() ?? Infinity) });
    return depth;
  }

  /** The Hub's own live offers (signed here), best for the seller first, with their stored orders. */
  async hubOffers(limit = 50, forToken?: string): Promise<{ id: string; priceWei: string; feeWei: string; takerWei: string; maker: string | null; expiresAt: number | null; payload: string | null }[]> {
    if (!venueEnabled(this.env, "native")) return [];
    return this.sql.exec<{ id: string; price_wei: string; fee_wei: string; taker_wei: string; maker: string | null; expires_at: number | null; payload: string | null }>(
      `SELECT id, price_wei, fee_wei, taker_wei, maker, expires_at, payload FROM orders
       WHERE source = 'native' AND side = 'bid' AND (expires_at IS NULL OR expires_at > ?)
       ${forToken === undefined ? "" : "AND (token_id = ? OR token_id IS NULL)"}
       ORDER BY taker_sort DESC, book_ts ASC LIMIT ?`,
      Math.floor(Date.now() / 1000), ...(forToken === undefined ? [] : [forToken]), Math.min(Math.max(1, Math.trunc(limit)), 200),
    ).toArray().map((r) => ({ id: r.id, priceWei: r.price_wei, feeWei: r.fee_wei, takerWei: r.taker_wei, maker: r.maker, expiresAt: r.expires_at, payload: r.payload }));
  }

  async alertOrders(maker: string) {
    const owner = maker.toLowerCase();
    const now = Math.floor(Date.now() / 1000);
    const listings = this.sql.exec<{ id: string; tokenId: string; sellerWei: string | null; currency: string; expiresAt: number | null; offerId: string | null; offerWei: string | null; offerExpiry: number | null }>(
      `WITH ranked AS (
         SELECT *, row_number() OVER (PARTITION BY token_id ORDER BY length(price_wei), price_wei, id) AS rank,
           coalesce(json_extract(payload,'$.sellerWei'), CASE source WHEN 'native' THEN json_extract(payload,'$.order.consideration[0].startAmount')
             ELSE json_extract(payload,'$.mirrorSellerWei') END) AS sellerWei
         FROM orders WHERE maker = ?1 AND side = 'ask' AND source IN ('native','opensea') AND token_id IS NOT NULL AND ${this.orderVenueSql()}
           AND currency IN ('ETH','WETH') AND (expires_at IS NULL OR expires_at > ?2)
       )
       SELECT a.id, a.token_id AS tokenId, a.currency, a.expires_at AS expiresAt, a.sellerWei,
         b.id AS offerId, b.taker_wei AS offerWei, b.expires_at AS offerExpiry
       FROM ranked a LEFT JOIN orders b ON b.id = (
         SELECT o.id FROM orders o WHERE o.side = 'bid' AND o.currency = 'WETH' AND o.maker != ?1 AND ${this.orderVenueSql('o.')}
           AND (o.expires_at IS NULL OR o.expires_at > ?2) AND (
             (o.source = 'opensea' AND json_extract(o.payload,'$.priceKind') = 'offer' AND (o.token_id IS NULL OR o.token_id = a.token_id))
             OR (o.source = 'native' AND CASE json_extract(o.payload,'$.scope.kind')
               WHEN 'collection' THEN 1 WHEN 'token' THEN json_extract(o.payload,'$.scope.tokenId') = a.token_id
               WHEN 'tokens' THEN EXISTS (SELECT 1 FROM offer_token_sets s, json_each(s.token_ids) t WHERE s.id = o.id AND t.value = a.token_id) END))
         ORDER BY o.taker_sort DESC, o.id LIMIT 1
       ) WHERE a.rank = 1`, owner, now,
    ).toArray();
    const fills = venueEnabled(this.env, "native") ? this.sql.exec<{ id: string; status: string; terms: string | null; expiresAt: number | null }>(
      `SELECT id, 'filled' AS status, fill_terms AS terms, expires_at AS expiresAt FROM hub_order_state
         WHERE state = 'gone' AND reason = 'filled' AND filled_bid_maker = ?1 AND (expires_at IS NULL OR expires_at > ?2)
       UNION ALL SELECT s.id, 'pending', json_object('priceWei',s.price_wei,'scope',json_extract(s.payload,'$.scope'),'tokenId',s.token_id), s.expires_at
         FROM suspended_orders s JOIN hub_order_state h ON h.id = s.id
         WHERE s.maker = ?1 AND s.side = 'bid' AND h.pending_reason = 'filled' AND (s.expires_at IS NULL OR s.expires_at > ?2)`,
      owner, now,
    ).toArray().map(({terms, ...fill}) => ({...fill, ...(terms ? JSON.parse(terms) as {priceWei: string; tokenId: string | null; scope: {kind: string; tokenId?: string; traitType?: string; traitValue?: string} | null} : {})})) : [];
    const ownBids = venueEnabled(this.env, "native") ? this.sql.exec<{id: string}>(
      "SELECT id FROM orders WHERE maker = ?1 AND side = 'bid' AND source = 'native' UNION SELECT id FROM suspended_orders WHERE maker = ?1 AND side = 'bid'", owner,
    ).toArray().map(row => row.id) : [];
    return { listings, fills, ownBids };
  }

  makerExposure(maker: string, side?: "ask" | "bid", tokenId?: string, after?: string) {
    return makerExposure(this.sql, maker, side, tokenId, after);
  }

  /** One maker's live Hub orders (signed here), listings and offers, newest first, with their stored orders. */
  async hubOrdersBy(maker: string, limit = 100): Promise<{ id: string; side: "ask" | "bid"; tokenId: string | null; priceWei: string; currency: string; expiresAt: number | null; payload: string | null }[]> {
    return this.sql.exec<{ id: string; side: "ask" | "bid"; token_id: string | null; price_wei: string; currency: string; expires_at: number | null; payload: string | null }>(
      `SELECT id, side, token_id, price_wei, currency, expires_at, payload FROM orders
       WHERE source = 'native' AND maker = ? AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY book_ts DESC LIMIT ?`,
      maker.toLowerCase(), Math.floor(Date.now() / 1000), Math.min(Math.max(1, Math.trunc(limit)), 200),
    ).toArray().map((r) => ({ id: r.id, side: r.side, tokenId: r.token_id, priceWei: r.price_wei, currency: r.currency, expiresAt: r.expires_at, payload: r.payload }));
  }

  /** Complete listing read for the displayed tokens. Both states come from the same SQLite snapshot. */
  async makerListingRows(maker: string, tokenIds: string[]) {
    const columns = "id, side, token_id AS tokenId, price_wei AS priceWei, currency, expires_at AS expiresAt, payload";
    const matches = "maker = ?1 AND side = 'ask' AND token_id IN (SELECT value FROM json_each(?2)) AND (expires_at IS NULL OR expires_at > ?3)";
    return this.sql.exec<{ id: string; side: "ask"; tokenId: string; priceWei: string; currency: string; expiresAt: number | null;
      payload: string | null; reason: string | null; since: number | null; pendingReason: "cancelled" | "filled" | null }>(
      `SELECT ${columns}, NULL AS reason, NULL AS since, NULL AS pendingReason FROM orders WHERE source='native' AND ${matches}
       UNION ALL SELECT ${columns}, reason, suspended_at AS since,
         (SELECT pending_reason FROM hub_order_state WHERE id = suspended_orders.id) AS pendingReason
       FROM suspended_orders WHERE ${matches}`,
      maker.toLowerCase(), JSON.stringify(tokenIds), Math.floor(Date.now() / 1000),
    ).toArray();
  }

  /** One wallet's NFTs here, with its own Hub and OpenSea listings, last sales and Hub offers. Reads this book only (wallet-store.ts). */
  async walletHoldings(owner: string, page: { limit: number; cursor?: string | null }): Promise<WalletBookRead> {
    const wallet = owner.toLowerCase();
    // The best collection offer this wallet could sell into: its own offers are not a way out (as in sell.ts).
    const bid = this.sql.exec<Row>(
      `SELECT id, source, side, token_id, price_wei, fee_wei, taker_wei, currency, expires_at, payload FROM orders
       WHERE side = 'bid' AND (expires_at IS NULL OR expires_at > ?) AND ${NOT_LEGACY} AND ${this.orderVenueSql()} AND ${COLLECTION_BID} AND (maker IS NULL OR lower(maker) != ?)
       ORDER BY taker_sort DESC, book_ts ASC LIMIT 1`,
      Math.floor(Date.now() / 1000), wallet,
    ).toArray()[0];
    return readWalletHoldings(this.sql, this.catalogueState(), wallet, page, { floor: this.summary().floor, bestOffer: bid ? toLevel(bid) : null, sellSources: this.sellSourceStatus() }, this.meta("catalogueIssue") || null, this.orderVenueSql(), !this.copiesShown());
  }

  /** One Hub order (signed here) by id, expired or not, with its stored order. */
  async hubOrder(id: string): Promise<{ id: string; side: "ask" | "bid"; tokenId: string | null; priceWei: string; currency: string; expiresAt: number | null; payload: string | null } | null> {
    const r = this.sql.exec<{ id: string; side: "ask" | "bid"; token_id: string | null; price_wei: string; currency: string; expires_at: number | null; payload: string | null }>(
      "SELECT id, side, token_id, price_wei, currency, expires_at, payload FROM orders WHERE id = ? AND source = 'native'", id,
    ).toArray()[0];
    return r ? { id: r.id, side: r.side, tokenId: r.token_id, priceWei: r.price_wei, currency: r.currency, expiresAt: r.expires_at, payload: r.payload } : null;
  }

  // ------------------------------------------------------------ Hub order health (order-health.ts)

  /** Applies a health pass: suspends, restores and removes Hub orders, then tells sockets. */
  async applyHealth(verdicts: HealthVerdict[]) {
    const changed = this.ctx.storage.transactionSync(() => applyHealthVerdicts(this.sql, verdicts, Date.now()));
    const events = healthEvents(this.sql, changed);
    if (venueEnabled(this.env, "native") && (events.length || changed.confirming.length || changed.clearedPending.length)) {
      const bookTs = Date.now();
      this.broadcast({ type: "delta", seq: this.bumpSeq(), bookTs, sentAt: bookTs, events, healthOrderIds: [...changed.confirming, ...changed.clearedPending], depth: this.readDepth(DEFAULT_DEPTH) });
    }
    if (changed.suspended.length || changed.restored.length || changed.confirming.length || changed.removed.length) {
      // A Hub listing suspended, restored or removed (by the health pass, a quote, an acceptance or
      // confirm-cancel) changes the cheapest listing the thin check reads, and can change the floor; a Hub
      // offer doing the same can change the best offer. The quotes are worked out again from what is stored
      // (no network; commitPoolQuotes stays the only writer), and the registry hears of a changed floor or
      // best offer now, not at the next sync.
      const config = this.syncConfig();
      if (config) await this.commitPoolQuotes(config).catch((error) => console.warn("pool quotes after health:", publicMessage(error)));
      this.reportIfShownChanged();
    }
    return changed;
  }
  /** One maker's suspended Hub orders, with why. */
  async suspendedBy(maker: string, limit = 100) { return suspendedBy(this.sql, maker, Math.floor(Date.now() / 1000), limit); }
  /** A Hub order's state in the state machine (live, suspended, gone) and its revision, or null when absent. */
  async hubOrderState(id: string) { return hubOrderState(this.sql, id); }
  /** A Hub order's state and its data row, read together. */
  async hubOrderSnapshot(id: string) { return hubOrderSnapshot(this.sql, id); }
  /** One suspended Hub order, or null. */
  async suspendedOrder(id: string) { return suspendedOrder(this.sql, id); }
  /** Catalogue holders to try when simulating an offer's acceptance. */
  async admissionHolders(tokenIds: string[] | null, exclude: string, limit: number) { return admissionHolders(this.sql, tokenIds, exclude, limit); }

  /** The stored payload of one order (the signed order, for native listings). */
  async payload(id: string): Promise<unknown | null> {
    const row = this.sql.exec<{ payload: string | null }>("SELECT payload FROM orders WHERE id = ? AND " + this.orderVenueSql(), id).toArray()[0];
    return row?.payload ? JSON.parse(row.payload) : null;
  }

  async stats(): Promise<BookStats> {
    const orders = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM orders WHERE " + this.orderVenueSql()).one().n;
    return {
      seq: this.seq(),
      orders,
      sockets: this.ctx.getWebSockets().length,
      sourceToBook: this.percentiles("source"),
      listenerToBook: this.percentiles("listener"),
    };
  }

  protected afterListenerApply(_bookTs: number, _sentAt: number, _events: HubEvent[]): void {}

  /** A small named value kept beside the book, such as when a check last ran. */
  async note(key: string): Promise<string | null> {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", `note:${key}`).toArray()[0];
    return row ? row.v : null;
  }

  async setNote(key: string, value: string): Promise<void> {
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", `note:${key}`, value);
  }

  /** WebSocket upgrade: sends a snapshot now and every later change as it lands. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket upgrade", { status: 426 });
    }
    const url = new URL(request.url);
    const chainId = Number(url.searchParams.get("chainId"));
    const collection = url.searchParams.get("collection");
    if (Number.isSafeInteger(chainId) && collection) this.rememberIdent({ chainId, collection });

    const visitor = visitorSocketTag(request);
    const full = socketFull(this.ctx, visitor);
    if (full) return full;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    // A socket the Worker opened for a caller without the site's pages' standing hears the book as it
    // would be with OpenSea switched off, for as long as it is open (opensea-sharing.ts).
    // "withheld": the Worker withheld OpenSea from this caller, and it stays so. "outside": no standing, so
    // OpenSea is withheld whenever this book's own settings keep it private, including after a later change.
    const audience = request.headers.get(WITHHELD_SOCKET_HEADER);
    const tags = audience === "withheld" ? ["withheld", "outside"] : audience === "outside" ? ["outside"] : [];
    tags.push(visitor);
    if (url.searchParams.get("view")==="catalogue") {
      this.ctx.acceptWebSocket(server, ["catalogue", ...tags]);
      server.send(JSON.stringify({type:"catalogue",version:this.meta("catalogueVersion") ?? "0"}));
    } else {
      this.ctx.acceptWebSocket(server, tags);
      const depth = this.socketWithheld(tags) ? this.withheldView(() => this.readDepth(DEFAULT_DEPTH)) : this.readDepth(DEFAULT_DEPTH);
      server.send(JSON.stringify({ type: "snapshot", depth } satisfies BookMessage));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    // 1005 and 1006 are reserved and cannot be sent back.
    ws.close(code === 1005 || code === 1006 ? 1000 : code, "closing");
  }

  /**
   * Drops orders whose expiry has passed and, when one is due, runs a sync.
   * Nothing thrown here may escape: an alarm that throws is retried only six
   * times, and this loop has to outlive any outage of a source.
   */
  override async alarm(): Promise<void> {
    if (this.env.operatorMarket && !this.inMarket(this.syncConfig() ?? this.ident())) {
      await this.unconfigure();
      for (const socket of this.ctx.getWebSockets()) socket.close(1000, "Collection configuration changed");
      // A collection taken out of the settings keeps nothing from OpenSea past the retention period.
      await this.tryRetention();
      await this.scheduleNext();
      return;
    }
    // Whatever else the alarm does, nothing from OpenSea outlives its retention (opensea-retention.ts).
    await this.tryRetention();
    let syncRetryAt: number | undefined;
    try {
      const nowSeconds = Math.floor(Date.now() / 1000);
      // Expiry of every representation (data, Hub order state, token sets) in one transaction.
      const removed = this.ctx.storage.transactionSync(() => {
        const n = this.sql.exec("DELETE FROM orders WHERE expires_at IS NOT NULL AND expires_at <= ?", nowSeconds).rowsWritten;
        expireHubOrders(this.sql, nowSeconds);
        return n;
      });
      if (removed > 0) {
        const seq = this.bumpSeq();
        const now = Date.now();
        this.broadcast({ type: "delta", seq, bookTs: now, sentAt: now, events: [], depth: this.readDepth(DEFAULT_DEPTH) });
        // An expired floor (a pool ask past its quote's validUntil, a listing
        // past its expiry) is replaced in the registry now, not at the next sync.
        const config = this.syncConfig();
        if (config) await this.reportSummary(config);
      }
      const due = this.nextSyncAt();
      if (due !== null && due <= Date.now()) {
        // A wrong-chain RPC fails before syncAt advances. Expiry and retention still have their own clocks.
        if (this.operatorBook) syncRetryAt = Date.now() + 5 * 60_000;
        await this.sync();
        syncRetryAt = undefined;
      }
    } catch (error) {
      console.error("book alarm:", error);
    } finally {
      await this.scheduleNext(syncRetryAt);
    }
  }

  /**
   * One of the reads in WITHHELD_BOOK_READS, answered as it would be with OpenSea switched off: for a caller
   * of an operator's site without the standing of the site's own pages, while the operator keeps OpenSea's
   * data out of the public API (opensea-sharing.ts).
   */
  async withheldCall(name: WithheldBookRead, args: unknown[]): Promise<unknown> {
    if (!(WITHHELD_BOOK_READS as readonly string[]).includes(name)) throw new Error("That is not a read that can be withheld.");
    return await this.withheldView(() => (this[name] as (...input: unknown[]) => unknown).apply(this, args));
  }

  /**
   * Runs `work` with OpenSea left out of the venues. The operator's book (objects.ts) keeps that for the
   * whole of an asynchronous read; this version holds it for the synchronous part of `work` only, which
   * is all of every read in WITHHELD_BOOK_READS before its first await.
   */
  protected withheldView<T>(work: () => T): T {
    const own = this as unknown as { env: Env };
    const env = own.env;
    if (!env.operatorMarket) return work();
    own.env = withheldMarket(env);
    try { return work(); }
    finally { own.env = env; }
  }

  /** Whether a socket with these tags hears the book without OpenSea now. */
  private socketWithheld(tags: string[]): boolean {
    return tags.includes("withheld") || (tags.includes("outside") && keepsOpenSeaPrivate(this.env));
  }

  /** Whether names, traits and pictures stored from OpenSea's copy may be shown: only while OpenSea is on for this read. */
  protected copiesShown(): boolean {
    return venueEnabled(this.env, "opensea");
  }

  private readDepth(limit: number): Depth {
    const ident = this.ident();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const live = `(expires_at IS NULL OR expires_at > ?) AND ${NOT_LEGACY} AND ${this.orderVenueSql()}`;
    const columns = "id, source, side, token_id, price_wei, fee_wei, taker_wei, currency, expires_at, maker, CASE WHEN side = 'bid' OR source IN ('native', 'nftx') THEN payload ELSE NULL END AS payload";

    // Lowest taker price first for asks, highest proceeds first for bids.
    // A seller who relists lower leaves the older, dearer listings standing,
    // so one token can have many. Only its cheapest is a price anyone pays.
    const asks = this.sql
      .exec<Row>(
        `SELECT ${columns} FROM orders o WHERE side = 'ask' AND ${live} AND NOT (${variableAskSql("o.")}) AND ${bestForToken(false, true, this.orderVenueSql('b.'))}
         ORDER BY taker_sort ASC, book_ts ASC LIMIT ?`,
        nowSeconds,
        nowSeconds,
        limit,
      )
      .toArray()
      .map(toLevel);

    const collectionBid = this.sql.exec<Row>(
      `SELECT ${columns} FROM orders WHERE side = 'bid' AND ${COLLECTION_BID} AND ${live}
       ORDER BY taker_sort DESC, book_ts ASC LIMIT 1`, nowSeconds,
    ).toArray()[0];
    const openSeaCollectionBid = venueEnabled(this.env, "opensea") ? this.sql.exec<Row>(
      `SELECT ${columns} FROM orders WHERE source = 'opensea' AND side = 'bid' AND ${COLLECTION_BID} AND ${live}
       ORDER BY taker_sort DESC, book_ts ASC LIMIT 1`, nowSeconds,
    ).toArray()[0] : undefined;
    const bids = this.sql
      .exec<Row>(
        `SELECT ${columns} FROM orders WHERE side = 'bid' AND ${live} ORDER BY taker_sort DESC, book_ts ASC LIMIT ?`,
        nowSeconds,
        limit,
      )
      .toArray()
      .map(toLevel);

    const counts: Depth["counts"] = {
      native: { asks: 0, bids: 0 },
      opensea: { asks: 0, bids: 0 },
      nftx: { asks: 0, bids: 0 },
      punks: { asks: 0, bids: 0 },
    };
    const grouped = this.sql.exec<{ source: Source; side: Side; n: number }>(
      `SELECT source, side, COUNT(*) AS n FROM orders WHERE ${live} GROUP BY source, side`,
      nowSeconds,
    );
    for (const row of grouped) {
      const bucket = counts[row.source];
      if (bucket) bucket[row.side === "ask" ? "asks" : "bids"] = row.n;
    }

    const inventory = this.env.operatorMarket ? this.storedLiquidity() : null;
    const observedInventory = inventory && {
      tokens: this.sql.exec<{ n: number }>(
        `SELECT COUNT(*) n FROM (SELECT token_id FROM orders WHERE side = 'ask' AND token_id IS NOT NULL AND ${live}
         UNION SELECT token_id FROM pool_tokens WHERE ${this.poolVenueSql()})`, nowSeconds,
      ).one().n,
      asOf: inventory.asOf,
    };
    return {
      chainId: ident.chainId,
      collection: ident.collection,
      seq: this.seq(),
      asOf: Date.now(),
      feeBps: Number(feeBps(this.env)),
      asks,
      bids,
      listed: this.listed(nowSeconds),
      ...(observedInventory && { observedInventory }),
      ...(this.env.operatorMarket && venueEnabled(this.env, "native") && { nativeOrderHealth: nativeOrderHealth(this.sql, counts.native, Date.now()) }),
      best: {
        ask: asks[0] ?? null, bid: bids[0] ?? null,
        collectionBid: collectionBid ? toLevel(collectionBid) : null,
        openSeaCollectionBid: openSeaCollectionBid ? toLevel(openSeaCollectionBid) : null,
      },
      sellSources: this.sellSourceStatus(),
      openSeaListings: this.openSeaListings(nowSeconds),
      counts,
    };
  }

  private recordOpenSeaListingsRead(ok: boolean, at: number): void {
    this.setMeta("openSeaListingsAttempt", String(at));
    this.setMeta("openSeaListingsFailed", ok ? "0" : "1");
    if (ok) this.setMeta("feedReadAt", JSON.stringify({ ...this.feedReadAt(), opensea: at }));
  }

  private openSeaListings(nowSeconds: number): Depth["openSeaListings"] {
    if (!venueEnabled(this.env, "opensea")) return undefined;
    const attemptedAt = Number(this.meta("openSeaListingsAttempt") ?? 0);
    const readAt = this.feedReadAt().opensea ?? 0;
    if (!attemptedAt && !readAt && !this.syncConfig()?.openseaSlug) return undefined;
    if (!readAt || this.meta("openSeaListingsFailed") === "1") {
      return { status: "unavailable", asOf: attemptedAt, floor: null };
    }
    const validUntil = readAt + LISTING_FEED_FRESH_MS.opensea;
    if (Date.now() >= validUntil) {
      return { status: "stale", asOf: readAt, floor: null };
    }
    const row = this.sql.exec<Row>(
      `SELECT id, source, side, token_id, price_wei, fee_wei, taker_wei, currency, expires_at, maker
       FROM orders WHERE source = 'opensea' AND side = 'ask' AND (expires_at IS NULL OR expires_at > ?) AND NOT (${variableAskSql()})
       ORDER BY taker_sort ASC, book_ts ASC LIMIT 1`, nowSeconds,
    ).toArray()[0];
    const window = this.env.operatorMarket ? JSON.parse(this.meta("openSeaWindow") ?? "{}") : {};
    return { status: "ok", asOf: readAt, validUntil, floor: row ? toLevel(row) : null, ...window };
  }

  protected sellSourceStatus(): SellSource[] {
    const stored = this.meta("sell-sources");
    const statuses: SellSource[] = stored ? JSON.parse(stored) : [];
    const config = this.syncConfig();
    for (const venue of config ? sellVenues(config) : []) {
      if (!statuses.some((state) => state.venue === venue)) statuses.push({ venue, status: "pending", asOf: 0 });
    }
    const now = Date.now();
    return statuses.filter(state => venueEnabled(this.env, state.venue)).map((state) => state.status === "ok" && sellReadState(state, now) !== "complete"
      ? { ...state, status: "stale", message: "This venue has not refreshed recently." } : state);
  }

  /** Different tokens with a live listing, plus one for each pool price. */
  private listed(nowSeconds: number, sourceFilter = ""): number {
    return this.sql
      .exec<{ n: number }>(
        `SELECT COUNT(DISTINCT token_id) + COUNT(CASE WHEN token_id IS NULL THEN 1 END) AS n
         FROM orders WHERE side = 'ask' AND (expires_at IS NULL OR expires_at > ?) AND ${NOT_LEGACY} AND ${this.orderVenueSql()} ${sourceFilter}`,
        nowSeconds,
      )
      .one().n;
  }

  private notifyCatalogue() {
    const version = String(Date.now());
    this.setMeta("catalogueVersion", version);
    for (const ws of this.ctx.getWebSockets("catalogue")) {
      try {
        ws.send(JSON.stringify({ type: "catalogue", version }));
      } catch {
        /* closed */
      }
    }
  }

  private broadcast(message: BookMessage): void {
    // Every delta, whoever sends it (apply, a health pass restoring an order, expiry), carries no Hub order's
    // signed payload (public-events.ts). Day-1 merge: a restored order was broadcast with it.
    const text = JSON.stringify(message.type === "delta" ? { ...message, events: publicEvents(message.events) } : message);
    // The same message without OpenSea, worked out once, for the sockets that hear the book that way.
    let withheld: string | undefined;
    const withheldText = () => withheld ??= JSON.stringify(this.withheldView(() => ({
      ...message,
      ...(message.type === "delta" ? { listingWindowChanged: undefined, events: publicEvents(message.events.filter(event => !openSeaEvent(event))) } : {}),
      ...("depth" in message && message.depth ? { depth: this.readDepth(DEFAULT_DEPTH) } : {}),
    })));
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const tags = this.ctx.getTags(ws);
        // Decided at each message from the book's current settings, so a change of setting reaches open sockets.
        if (!tags.includes("catalogue")) ws.send(this.socketWithheld(tags) ? withheldText() : text);
      } catch {
        // The socket closed between the list and the send. Nothing to do.
      }
    }
  }

  /** Sets the one alarm for whichever comes first: the next expiry or the next sync. */
  protected async scheduleNext(syncNotBefore = 0): Promise<void> {
    const scheduled = this.operatorBook ? await this.ctx.storage.getAlarm() : null;
    const expiry = this.sql
      .exec<{ at: number | null }>("SELECT MIN(at) AS at FROM (SELECT MIN(expires_at) AS at FROM orders WHERE expires_at IS NOT NULL UNION ALL SELECT MIN(expires_at) FROM hub_order_state WHERE expires_at IS NOT NULL)")
      .one().at;
    const sync = this.nextSyncAt();
    const times = [expiry === null ? null : expiry * 1000, sync === null ? null : Math.max(sync, syncNotBefore), this.openSeaPurgeAt()].filter((t): t is number => t !== null);
    if (times.length === 0) {
      if (scheduled !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    // Never sooner than a second from now, so a burst of expiries is one alarm.
    const next = Math.max(Math.min(...times), Date.now() + 1000);
    if (next !== scheduled) await this.ctx.storage.setAlarm(next);
  }

  /** When the next sync is due, or null for a book that is not configured to sync. */
  private nextSyncAt(): number | null {
    if (!this.meta("sync")) return null;
    if (this.operatorBook && Number(this.meta("watchUntil") ?? 0) <= Date.now() &&
      !this.ctx.getWebSockets().some(ws => !this.socketWithheld(this.ctx.getTags(ws)))) return null;
    return Number(this.meta("syncAt") ?? 0) + SYNC_EVERY_MS;
  }

  private inMarket(ident: BookIdent & { openseaSlug?: string | null }): boolean {
    const market = this.env.operatorMarket;
    if (!market) return true;
    return market.pins.some(pin => pin.chainId === ident.chainId && pin.address === ident.collection.toLowerCase()
      && (ident.openseaSlug === undefined || pin.openseaSlug === ident.openseaSlug));
  }

  private syncConfig(): SyncConfig | null {
    const stored = this.meta("sync");
    return stored ? (JSON.parse(stored) as SyncConfig) : null;
  }

  private meta(key: string): string | null {
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", key).toArray()[0]?.v ?? null;
  }

  private setMeta(key: string, value: string): void {
    if (this.operatorBook) this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v WHERE v IS NOT excluded.v", key, value);
    else this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", key, value);
  }

  private sample(kind: "source" | "listener", ms: number): void {
    // Backfilled orders carry old timestamps. They are not latency.
    if (ms < 0 || ms > 60_000) return;
    this.sql.exec("INSERT INTO latency (kind, ms) VALUES (?, ?)", kind, Math.round(ms));
  }

  private percentiles(kind: "source" | "listener"): Percentiles {
    const values = this.sql
      .exec<{ ms: number }>("SELECT ms FROM latency WHERE kind = ? ORDER BY ms ASC", kind)
      .toArray()
      .map((r) => r.ms);
    if (values.length === 0) return { samples: 0, p50: null, p95: null };
    const at = (q: number) => values[Math.min(values.length - 1, Math.ceil(q * values.length) - 1)]!;
    return { samples: values.length, p50: at(0.5), p95: at(0.95) };
  }

  private seq(): number {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'seq'").toArray()[0];
    return row ? Number(row.v) : 0;
  }

  private bumpSeq(): number {
    const next = this.seq() + 1;
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('seq', ?)", String(next));
    return next;
  }

  private ident(): BookIdent {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'ident'").toArray()[0];
    return row ? (JSON.parse(row.v) as BookIdent) : { chainId: 0, collection: "" };
  }

  private rememberIdent(ident: BookIdent): void {
    const value = JSON.stringify({ chainId: ident.chainId, collection: ident.collection.toLowerCase() });
    this.sql.exec("INSERT OR IGNORE INTO meta (k, v) VALUES ('ident', ?)", value);
    if (ident.chainId === 1 && this.meta("opensea-fee-policy") !== "zero-mainnet") {
      // Reprice already stored orders as well as newly ingested ones.
      this.sql.exec(
        "UPDATE orders SET fee_wei = '0', taker_wei = price_wei, taker_sort = substr(? || price_wei, -78) WHERE source = 'opensea'",
        "0".repeat(PAD),
      );
      this.setMeta("opensea-fee-policy", "zero-mainnet");
    }
  }
}

function toLevel(row: Row): DepthLevel {
  const metadata: Partial<DepthLevel> = {};
  if (row.variable_price === 1) metadata.variablePrice = true;
  if ((row.side === "bid" || row.source === "nftx") && row.payload) {
    try {
      const data = JSON.parse(row.payload);
      if (data.priceKind === "estimate" || data.priceKind === "offer") metadata.priceKind = data.priceKind;
      if (data.version === "v2" || data.version === "v4") metadata.venueVersion = data.version;
      if (typeof data.grossPriceWei === "string" && /^\d{1,78}$/.test(data.grossPriceWei)) metadata.grossPriceWei = data.grossPriceWei;
      if (row.source === "opensea" && row.side === "bid" && typeof data.remainingQuantity === "string" && /^[1-9]\d{0,9}$/.test(data.remainingQuantity))
        metadata.remainingQuantity = Number(data.remainingQuantity);
      // A Hub offer for several NFTs: what the last health read found it can still buy, else what it was signed for.
      if (row.source === "native" && row.side === "bid") {
        const left = Number.isSafeInteger(data.remainingQuantity) ? data.remainingQuantity : data.quantity;
        if (Number.isSafeInteger(left) && left > 1 && left <= 1_000) metadata.remainingQuantity = left;
      }
      if (typeof data.venueFeeWei === "string" && /^\d{1,78}$/.test(data.venueFeeWei)) metadata.venueFeeWei = data.venueFeeWei;
      if (Number.isSafeInteger(data.quoteAsOf) && data.quoteAsOf >= 0) metadata.quoteAsOf = data.quoteAsOf;
      if (row.source === "nftx" && Number.isSafeInteger(data.quoteBlock) && data.quoteBlock >= 0) metadata.quoteBlock = data.quoteBlock;
      if (row.source === "nftx" && typeof data.poolId === "string" && /^(v4|v2-\d{1,6})$/.test(data.poolId)) metadata.poolId = data.poolId;
      const scope = row.source === "native" ? data.scope : undefined;
      if (scope?.kind === "collection") metadata.scope = { kind: "collection" };
      else if (scope?.kind === "token" && scope.tokenId === row.token_id && row.token_id !== null) metadata.scope = { kind: "token", tokenId: row.token_id };
      else if (scope?.kind === "tokens" && typeof scope.traitType === "string" && typeof scope.traitValue === "string" && Number.isSafeInteger(scope.count) && scope.count > 0) {
        metadata.scope = { kind: "tokens", traitType: scope.traitType, traitValue: scope.traitValue, count: scope.count };
      }
    } catch { /* Signed or old opaque payloads are not display metadata. */ }
  }
  if (row.side === "ask" && row.source === "native" && row.payload) {
    Object.assign(metadata, bookListingPayouts(row.payload, row.price_wei) ?? hubListingSplit(row.payload));
  }
  if (row.maker) metadata.maker = row.maker;
  return {
    ...metadata,
    id: row.id,
    source: row.source,
    tokenId: row.token_id,
    priceWei: row.price_wei,
    feeWei: metadata.feeWei ?? row.fee_wei,
    takerWei: row.taker_wei,
    currency: row.currency,
    expiresAt: row.expires_at,
  };
}
