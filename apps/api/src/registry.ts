import { OPENSEA_RETENTION_MS, type PurgeEntry, type PurgeReason } from "./opensea-retention.ts";
import { DurableObject } from "cloudflare:workers";
import {
  type BookSummary,
  type CollectionRecord,
  type MarketStats,
  type NewCollection,
  type ReportAnswer,
  slugify,
} from "./collections.ts";
import { collectionKey, type Env } from "./env.ts";
import { livePoint } from "../public/render.js";

export interface ListOptions {
  limit?: number;
  /** Opaque. Pass back `nextCursor` from the previous page. */
  cursor?: string | null;
  /** Case-insensitive match on name, slug or address. */
  query?: string | null;
  includeHidden?: boolean;
}

export interface ListResult {
  data: CollectionRecord[];
  hasMore: boolean;
  nextCursor: string | null;
}

const MAX_PAGE = 100;

type Row = { data: string };

/**
 * The list of collections, and a summary of each one's book.
 *
 * It is one object for now, which is right for tens of collections read
 * through a cache. When anyone can add a collection, this moves to D1 with
 * read replicas, so listing does not depend on one object in one place.
 */
export class Registry extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  private readonly incarnation = crypto.randomUUID();

  browseRevision(): string {
    return this.incarnation + "/" + this.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS collections (
        key      TEXT PRIMARY KEY,
        slug     TEXT NOT NULL UNIQUE,
        name     TEXT NOT NULL,
        status   TEXT NOT NULL,
        origin   TEXT NOT NULL,
        volume   REAL,
        added_at INTEGER NOT NULL,
        data     TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notes (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS opensea_purges (
        n INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, collection TEXT NOT NULL, reason TEXT NOT NULL, removed TEXT NOT NULL);
    `);
    // Collection details and statistics stored before their confirmation time was recorded count as
    // confirmed now: one full retention period to be read again, not a deletion on the spot.
    if (this.sql.exec("SELECT 1 FROM notes WHERE k = 'openSeaRetentionFrom'").toArray().length === 0) {
      this.sql.exec("INSERT INTO notes (k, v) VALUES ('openSeaRetentionFrom', ?)", String(Date.now()));
    }
    void ctx.blockConcurrencyWhile(() => this.scheduleRetention());
  }

  // ---------------------------------------------------------------- OpenSea retention (opensea-retention.ts)

  private retentionFrom(): number {
    return Number(this.sql.exec<{ v: string }>("SELECT v FROM notes WHERE k = 'openSeaRetentionFrom'").toArray()[0]?.v ?? 0);
  }

  /**
   * When OpenSea last confirmed what a record holds from it: its details (description, picture, supply),
   * its statistics, and a book summary that names OpenSea (a registry left behind by a change of
   * collections is never reported to again, so its summary is aged by when the book last reported).
   */
  private heldFromOpenSea(record: CollectionRecord): { details: number | null; stats: number | null; summary: number | null } {
    const from = this.retentionFrom();
    const details = record.description !== null || record.imageSource !== null || record.totalSupply !== null;
    const stats = record.owners !== null || record.volume7d !== null || record.volumeAll !== null;
    const summary = [record.floor, record.bestBid, record.openSeaFloor].some(point => point?.source === "opensea") || (record.sources ?? []).includes("opensea");
    return {
      details: details ? Math.max(record.detailsAt ?? from, from) : null,
      stats: stats ? Math.max(record.statsAt ?? from, from) : null,
      summary: summary ? Math.max(record.bookAt ?? from, from) : null,
    };
  }

  private allRecords(): CollectionRecord[] {
    return this.sql.exec<Row>("SELECT data FROM collections").toArray().map(row => JSON.parse(row.data) as CollectionRecord);
  }

  /** Sets the alarm for the next time something held from OpenSea passes its retention period. */
  private async scheduleRetention(): Promise<void> {
    const due = this.allRecords().flatMap(record => {
      const held = this.heldFromOpenSea(record);
      return [held.details, held.stats, held.summary].filter((at): at is number => at !== null).map(at => at + OPENSEA_RETENTION_MS + 1000);
    });
    if (due.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...due), Date.now() + 1000));
  }

  private logPurge(collection: string, reason: PurgeReason, removed: Record<string, number>, at = Date.now()): void {
    if (reason !== "byHand" && !Object.values(removed).some(Boolean)) return;
    this.sql.exec("INSERT INTO opensea_purges (at, collection, reason, removed) VALUES (?, ?, ?, ?)", at, collection, reason, JSON.stringify(removed));
    this.sql.exec("DELETE FROM opensea_purges WHERE n <= (SELECT MAX(n) FROM opensea_purges) - 1000");
  }

  /** What a record holds without OpenSea's details or statistics. */
  private static cleared(record: CollectionRecord, details: boolean, stats: boolean): CollectionRecord {
    return {
      ...record,
      ...(details ? { description: null, imageSource: null, totalSupply: null, detailsAt: null } : {}),
      ...(stats ? { owners: null, volume7d: null, volumeAll: null, statsAt: null } : {}),
    };
  }

  /**
   * Runs without the deployment's settings: an operator's registry left behind by a change of collections
   * still deletes what it holds from OpenSea when its retention period ends.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const cutoff = now - OPENSEA_RETENTION_MS;
    for (const record of this.allRecords()) {
      const held = this.heldFromOpenSea(record);
      const details = held.details !== null && held.details < cutoff;
      const stats = held.stats !== null && held.stats < cutoff;
      const summary = held.summary !== null && held.summary < cutoff;
      if (!details && !stats && !summary) continue;
      const cleared = Registry.cleared(record, details, stats);
      // A summary no book has confirmed for the retention period keeps only what is not OpenSea's.
      const other = (point: CollectionRecord["floor"]) => point?.source === "opensea" ? null : point;
      this.write(summary ? { ...cleared, floor: record.otherFloor ?? other(record.floor), bestBid: record.otherBestBid ?? other(record.bestBid),
        openSeaFloor: null, listed: record.otherListed ?? 0, sources: (record.sources ?? []).filter(source => source !== "opensea") } : cleared);
      this.logPurge(record.key, "expired", { details: Number(details), statistics: Number(stats), summary: Number(summary) }, now);
    }
    await this.scheduleRetention();
  }

  /**
   * The result of a successful read of a collection's details from OpenSea: each field set to exactly
   * what OpenSea answered (an empty answer clears the old value), confirmed now. Returns whether the
   * picture address changed, so the book can drop its copy of the old one.
   */
  async confirmOpenSeaDetails(key: string, details: { description: string | null; imageSource: string | null; totalSupply: number | null }): Promise<{ pictureChanged: boolean } | null> {
    const record = await this.get(key);
    if (!record) return null;
    this.write({ ...record, ...details, detailsAt: Date.now() });
    if ((record.description ?? null) !== details.description || (record.totalSupply ?? null) !== details.totalSupply ||
        (record.imageSource ?? null) !== details.imageSource) {
      this.logPurge(key, "changed", { details: 1 });
    }
    await this.scheduleRetention();
    return { pictureChanged: (record.imageSource ?? null) !== details.imageSource };
  }

  /** Clears everything a record holds from OpenSea, now, and logs why. */
  async clearOpenSea(key: string, reason: PurgeReason): Promise<void> {
    const record = await this.get(key);
    if (!record) return;
    const held = this.heldFromOpenSea(record);
    this.write(Registry.cleared(record, true, true));
    this.logPurge(key, reason, { details: Number(held.details !== null), statistics: Number(held.stats !== null) });
  }

  /** The newest purges of OpenSea's data in this registry, newest first. */
  async openSeaPurgeLog(limit = 100): Promise<PurgeEntry[]> {
    return this.sql.exec<{ at: number; collection: string; reason: PurgeReason; removed: string }>(
      "SELECT at, collection, reason, removed FROM opensea_purges ORDER BY n DESC LIMIT ?", Math.min(Math.max(1, limit), 1000),
    ).toArray().map(row => ({ at: row.at, collection: row.collection, scope: "collection", tokenId: null, reason: row.reason, removed: JSON.parse(row.removed) }));
  }

  /** Highest 7-day volume first; collections with no figure follow, by name. */
  async list(options: ListOptions = {}): Promise<ListResult> {
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 50)), MAX_PAGE);
    const offset = decodeCursor(options.cursor);
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (!options.includeHidden) where.push("status != 'hidden'");
    const query = (options.query ?? "").trim().toLowerCase();
    if (query) {
      where.push("(lower(name) LIKE ? OR slug LIKE ? OR key LIKE ?)");
      const like = `%${query.replace(/[%_]/g, "")}%`;
      args.push(like, like, like);
    }
    const rows = this.sql
      .exec<Row>(
        `SELECT data FROM collections ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY volume IS NULL, volume DESC, name COLLATE NOCASE ASC LIMIT ? OFFSET ?`,
        ...args,
        limit + 1,
        offset,
      )
      .toArray();
    const hasMore = rows.length > limit;
    return {
      data: rows.slice(0, limit).map(parse),
      hasMore,
      nextCursor: hasMore ? encodeCursor(offset + limit) : null,
    };
  }

  async get(key: string): Promise<CollectionRecord | null> {
    const row = this.sql.exec<Row>("SELECT data FROM collections WHERE key = ?", key.toLowerCase()).toArray()[0];
    return row ? parse(row) : null;
  }

  async getBySlug(slug: string): Promise<CollectionRecord | null> {
    const row = this.sql.exec<Row>("SELECT data FROM collections WHERE slug = ?", slug.toLowerCase()).toArray()[0];
    return row ? parse(row) : null;
  }

  async count(origin?: string): Promise<number> {
    return origin
      ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM collections WHERE origin = ?", origin).one().n
      : this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM collections").one().n;
  }

  /**
   * Adds a collection, or updates the descriptive fields of one already here.
   * A collection's book summary, statistics, status and origin survive an
   * update: adding the same contract twice never resets it.
   */
  async upsert(input: NewCollection): Promise<CollectionRecord> {
    const address = input.address.toLowerCase();
    const key = collectionKey({ chainId: input.chainId, collection: address });
    const existing = await this.get(key);
    const record: CollectionRecord = existing
      ? {
          ...existing,
          name: input.name || existing.name,
          description: input.description ?? existing.description,
          openseaSlug: input.openseaSlug ?? existing.openseaSlug,
          imageSource: input.imageSource ?? existing.imageSource,
          totalSupply: input.totalSupply ?? existing.totalSupply,
          standard: input.standard,
          // Details come from OpenSea's collection read: they are confirmed as they arrive.
          ...(input.description != null || input.imageSource != null || input.totalSupply != null ? { detailsAt: Date.now() } : {}),
        }
      : {
          key,
          chainId: input.chainId,
          address,
          slug: this.freeSlug(input.slug || input.openseaSlug || slugify(input.name) || address, address),
          name: input.name,
          description: input.description ?? null,
          standard: input.standard,
          status: input.status,
          origin: input.origin,
          openseaSlug: input.openseaSlug ?? null,
          imageSource: input.imageSource ?? null,
          totalSupply: input.totalSupply ?? null,
          ...(input.description != null || input.imageSource != null || input.totalSupply != null ? { detailsAt: Date.now() } : {}),
          owners: null,
          volume7d: null,
          volumeAll: null,
          statsAt: null,
          floor: null,
          bestBid: null,
          listed: 0,
          sources: [],
          bookSeq: 0,
          bookAt: null,
          addedAt: Date.now(),
        };
    this.write(record);
    await this.scheduleRetention();
    return record;
  }

  /**
   * A book calls this after each sync, and between syncs whenever its floor or best offer changes.
   * Unknown collections are ignored.
   *
   * A book numbers its reports (`reportRev`), each with a number of its own, and a report can arrive after
   * one sent later. One that arrives numbered at or below the number held is dropped: it would put back a
   * price the book has since withdrawn, such as a suspended Hub offer. That includes a report under the
   * very number held, which only another life of the book (its storage emptied) can have sent. A report
   * with no number is taken as it comes.
   *
   * The answer says which happened, so the book never counts a report as delivered when it was not, and a
   * book numbering below what the registry holds (its storage emptied, or an earlier clock that ran ahead)
   * learns the number to pass.
   */
  async report(key: string, summary: BookSummary): Promise<ReportAnswer> {
    const record = await this.get(key);
    if (!record) return { accepted: false, reason: "unknown" };
    if (typeof summary.reportRev === "number" && typeof record.reportRev === "number" && summary.reportRev <= record.reportRev) {
      return { accepted: false, reason: "older", heldRev: record.reportRev };
    }
    this.write({ ...record, ...summary });
    return { accepted: true };
  }

  async reportStats(key: string, stats: Partial<MarketStats>): Promise<void> {
    const record = await this.get(key);
    if (!record) return;
    const next = { ...record };
    // A successful read (one that says when, statsAt) sets every figure to what OpenSea answered, an
    // empty one included (opensea-retention.ts).
    const read = typeof stats.statsAt === "number";
    for (const [field, value] of Object.entries(stats) as [keyof MarketStats, number | null][]) {
      if (value !== undefined && (value !== null || read)) next[field] = value;
    }
    this.write(next);
    await this.scheduleRetention();
  }

  async setStatus(key: string, status: CollectionRecord["status"]): Promise<void> {
    const record = await this.get(key);
    if (record && record.status !== status) this.write({ ...record, status });
  }

  async note(key: string): Promise<string | null> {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM notes WHERE k = ?", key).toArray()[0];
    return row ? row.v : null;
  }

  async setNote(key: string, value: string): Promise<void> {
    this.sql.exec("INSERT OR REPLACE INTO notes (k, v) VALUES (?, ?)", key, value);
  }

  /**
   * Take the next try at a piece of work that is done once and retried after a wait: true, and
   * the note becomes `now`, unless the note says "done" or a try was taken less than `retryMs`
   * ago. One call, so two callers that arrive together cannot both be given the try (a separate
   * read and write let both through).
   */
  async reserveNote(key: string, now: number, retryMs: number): Promise<boolean> {
    const last = (await this.note(key));
    if (last === "done" || (last !== null && now - Number(last) < retryMs)) return false;
    this.sql.exec("INSERT OR REPLACE INTO notes (k, v) VALUES (?, ?)", key, String(now));
    return true;
  }

  private write(record: CollectionRecord): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO collections (key, slug, name, status, origin, volume, added_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      record.key,
      record.slug,
      record.name,
      record.status,
      record.origin,
      record.volume7d,
      record.addedAt,
      JSON.stringify(record),
    );
  }

  /** The wanted slug, or the wanted slug with part of the address when it is taken. */
  private freeSlug(wanted: string, address: string): string {
    const base = slugify(wanted) || address;
    const taken = (slug: string) =>
      this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM collections WHERE slug = ?", slug).one().n > 0;
    if (!taken(base)) return base;
    const suffixed = `${base}-${address.slice(2, 8)}`;
    return taken(suffixed) ? address : suffixed;
  }
}

/**
 * Every read of a record goes through here, so no reader (the collection API,
 * the home page, the collection header) gets a floor or best offer past its
 * expiry, or a legacy NFTX spot price persisted by older code.
 */
function parse(row: Row): CollectionRecord {
  // The floor the book last reported, while it is inside its expiry; otherwise
  // none until the book reports again (at its alarm, within about a second).
  // Never a floor the book did not report, and never a legacy NFTX entry.
  const { floorAfter: _dropped, ...record } = JSON.parse(row.data) as CollectionRecord & { floorAfter?: unknown };
  return { ...record, floor: livePoint(record.floor), bestBid: livePoint(record.bestBid) };
}

function encodeCursor(offset: number): string {
  return btoa(`o:${offset}`).replace(/=+$/, "");
}

function decodeCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  try {
    const match = /^o:(\d{1,9})$/.exec(atob(cursor));
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}
