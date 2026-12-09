// Sweep, random-redeem and ask-list helpers for the collection page.
//
// Prices here come from a stored V2 or V4 curve, the unit estimate shown on a
// vault tile, or a listing snapshot. None of them is a live quote, and filling the
// cart never buys or reserves anything.

const version = new URL(import.meta.url).search;
const { esc, fmtCount, fmtEth, selectionKey, sourceName, SWEEP_MAX, sweepBar, sweepWei, marginal, curveCost, randomCurve, planSweep } =
  /** @type {typeof import("./render.js")} */ (await import(`./render.js${version}`));

/** The slider always runs from 0 to this many items. */
export { SWEEP_MAX, sweepBar, marginal, curveCost, randomCurve, planSweep };

const HOLDINGS_TTL_MS = 30_000;
const OWNERSHIP_NOTE_DETAIL = "You may see a previous owner’s listing for an NFT you hold. Checkout checks this before asking your wallet.";
export const PARTIAL_OWNERSHIP_NOTE = `Ownership couldn’t be fully checked. ${OWNERSHIP_NOTE_DETAIL}`;
export const UNINDEXED_OWNERSHIP_NOTE = `Ownership isn't indexed for this collection. ${OWNERSHIP_NOTE_DETAIL}`;

/**
 * @typedef {(cursor: string | null) => Promise<{
 *   status: string, index?: {complete: boolean, issue?: string | null} | null,
 *   holdings: {tokenId: string}[], nextCursor: string | null, holdingsAtBlock?: number | null, held?: number | null
 * } | null | undefined>} HoldingsPageReader
 */
/** @param {HoldingsPageReader} readPage @param {string | null} cursor */
async function readHoldingsPage(readPage, cursor) {
  try {
    return await readPage(cursor);
  } catch {
    // A failed or rate-limited read leaves ownership coverage unknown.
    return null;
  }
}

/** Keep the IDs we could read at one block, even when coverage is partial. @param {HoldingsPageReader} readPage */
export async function readOwnedIds(readPage) {
  const ids = new Set();
  const visited = new Set();
  const first = await readHoldingsPage(readPage, null);
  let page = first;
  while (page?.status === "ok" && page.holdingsAtBlock === first.holdingsAtBlock) {
    for (const item of page.holdings) ids.add(selectionKey(item.tokenId));
    if (!page.index?.complete || page.index.issue) break;
    const cursor = page.nextCursor;
    if (!cursor) return { ids, complete: true };
    if (visited.has(cursor)) break;
    visited.add(cursor);
    page = await readHoldingsPage(readPage, cursor);
  }
  return { ids, complete: false };
}

/** One wallet's cached reads. Notify the desk only about the current snapshot.
 * @param {HoldingsPageReader} readPage
 * @param {(page: Awaited<ReturnType<HoldingsPageReader>>, ownership?: Awaited<ReturnType<typeof readOwnedIds>>) => void} [onRead]
 */
export function createHoldingsReader(readPage, onRead) {
  let cached;
  const snapshot = () => {
    if (cached?.expiresAt > Date.now()) return cached;
    const read = { expiresAt: Infinity, page: readHoldingsPage(readPage, null), ownership: null };
    cached = read;
    void read.page.then(page => {
      if (!read.ownership) {
        read.expiresAt = Date.now() + HOLDINGS_TTL_MS;
        if (cached === read) onRead?.(page);
      }
    });
    return read;
  };
  return {
    firstPage: () => snapshot().page,
    ownedIds() {
      const read = snapshot();
      if (!read.ownership) {
        read.expiresAt = Infinity;
        read.ownership = readOwnedIds((cursor) => cursor ? readPage(cursor) : read.page).then(async owned => {
          const page = await read.page;
          if (cached === read) onRead?.(page, owned);
          return owned;
        }).finally(() => {
          read.expiresAt = Date.now() + HOLDINGS_TTL_MS;
        });
      }
      return read.ownership;
    },
    invalidate() { cached = undefined; },
  };
}

/**
 * The market listing pages need a refresh only for changes to marketplace asks.
 * @param {import("@hub/shared").Depth} previous
 * @param {import("@hub/shared").Depth} next
 * @param {import("@hub/shared").HubEvent[]} events
 * @param {{id: string, source: string}[]} loaded
 * @param {boolean} [reconnectSnapshot]
 */
export function marketListingsChanged(previous, next, events = [], loaded = [], reconnectSnapshot = false) {
  if (next.seq === previous.seq) return false;
  // A socket snapshot can hide changes beyond its depth after a connection gap.
  if (reconnectSnapshot) return true;
  const market = (book) => book.asks.filter((level) => level.source !== "nftx");
  const listed = (book) => book.listed - (book.counts?.nftx.asks ?? 0);
  return listed(next) !== listed(previous)
    || ["native", "opensea", "punks"].some((source) => next.counts?.[source]?.asks !== previous.counts?.[source]?.asks)
    || JSON.stringify(market(next)) !== JSON.stringify(market(previous))
    || events.some((event) => event.type === "order.upsert"
      ? event.order.side === "ask" && event.order.source !== "nftx"
      : loaded.some((level) => level.id === event.id && level.source !== "nftx"));
}

/** The listing itself can rule out its maker even without a complete owner index. */
export function excludesBuyer(level, account, ownedIds) {
  return Boolean(account && level.maker?.toLowerCase() === account) || Boolean(ownedIds?.has(selectionKey(level.tokenId)));
}

/**
 * A live book update carries only the cheapest asks. Keep the longer list the
 * page already read beyond that point, so OpenSea rows past the first screen
 * do not disappear. Within the fresh range the update is authoritative: rows
 * it no longer contains are gone. `listed` is the book's row count, so a
 * fresh list at least that long is the whole book.
 */
export function mergeAsks(fresh, known, listed = Infinity) {
  if (!Array.isArray(fresh)) return Array.isArray(known) ? known : [];
  if (!Array.isArray(known) || known.length <= fresh.length || fresh.length === 0 || fresh.length >= listed) return fresh;
  const cutoff = sweepWei(fresh.at(-1).takerWei);
  if (cutoff === null) return fresh;
  const ids = new Set(fresh.map((level) => level.id));
  const tokens = new Set(fresh.filter((level) => level.tokenId !== null).map((level) => selectionKey(level.tokenId)));
  const tail = known.filter((level) => {
    if (ids.has(level.id) || level.tokenId === null) return false;
    if (tokens.has(selectionKey(level.tokenId))) return false;
    const price = sweepWei(level.takerWei);
    return price !== null && price >= cutoff;
  });
  return [...fresh, ...tail].slice(0, Number.isFinite(listed) ? Math.max(listed, fresh.length) : undefined);
}

/**
 * What a vault's swept NFTs cost: on its stored curve after `start`, else the
 * tile's estimate (the sweep takes only one NFT without a curve). Null when
 * the curve does not reach that far.
 * @param {{ sweep: number, priceWei: string | null, totalsWei?: string[], start?: number }} pick
 * @returns {bigint | null}
 */
export function unitCost(pick) {
  if (!pick || pick.sweep <= 0) return 0n;
  if (Array.isArray(pick.totalsWei)) return curveCost(pick.totalsWei, pick.start ?? 0, pick.sweep);
  const price = sweepWei(pick.priceWei);
  return price === null ? null : price * BigInt(pick.sweep);
}

/**
 * Cart lines for vault bundles: one line per vault, never one card per NFT.
 * @param {{ curves?: SweepCurve[], randomPicks?: Map<string, { manual: number, sweep: number }>, unitPicks?: Map<string, { sweep: number, priceWei: string | null, version: string, estimated?: boolean, totalsWei?: string[], start?: number }>, pools?: { id: string, version: string }[] }} [options]
 */
export function vaultBundles({ curves = [], randomPicks = new Map(), unitPicks = new Map(), pools = [] } = {}) {
  const bundles = [];
  for (const [poolId, pick] of randomPicks) {
    const quantity = pick.manual + pick.sweep;
    if (quantity <= 0) continue;
    const curve = randomCurve(curves, poolId);
    const total = curve ? curveCost(curve.totalsWei, 0, quantity) : null;
    bundles.push({
      poolId, kind: "random", quantity, version: curve?.version ?? pools.find((pool) => pool.id === poolId)?.version ?? "v2",
      totalWei: total === null ? null : total.toString(),
      label: `${fmtCount(quantity)} random`,
      detail: total === null ? "Stored curve unavailable" : "Stored curve · fees included",
    });
  }
  for (const [poolId, pick] of unitPicks) {
    if (pick.sweep <= 0) continue;
    const total = unitCost(pick);
    bundles.push({
      poolId, kind: "unit", quantity: pick.sweep, version: pick.version,
      totalWei: total === null ? null : total.toString(),
      label: `${fmtCount(pick.sweep)} from vault`,
      detail: Array.isArray(pick.totalsWei)
        ? (total === null ? "Stored curve unavailable" : "Stored curve · fees included")
        : `${pick.estimated ? "Tile unit estimate" : "Spot price, fees extra"} · no stored curve yet`,
    });
  }
  return bundles;
}

/**
 * Maximum number of items the sweep can add right now, up to SWEEP_MAX.
 * When `asks` is null (listings are not yet known completely), returns SWEEP_MAX.
 * @param {{ asks?: import("./render.js").SweepLevel[] | null, curves?: import("./render.js").SweepCurve[], randomStart?: Map<string, number>, units?: Map<string, import("./render.js").SweepUnit>, skipTokens?: Set<string>, skipPools?: Set<string> }} [options]
 */
export function sweepLimit({ asks = null, curves = [], randomStart = new Map(), units = new Map(), skipTokens = new Set(), skipPools = new Set() } = {}) {
  if (asks === null) return SWEEP_MAX;
  let total = 0;
  const seenPools = new Set();
  for (const curve of curves) {
    if (curve.kind !== "random" || !Array.isArray(curve.totalsWei) || skipPools.has(curve.poolId) || seenPools.has(curve.poolId)) continue;
    seenPools.add(curve.poolId);
    const start = randomStart.get(curve.poolId) ?? 0;
    for (let have = 0; total < SWEEP_MAX && marginal(curve.totalsWei, start + have) !== null; have += 1) total += 1;
  }
  for (const [poolId, unit] of units) {
    if (total >= SWEEP_MAX) return SWEEP_MAX;
    if (skipPools.has(poolId) || !(unit.available > 0)) continue;
    if (Array.isArray(unit.totalsWei)) {
      const start = Math.max(0, Math.trunc(unit.start ?? 0) || 0);
      for (let have = 0; total < SWEEP_MAX && have < unit.available && marginal(unit.totalsWei, start + have) !== null; have += 1) total += 1;
    } else if (sweepWei(unit.priceWei) !== null) {
      total += 1;
    }
  }
  const seenTokens = new Set();
  for (const level of asks) {
    if (total >= SWEEP_MAX) return SWEEP_MAX;
    if (level.source === "nftx" || level.tokenId === null || (level.currency ?? "ETH") !== "ETH" || sweepWei(level.takerWei) === null) continue;
    const key = selectionKey(level.tokenId);
    if (skipTokens.has(key) || seenTokens.has(key)) continue;
    seenTokens.add(key);
    total += 1;
  }
  return Math.min(SWEEP_MAX, total);
}

/**
 * What the sweep added, in a few words. Plain text, for textContent.
 * @param {{ random?: { version: string, quantity: number }[], units?: { version: string, quantity: number, curve?: boolean }[], listings?: { source: string, quantity: number }[] | Map<string, number> | Record<string, number> | number }} [summary]
 * @param {boolean} [operator]
 */
export function sweepBreakdown({ random = [], units = [], listings = [] } = {}, operator) {
  const parts = [];
  for (const item of random) if (item.quantity > 0) parts.push(`${fmtCount(item.quantity)} random ${String(item.version ?? "v2").toUpperCase()}`);
  for (const item of units) if (item.quantity > 0) parts.push(`${fmtCount(item.quantity)} ${String(item.version ?? "v4").toUpperCase()}${item.curve ? "" : " at tile estimate"}`);
  if (typeof listings === "number") {
    if (listings > 0) parts.push(`${fmtCount(listings)} ${listings === 1 ? "listing" : "listings"}`);
  } else {
    const entries = Array.isArray(listings)
      ? listings.map((item) => [item.source, item.quantity])
      : listings instanceof Map
        ? [...listings.entries()]
        : Object.entries(listings ?? {});
    for (const [source, quantity] of entries) {
      if (quantity > 0) parts.push(`${fmtCount(quantity)} ${sourceName(source, operator)}`);
    }
  }
  return parts.join(" · ");
}

/** The fixed footer. Count and total are rewritten in place while dragging. */

/**
 * The "Random" card for one V2 vault, placed in the item grid at the price of
 * the next random NFT. `have` is how many random NFTs from this vault are
 * already in the cart, so the price shown is what the next `quantity` would
 * add on the stored curve. Returns the markup and the price it sorts at.
 * @param {SweepCurve} curve
 * @param {{ quantity?: number, have?: number, locked?: boolean }} [options]
 * @returns {{ markup: string, priceWei: string | null }}
 */
export function randomCard(curve, { quantity = 1, have = 0, locked = false } = {}) {
  const room = Math.max(0, curve.totalsWei.length - have);
  const qty = Math.max(1, Math.min(Math.max(room, 1), Math.trunc(quantity) || 1));
  const cost = room ? curveCost(curve.totalsWei, have, qty) : null;
  const next = room ? marginal(curve.totalsWei, have) : null;
  const id = `random-qty-${esc(curve.poolId)}`;
  const venue = `NFTX ${String(curve.version ?? "v2").toUpperCase()}`;
  const status = have
    ? ` ${fmtCount(have)} random already in your cart${room ? "; this price follows them on the curve" : `, the most this stored curve covers`}.`
    : "";
  const off = room && !locked ? "" : " disabled";
  const markup = `<article class="token-tile random-redeem random-card" data-random-pool="${esc(curve.poolId)}"><span class="art art-random" aria-hidden="true"><span class="random-mark">?</span></span><span class="card-line"><span class="tid">Random NFT</span><span class="src src-nftx"><i aria-hidden="true"></i>${esc(venue)}</span></span><output class="price random-price" data-random-price="${esc(curve.poolId)}" for="${id}">${cost === null ? "—" : `${fmtEth(cost)} ETH`}</output><div class="random-row"><label class="random-label" for="${id}">Qty</label><input class="random-qty" id="${id}" type="number" inputmode="numeric" min="1" max="${Math.max(room, 1)}" step="1" value="${qty}" data-random-qty="${esc(curve.poolId)}"${off}><button class="pick random-add" type="button" data-add-random="${esc(curve.poolId)}"${off}>Add random</button></div><p class="random-note">${esc(curve.note)}${esc(status)}</p></article>`;
  return { markup, priceWei: next === null ? null : next.toString() };
}
