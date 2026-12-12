import { nftxListingTerms } from "./nftx-venue.js";
export { floorInventoryCount, nftxV4VenueUrl } from "./nftx-venue.js";

export const SELL_SOURCE_MAX_AGE_MS = 90_000;

// An explicit visitor read extends one venue on the collection page. Each feed
// has its own cursor and an in-flight reply belongs only to its original prefix.
export class VenuePages {
  seed;
  cursor = null;
  rows = [];
  epoch = 0;
  busy = false;
  error = false;
  readAt = 0;
  seen = new Set();
  paused = false;
  restarting = false;
  direct = false;
  publication;

  get retained() { return this.paused || this.restarting || this.error; }

  observe(seed, now = Date.now(), retain = false, publication) {
    seed ??= null;
    const expired = this.readAt && now - this.readAt >= 180_000;
    if (this.direct && this.publication === publication) {
      if (expired) this.pause();
      return;
    }
    if (retain && seed && this.rows.length && (this.paused || this.restarting || this.direct || expired)) {
      if (this.paused || !this.restarting || seed !== this.seed) {
        const rows = this.rows;
        this.reset(seed);
        this.rows = rows;
        this.restarting = true;
      }
    } else if (seed !== this.seed || this.paused || this.direct || expired) this.reset(seed);
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.epoch++;
    this.busy = this.error = false;
  }

  reset(seed) {
    this.seed = this.cursor = seed ?? null;
    this.rows = [];
    this.epoch++;
    this.busy = this.error = false;
    this.paused = this.restarting = false;
    this.direct = false;
    this.publication = undefined;
    this.readAt = 0;
    this.seen.clear();
  }

  async restart(read, publication) {
    if (this.busy) return;
    const epoch = this.epoch;
    const initial = Symbol("first venue page");
    const fresh = new VenuePages();
    fresh.reset(initial);
    this.busy = true;
    try {
      await fresh.load(() => read(null));
      if (epoch !== this.epoch) return;
      if (fresh.error) {
        this.error = true;
        return;
      }
      this.reset(null);
      this.direct = true;
      this.publication = publication;
      this.cursor = fresh.cursor;
      this.rows = fresh.rows;
      this.readAt = fresh.readAt;
    } finally {
      if (epoch === this.epoch) this.busy = false;
    }
  }

  async load(read) {
    if (!this.cursor || this.busy || this.paused) return;
    const epoch = this.epoch;
    const cursor = this.cursor;
    this.busy = true;
    this.error = false;
    try {
      const page = await read(cursor);
      if (epoch !== this.epoch) return;
      if (!Array.isArray(page.data) || (page.nextCursor !== null && (typeof page.nextCursor !== "string" ||
          !page.nextCursor || page.nextCursor.length > 2048 || page.nextCursor === cursor || this.seen.has(page.nextCursor)))) {
        throw new Error("The venue returned an invalid continuation.");
      }
      this.seen.add(cursor);
      if (this.restarting) {
        this.rows = [];
        this.restarting = false;
      }
      this.rows.push(...page.data);
      this.cursor = page.nextCursor;
      this.readAt ||= Date.now();
    } catch {
      if (epoch === this.epoch) this.error = true;
    } finally {
      if (epoch === this.epoch) this.busy = false;
    }
  }
}

/** The explicit listing feed starts independently of the floor-inventory snapshot.
 * A failed refresh keeps the last successful pages visible for the visitor. */
export class NftxListingPages {
  pages = new VenuePages();
  attempted = false;
  busy = false;
  refreshFailed = false;

  async load(read, restart = false) {
    if (this.busy || (!restart && this.attempted && !this.pages.cursor)) return;
    const first = restart || !this.attempted;
    const pages = first ? new VenuePages() : this.pages;
    const initial = Symbol("first listing page");
    if (first) pages.reset(initial);
    this.attempted = this.busy = true;
    try {
      await pages.load(cursor => read(cursor === initial ? null : cursor));
      if (first) this.refreshFailed = pages.error;
      if (!pages.error) this.pages = pages;
    } finally {
      this.busy = false;
    }
  }

  levels() {
    return this.pages.rows.map(row => ({
      id: row.id, tokenId: row.tokenId, source: "nftx-listing", href: row.href, listingTerms: nftxListingTerms(row),
      priceWei: null, takerWei: null, feeWei: null,
    }));
  }
}

/** OpenSea can repeat or reprice one token across pages. Native orders keep their signed identities. */
export function withOpenSeaPages(book, additional, now = Math.floor(Date.now() / 1000)) {
  if (!additional.length) return book;
  const best = new Map();
  const rows = [];
  for (const row of [...book, ...additional]) {
    if (row.source !== "opensea") { rows.push(row); continue; }
    if (row.expiresAt != null && row.expiresAt <= now) continue;
    const key = openSeaRowKey(row);
    const previous = best.get(key);
    if (!previous || BigInt(row.takerWei) < BigInt(previous.takerWei) ||
        (row.takerWei === previous.takerWei && row.id < previous.id)) best.set(key, row);
  }
  return [...rows, ...best.values()];
}

const openSeaRowKey = row => row.tokenId + ":" + row.currency + ":" + (row.variablePrice === true);

const OPEN_SEA_LISTINGS_MAX_AGE_MS = 180_000;

export function openSeaReadState(feed, now = Date.now()) {
  if (!feed || (!feed.asOf && feed.status !== "ok")) return "pending";
  if (feed.status !== "ok" || (feed.validUntil ?? feed.asOf + OPEN_SEA_LISTINGS_MAX_AGE_MS) <= now) return "unavailable";
  return feed.nextCursor === null ? "complete" : "partial";
}

export const openSeaInventoryCurrent = (feed, now = Date.now()) => ["complete", "partial"].includes(openSeaReadState(feed, now));

export const priorOpenSeaObservation = row => ({ ...row, priceWei: null, takerWei: null, feeWei: null, priorObservation: true });

/** The local prefix wins over older continuation rows for the same currency. */
export function observedOpenSeaLevels(book, pages, fresh, now = Math.floor(Date.now() / 1000)) {
  if (pages.direct) book = book.filter(row => row.source !== "opensea");
  if (!fresh) {
    return withOpenSeaPages(book, pages.rows, now).map(row => row.source === "opensea" ? priorOpenSeaObservation(row) : row);
  }
  if (!pages.retained) return withOpenSeaPages(book, pages.rows, now);
  const current = new Set(book.filter(row => row.source === "opensea").map(openSeaRowKey));
  return [...book, ...withOpenSeaPages([], pages.rows, now)
    .filter(row => !current.has(openSeaRowKey(row))).map(priorOpenSeaObservation)];
}

/** Earlier observations never replace a token in the current vault prefix. */
export function observedVaultTokens(prefix, pages, fresh) {
  const tokens = new Map();
  if (pages.direct) prefix = [];
  for (const row of prefix) tokens.set(row.tokenId, fresh ? row : { ...row, priorObservation: true });
  for (const row of pages.rows) {
    if (!tokens.has(row.tokenId)) tokens.set(row.tokenId, fresh && !pages.retained ? row : { ...row, priorObservation: true });
  }
  return [...tokens.values()];
}

export function inventoryValidUntil(liquidity, version) {
  const at = liquidity?.checkedAt ? liquidity.checkedAt[version] : liquidity?.asOf;
  // Allow one sync interval beyond the scheduled discovery read.
  const minutes = version === "v4" ? 6 : liquidity?.pools.some(pool => pool.version === "v2") ? 3 : 11;
  return at ? at + minutes * 60_000 : 0;
}

export function inventoryStatus(liquidity, version, now = Date.now()) {
  if (!liquidity || liquidity.errors?.some(error => error.version === version) ||
      liquidity.pools.some(pool => pool.version === version && pool.status !== "available")) return "unavailable";
  return inventoryValidUntil(liquidity, version) > now ? "ok" : "stale";
}

/** Successful V2 vaults are published even when a sibling vault fails. */
export function poolInventoryCurrent(liquidity, pool, now = Date.now()) {
  if (pool.status !== "available" || pool.priorInventoryAsOf !== undefined) return false;
  const errors = liquidity.errors?.filter(error => error.version === pool.version) ?? [];
  if (errors.some(error => !error.poolId || error.poolId === pool.id)) return false;
  if (!errors.length) return inventoryValidUntil(liquidity, pool.version) > now;
  const attemptedAt = liquidity.triedAt?.[pool.version] ?? liquidity.asOf;
  return pool.version === "v2" && attemptedAt + 180_000 > now;
}

export function poolReadState(liquidity, version, now = Date.now()) {
  const pools = liquidity?.pools.filter(pool => pool.version === version) ?? [];
  const errors = liquidity?.errors?.some(error => error.version === version);
  if (!liquidity || (!errors && liquidity.checkedAt && !liquidity.checkedAt[version] && !liquidity.triedAt?.[version])) return "pending";
  if (errors || pools.some(pool => !poolInventoryCurrent(liquidity, pool, now))) {
    return pools.some(pool => poolInventoryCurrent(liquidity, pool, now)) ? "partial" : "unavailable";
  }
  if (inventoryValidUntil(liquidity, version) <= now) return "unavailable";
  return pools.some(pool => pool.inventoryNextCursor || pool.publicListingCount > 0) ? "partial" : "complete";
}

export function nativeChecksCurrent(health, side, now = Date.now()) {
  return health?.[side] === "empty" || (health?.[side] === "checked" && health.validUntil > now);
}

export function nativeReadState(health, side, now = Date.now()) {
  if (!health || nativeChecksCurrent(health, side, now)) return "complete";
  if (health[side] === "pending") return "pending";
  return health[side] === "partial" ? "partial" : "unavailable";
}

export function nativeHealthNotice(nativeHealth, now = Date.now()) {
  const notes = [];
  for (const [side, label] of [["asks", "listings"], ["bids", "offers"]]) {
    if (!nativeHealth || nativeChecksCurrent(nativeHealth, side, now)) continue;
    const pass = nativeHealth.coverage?.[side];
    const coverage = nativeHealth[side] === "partial" && pass && pass.checked < pass.total
      ? ` The last pass checked ${pass.checked} of ${pass.total}.` : "";
    notes.push(`Current availability of marketplace ${label} is unknown. The book shows their last recorded state.${coverage}`);
  }
  return notes.join(" ");
}

/** Report each source independently, including retained inventory after a failed read. */
/** @param {string[] | null} [venues] */
export function inventoryNotice(feed, liquidity, now = Date.now(), venues = null) {
  const notes = [];
  const openSea = openSeaReadState(feed, now);
  if ((!venues || venues.includes("opensea")) && !openSeaInventoryCurrent(feed, now)) {
    notes.push(venues && openSea === "pending" ? "Reading OpenSea listings…"
      : feed?.status === "stale" || feed?.validUntil <= now ? "OpenSea listings await refresh." : "OpenSea listings are unavailable.");
  } else if (feed && feed.nextCursor === undefined) {
    notes.push("OpenSea listing coverage is unknown until the next book refresh.");
  }
  const enabledPools = ["v2", "v4"].filter(version => !venues || venues.includes("nftx-" + version));
  if (!liquidity && enabledPools.length) notes.push(venues ? "Reading NFTX inventory…" : "NFTX inventory is unavailable.");
  else if (liquidity) for (const version of enabledPools) {
    if (venues && poolReadState(liquidity, version, now) === "pending") {
      notes.push(`Reading NFTX ${version.toUpperCase()} inventory…`);
      continue;
    }
    for (const pool of liquidity.pools.filter(pool => pool.version === version && pool.quote?.status === "thin")) {
      notes.push(`NFTX ${pool.id.toUpperCase()} browsing prices are unavailable. ${pool.quote.reason ?? "The pool exceeded its comparison limit."}`);
    }
    const status = inventoryStatus(liquidity, version, now);
    if (status === "unavailable") notes.push(`NFTX ${version.toUpperCase()} inventory could not be refreshed. Previously read holdings may still be shown.`);
    if (status === "stale") notes.push(`NFTX ${version.toUpperCase()} holdings await refresh.`);
    if (status === "ok" && liquidity.tokens) {
      for (const pool of liquidity.pools.filter(pool => pool.version === version && !pool.inventoryNextCursor)) {
        const loaded = liquidity.tokens[pool.id]?.length;
        if (loaded === pool.inventoryCount) continue;
        if (pool.publicListingCount > 0 && loaded !== undefined) {
          notes.push(`NFTX reports ${pool.inventoryCount} NFTs in V4 custody and ${pool.publicListingCount} public listings. The floor inventory returned ${loaded} distinct NFTs.`);
        } else notes.push(`NFTX ${version.toUpperCase()} returned a partial inventory.`);
      }
    }
  }
  return notes.join(" ");
}
