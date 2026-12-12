// Markup shared by the Worker and the browser.
//
// The Worker imports this file to render each page before sending it, and
// the browser loads the same file to redraw parts of a page when the book
// changes. One copy of each template means the two can never disagree.
//
// Everything here is a pure function from data to an HTML string. Every value
// that came from outside (names, descriptions, ids) goes through esc().

import { chainOf, explorerLink, shownCurrency, siteChain, usesOrderBooks } from "./chains.js";
import { collectionCapabilities, hasRowThumbnails, supportsPoolImpact } from "./capabilities.js";
import { byLikeness, itemMatches, itemQueryMatcher, needsTraits, traitGroups, VENUE_NAMES, VENUES } from "./filter.js";
import { nftxRoutesFor } from "./nftx-routes.js";
import { openSeaComparisonsShown, operatorPage, ownVenueName } from "./site-voice.js";

export { operatorPage, ownVenueName, setServerOperator } from "./site-voice.js";
import { SELL_SOURCE_MAX_AGE_MS, floorInventoryCount, inventoryStatus, inventoryValidUntil, nativeChecksCurrent, nativeReadState, openSeaInventoryCurrent, openSeaReadState, poolInventoryCurrent, poolReadState } from "./venue-pages.js";

const CRYPTOPUNKS_ADDRESS = "0xb47e3cd837ddf8e4c57f05d70ab865de6e193bbb";

/** @param {unknown} value */
export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

/**
 * Display wording for messages and labels supplied by the API or saved checkout state.
 * @param {unknown} value
 * @param {boolean} [operator] Server-rendered labels get their marketplace context from the request.
 */
export function pandoCopy(value, operator = operatorPage()) {
  const text = String(value ?? "").replace(/\b(?:[Tt]he )?Hub\b/g, "Pando");
  return operator ? text.replace(/\bPando listings and offers\b/g, "Listings and offers made on this site").replace(/\bPando\b/g, "Marketplace") : text;
}

const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * Wei as ETH for reading, not for arithmetic: about four significant figures.
 * @param {string | bigint | null | undefined} wei
 */
export function fmtEth(wei) {
  if (wei === null || wei === undefined || wei === "") return "";
  const signed = BigInt(wei);
  const amount = signed < 0n ? -signed : signed;
  const digits = amount.toString().length;
  const step = 10n ** BigInt(Math.max(0, digits - 4));
  const rounded = amount >= 10_000n * 10n ** 18n ? amount / 10n ** 18n * 10n ** 18n : ((amount + step / 2n) / step) * step;
  const [whole, fraction] = exactEth(rounded).split(".");
  const decimals = amount >= 10n ** 18n && whole.length < 4 ? (fraction ?? "").padEnd(4 - whole.length, "0") : fraction;
  return (signed < 0n ? "-" : "") + group(whole) + (decimals ? `.${decimals}` : "");
}

/** @param {number | null | undefined} n */
export function fmtCount(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "";
  return group(Math.round(n).toString());
}

/**
 * An ETH amount that arrived as a plain number, such as a volume.
 * @param {number | null | undefined} eth
 */
export function fmtAmount(eth) {
  if (eth === null || eth === undefined || !Number.isFinite(eth)) return "";
  if (eth >= 100) return group(Math.round(eth).toString());
  if (eth >= 10) return eth.toFixed(1);
  if (eth >= 1) return eth.toFixed(2);
  if (eth === 0) return "0";
  return String(Number(eth.toPrecision(2)));
}

/** @param {string} address */
export function shortAddress(address) {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** What each source is called on the page. */
export const SOURCE_NAMES = { get native() { return pandoCopy("Hub"); }, opensea: "OpenSea", nftx: "NFTX", "nftx-listing": "NFTX V4 listing", punks: "Punks market" };

/** A source's name; the site's own orders are "Pando" on Pando and "Marketplace" on an operator's site. @param {string} source @param {boolean} [operator] */
export function sourceName(source, operator = operatorPage()) {
  return source === "native" ? pandoCopy("Hub", operator) : SOURCE_NAMES[source] ?? source;
}

/** A source, as a small coloured mark and its name. @param {string} source */
export function sourceKey(source, operator = operatorPage()) {
  const name = sourceName(source, operator);
  return `<span class="src src-${esc(source)}"><i aria-hidden="true"></i>${esc(name)}</span>`;
}

const bidVenue = (level, operator = operatorPage()) => level.venueVersion
  ? `<span class="src src-nftx"><i aria-hidden="true"></i>${esc(poolName(level.venueVersion))}</span>`
  : sourceKey(level.source, operator);

/** A token-specific bid must never become the advertised collection offer. */
export function bestCollectionBid(depth) {
  if (Object.hasOwn(depth.best, "collectionBid")) return depth.best.collectionBid;
  return depth.bids?.find((level) => level.tokenId === null && !isTraitOffer(level) && ["ETH", "WETH"].includes(level.currency)) ?? null;
}

/**
 * A depth as it stands by this page's own clock: orders past their
 * `expiresAt` (a pool ask past its quote's validUntil, a listing past its
 * expiry) are gone, and the best ask, best bid, best collection offer and
 * listed count follow. The page's floor, Listings table, grid, chart and
 * sweep all read through this, so none keeps an expired price when live
 * updates stop arriving.
 */
export function liveDepth(depth, nowMs = Date.now()) {
  if (!depth) return depth;
  const now = Math.floor(nowMs / 1000);
  const alive = (level) => !(typeof level?.expiresAt === "number" && level.expiresAt <= now);
  const asks = (depth.asks ?? []).filter(alive);
  const bids = (depth.bids ?? []).filter(alive);
  const removedAsks = (depth.asks?.length ?? 0) - asks.length;
  if (removedAsks === 0 && bids.length === (depth.bids?.length ?? 0)
    && alive(depth.best?.ask) && alive(depth.best?.collectionBid)) return depth;
  const best = depth.best ?? {};
  const collectionBid = best.collectionBid && alive(best.collectionBid) ? best.collectionBid
    : bids.find((level) => level.tokenId === null && !isTraitOffer(level) && ["ETH", "WETH"].includes(level.currency ?? "ETH") && (level.source !== "nftx" || level.priceKind === "estimate")) ?? null;
  return {
    ...depth, asks, bids,
    counts: depth.counts && { ...depth.counts, nftx: { ...depth.counts.nftx,
      asks: Math.max(0, depth.counts.nftx.asks - (depth.asks ?? []).filter((level) => level.source === "nftx" && !alive(level)).length) } },
    listed: Math.max(0, (typeof depth.listed === "number" ? depth.listed : asks.length) - removedAsks),
    ...(removedAsks && depth.observedInventory ? { observedInventory: undefined } : {}),
    best: { ...best, ask: asks[0] ?? null, bid: bids[0] ?? null, collectionBid },
  };
}

/** The next moment (Unix ms) an order in a depth expires, after `nowMs`; null when none will. */
export function depthNextExpiry(depth, nowMs = Date.now()) {
  const times = [...(depth?.asks ?? []), ...(depth?.bids ?? []), depth?.openSeaListings?.floor, depth?.best?.openSeaCollectionBid, depth?.best?.collectionBid]
    .map((level) => (typeof level?.expiresAt === "number" ? level.expiresAt * 1000 : null));
  times.push(depth?.openSeaListings?.validUntil ?? null);
  times.push(...(depth?.sellSources ?? []).filter(source => source.status === "ok").map(source => source.asOf + SELL_SOURCE_MAX_AGE_MS + 1));
  if (depth?.nativeOrderHealth?.asks === "checked" || depth?.nativeOrderHealth?.bids === "checked")
    times.push(depth.nativeOrderHealth.validUntil);
  const upcoming = times.filter((at) => at !== null && at > nowMs);
  return upcoming.length ? Math.min(...upcoming) : null;
}

export { SELL_SOURCE_MAX_AGE_MS };

export function sellReadState(source, now = Date.now()) {
  if (!source || source.status === "pending") return "pending";
  return source.status === "ok" && now - source.asOf <= SELL_SOURCE_MAX_AGE_MS ? "complete" : "unavailable";
}

/** A Hub offer for only the NFTs with one trait: never a collection offer. */
export const isTraitOffer = (level) => level?.scope?.kind === "tokens";
/** What a bid is for, as the bids table's Token column says it. */
function bidFor(level) {
  if (level.scope?.kind === "token") return `<span class="trait-scope">One NFT</span> #${esc(level.scope.tokenId)}`;
  if (level.tokenId !== null) return `#${esc(level.tokenId)}`;
  // An offer for several NFTs, one per sale: how many it can still buy.
  const several = Number.isSafeInteger(level.remainingQuantity) && level.remainingQuantity > 1
    ? `<span class="table-note" title="Buys one NFT per sale, up to this many">Up to ${esc(level.remainingQuantity.toLocaleString("en-GB"))}</span>` : "";
  if (isTraitOffer(level)) {
    const s = level.scope;
    return `<span class="trait-scope" title="${esc(`For any of the ${s.count} NFTs with ${s.traitType}: ${s.traitValue}; not for every NFT`)}">Trait</span> ${esc(s.traitType)}: ${esc(s.traitValue)}<span class="table-note">${esc(Number(s.count).toLocaleString("en-GB"))} NFTs</span>${several}`;
  }
  return `Collection${several}`;
}

/**
 * The highest bid for one particular NFT (a punk bid, say), when it beats
 * every collection-wide offer. It is shown beside the best offer, never as it.
 */
export function bestTokenBid(depth) {
  const top = depth.bids?.find((level) => level.tokenId !== null && ["ETH", "WETH"].includes(level.currency)) ?? null;
  if (!top) return null;
  const collection = bestCollectionBid(depth);
  try {
    return !collection || BigInt(top.takerWei) > BigInt(collection.takerWei) ? top : null;
  } catch {
    return null;
  }
}

/** @param {Array<{venue:string, status:string}>} [sources] @param {boolean} [operator] */
export function sellSourceNote(sources = [], operator) {
  const names = { opensea: "OpenSea", "nftx-v2": "NFTX V2", "nftx-v4": "NFTX V4" };
  const gaps = sources.filter((source) => source.status !== "ok");
  const status = gaps.length ? `${gaps.map((source) => `${names[source.venue] ?? source.venue}: ${source.status === "pending" ? "checking" : source.status === "stale" ? "awaiting refresh" : "unavailable"}`).join(" · ")}. ` : "";
  return `${status}One NFT, after venue fees and any ${pandoCopy("Hub fee", operator)}, before gas. ${shownCurrency("ETH")} and ${shownCurrency("WETH")} are compared 1:1. Pool proceeds are estimates; selling requires a fresh quote and checks for your NFT.`;
}

const eth = (wei) => `${fmtEth(wei)}<span class="unit"> ${esc(shownCurrency("ETH"))}</span>`;
const dash = '<span class="none">None</span>';

/**
 * @typedef {{ chainId: number, address: string, media: boolean }} Where
 * @typedef {{ id: string, source: string, tokenId: string | null, priceWei: string | null, feeWei: string | null, takerWei: string | null, currency?: string, poolId?: string, version?: string, priceKind?: string, priceReading?:boolean, priceUnread?:boolean, venueVersion?: string, maker?: string | null, href?: string, listingTerms?: string, priorObservation?: boolean, variablePrice?: boolean, scope?: { kind: string, tokenId?: string, traitType?: string, traitValue?: string, count?: number } }} Level
 * @typedef {{ seller?: any, selectable?: boolean, selected?: boolean, elsewhere?: boolean, locked?: boolean, projected?: boolean, updating?: boolean, estimated?: boolean, match?: { matched: number, of: number } | null, offer?: Level | null, last?: { priceWei: string, currency: string, timestamp: number } | null, href?: string, floor?: { takerWei: string, currency?: string } | null, unlisted?: boolean, also?: { venue: string, takerWei: string, currency?: string } | null }} CardOptions
 * @typedef {{ id: string, version: string, inventoryCount: number, priceWei: string | null, status: string, message?: string, quote?: {status:string, validUntil?:number|null}|null }} Pool
 */

/** @param {Where} where @param {string | null} tokenId */
export function tokenImage(where, tokenId) {
  return tokenId === null ? null : `/img/${where.chainId}/${where.address}/${tokenId}`;
}

/** Lazy images can use their rendered width, including when the user switches to the grid.
 * @param {{chainId:number, address:string}} where @param {string} src */
export function rowImageSources(where, src) {
  if (!hasRowThumbnails(where.chainId, where.address)) return "";
  const url = esc(src);
  return ` srcset="${url}?size=row 108w, ${url} 512w" sizes="auto, 512px"`;
}

/**
 * The offer a holder of this NFT could take now: a bid for this NFT when it
 * beats every collection-wide offer, else the best collection offer.
 * @param {{ asks?: Level[], bids?: Level[], best?: any }} depth @param {string | null} tokenId
 */
export function offerFor(depth, tokenId) {
  const collection = bestCollectionBid(depth);
  const own = tokenId === null ? null
    : depth.bids?.find((level) => level.tokenId === tokenId && ["ETH", "WETH"].includes(level.currency ?? "ETH")) ?? null;
  try {
    return own && (!collection || BigInt(own.takerWei) > BigInt(collection.takerWei)) ? own : collection;
  } catch {
    return collection;
  }
}

/** "now", "6m", "4h", "3d": how long ago, for a column of times. @param {number} seconds Unix seconds */
export function fmtAgo(seconds, now = Date.now() / 1000) {
  const gone = Math.max(0, now - seconds);
  if (gone < 60) return "now";
  if (gone < 3600) return `${Math.floor(gone / 60)}m`;
  if (gone < 172800) return `${Math.floor(gone / 3600)}h`;
  return `${Math.floor(gone / 86400)}d`;
}

const blank = '<span class="none" aria-hidden="true">—</span>';

/**
 * The columns a row shows beyond its price: the best offer, the NFT's last
 * sale, and who is selling. In the grid these are hidden; the layout is the
 * stylesheet's, so the markup is the same either way.
 * @param {Level} level @param {CardOptions} extras
 */
function rowCells(level, { offer = null, last = null, floor = undefined, seller: holder = null } = {}) {
  const offerCell = holder ? holder.value : offer
    ? `<span class="vh">Best offer </span>${fmtEth(offer.takerWei)}<span class="unit"> ${esc(shownCurrency(offer.currency))}</span>${offer.priceKind === "estimate" ? '<span class="cell-note">est.</span>' : offer.tokenId !== null ? '<span class="cell-note">this NFT</span>' : ""}`
    : blank;
  const lastCell = last
    ? `<span class="vh">Last sale </span>${fmtEth(last.priceWei)}<span class="unit"> ${esc(shownCurrency(last.currency))}</span><span class="cell-note">${esc(fmtAgo(last.timestamp))}</span>`
    : blank;
  const seller = holder?.ownsAsk ? "You" : level.poolId ? `${esc(poolName(level.version ?? "v2"))} pool`
    : level.maker ? `<span title="${esc(level.maker)}">${esc(shortAddress(level.maker))}</span>` : blank;
  // The wallet page's rows add the collection's floor (src/ui/wallet.ts); other lists have no such cell.
  const floorCell = floor === undefined ? ""
    : `<span class="cell cell-collection-floor">${floor ? `<span class="vh">Floor </span>${fmtEth(floor.takerWei)}<span class="unit"> ${esc(shownCurrency(floor.currency))}</span>` : blank}</span>`;
  return `${floorCell}<span class="cell cell-offer">${offerCell}</span><span class="cell cell-last">${lastCell}</span><span class="cell cell-seller"><span class="vh">Seller </span>${seller}</span>`;
}

/** Rank only live, collection-wide exits. Each amount is a one-NFT estimate from the book. */
/** @param {{venues: string[]} | null} [market] */
export function collectionSellOptions(depth, account, now = Date.now(), market = null) {
  const bids = [depth.best?.collectionBid, depth.best?.openSeaCollectionBid, ...(depth.bids ?? [])];
  const options = new Map();
  for (const b of bids) {
    if (!livePoint(b, now) || b.tokenId !== null || (b.scope && b.scope.kind !== "collection") || b.maker?.toLowerCase() === account || !["ETH", "WETH"].includes(b.currency)) continue;
    const venue = b.source === "native" && b.scope?.kind === "collection" ? "hub"
      : b.source === "opensea" && b.priceKind === "offer" ? "opensea"
      : b.source === "nftx" && /^nftx:v[24]:bid$/.test(b.id) && b.priceKind === "estimate" ? `nftx-${b.id.split(":")[1]}` : null;
    if (!venue || depth.sellSources?.some(s => s.venue === venue && s.status !== "ok")) continue;
    if (market && (venue === "hub"
      ? !market.venues.includes("native") || nativeReadState(depth.nativeOrderHealth, "bids", now) !== "complete"
      : !market.venues.includes(venue) || sellReadState(depth.sellSources?.find(s => s.venue === venue), now) !== "complete")) continue;
    const sellerWei = b.source === "nftx" ? b.priceWei : b.takerWei;
    if (!sellerWei || BigInt(sellerWei) <= 0n || options.has(b.id)) continue;
    // Use the same IDs as /sell/:id/options so both reads share fill capacity.
    const pool = b.source === "nftx";
    const id = pool ? b.id : b.id.slice(b.source.length + 1);
    options.set(b.id, { id, venue, currency: b.currency, sellerWei, expiresAt: b.expiresAt,
      scope: pool ? "pool" : "collection", remainingQuantity: b.remainingQuantity ?? 1, collectionEstimate: true });
  }
  return [...options.values()].sort(bySellerProceeds);
}

export function sellerAsk(ask, account) {
  return account && ask?.maker?.toLowerCase() === account.toLowerCase() ? livePoint(ask) : null;
}

export function pendingOrderLabel(order) {
  const pending = order?.suspended?.pendingReason;
  return pending === "cancelled" ? "Cancellation being confirmed" : pending === "filled" ? "Fill being confirmed" : "";
}

export function listingReviewNote(orders) {
  const pending = orders.filter(order => pendingOrderLabel(order));
  if (!pending.length) return "Cancel each existing listing on the exchange before reviewing a new price.";
  return [...new Set(pending.map(pendingOrderLabel))].join(". ") + ". Wait for chain finality before reviewing a new price."
    + (pending.length < orders.length ? " Cancel the other existing listings as well." : "");
}

export function sellerActions({ supported, sold, listing, ordersKnown, canList = true }, primary = false) {
  if (!supported || sold) return "";
  const button = (action, title, highlight = false) => `<button type="button" class="btn${highlight ? " primary" : ""}" data-seller-action="${action}">${title}</button>`;
  return button("sell", "Sell now", primary) + (!canList ? "" : !ordersKnown ? button("check", "Check listings")
    : pendingOrderLabel(listing) ? button("check", "Check status")
    : listing ? button("edit", "Edit price") + button("cancel", "Cancel") : button("list", "List"));
}

function sellerCells(data) {
  const { listing, ask, ordersKnown, quote, estimate, sold } = data;
  const status = sold ? "Sold" : pendingOrderLabel(listing) || (listing ? `${listing.suspended ? "Suspended on" : "Listed on"} ${ownVenueName()} · ${fmtEth(listing.priceWei)} ${esc(shownCurrency(listing.currency))}`
    : ask && ask.venue !== "native" ? `Listed on ${esc(SOURCE_NAMES[ask.venue] ?? ask.venue)} · ${fmtEth(ask.priceWei)} ${esc(shownCurrency(ask.currency))}`
    : ordersKnown && !data.staleAsk ? "Not listed" : "Listing status unavailable");
  const best = !data.supported || sold ? null : data.planned !== undefined ? data.planned
    : quote ? quote.options.find(o => livePoint(o)) : estimate;
  const estimateLabel = !quote || best?.collectionEstimate ? " · collection estimate" : best?.scope === "pool" ? " · pool estimate" : "";
  const value = !data.supported || sold ? blank : best ? `<small>Sell now for${estimateLabel}</small>${sellerAmount(best)}`
    : data.planned === null && quote?.options.some(o => livePoint(o)) ? "No other quoted offer or pool"
    : !quote || quote.collectionEstimate ? "Collection estimate unavailable" : quote.unavailable?.length ? "Unknown" : quote.options.length ? "Offer expired" : "No current offer";
  const shown = listing ?? (ask?.venue === "native" ? null : ask);
  const net = ask && listing && ask.id === listing.id ? ask.sellerWei : null;
  const comparison = net ?? shown?.priceWei;
  const beats = !sold && best && comparison && !shown.suspended && ["ETH", "WETH"].includes(shown.currency) && BigInt(best.sellerWei) > BigInt(comparison);
  const gain = beats ? `<small class="seller-gain">${estimateLabel ? "Estimated sale proceeds are" : "Selling now pays"} ${fmtEth(best.sellerWei)} ${esc(shownCurrency(best.currency))}, above your ${net ? "listing proceeds" : "listed price"} of ${fmtEth(comparison)} ${esc(shownCurrency(shown.currency))} before gas.</small>` : "";
  return { status, ownsAsk: Boolean(ask || listing), value: `<span class="seller-value">${value}</span>`, gain, actions: sellerActions(data, beats) };
}

/** Catalogue holdings, including unlisted NFTs, use the same token card as the live book. */
export function sellerTile(data) {
  const level = data.level ?? { id: "", tokenId: data.tokenId, source: "", priceWei: null, takerWei: null, feeWei: null };
  return tokenCard(level, data.where, { selectable: true, unlisted: !data.level, seller: data });
}

function sellerAmount(option) {
  const source = option.venue === "hub" ? "native" : option.venue;
  const mark = source.startsWith("nftx-") ? bidVenue({ venueVersion: source.slice(5) }) : sourceKey(source);
  return `<b title="${exactEth(option.sellerWei)} ${esc(shownCurrency(option.currency))}">${fmtEth(option.sellerWei)} ${esc(shownCurrency(option.currency))}</b> ${mark}`;
}

export function sellerControls(count, selected, pricing, canList = true) {
  return `<label><input type="checkbox" data-seller-all${count && count === selected ? " checked" : ""}> Select all ${count} on page</label>
    <input type="range" min="0" max="${count}" value="${selected}" aria-label="Number of NFTs selected" data-seller-range>
    <span>${selected} selected</span><div class="seg"><button type="button" data-seller-mode="sell" aria-pressed="${!pricing}">Sell now</button>${canList ? `<button type="button" data-seller-mode="list" aria-pressed="${pricing}">List for sale</button>` : ""}</div>`;
}

const sellOptionKey = o => o.venue + ":" + o.id;
const bySellerProceeds = (a, b) => BigInt(a.sellerWei) > BigInt(b.sellerWei) ? -1 : BigInt(a.sellerWei) < BigInt(b.sellerWei) ? 1 : 0;

/** Add collection estimates to a partial NFT read. Prefer its individual quote
 * when both reads name the same order. A complete NFT read stands on its own. */
export function sellQuoteFor(collection, individual) {
  if (!individual) return collection;
  if (!individual.unavailable?.length && !individual.options.some(o => !livePoint(o))) return individual;
  const options = individual.options.filter(o => livePoint(o));
  const known = new Set(options.map(sellOptionKey));
  const estimates = collection.options.filter(o => !known.has(sellOptionKey(o)));
  return { ...individual, options: [...options, ...estimates].sort(bySellerProceeds) };
}

/** Limit each order to its lowest observed fill count and each pool to its one-NFT quote. */
export function sellCapacity(quotes, remainingAfterSale = new Map()) {
  const capacity = new Map(remainingAfterSale);
  for (const quote of quotes) for (const o of quote?.options ?? []) {
    if (!livePoint(o)) continue;
    const key = sellOptionKey(o);
    const fills = (o.venue === "opensea" || o.venue === "hub") && Number.isSafeInteger(o.remainingQuantity) ? o.remainingQuantity : 1;
    capacity.set(key, Math.min(capacity.get(key) ?? Infinity, fills));
  }
  return capacity;
}

export function unspentSellOption(option, spentPools, unknownPoolSpendAt) {
  return !unknownPoolSpendAt.has(option.venue)
    && (!spentPools.has(option.venue) || option.expiresAt > spentPools.get(option.venue));
}

/** Pick the best remaining option for each NFT, in selection order. */
export function allocateSellOptions(items, remainingAfterSale = new Map(), spentPools = new Map(), unknownPoolSpendAt = new Map()) {
  const capacity = sellCapacity(items.map(item => item.quote), remainingAfterSale);
  const plan = new Map();
  for (const { tokenId, quote } of items) {
    if (!quote) continue;
    const best = quote.options.find(o => livePoint(o) && capacity.get(sellOptionKey(o)) > 0
      && unspentSellOption(o, spentPools, unknownPoolSpendAt));
    plan.set(tokenId, best ?? null);
    if (best) {
      const key = sellOptionKey(best);
      capacity.set(key, capacity.get(key) - 1);
    }
  }
  return plan;
}

export function sellBasket(items, pricing, commonPrice, plan = allocateSellOptions(items)) {
  const totals = new Map();
  let missing = 0;
  const rows = items.map(({ tokenId, quote, price, priceWei }) => {
    let amount;
    if (pricing) {
      if (priceWei) {
        amount = `${esc(price)} ${esc(shownCurrency("ETH"))}`;
        totals.set("ETH", (totals.get("ETH") ?? 0n) + BigInt(priceWei));
      } else {
        missing++;
        amount = price ? `Invalid ${shownCurrency("ETH")} price` : "Enter a price";
      }
    } else {
      const best = plan.get(tokenId);
      if (best) {
        totals.set(best.currency, (totals.get(best.currency) ?? 0n) + BigInt(best.sellerWei));
        amount = sellerAmount(best) + `<small>${best.collectionEstimate ? "Collection estimate" : best.scope === "pool" ? "Pool estimate" : "NFT quote"}</small>`;
      } else {
        missing++;
        amount = !quote ? "Checking offers…" : quote.options.some(o => livePoint(o)) ? "No other quoted offer or pool" : "Estimate unavailable";
      }
    }
    return `<li data-seller-id="${esc(tokenId)}"><span><b>#${esc(tokenId)}</b> ${amount}</span><button type="button" class="btn" data-seller-action="${pricing ? "list" : "sell"}"${pricing && !priceWei ? " disabled" : ""}>Review ${pricing ? "listing" : "sale"}</button></li>`;
  }).join("");
  return `${pricing ? `<label class="seller-price">One ${shownCurrency("ETH")} price for all selected<input inputmode="decimal" data-seller-common value="${esc(commonPrice)}"></label><button type="button" class="btn" data-seller-apply${items.length ? "" : " disabled"}>Apply price</button>` : ""}
    ${items.length ? `<ul class="seller-plan">${rows}</ul>` : "<p>Select NFTs to build your plan.</p>"}
    ${items.length ? `<p><b>${pricing ? (missing ? "Priced listings" : "Total asking price") : missing ? "Known estimates" : "Estimated proceeds"}</b> ${[...totals].map(([currency, total]) => fmtEth(total) + " " + esc(currency)).join(" + ") || "Unavailable"}</p>` : ""}
    <p class="note">Review each NFT separately. ${pricing ? "Listings are signed" : "Sales execute"} one at a time. Earlier completions stand if a later step fails.${pricing ? "" : " Each review checks the best price available then. Gas is extra."}</p>`;
}

/** The column names above the rows. Hidden in the grid. */
export function listHead({ floor = false } = {}) {
  return `<div class="list-head" aria-hidden="true"><span></span><span>NFT</span><span>Venue</span><span class="num">Price</span>${floor ? '<span class="num cell-collection-floor">Floor</span>' : ""}<span class="num cell-offer">Best offer, net</span><span class="num cell-last">Last sale</span><span class="cell-seller">Seller</span><span class="list-head-pick"></span></div>`;
}

/** Rows or grid. The choice is kept in this browser by public/theme.js. */
export function viewToggle(gridLabel = "Grid") {
  return `<div class="view-toggle" role="group" aria-label="Layout"><button type="button" data-view-set="rows" aria-pressed="true">Rows</button><button type="button" data-view-set="grid" aria-pressed="false">${esc(gridLabel)}</button></div>`;
}

/**
 * One listing in the list. It is a button: pressing it opens the listing.
 * @param {Level} level @param {Where} where @param {CardOptions} [options]
 */
export function tokenCard(level, where, options = {}) {
  const holder = options.seller;
  const cells = holder && sellerCells(holder);
  const pooled = level.tokenId === null;
  const src = where.media ? tokenImage(where, level.tokenId) : null;
  const art = pooled
    ? `<span class="art art-pool"><span>Any token<br>from the pool</span></span>`
    : src
      ? `<span class="art"><img src="${esc(src)}"${options.href ? "" : rowImageSources(where, src)} alt="" loading="lazy" decoding="async" width="512" height="512"></span>`
      : `<span class="art art-plain"><span>#${esc(level.tokenId)}</span></span>`;
  const label = pooled ? "Pool price" : `#${esc(level.tokenId)}`;
  const venue = options.unlisted ? "None known here" : level.version ? poolName(level.version) : SOURCE_NAMES[level.source] ?? level.source;
  const badge = holder && options.unlisted ? "" : `<span class="src src-${esc(level.source)}"><i aria-hidden="true"></i>${esc(venue)}</span>`;
  const price = options.unlisted ? blank : level.priorObservation ? '<span class="none">Previously observed</span>'
    : level.takerWei === null ? `<span class="none">${level.priceReading ? "Reading pool price…" : level.priceUnread ? "Price not read yet" : "Price unavailable"}</span>`
      : `${fmtEth(level.takerWei)}<span class="unit"> ${esc(shownCurrency(level.currency))}</span>`;
  if (level.source === "nftx-listing") {
    const termsId = `nftx-listing-terms-${esc(level.tokenId)}`;
    return `<a class="card venue-listing" href="${esc(level.href)}" data-venue-listing="${esc(level.id)}" aria-label="View NFTX V4 listing for ${label} on NFTX" aria-describedby="${termsId}">${art}<span class="card-line"><span class="tid">${label}</span>${badge}</span><span class="price-cell"><span class="price" id="${termsId}">${esc(level.listingTerms)}</span><span class="price-note">View listing on NFTX ↗</span></span></a>`;
  }
  if (level.variablePrice) {
    const href = openSeaUrl(level, where);
    return `<a class="card venue-listing" href="${esc(href)}" data-venue-listing="${esc(level.id)}">${art}<span class="card-line"><span class="tid">${label}</span>${badge}</span><span class="price-cell"><span class="price">Changing price · ${level.priorObservation ? "previously observed" : `observed at ${fmtEth(level.priceWei)} ${esc(shownCurrency(level.currency))}`}</span><span class="price-note">View on OpenSea ↗</span></span></a>`;
  }
  // With `href` the card is a link to the NFT's own page (the wallet page), not a button that opens the sheet.
  const [open, close] = options.href ? [`<a class="card" href="${esc(options.href)}"`, "</a>"] : ['<button class="card" type="button"', "</button>"];
  const priceTitle = !holder && !options.unlisted && level.takerWei !== null
    ? ` title="${esc(exactEth(level.takerWei))} ${esc(shownCurrency(level.currency))}"` : "";
  // A pool price is always an estimate from the stored quote (true prices); no note without a price.
  const button = `${open} ${holder ? 'data-seller-action="open" ' : ""}data-id="${esc(level.id)}" data-source="${esc(level.source)}" data-token="${esc(level.tokenId ?? "")}" data-price="${esc(level.priceWei)}" data-fee="${esc(level.feeWei)}" data-taker="${esc(level.takerWei)}" data-currency="${esc(level.currency ?? "ETH")}" data-pool-id="${esc(level.poolId ?? "")}" data-version="${esc(level.version ?? "")}">${art}<span class="card-line"><span class="tid">${label}</span>${badge}</span><span class="price-cell"><span class="price"${priceTitle}>${holder ? cells.status : price}</span>${level.poolId && !options.selected && level.takerWei !== null ? `<span class="price-note">${options.updating ? "Updating estimate…" : options.projected ? "After your cart · estimate" : "Estimate · fees included"}</span>` : ""}${holder ? "" : listingSaving(level)}${options.match ? matchNote(options.match) : ""}${options.also ? `<span class="price-note">Also on ${esc(options.also.venue)} ${fmtEth(options.also.takerWei)} ${esc(shownCurrency(options.also.currency))}</span>` : ""}</span>${pooled ? "" : rowCells(level, holder ? { ...options, seller: cells } : options)}${close}`;
  // No OpenSea link on a card or row: the sheet's venue badge links there (27 Nov 2026).
  if (holder) {
    const id = esc(level.tokenId);
    const check = holder.selecting && holder.supported && !holder.sold ? `<input class="seller-check" type="checkbox" aria-label="Select #${id}" data-seller-check${holder.checked ? " checked" : ""}>` : "";
    const field = holder.checked && holder.pricing ? `<label class="seller-price">Price in ${shownCurrency("ETH")}<input inputmode="decimal" autocomplete="off" data-seller-price aria-label="Listing price for #${id} in ${esc(shownCurrency("ETH"))}" value="${esc(holder.price)}"></label>` : "";
    return `<article class="token-tile seller-tile" data-seller-id="${id}" data-checked="${holder.checked ? 1 : 0}">${check}${button}<span class="seller-actions">${cells.actions}</span>${field}${cells.gain}</article>`;
  }
  if (!options.selectable || pooled) return button;
  return `<article class="token-tile${level.poolId ? " pool-member" : ""}" data-selected="${options.selected ? "1" : "0"}" data-projected="${options.projected ? "1" : "0"}">${button}<button class="pick" type="button" data-select-token="${esc(level.tokenId)}" data-select-id="${esc(level.id)}" aria-pressed="${options.selected ? "true" : "false"}" aria-label="${options.selected ? "Remove" : "Add"} token ${esc(level.tokenId)} ${options.selected ? "from cart" : `from ${esc(venue)} to cart`}"${options.locked ? " disabled" : ""}>${options.selected ? 'In cart <span aria-hidden="true">✓</span>' : options.elsewhere ? "Use this source" : "Add to cart"}</button></article>`;
}

/** "5 of 7 traits match", for an NFT ranked by likeness. @param {{ matched: number, of: number }} match */
export function matchNote(match) {
  return `<span class="match-note"><b>${fmtCount(match.matched)} of ${fmtCount(match.of)}</b> traits match</span>`;
}

/** @param {{ asks: Level[], bids?: Level[], best?: any }} depth @param {Where} where */
export function tokenGrid(depth, where) {
  if (depth.asks.length === 0) {
    return `<p class="empty">Nothing is listed here yet. Each source is read again every minute.</p>`;
  }
  return depth.asks.map((level) => tokenCard(level, where, { offer: offerFor(depth, level.tokenId) })).join("");
}

/** @param {string} version */
export function poolName(version) {
  return `NFTX ${version.toUpperCase()}`;
}

/** A canonical token identity prevents duplicate selection across venues. */
export function selectionKey(tokenId) {
  return BigInt(tokenId).toString();
}

/** Toggle one route for a token; choosing another venue replaces that route. */
export function selectItem(selected, item) {
  const next = new Map(selected);
  const key = selectionKey(item.tokenId);
  if (next.get(key)?.id === item.id) next.delete(key);
  else next.set(key, item);
  return next;
}

export const sweepWei = (value) => {
  if (value === null || value === undefined || value === "") return null;
  try { return BigInt(value); } catch { return null; }
};

/** Marginal cost of the next item on a cumulative curve, or null past its end. */
export function marginal(totals, already) {
  if (!Array.isArray(totals) || already < 0 || already >= totals.length) return null;
  const next = sweepWei(totals[already]);
  const prev = already === 0 ? 0n : sweepWei(totals[already - 1]);
  if (next === null || prev === null || next <= prev) return null;
  return next - prev;
}

/** Cost of `count` more items after `already` on a cumulative curve. */
export function curveCost(totals, already, count) {
  if (!Array.isArray(totals) || count <= 0) return count === 0 ? 0n : null;
  if (already < 0 || already + count > totals.length) return null;
  const end = sweepWei(totals[already + count - 1]);
  const start = already === 0 ? 0n : sweepWei(totals[already - 1]);
  return end === null || start === null ? null : end - start;
}

export function randomCurve(curves, poolId) {
  return curves.find((curve) => curve.poolId === poolId && curve.kind === "random" && Array.isArray(curve.totalsWei)) ?? null;
}

/**
 * The cheapest `count` items, one at a time, across:
 *   - random redeems from each V2 vault with a stored curve, starting after
 *     the random NFTs already in the cart (`randomStart`), so each step pays
 *     the curve's next marginal cost;
 *   - chosen NFTs from a V4 vault (`units`: poolId → { priceWei, available,
 *     totalsWei?, start? }). With a stored curve each one pays the curve's next
 *     step after `start` (the vault's NFTs already in the cart). Without one,
 *     only the next NFT's price is known, so at most one is taken, at the
 *     tile's estimate;
 *   - marketplace listings, cheapest first, skipping tokens in `skipTokens`.
 * Ties go to the vault, which is why random V2 fills first at equal prices.
 * Returns the steps in the order they were chosen.
 * @typedef {{ id: string, source: string, tokenId: string | null, takerWei: string | null, currency?: string }} SweepLevel
 * @typedef {{ poolId: string, version: string, kind: string, totalsWei: string[], note?: string }} SweepCurve
 * @typedef {{ priceWei: string | null, available: number, version: string, estimated?: boolean, totalsWei?: string[], start?: number }} SweepUnit
 * @param {{ asks?: SweepLevel[], curves?: SweepCurve[], count?: number, randomStart?: Map<string, number>, units?: Map<string, SweepUnit>, skipTokens?: Set<string>, skipPools?: Set<string> }} [options]
 */
export function planSweep({ asks = [], curves = [], count = 0, randomStart = new Map(), units = new Map(), skipTokens = new Set(), skipPools = new Set() } = {}) {
  const listings = asks
    .filter((level) => level.source !== "nftx" && level.tokenId !== null && (level.currency ?? "ETH") === "ETH" && sweepWei(level.takerWei) !== null)
    .filter((level) => !skipTokens.has(selectionKey(level.tokenId)))
    .map((level) => ({ level, price: sweepWei(level.takerWei) }))
    .sort((a, b) => (a.price < b.price ? -1 : a.price > b.price ? 1 : 0));
  const seenTokens = new Set();
  const randoms = curves.filter((curve) => curve.kind === "random" && Array.isArray(curve.totalsWei) && !skipPools.has(curve.poolId));
  const flats = [...units].filter(([poolId, unit]) => !skipPools.has(poolId) && unit.available > 0 && (sweepWei(unit.priceWei) !== null || Array.isArray(unit.totalsWei)))
    .map(([poolId, unit]) => ({
      poolId, version: unit.version, price: sweepWei(unit.priceWei), max: unit.available,
      totals: Array.isArray(unit.totalsWei) ? unit.totalsWei : null, start: Math.max(0, Math.trunc(unit.start ?? 0) || 0),
    }));
  const taken = new Map();
  const flatTaken = new Map();
  const steps = [];
  let index = 0;
  const limit = Math.max(0, Math.min(SWEEP_MAX, Math.trunc(count) || 0));
  while (steps.length < limit) {
    let best = null;
    for (const curve of randoms) {
      const have = taken.get(curve.poolId) ?? 0;
      const price = marginal(curve.totalsWei, (randomStart.get(curve.poolId) ?? 0) + have);
      if (price !== null && (best === null || price < best.price)) best = { kind: "random", poolId: curve.poolId, version: curve.version, price };
    }
    for (const flat of flats) {
      const have = flatTaken.get(flat.poolId) ?? 0;
      if (have >= flat.max) continue;
      const price = flat.totals ? marginal(flat.totals, flat.start + have) : have === 0 ? flat.price : null;
      if (price !== null && (best === null || price < best.price)) best = { kind: "unit", poolId: flat.poolId, version: flat.version, price };
    }
    while (index < listings.length && seenTokens.has(selectionKey(listings[index].level.tokenId))) index += 1;
    const listing = listings[index];
    if (listing && (best === null || listing.price < best.price)) {
      best = { kind: "listing", level: listing.level, price: listing.price };
      seenTokens.add(selectionKey(listing.level.tokenId));
      index += 1;
    }
    if (best === null) break;
    if (best.kind === "random") taken.set(best.poolId, (taken.get(best.poolId) ?? 0) + 1);
    if (best.kind === "unit") flatTaken.set(best.poolId, (flatTaken.get(best.poolId) ?? 0) + 1);
    steps.push(best);
  }
  return {
    steps,
    listings: steps.flatMap((step) => (step.kind === "listing" && step.level ? [step.level] : [])),
    random: new Map(taken),
    units: new Map(flatTaken),
    totalWei: steps.reduce((sum, step) => sum + step.price, 0n),
    // True when the plan stopped because the loaded listings ran out.
    short: steps.length < limit,
    listingsUsed: index >= listings.length,
  };
}

/**
 * True while a quote may be shown: it carries a `validUntil` still ahead of
 * the page's own clock. The page checks this itself, so a quote stops pricing
 * anything at its time even when the liquidity poll is failing.
 */
export function quoteCurrent(quote, nowMs = Date.now()) {
  return typeof quote?.validUntil === "number" && quote.validUntil > nowMs;
}

/**
 * True when a pool's NFTs may show a price: the book has a current quote for
 * one NFT from it (usable or thin, within `validUntil`). A pool that is
 * pending, stale or unavailable, or has no quote at all, shows "Price unavailable".
 */
export function poolPriced(pool, nowMs = Date.now()) {
  const status = pool?.quote?.status;
  return pool?.status === "available" && (status === "usable" || status === "thin") && quoteCurrent(pool.quote, nowMs);
}

/** True when the sweep and the depth chart may use a pool: only a usable quote within `validUntil`, never a thin one. */
export function poolSweepable(pool, nowMs = Date.now()) {
  return pool?.status === "available" && pool?.quote?.status === "usable" && quoteCurrent(pool.quote, nowMs);
}

/**
 * True only while this page has a pool estimate request in flight: PoolImpactLoader sets
 * `impactRequested` when the debounced request starts and clears it when the answer or an error
 * arrives. A request still waiting out its debounce is not yet a read.
 */
export function poolPriceReading(pool, state) {
  return !state?.error && poolPriced(pool) && state?.impactLoading === true && state.impactRequested === true && !state.impactError;
}

/**
 * True when the book has never read a buy quote for one NFT from this pool (its quote is
 * "pending": pool-quotes.ts pendingQuote). Not "reading": a failed curve read leaves the quote
 * pending until the next sync's read succeeds, so the page says only that it has not been read.
 */
export function poolPriceUnread(pool, state = undefined) {
  return !state?.error && pool?.status === "available" && pool.quote?.status === "pending";
}

/**
 * Progress covers the NFTs on offer that the book reads traits for (book.ts traitIndex), failed
 * reads included in the total. Only for a collection whose traits the book reads (`media`): without
 * it nothing is being read, whatever is pending.
 */
export function traitReadProgress(index, media = true) {
  if (!media || !(index?.pending > 0)) return "";
  const read = index.read ?? Object.keys(index.tokens ?? {}).length;
  return `Reading traits for NFTs on offer. ${fmtCount(read)} of ${fmtCount(read + index.pending + (index.failed ?? 0))} read.`;
}

/** The chart and sweep accept only usable quotes, and operator sweeps require current inventory. */
export function canSweepPool(pool, inventory, operator = false, now = Date.now()) {
  return poolSweepable(pool, now) && (!operator || inventoryStatus(inventory, pool.version, now) === "ok");
}

export function pricedSweepListing(level, openSeaUsable, now = Date.now()) {
  return !level.variablePrice && livePoint(level, now) && level.currency === "ETH" && level.takerWei !== null && openSeaUsable(level);
}

export function poolRandomCurve(pool, curves, operator = false, now = Date.now()) {
  const priced = operator ? poolSweepable(pool, now) : poolPriced(pool, now);
  return priced ? randomCurve(curves, pool.id) : null;
}

export const V4_CURVE_RULES = 2;
export const V4_SIZES_MAX_AGE_MS = 15 * 60_000;

/** Use a V4 curve's head alone if its larger sizes have expired.
 * @template {{version:string, totalsWei:string[], asOf?:number, rules?:number, complete?:boolean}} Curve
 * @param {Curve} curve @param {number} now @returns {Curve} */
export function v4CurveNow(curve, now) {
  if (curve.version !== "v4" || curve.totalsWei.length <= 1) return curve;
  const age = now - curve.asOf;
  if (curve.rules === V4_CURVE_RULES && age >= 0 && age <= V4_SIZES_MAX_AGE_MS) return curve;
  return { ...curve, totalsWei: curve.totalsWei.slice(0, 1), complete: false };
}

/** What the sweep can take from a V4 tile beyond the NFTs already in the cart. */
export function sweepTileUnit(pool, state, curves, quantity, operator = false, now = Date.now()) {
  const impact = state.impact?.poolId === pool.id && state.impact.quantity === quantity ? state.impact : null;
  const priceWei = poolPrice(pool, { ...state, impact }, null, now);
  const estimated = Boolean(impact) || (state.impactLoading === true && state.displayPriceWei !== undefined);
  const floorCount = operator ? floorInventoryCount(pool) ?? 0 : pool.inventoryCount;
  const unit = { priceWei, estimated, available: Math.max(0, floorCount - quantity), version: pool.version };
  const curve = curves.find(candidate => candidate.poolId === pool.id && candidate.kind === "specific" && Array.isArray(candidate.totalsWei));
  return curve ? { ...unit, estimated: true, totalsWei: (operator ? v4CurveNow(curve, now) : curve).totalsWei, start: quantity } : unit;
}

/** Pool inputs to the sweep planner, using the stock and the currently usable quotes. */
/** @param {import("../src/sources/liquidity.ts").LiquidityPool[]} pools
 * @param {SweepCurve[]} curves
 * @param {{ operator?: boolean, tileUnit: (pool: import("../src/sources/liquidity.ts").LiquidityPool) => SweepUnit, now?:number, venueShown?: (venue: string) => boolean, traitBound?:boolean }} options */
export function sweepPoolInputs(pools, curves, inventory, { operator = false, tileUnit, now = Date.now(), venueShown = () => true, traitBound = false }) {
  const units = new Map();
  if (traitBound) return { curves: [], units };
  const available = pools.filter(pool => canSweepPool(pool, inventory, operator, now) && venueShown("nftx-" + pool.version));
  for (const pool of available) {
    if (pool.version !== "v4") continue;
    const unit = tileUnit(pool);
    if ((unit.priceWei !== null || unit.totalsWei) && unit.available > 0) units.set(pool.id, unit);
  }
  const allowedCurves = curves.flatMap(curve => {
    const pool = available.find(pool => pool.id === curve.poolId);
    if (!pool) return [];
    if (!operator || curve.kind !== "random") return [curve];
    return [{ ...curve, totalsWei: curve.totalsWei.slice(0, floorInventoryCount(pool) ?? 0) }];
  });
  return { units, curves: allowedCurves };
}

/** The cart prices a basket only as far as the stock and cumulative quote both reach. */
export function basketSize(pool, curves, now = Date.now()) {
  const stock = floorInventoryCount(pool) ?? 0;
  const curve = curves.find(candidate => candidate.poolId === pool.id && candidate.kind === (pool.version === "v2" ? "random" : "specific"));
  const totals = curve && v4CurveNow(curve, now).totalsWei;
  let size = 0;
  while (size < stock && marginal(totals, size) !== null) size++;
  return size;
}

/** Shared collection catalogue and search eligibility: reviewed collections on an order-book chain (chains.js). */
/**
 * A currency as a page shows it: ETH and WETH on Ethereum, unchanged; SepoliaETH and Sepolia WETH on
 * the Sepolia test network, so an amount there is not taken for real ether (chains.js).
 */
export { shownCurrency };

/** A transaction on the site's block explorer: etherscan.io on Ethereum, sepolia.etherscan.io on Sepolia. */
const txLink = (hash) => explorerLink(siteChain(), "tx", hash) ?? `https://etherscan.io/tx/${hash}`;

export const collectionCatalogued = record => record.status === "verified" && usesOrderBooks(record.chainId);

/**
 * The projected marginal cost applies only to the next, unselected NFT.
 * `curveWei` is the stored chosen-NFT curve's next price (fees included),
 * used until a live estimate arrives. Never the pool's spot price: without a
 * current quote, or past the curve's end, there is no price.
 */
export function poolPrice(pool, state, curveWei = null, now = Date.now()) {
  if (state?.requireUsableQuote ? !poolSweepable(pool, now) : !poolPriced(pool, now)) return null;
  if (state?.impact?.poolId === pool.id && (state.impact.validUntil === undefined || state.impact.validUntil > now)) {
    return state.impact.nextUnitPriceWei;
  }
  if (state?.requireBasket) return null;
  return state?.impactLoading && state.displayPriceWei !== undefined ? state.displayPriceWei : curveWei ?? null;
}

/**
 * The next chosen NFT's price on a pool's stored "specific" curve, after
 * `quantity` already in the cart. Null without a curve or past its end.
 * @param {{ poolId: string, kind: string, totalsWei: string[] }[]} curves @param {string} poolId @param {number} quantity
 */
export function specificNextWei(curves, poolId, quantity) {
  const curve = (curves ?? []).find((candidate) => candidate.poolId === poolId && candidate.kind === "specific" && Array.isArray(candidate.totalsWei));
  if (!curve || quantity < 0 || quantity >= curve.totalsWei.length) return null;
  try {
    const next = BigInt(curve.totalsWei[quantity]);
    const prev = quantity === 0 ? 0n : BigInt(curve.totalsWei[quantity - 1]);
    return next > prev ? (next - prev).toString() : null;
  } catch {
    return null;
  }
}

/** @param {Pool} pool @param {string} tokenId @param {any} [state] @param {string | null} [curveWei] @param {boolean} [priorObservation] @returns {Level} */
export function poolToken(pool, tokenId, state = undefined, curveWei = null, priorObservation = false, now = Date.now()) {
  const price = priorObservation ? null : poolPrice(pool, state, curveWei, now);
  return {
    id: `${pool.id}:${tokenId}`, source: "nftx", tokenId, poolId: pool.id, version: pool.version,
    priceWei: price, feeWei: null, takerWei: price, currency: "ETH",
    ...(price === null && !priorObservation && poolPriceReading(pool, state) ? { priceReading: true } : {}),
    ...(price === null && !priorObservation && poolPriceUnread(pool, state) ? { priceUnread: true } : {}),
    ...(priorObservation ? { priorObservation } : {}),
  };
}

function currentImpact(state, poolId, quantity, scope = undefined, requireScope = false) {
  const impact = state?.impact;
  if (impact?.poolId !== poolId || impact.quantity !== quantity) return null;
  if (impact.validUntil !== undefined && impact.validUntil <= Date.now()) return null;
  if (scope && (requireScope || impact.chainId !== undefined || impact.collection !== undefined)) {
    if (impact.chainId !== scope.chainId || impact.collection !== String(scope.collection ?? scope.address).toLowerCase()) return null;
  }
  return impact;
}

/**
 * Every listing and every NFT held by a pool, as one list, cheapest first.
 *
 * A pool's NFTs are priced at the pool's next estimate: the live basket
 * estimate when one matches the cart, else the stored chosen-NFT curve
 * (fees included). A pool without a current quote shows no price. NFTs already in the cart
 * keep the price they were added at. `options.random` holds a trusted (already
 * escaped) card per V2 vault for a random redeem, with the price it sorts at.
 * `options.filter` narrows the list by venue, trait and text; `traitsOf`
 * returns a token's [type, value] pairs, or undefined while unread.
 * @param {{ asks: Level[] }} depth @param {Where} where @param {Pool[]} pools
 * @param {Map<string, any>} [states] @param {Map<string, Level>} [selected]
 * `options.likeness`, when given, orders the list by how closely each NFT
 * matches another (most traits shared, then rarer ones, then cheapest) and leaves out NFTs that share
 * nothing, NFTs whose traits are unread, the NFT itself (`options.likeOf`) and
 * random redeems.
 * @param {{ curves?: any[], random?: Map<string, { priceWei: string | null, markup: string, version?: string }>, filter?: import("./filter.js").ItemFilter, traitsOf?: (tokenId: string) => [string, string][] | undefined, likeness?: (tokenId: string) => { score: number, matched: number, of: number } | null, likeOf?: string, now?:number }} [options]
 */
export function gridEntries(depth, where, pools, states = new Map(), selected = new Map(), options = {}) {
  const quantities = new Map();
  for (const item of selected.values()) if (item.poolId) quantities.set(item.poolId, (quantities.get(item.poolId) ?? 0) + 1);
  const filter = options.filter;
  const traitsOf = options.traitsOf ?? (() => undefined);
  const entries = [];
  for (const level of depth.asks) {
    if (level.source === "nftx" || level.tokenId === null) continue;
    entries.push({ price: level.variablePrice ? null : level.takerWei, level, projected: false, updating: false, estimated: false });
  }
  for (const pool of pools) {
    if (pool.status !== "available") continue;
    const state = states.get(pool.id);
    const quantity = quantities.get(pool.id) ?? 0;
    const impact = currentImpact(state, pool.id, quantity, where);
    const curveWei = specificNextWei(options.curves, pool.id, quantity);
    const estimated = Boolean(impact) || curveWei !== null;
    for (const token of state?.tokens ?? []) {
      const chosen = selected.get(selectionKey(token.tokenId));
      const isSelected = chosen?.id === `${pool.id}:${token.tokenId}` && !token.priorObservation;
      const level = isSelected ? chosen : poolToken(pool, token.tokenId, { ...state, impact }, curveWei, token.priorObservation, options.now);
      entries.push({
        price: level.takerWei, level, estimated,
        projected: !isSelected && Boolean(impact && quantity > 0),
        updating: !isSelected && state.impactLoading === true,
      });
    }
    const random = options.random?.get(pool.id);
    if (random && (!filter || (!needsTraits(filter) && itemMatches({ source: "nftx", poolId: pool.id, version: pool.version, tokenId: null }, undefined, filter)))) {
      entries.push({ price: random.priceWei, random: pool.id, markup: random.markup });
    }
  }
  const matchesQuery = filter && itemQueryMatcher(filter.q, (id) => entries.some((entry) => entry.level?.tokenId === id));
  const matching = filter ? entries.filter(({ level }) => !level ||
    itemMatches(level, traitsOf(selectionKey(level.tokenId)), filter, "", null, matchesQuery)) : entries;
  matching.sort((a, b) => {
    if (a.price === null) return b.price === null ? 0 : 1;
    if (b.price === null) return -1;
    const x = BigInt(a.price);
    const y = BigInt(b.price);
    // At an equal price the random redeem comes first, as the sweep takes it.
    return x < y ? -1 : x > y ? 1 : (a.random ? -1 : b.random ? 1 : 0);
  });
  if (!options.likeness) return matching;
  const ranked = [];
  for (const entry of matching) {
    if (entry.random || entry.level.tokenId === null) continue;
    const key = selectionKey(entry.level.tokenId);
    if (key === options.likeOf) continue;
    const match = options.likeness(key);
    if (match && match.score > 0) ranked.push({ ...entry, match });
  }
  // A stable sort keeps the cheapest first among equally close NFTs.
  return ranked.sort((a, b) => byLikeness(a.match, b.match));
}

/**
 * Markup for grid entries from gridEntries(). `offerOf` and `lastOf` supply a
 * row's best offer and last sale by token ID.
 * @param {any[]} entries
 * @param {Where} where
 * @param {Map<string, any>} [selected]
 * @param {{ locked?: boolean, offerOf?: (id: string) => any, lastOf?: (id: string) => any, selectableOf?: (level: Level) => boolean, sellerOf?: (level: Level) => any }} [options]
 */
export function renderEntries(entries, where, selected = new Map(), { locked = false, offerOf = undefined, lastOf = undefined, selectableOf = undefined, sellerOf = undefined } = {}) {
  return entries.map((entry) => {
    if (entry.random) return entry.markup;
    const level = entry.level;
    const seller = sellerOf?.(level);
    return tokenCard(level, where, {
      seller, offer: offerOf?.(level.tokenId) ?? null,
      last: lastOf?.(level.tokenId) ?? null,
      selectable: selectableOf?.(level) ?? true,
      selected: selected.get(selectionKey(level.tokenId))?.id === level.id,
      elsewhere: selected.has(selectionKey(level.tokenId)),
      locked,
      projected: entry.projected,
      updating: entry.updating,
      estimated: entry.estimated,
      match: entry.match ?? null,
    });
  }).join("");
}

/**
 * The closest matches to one NFT, as compact rows for its sheet: image, ID,
 * venue, price and how many traits match. Each row opens that NFT.
 * @param {any[]} entries ranked entries from gridEntries() @param {Where} where
 */
export function similarList(entries, where) {
  if (entries.length === 0) return '<p class="note">No other NFT on offer shares a trait with this one yet.</p>';
  return `<ul class="similar">${entries.map(({ level, match }) => {
    const src = where.media ? tokenImage(where, level.tokenId) : null;
    const venue = level.version ? poolName(level.version) : SOURCE_NAMES[level.source] ?? level.source;
    const price = level.takerWei === null ? "Price unavailable" : `${fmtEth(level.takerWei)} ${esc(shownCurrency(level.currency))}`;
    return `<li><button class="similar-item" type="button" data-similar-id="${esc(level.id)}"><span class="similar-art">${src ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" width="96" height="96">` : `<span>#${esc(level.tokenId)}</span>`}</span><span class="similar-text"><b>#${esc(level.tokenId)}</b><span class="src src-${esc(level.source)}"><i aria-hidden="true"></i>${esc(venue)}</span></span><span class="similar-price">${price}<span>${fmtCount(match.matched)}/${fmtCount(match.of)} traits</span></span></button></li>`;
  }).join("")}</ul>`;
}

/**
 * The first `limit` entries of the combined list, as markup.
 * @param {{ asks: Level[] }} depth @param {Where} where @param {Pool[]} pools
 * @param {Map<string, any>} [states] @param {Map<string, Level>} [selected]
 * @param {Parameters<typeof gridEntries>[5] & { locked?: boolean, limit?: number }} [options]
 */
export function itemGrid(depth, where, pools, states = new Map(), selected = new Map(), options = {}) {
  const entries = gridEntries(depth, where, pools, states, selected, options);
  if (entries.length === 0) return '<p class="empty">No listings or pool inventory are available right now.</p>';
  return renderEntries(entries.slice(0, options.limit ?? entries.length), where, selected, { locked: options.locked });
}

// ---------------------------------------------------------------- filters

/**
 * Venue chips: "All" and each venue that has items, with the count the chip
 * would show given the other filters. Hidden when there is only one venue.
 * @param {Record<string, number>} counts @param {import("./filter.js").ItemFilter} filter @param {string[]} present
 */
export function venueChips(counts, filter, present) {
  const venues = VENUES.filter((venue) => present.includes(venue));
  if (venues.length < 2) return "";
  const total = venues.reduce((sum, venue) => sum + (counts[venue] ?? 0), 0);
  const chosen = filter.venues.length === 1 ? filter.venues[0] : "";
  const chip = (venue, label, count) => `<button class="chip${venue ? ` chip-${esc(venue)}` : ""}" type="button" data-venue="${esc(venue)}" aria-pressed="${chosen === venue ? "true" : "false"}">${venue ? '<i aria-hidden="true"></i>' : ""}${esc(label)} <span class="chip-count">${fmtCount(count)}</span></button>`;
  return [chip("", "All", total), ...venues.map((venue) => chip(venue, VENUE_NAMES[venue] ?? venue, counts[venue] ?? 0))].join("");
}

/**
 * Trait groups with a checkbox per value. `open` names the expanded groups.
 * @param {Record<string, Record<string, number>>} counts @param {import("./filter.js").ItemFilter} filter @param {Set<string>} [open]
 */
export function traitPanel(counts, filter, open = new Set()) {
  const groups = traitGroups(counts, filter);
  if (groups.length === 0) return '<p class="filter-none">No traits have been read for these NFTs yet.</p>';
  return groups.map(({ type, values }) => {
    const expanded = open.has(type);
    const chosen = values.filter((value) => value.chosen).length;
    const list = expanded ? `<div class="trait-values">${values.map((value) => `<label class="trait-value"><input type="checkbox" data-trait-type="${esc(type)}" data-trait-value="${esc(value.value)}"${value.chosen ? " checked" : ""}><span class="trait-name">${esc(value.value)}</span><span class="trait-count">${fmtCount(value.count)}</span></label>`).join("")}</div>` : "";
    return `<div class="trait-group" data-trait-group="${esc(type)}"><button class="trait-head" type="button" data-trait-toggle="${esc(type)}" aria-expanded="${expanded}"><span>${esc(type)}</span><span class="trait-meta">${chosen ? `<b>${fmtCount(chosen)} chosen</b> · ` : ""}${fmtCount(values.length)}</span></button>${list}</div>`;
  }).join("");
}

/**
 * The chosen trait values as removable pills, the result count, and a note
 * when NFTs whose traits are unread are being hidden by a trait filter.
 * @param {import("./filter.js").ItemFilter} filter @param {{ matched: number, total: number, unknown?: number, loadedNfts?: number, matchedNfts?: number }} counts
 */
export function activeFilters(filter, { matched, total, unknown = 0, loadedNfts, matchedNfts }) {
  const pills = [];
  for (const [type, values] of Object.entries(filter.traits)) {
    for (const value of values) pills.push(`<button class="pill" type="button" data-remove-trait-type="${esc(type)}" data-remove-trait-value="${esc(value)}" aria-label="Remove filter ${esc(type)}: ${esc(value)}">${esc(type)}: <b>${esc(value)}</b> <span aria-hidden="true">×</span></button>`);
  }
  if (filter.like) pills.unshift(`<button class="pill pill-like" type="button" data-remove-like aria-label="Stop ordering by likeness to token ${esc(filter.like)}">Closest to <b>#${esc(filter.like)}</b> <span aria-hidden="true">×</span></button>`);
  const filtered = pills.length > 0 || filter.venues.length > 0 || filter.q.trim() !== "";
  const operator = loadedNfts !== undefined && matchedNfts !== undefined;
  let count = filtered ? `${fmtCount(matched)} of ${fmtCount(total)}` : `${fmtCount(total)} ${total === 1 ? "item" : "items"}`;
  if (operator) {
    const rows = `${fmtCount(total)} loaded ${total === 1 ? "row" : "rows"}`;
    const nfts = `${fmtCount(loadedNfts)} distinct ${loadedNfts === 1 ? "NFT" : "NFTs"}`;
    count = filtered ? `Matching ${fmtCount(matched)} of ${rows} · ${fmtCount(matchedNfts)} of ${nfts}` : `${rows} for ${nfts}`;
  }
  let hidden = "";
  if (needsTraits(filter) && unknown > 0) {
    const note = operator ? `${fmtCount(unknown)} loaded ${unknown === 1 ? "NFT has" : "NFTs have"} unread traits and may also match.`
      : `Traits for ${fmtCount(unknown)} ${unknown === 1 ? "NFT are" : "NFTs are"} still being read; they are hidden while this filter is on.`;
    hidden = `<p class="filter-note">${note}</p>`;
  }
  return `<div class="filter-summary">${pills.join("")}${filtered ? '<button class="filter-clear" type="button" data-clear-filters>Clear filters</button>' : ""}<span class="filter-count" role="status">${count}</span></div>${hidden}`;
}

/**
 * A cart estimate uses the whole pool basket C(q), never q × the next price.
 * @param {Level[]} items
 * @param {boolean} [locked]
 * @param {boolean} [buyingEnabled]
 * @param {{where?: Where, pools?: Pool[], states?: Map<string, any>, capabilities?: ReturnType<typeof collectionCapabilities>, random?: { poolId: string, quantity: number, version?: string, totalWei: string | null, kind?: string, label?: string, detail?: string }[]}} [options]
 */
export function selectionSummary(items, locked = false, buyingEnabled = true, { where = undefined, pools = [], states = new Map(), capabilities = undefined, random = [] } = {}) {
  if (items.length === 0 && random.length === 0) return '<div class="cart-empty"><span class="cart-empty-icon" aria-hidden="true">+</span><h3>Your cart is empty</h3><p>Add NFTs from any venue.</p></div>';
  const poolImpactSupported = (poolId) => capabilities === undefined || supportsPoolImpact(capabilities, poolId);
  const groups = new Map();
  const totals = new Map();
  let unpriced = 0;
  const addTotal = (currency, amount) => totals.set(currency, (totals.get(currency) ?? 0n) + BigInt(amount));
  for (const item of items) {
    if (item.poolId) {
      if (!groups.has(item.poolId)) groups.set(item.poolId, []);
      groups.get(item.poolId).push(item);
    } else if (item.takerWei === null) unpriced += 1;
    else addTotal(item.currency ?? "ETH", item.takerWei);
  }
  for (const bundle of random) {
    if (bundle.totalWei) addTotal("ETH", bundle.totalWei);
    else unpriced += bundle.quantity ?? 1;
  }
  const impacts = new Map();
  for (const [poolId, group] of groups) {
    const impact = poolImpactSupported(poolId) ? currentImpact(states.get(poolId), poolId, group.length, capabilities ?? where, capabilities !== undefined) : null;
    if (impact) {
      impacts.set(poolId, impact);
      addTotal("ETH", impact.basketPriceWei);
    } else unpriced += group.length;
  }
  const rows = items.map((item) => {
    const src = where?.media ? tokenImage(where, item.tokenId) : null;
    const price = item.poolId ? impacts.has(item.poolId) ? "In pool estimate" : !poolImpactSupported(item.poolId) || states.get(item.poolId)?.impactError ? "Estimate unavailable" : "Estimate pending" : item.takerWei === null ? "Price unavailable" : `${fmtEth(item.takerWei)} ${esc(shownCurrency(item.currency))}`;
    return `<li><span class="selection-art">${src ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" width="96" height="96">` : '<span aria-hidden="true">#</span>'}</span><span class="selection-item"><b>#${esc(item.tokenId)}</b><span class="selection-venue">${esc(item.version ? poolName(item.version) : SOURCE_NAMES[item.source] ?? item.source)}</span><span class="selection-price">${price}</span></span><button class="cart-remove" type="button" data-remove-token="${esc(item.tokenId)}" aria-label="Remove token ${esc(item.tokenId)} from cart"${locked ? " disabled" : ""}>×</button></li>`;
  }).join("");
  const randomRows = random.map((bundle) => {
    const unit = bundle.kind === "unit";
    const venue = poolName(bundle.version ?? (unit ? "v4" : "v2"));
    const label = bundle.label ?? `${fmtCount(bundle.quantity)} random`;
    return `<li class="selection-bundle" data-bundle="${esc(`${unit ? "unit" : "random"}:${bundle.poolId}`)}"><span class="selection-art selection-art-bundle"><span aria-hidden="true">${unit ? esc(String(bundle.version ?? "v4").toUpperCase()) : "?"}</span></span><span class="selection-item"><b>${esc(label)}</b><span class="selection-venue">${esc(venue)}</span><span class="selection-price">${bundle.totalWei ? `${fmtEth(bundle.totalWei)} ${esc(shownCurrency("ETH"))}` : "Estimate unavailable"}</span>${bundle.detail ? `<span class="selection-detail">${esc(bundle.detail)}</span>` : ""}</span><button class="cart-remove" type="button" ${unit ? "data-remove-unit" : "data-remove-random"}="${esc(bundle.poolId)}" aria-label="Remove ${esc(label)} from ${esc(venue)}"${locked ? " disabled" : ""}>×</button></li>`;
  }).join("");
  // One line per pool: what buying this basket does to the pool's next price.
  const effects = [...groups].map(([poolId, group]) => {
    const state = states.get(poolId);
    const impact = impacts.get(poolId);
    const pool = pools.find((candidate) => candidate.id === poolId);
    const venue = poolName(pool?.version ?? group[0].version ?? poolId);
    if (!impact) return `<li data-impact-pool="${esc(poolId)}"${state?.impactError ? ` title="${esc(state.impactError)}"` : ""}><b>${esc(venue)}</b> ${!poolImpactSupported(poolId) || state?.impactError ? "Estimate unavailable" : "Calculating…"}</li>`;
    const change = impact.impactBps === null || impact.impactBps === 0 ? "" : ` (${impact.impactBps > 0 ? "+" : ""}${(impact.impactBps / 100).toFixed(2)}%)`;
    const remaining = Math.max(0, impact.availableCount - group.length);
    const next = impact.nextUnitPriceWei === null
      ? remaining ? "next price unavailable" : "vault emptied"
      : `next ${fmtEth(impact.nextUnitPriceWei)} ${esc(shownCurrency("ETH"))}${change}`;
    return `<li data-impact-pool="${esc(poolId)}"${impact.note ? ` title="${esc(pandoCopy(impact.note))}"` : ""}><b>${esc(venue)}</b> ${fmtEth(impact.basketPriceWei)} ${esc(shownCurrency("ETH"))} for ${fmtCount(group.length)} · ${next} · ${fmtCount(remaining)} left</li>`;
  }).join("");
  const calculating = [...groups.keys()].some((poolId) => !impacts.has(poolId) && poolImpactSupported(poolId) && !states.get(poolId)?.impactError);
  const total = [...totals].map(([currency, amount]) => `${fmtEth(amount)} ${esc(shownCurrency(currency))}`).join(" + ") || (calculating ? "Calculating…" : "Unavailable");
  const totalLabel = totals.size ? unpriced ? "Known prices" : "Estimated total" : "Estimated total";
  const missing = unpriced && totals.size ? ` · ${fmtCount(unpriced)} not priced` : "";
  return `<div class="selection-head"><button class="cart-clear" type="button" data-clear-selection${locked ? " disabled" : ""}>Clear all</button></div><ul class="selection-items">${randomRows}${rows}</ul>${effects ? `<ul class="cart-impacts" aria-label="Pool prices after your cart">${effects}</ul>` : ""}<p class="selection-total"><span>${totalLabel}</span><strong data-priced="${totals.size ? "1" : "0"}" data-partial="${unpriced ? "1" : "0"}" data-cart-total>${total}</strong></p><p class="note cart-note">Gas extra${missing}. Your cart reserves nothing.</p>`;
}

/** Exact ETH amounts for spend confirmation: never round a wallet maximum. */
export function exactEth(wei) {
  const amount = BigInt(wei);
  const fraction = (amount % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return `${amount / 10n ** 18n}${fraction ? `.${fraction}` : ""}`;
}

/** Preserve a submitted hash when this collection no longer has a checkout route. */
export function unavailableCheckout(queue) {
  const notice = '<p class="purchase-status" role="status">Checkout is unavailable for this collection.</p>';
  if (queue.pending) {
    const hash = queue.pending.hash;
    const link = /^0x[0-9a-f]{64}$/i.test(hash ?? "") ? ` <a href="${esc(txLink(hash))}" target="_blank" rel="noopener noreferrer">View submitted transaction</a>` : "";
    return notice + `<p class="note">${esc(pandoCopy(queue.notice ?? ""))}${link}</p>`;
  }
  return notice + (["quoting", "confirming"].includes(queue.phase) ? "" :
    '<div class="purchase-primary"><button class="purchase-secondary" type="button" data-purchase-action="edit">Leave earlier purchase review</button></div>');
}

/**
 * A Hub listing's signed split, inside the price the buyer pays: the Hub fee,
 * the creator's amount and full recipient, and what the seller receives.
 * Empty for other venues.
 */
export function listingSplitMarkup(split) {
  if (!split || !/^\d{1,78}$/.test(split.priceWei ?? "")) return "";
  const feeTo = split.hubFeeWei !== "0" && /^0x[0-9a-f]{40}$/i.test(split.feeRecipient ?? "") ? ` to ${esc(split.feeRecipient)}` : "";
  const creator = split.royaltyWei && split.royaltyWei !== "0" && split.royaltyRecipient
    ? `<dt>Creator royalty</dt><dd>${exactEth(split.royaltyWei)} ${esc(shownCurrency("ETH"))} to ${esc(split.royaltyRecipient)}</dd>` : "";
  return `<p class="note">Inside the listed price, as signed by the seller</p><dl class="listing-split" aria-label="Inside the listed price"><dt>${pandoCopy("Hub fee")}</dt><dd>${exactEth(split.hubFeeWei)} ${esc(shownCurrency("ETH"))}${feeTo}</dd>${creator}<dt>Seller receives</dt><dd>${exactEth(split.sellerWei)} ${esc(shownCurrency("ETH"))}</dd></dl>`;
}

/**
 * The listings in one Seaport `fulfillAvailableAdvancedOrders` transaction:
 * which listings will be bought (and each Hub listing's signed split), any
 * listings left out with their reasons, and what happens if one goes stale.
 */
export function seaportCartMarkup(included, skipped) {
  if (!Array.isArray(included) || !included.length) return "";
  const sourceLabel = (source) => (source === "native" ? pandoCopy("Hub listing") : "OpenSea");
  const buying = included.map((item) => `<li><strong>#${esc(item.tokenId)}</strong> · ${esc(sourceLabel(item.source))} · ${exactEth(item.priceWei)} ${esc(shownCurrency("ETH"))}${item.source === "opensea" ? pandoCopy(" (0 ETH Hub fee)") : ""}${listingSplitMarkup(item.listingSplit)}</li>`).join("");
  const leftOut = Array.isArray(skipped) && skipped.length
    ? `<p class="note">Left out of this transaction:</p><ul class="seaport-cart-skipped" aria-label="Left out of this transaction">${skipped.map((item) => `<li><strong>#${esc(item.tokenId)}</strong> (${esc(sourceLabel(item.source))}): ${esc(pandoCopy(item.reason))}</li>`).join("")}</ul>`
    : "";
  return `<p class="note">Will be bought in one Seaport transaction:</p><ul class="seaport-cart-included" aria-label="Listings to buy">${buying}</ul>${leftOut}<p class="note">If one of these listings is cancelled or bought by someone else before your transaction runs, Seaport skips it and refunds its ${shownCurrency("ETH")}, and buys the rest. If a seller moves or withdraws an NFT another way, the whole transaction fails: nothing is bought and only gas is spent.</p>`;
}

/** Progress and receipts live in the scrolling cart, above persistent actions. */
export function checkoutDetails(state) {
  const connected = Boolean(state.account);
  const ethereum = state.chainId === siteChain();
  let content = connected ? `<div class="checkout-wallet"><span>${esc(shortAddress(state.account))} · ${ethereum ? esc(chainOf(siteChain())?.shortName ?? "Ethereum") : "wrong network"}</span>${ethereum ? '<span class="wallet-connected">Connected</span>' : ""}</div>` : "";
  if (state.steps.length > 0) {
    const currentLabel = state.phase === "pending" ? "Confirming" : state.phase === "confirming" ? "In your wallet" : state.phase === "quoting" ? "Preparing" : "Up next";
    content += `<ol class="purchase-steps" aria-label="Purchase progress">${state.steps.map((step, i) => `<li data-state="${i < state.index ? "done" : i === state.index ? "current" : "waiting"}"${i === state.index ? ' aria-current="step"' : ""}><span>${esc(pandoCopy(step.label))} <span class="purchase-tokens">${(i < state.index && state.receipts[i]?.label === step.label ? state.receipts[i].tokenIds : step.tokenIds).map((id) => `#${esc(id)}`).join(", ")}</span></span><span>${i < state.index ? (state.receipts[i]?.deliveryUnconfirmed ? "Check delivery" : "Confirmed") : i === state.index ? currentLabel : "Waiting"}</span></li>`).join("")}</ol>`;
  }
  if (state.review && state.phase === "quoted") {
    content += `<div class="purchase-quote"><h3>Review your purchases</h3>${Array.isArray(state.review.steps) ? `<dl>${state.review.steps.map((step) => `<dt>${esc(pandoCopy(step.label))}</dt><dd>${exactEth(step.maximumValueWei)} ${esc(shownCurrency("ETH"))} max${listingSplitMarkup(step.listingSplit)}${seaportCartMarkup(step.included, step.skipped)}</dd>`).join("")}</dl>` : ""}<p class="note">Each purchase stays within its reviewed maximum. Approve each transaction in your wallet. Prices are checked again before the next wallet request. ${pandoCopy("Added by Pando at checkout")}: 0 ${esc(shownCurrency("ETH"))}; gas is extra.</p></div>`;
  } else if (state.quote && state.phase === "quoted") {
    content += `<div class="purchase-quote"><h3>${esc(pandoCopy(state.step?.label ?? state.quote.label))} · purchase ${state.index + 1}</h3><dl><dt>Quoted price</dt><dd>${exactEth(state.quote.quotedValueWei)} ${esc(shownCurrency("ETH"))}</dd><dt>Maximum spend</dt><dd><strong>${exactEth(state.quote.maximumValueWei)} ${esc(shownCurrency("ETH"))}</strong></dd><dt>${pandoCopy("Added by Pando at checkout")}</dt><dd>0 ${esc(shownCurrency("ETH"))}</dd><dt>Network gas</dt><dd>Shown by your wallet, extra</dd></dl>${listingSplitMarkup(state.quote.listingSplit)}${seaportCartMarkup(state.quote.included, state.quote.skipped)}<p class="note">Venue fees are included. Confirm within 30 seconds or refresh the quote.</p></div>`;
  }
  if (state.pending?.hash) content += `<p class="note purchase-submitted">Transaction submitted: <a href="${esc(txLink(state.pending.hash))}" target="_blank" rel="noopener noreferrer">${esc(shortAddress(state.pending.hash))}</a></p>`;
  if (state.phase === "uncertain" || state.pending?.hash) content += `<details class="purchase-help" id="purchase-recovery"${state.phase === "uncertain" ? " open" : ""}><summary>${state.pending?.hash ? "Sped up or cancelled in your wallet?" : "Recover the pending transaction"}</summary><div class="purchase-recovery"><label for="purchase-hash">${state.pending?.hash ? "Replacement transaction hash" : "Transaction hash from your wallet"}</label><input id="purchase-hash" placeholder="0x…" autocomplete="off" spellcheck="false"><button class="btn" type="button" data-purchase-action="track">Track transaction</button></div>${state.phase === "uncertain" && !state.pending?.hash ? '<label><input id="purchase-checked-wallet" type="checkbox"> I checked my wallet activity and no purchase was sent.</label> <button class="btn" type="button" data-purchase-action="discard-unsent">Clear unsent request</button>' : ""}</details>`;
  if (state.receipts.length) content += `<details class="purchase-help purchase-history" id="purchase-history"><summary>${state.receipts.length} ${state.receipts.length === 1 ? "transaction" : "transactions"} confirmed · view receipts</summary><ul class="purchase-receipts">${state.receipts.map((receipt) => `<li><a href="${esc(txLink(receipt.hash))}" target="_blank" rel="noopener noreferrer">${esc(pandoCopy(receipt.label))}: ${receipt.tokenIds.map((id) => `#${esc(id)}`).join(", ")} ${receipt.deliveryUnconfirmed ? "· check NFT delivery" : "confirmed"}</a></li>`).join("")}</ul></details>`;
  if (state.steps.length > 0 || state.review) {
    const seaportSteps = state.steps.filter((step) => step.source === "seaport");
    const hasSeaportCart = seaportSteps.length > 0;
    const seaportListings = seaportSteps.flatMap((step) => step.listings ?? []);
    const onlyNative = seaportListings.length > 0 && seaportListings.every((item) => item.source === "native");
    const onlyOpenSea = seaportListings.length > 0 && seaportListings.every((item) => item.source === "opensea");
    const listingScope = onlyNative ? `${ownVenueName()} listings` : onlyOpenSea ? "OpenSea listings" : null;
    const explainer = hasSeaportCart
      ? state.steps.length === 1
        ? (listingScope
            ? `${listingScope} go in one Seaport transaction. A listing cancelled or bought by someone else meanwhile is skipped and refunded; an NFT moved another way fails the whole transaction. Gas extra.`
            : pandoCopy("OpenSea and Pando listings go in one Seaport transaction. A listing cancelled or bought by someone else meanwhile is skipped and refunded; an NFT moved another way fails the whole transaction. Gas extra."))
        : (listingScope
            ? `${listingScope} share one Seaport transaction (a listing cancelled or bought meanwhile is skipped and refunded; an NFT moved another way fails that transaction). Pool purchases are separate transactions; if a later one fails, earlier ones stay bought. Gas extra.`
            : pandoCopy("OpenSea and Pando listings share one Seaport transaction (a listing cancelled or bought meanwhile is skipped and refunded; an NFT moved another way fails that transaction). Pool purchases are separate transactions; if a later one fails, earlier ones stay bought. Gas extra."))
      : "Each purchase is its own transaction; if a later one fails, earlier ones stay bought. 1% slippage allowed; gas extra.";
    content += `<p class="note checkout-explainer">${explainer}</p>`;
  }
  return content;
}

/** One visible next action, independent of the scroll position of the cart. */
export function checkoutActions(state, { hasSelection = false, startError = "" } = {}) {
  const connected = Boolean(state.account);
  const ethereum = state.chainId === siteChain();
  const editable = ["idle", "complete"].includes(state.phase);
  const step = state.steps[state.index];
  const active = state.steps.length > 0 && !editable;
  const title = state.phase === "complete" && !hasSelection ? "Purchases complete" : active ? `Purchase ${state.index + 1} of ${state.steps.length} · ${step?.label ?? ""}` : "Ready when you are";
  let primary = "";
  let secondary = "";
  const button = (action, label, disabled = false) => `<button class="btn primary" type="button" data-purchase-action="${action}"${disabled ? " disabled" : ""}>${esc(label)}</button>`;
  const link = (action, label, disabled = false) => `<button class="purchase-secondary" type="button" data-purchase-action="${action}"${disabled ? " disabled" : ""}>${esc(label)}</button>`;
  if (state.connecting) primary = button("connect", "Connecting to wallet…", true);
  else if (!connected) primary = button("connect", "Connect wallet");
  else if (!ethereum) primary = button("switch", siteChain() === 1 ? "Switch to Ethereum" : `Switch to ${chainOf(siteChain())?.shortName ?? "this network"}`);
  else if (state.phase === "confirming") primary = button("confirm", "Approve in your wallet", true);
  else if (state.phase === "quoting") primary = button("quote", "Preparing your purchases…", true);
  else if (state.phase === "uncertain") primary = button("recover", "Enter transaction hash");
  else if (state.pending?.hash) {
    primary = button("receipt", "Waiting for confirmation…", true);
    secondary += link("receipt", state.checking ? "Checking…" : "Check now", state.checking);
  } else if (state.phase === "quoted") {
    primary = button("confirm", state.review ? "Start purchases" : "Confirm in wallet", state.account !== (state.review?.buyer ?? state.quote?.buyer));
    secondary += link("quote", "Refresh prices");
  } else if (["ready", "paused"].includes(state.phase)) primary = button("quote", state.index > 0 ? "Continue purchases" : "Review purchases");
  else if (editable && hasSelection) primary = button("begin", "Review purchases", Boolean(startError));
  if (state.autoContinue) secondary += link("pause-auto", "Pause after this purchase");
  else if (state.phase === "quoting") secondary += link("pause-auto", "Cancel review");
  else if (["ready", "paused", "quoted"].includes(state.phase) && !state.pending) secondary += link("edit", "Edit cart");
  const remainingIds = new Set(state.steps.slice(state.index).map((step) => step.id));
  const remainingMaximum = state.review?.steps?.filter((step) => remainingIds.has(step.id))
    .reduce((total, step) => total + BigInt(step.maximumValueWei), 0n).toString();
  const maximum = state.phase === "quoted" ? remainingMaximum ?? state.review?.maximumValueWei ?? state.quote?.maximumValueWei : null;
  const status = startError && editable ? startError : state.phase === "complete" && hasSelection && !state.receipts.at(-1)?.deliveryUnconfirmed ? "Review your new selection to start another purchase." : state.notice || (hasSelection ? "" : "Add NFTs to your cart to get started.");
  const heading = active || state.phase === "complete" ? `<div class="checkout-action-heading"><span>${esc(pandoCopy(title))}</span>${state.autoContinue ? '<span class="checkout-guided">Guided checkout</span>' : ""}</div>` : "";
  return `${heading}${maximum ? `<p class="checkout-maximum"><span>${state.review ? "Remaining maximum" : "Maximum spend"}</span><strong>${exactEth(maximum)} ${esc(shownCurrency("ETH"))}</strong><small>Venue fees included · gas extra</small></p>` : ""}<p class="purchase-status" role="status" aria-live="polite"${status ? "" : " hidden"}>${esc(pandoCopy(status))}</p>${primary ? `<div class="purchase-primary">${primary}</div>` : ""}${secondary ? `<div class="purchase-secondary-actions">${secondary}</div>` : ""}`;
}

/** Combined renderer kept for consumers without separate scrolling regions. */
export function checkoutSummary(state, options = {}) {
  return checkoutDetails(state) + checkoutActions(state, options);
}

/** Table rows for one side of the book. @param {Level[]} levels @param {"ask" | "bid"} side @param {{chainId:number,address:string,openseaSlug?:string|null}} [where] */
export function depthRows(levels, side, where = undefined) {
  if (levels.length === 0) {
    return `<tr><td colspan="5" class="empty">${side === "ask" ? "No listings on the book." : "No offers on the book."}</td></tr>`;
  }
  return levels
    .map(
      (l) =>
        `<tr><td>${bidVenue(l)}${attribution(l, where)}${l.priceKind === "estimate" ? '<span class="table-note">Estimate</span>' : ""}</td><td>${side === "bid" ? bidFor(l) : l.tokenId === null ? "Any" : `#${esc(l.tokenId)}`}</td><td class="num">${fmtEth(l.priceWei)}</td><td class="num">${fmtEth(l.feeWei)}</td><td class="num strong">${fmtEth(l.takerWei)}${side === "ask" ? listingSaving(l) : ""}${side === "bid" ? ` <span class="unit">${esc(shownCurrency(l.currency))}</span>` : ""}</td></tr>`,
    )
    .join("");
}

/** @param {string | null | undefined} description */
export function collectionDescription(description) {
  const plain = description?.replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}[#>]+\s*|^\s*[-+*]\s+/gm, "")
    .replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim();
  if (!plain) return "";
  return `<details class="desk-about"><summary>About</summary><p>${esc(plain)}</p></details>`;
}

export const SWEEP_MAX = 100;

export function sweepBar({ catalogued = true, offer = "", sale = true } = {}) {
  return `<div class="bar-inner">
<nav class="seg bar-mode" aria-label="Trade"><button type="button" data-trade="buy" aria-pressed="${sale}">Buy</button>${catalogued ? '<button type="button" data-trade="sell" aria-pressed="false">Sell</button>' : ""}</nav>
<div class="bar-sweep" data-bar="buy">
<label class="sweep-label" for="sweep-range">Sweep</label>
<input id="sweep-range" type="range" min="0" max="${SWEEP_MAX}" step="1" value="0" aria-describedby="sweep-detail">
<div class="stepper"><button type="button" data-sweep-step="-1" aria-label="Remove one from sweep">−</button><output id="sweep-count" for="sweep-range">0</output><button type="button" data-sweep-step="1" aria-label="Add one to sweep">+</button></div>
<output class="sweep-total" id="sweep-summary" aria-live="off">0 ${esc(shownCurrency("ETH"))}</output>
<p class="sweep-detail" id="sweep-detail"><span class="sweep-detail-text" id="sweep-detail-text">Fills the cart with the cheapest NFTs. Nothing is bought.</span><span class="sweep-ownership" id="sweep-ownership" hidden></span></p>
</div>
<div class="bar-buttons" data-bar="buy"><button class="btn ink" type="button" data-buy-cheapest>Buy cheapest</button>${offer}</div>
<div class="bar-sell" data-bar="sell" id="seller-controls" hidden></div>
<button class="bar-cart" id="cart-toggle" type="button" aria-controls="cart" aria-expanded="false">
<span class="idle" data-cart-button-name>Cart</span><span class="idle count" id="cart-button-count" role="status">0</span><span class="idle total" id="cart-button-total"></span>
<span class="strip"><i aria-hidden="true"></i><b></b><span></span></span></button>
</div>`;
}

/**
 * Where a collection's pages are. A site with one collection has them at its root: All items at
 * `/items`, For sale at `/for-sale` and an NFT at `/items/<id>`. Any other site has them under
 * `/c/<slug>`. `oneCollection` is the record's or boot's flag in shared markup, and in a browser
 * module that has neither, `onOneCollectionSite()`.
 * @param {string} slug @param {boolean} [oneCollection]
 */
export function collectionPaths(slug, oneCollection = false) {
  if (oneCollection) return { items: "/items", sale: "/for-sale", tokens: "/items" };
  const base = `/c/${encodeURIComponent(slug)}`;
  return { items: base, sale: `${base}/sale`, tokens: `${base}/tokens` };
}

/** Whether the page in this browser belongs to a site with one collection (layout.ts marks the body). */
export function onOneCollectionSite() {
  return typeof document !== "undefined" && Boolean(document.body?.hasAttribute("data-one-collection"));
}

/** The accessible name and title of a count shown as a dash because it has not been read. */
export const UNREAD_COUNT = 'aria-label="Not read yet" title="This count has not been read yet"';

/** @param {{slug:string, oneCollection?:boolean, catalogued:boolean, sale:boolean, sort?:string, allCount?:number|null, saleCount:number|null, saleFigure?:string}} options */
export function collectionToolbar({ slug, oneCollection = false, catalogued, sale, sort = "low", allCount, saleCount, saleFigure }) {
  // An unread count keeps its dash, named for what it means: not read yet, never none.
  const unread = (value) => value == null ? ` ${UNREAD_COUNT}` : "";
  const paths = collectionPaths(slug, oneCollection);
  const url = paths.items;
  const count = (value) => value == null ? "—" : fmtCount(value);
  const current = (on) => on ? ' aria-current="page"' : "";
  const query = `?sort=${encodeURIComponent(sort)}`;
  const tabs = catalogued ? `<a href="${esc(url)}${query}"${current(!sale)}>All items <span${unread(allCount)}>${count(allCount)}</span></a>
<a href="${esc(paths.sale)}${query}"${current(sale)}>For sale <span data-sale-count${saleFigure === undefined ? unread(saleCount) : ""}>${saleFigure ?? count(saleCount)}</span></a>
<a data-owned-tab data-collection-path="${esc(url)}" aria-disabled="true">Owned by you <span data-owned-count>—</span></a>`
    : `<a href="${esc(paths.sale)}${query}" aria-current="page">For sale <span data-sale-count${saleFigure === undefined ? unread(saleCount) : ""}>${saleFigure ?? count(saleCount)}</span></a>`;
  return `<div class="desk-toolbar"><nav class="seg desk-tabs" aria-label="Collection views">${tabs}</nav>
<button class="btn" type="button" data-desk-filters aria-expanded="false">Filters</button>
<button type="button" class="input desk-search" data-search-open>Search items <kbd>/</kbd></button>
<select class="select desk-sort" aria-label="Sort items">
${[["low", "Price: low to high"], ["high", "Price: high to low"], ["token", "Token ID"]].map(([value, label]) =>
  `<option value="${value}"${sort === value ? " selected" : ""}>${label}</option>`).join("")}</select>
${viewToggle("Cards")}<button class="btn desk-market-toggle" type="button" data-market-toggle aria-controls="market-column" aria-expanded="false" title="Charts"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M2 2v12h12M4 10l3-3 3 2 4-5"/></svg><span>Charts</span></button></div>`;
}

/** Read coverage and the known token IDs in the same inventory the storefront draws. */
/** @param {import("@hub/shared").Depth} depth
 * @param {{venues?:string[], openseaSlug?:string|null}} collection
 * @param {(import("../src/sources/liquidity.ts").LiquidityResource & Partial<import("../src/sources/liquidity.ts").LiquiditySnapshot>) | null} liquidity */
export function saleInventory(depth, collection, liquidity, now = Date.now()) {
  const enabled = venue => !collection.venues || collection.venues.includes(venue);
  const states = new Map();
  if (enabled("opensea") && collection.openseaSlug) states.set("opensea", openSeaReadState(depth.openSeaListings, now));
  if (enabled("native")) states.set("native", nativeReadState(depth.nativeOrderHealth, "asks", now));
  for (const version of ["v2", "v4"]) {
    if (enabled("nftx-" + version)) states.set("nftx-" + version, poolReadState(liquidity, version, now));
  }
  const openSea = openSeaInventoryCurrent(depth.openSeaListings, now);
  const listed = Math.max(0, depth.listed - (depth.counts?.nftx.asks ?? 0));
  const listingCovered = (!states.has("opensea") || openSea) && (!states.has("native") || states.get("native") === "complete");
  const asks = depth.asks.filter(row => row.source !== "nftx" && row.tokenId !== null &&
    (row.source === "opensea" ? states.has("opensea") && openSea : row.source === "native" && states.get("native") === "complete"));
  const pools = (liquidity?.pools ?? []).filter(pool => enabled("nftx-" + pool.version) && poolInventoryCurrent(liquidity, pool, now));
  const tokens = new Set(asks.map(ask => selectionKey(ask.tokenId)));
  for (const pool of pools) {
    for (const id of liquidity?.tokens?.[pool.id] ?? []) tokens.add(selectionKey(id));
  }
  // Counts without IDs can overlap listings on other venues. Take their maximum.
  const lower = Math.max(tokens.size, listingCovered ? listed : 0,
    ...pools.map(pool => Math.max(pool.inventoryCount, pool.publicListingCount ?? 0)));
  const complete = [...states.values()].every(state => state === "complete");
  const observed = depth.observedInventory;
  const exact = !complete ? null : pools.every(pool => pool.inventoryCount === 0) ? listed
    : observed && observed.asOf === liquidity?.asOf && pools.every(pool => pool.inventoryCount === liquidity.tokens?.[pool.id]?.length)
      ? observed.tokens : null;
  // A read of OpenSea's listings was attempted and failed, as against a good read that aged out.
  const openSeaFailed = depth.openSeaListings?.status === "unavailable" && Boolean(depth.openSeaListings.asOf);
  // A listing accepted by a partial read: the book publishes the read's own floor, which may sit
  // outside the depth rows the page was sent.
  const openSeaAccepted = Boolean(depth.openSeaListings?.floor) || asks.some(ask => ask.source === "opensea");
  // This site's own listings were checked and the check has aged out (not failed).
  const nativeStale = ["stale", "checked"].includes(depth.nativeOrderHealth?.asks);
  return { states, asks, pools, exact, lower, openSeaFailed, openSeaAccepted, nativeStale };
}

/**
 * The venues on this site that do not let a floor be named, each with why: "pending" (never
 * read), "failed" (the last read failed), "stale" (a good read has aged out) or "partial"
 * (OpenSea was read only in part and no listing was accepted in the pages read). The floor is a claim about every venue the
 * site has on, so it is named only when this is empty. A venue lets the floor be named when:
 *   OpenSea: its read is complete, or partial with at least one listing accepted (it is read
 *     cheapest first); a partial read that accepted none settles nothing.
 *   This site's own listings: its checks are current.
 *   A pool: it has a current quote, usable or thin; or a current read shows it cannot sell one
 *     (it holds nothing, the site does not quote it, or the read found no route). Never while
 *     its latest head read failed, even if the previous quote has time left.
 * @param {{states: Map<string, string>, asks: {source: string}[], openSeaFailed?: boolean, openSeaAccepted?: boolean, nativeStale?: boolean}} inventory
 * @returns {Map<string, "pending" | "failed" | "stale" | "partial">}
 */
export function floorWaiting(inventory, liquidity, now = Date.now()) {
  const waiting = new Map();
  for (const [venue, state] of inventory.states) {
    const why = state === "pending" ? "pending"
      : venue === "opensea" ? openSeaFloorWait(state, inventory)
      : venue === "native" ? (state === "complete" ? null : state !== "pending" && inventory.nativeStale ? "stale" : "failed")
      : poolFloorWait(venue.slice("nftx-".length), liquidity, now);
    if (why) waiting.set(venue, why);
  }
  return waiting;
}

function openSeaFloorWait(state, inventory) {
  if (state === "complete") return null;
  if (state === "partial") return inventory.openSeaAccepted ?? inventory.asks.some(ask => ask.source === "opensea") ? null : "partial";
  return inventory.openSeaFailed ? "failed" : "stale";
}

function poolFloorWait(version, liquidity, now) {
  if (liquidity?.errors?.some(error => error.version === version)) return "failed";
  if (inventoryValidUntil(liquidity, version) <= now) return "stale";
  for (const pool of liquidity?.pools.filter(pool => pool.version === version) ?? []) {
    // Not available, or its holdings could not be verified: the read failed.
    if (!poolInventoryCurrent(liquidity, pool, now)) return "failed";
    const quote = pool.quote;
    // The book marks a quote whose latest head read failed (operator sites).
    if (quote?.readFailed) return "failed";
    if (!quote || quote.status === "pending") return "pending";
    if (quote.status === "usable" || quote.status === "thin") {
      // A thin quote with no price: the read succeeded and found no route for one NFT.
      if (quote.oneWei === null) continue;
      if (!quoteCurrent(quote, now)) return "stale";
      continue;
    }
    // Unavailable with a curve read: its quote has aged out. Without one: it holds nothing or is
    // not quoted on this site, which settles it.
    if (quote.quoteAsOf != null) return "stale";
  }
  return null;
}

/** Match artwork to a current listing or a quoted NFT in the current inventory. */
export function saleArtCurrent(item, inventory, liquidity, curves, now = Date.now()) {
  if (!livePoint(item, now) || item.priorObservation || item.tokenId == null) return false;
  if (!item.poolId) {
    return item.takerWei != null && (item.source === "opensea"
      ? ["complete", "partial"].includes(inventory.states.get("opensea"))
      : item.source === "native" && inventory.states.get("native") === "complete");
  }
  const pool = inventory.pools.find(pool => pool.id === item.poolId);
  return poolSweepable(pool, now) && specificNextWei(curves, pool.id, 0) !== null &&
    liquidity.tokens?.[pool.id]?.includes(item.tokenId);
}

/** @param {import("@hub/shared").Depth} depth @param {{volume7d:number|null, owners:number|null, totalSupply:number|null, openseaSlug?:string|null, standard?:string, chainId?:number, address?:string, slug?:string, operatorFee?:object, venues?:string[]}} collection @param {any} [liquidity] */
export function collectionStats(depth, collection, liquidity = null, now = Date.now()) {
  depth = liveDepth(depth, now);
  // An operator's site names its own orders as its own, never Pando's.
  const operator = Boolean(collection.operatorFee) || operatorPage();
  const listed = Math.max(0, depth.listed - (depth.counts?.nftx.asks ?? 0));
  const pools = ["v2", "v4"].filter(version => !collection.venues || collection.venues.includes("nftx-" + version)).map((version) => {
    const known = liquidity?.pools.filter((pool) => pool.version === version) ?? [];
    return { version, relevant: known.length > 0 || liquidity?.errors.some((error) => error.version === version),
      count: liquidity && (!collection.operatorFee || inventoryStatus(liquidity, version, now) === "ok") &&
        !liquidity.errors.some((error) => error.version === version) && known.every((pool) => pool.status === "available")
        ? known.reduce((total, pool) => total + pool.inventoryCount, 0) : null };
  });
  const nativeEnabled = collection.venues?.includes("native") ?? true;
  const listingFeed = depth.openSeaListings;
  const openSeaEnabled = collection.venues?.includes("opensea") ?? true;
  const openSeaRelevant = openSeaEnabled && Boolean(listingFeed || collection.openseaSlug);
  const openSeaUnread = openSeaRelevant && (listingFeed?.status !== "ok"
    || (listingFeed.validUntil != null && listingFeed.validUntil <= now));
  const incompleteWindow = Boolean(collection.operatorFee && openSeaRelevant && listingFeed?.nextCursor !== null);
  const nativeAsksUnread = Boolean(collection.operatorFee && depth.nativeOrderHealth && !nativeChecksCurrent(depth.nativeOrderHealth, "asks", now));
  const nativeBidsUnread = Boolean(collection.operatorFee && depth.nativeOrderHealth && !nativeChecksCurrent(depth.nativeOrderHealth, "bids", now));
  const inventory = collection.operatorFee ? saleInventory(depth, collection, liquidity, now) : null;
  const countsKnown = !nativeAsksUnread && !openSeaUnread && !incompleteWindow &&
    (pools.length === 0 || (liquidity && pools.every(pool => pool.count !== null)));
  let saleCount = null;
  if (inventory) saleCount = inventory.exact;
  else if (countsKnown) saleCount = listed + pools.reduce((total, pool) => total + pool.count, 0);
  const price = (level) => level?.takerWei == null ? "Unknown"
    : `<span class="px${level.priceKind === "estimate" ? " est" : ""}" title="${level.priceKind === "estimate" ? "Estimate · " : ""}${esc(exactEth(level.takerWei))} ${esc(shownCurrency(level.currency))}">${esc(fmtEth(level.takerWei))} <span class="unit">${esc(shownCurrency(level.currency))}</span></span>`;
  const venue = (level) => level.source === "nftx" && (level.venueVersion || level.poolId)
    ? bidVenue({ ...level, venueVersion: level.venueVersion ?? (level.poolId === "v4" ? "v4" : "v2") }, operator) : bidVenue(level, operator);
  const venueId = (level) => level.source === "nftx" ? `nftx-${level.venueVersion ?? (level.poolId === "v4" ? "v4" : "v2")}` : level.source;
  const bids = depth.bids.filter((level) => level.tokenId === null && !isTraitOffer(level)
    && ["ETH", "WETH"].includes(level.currency) && (level.source !== "nftx" || level.priceKind === "estimate"));
  const best = bestCollectionBid(depth);
  if (best && !bids.some((bid) => bid.id === best.id)) bids.unshift(best);
  const sellSources = depth.sellSources ?? [];
  const offerVenues = sellSources.filter(source => !collection.venues || collection.venues.includes(source.venue)).map((source) => source.venue);
  if (openSeaEnabled && collection.openseaSlug && (collection.standard ?? "erc721") === "erc721"
    && (collection.chainId ?? 1) === 1 && !offerVenues.includes("opensea")) offerVenues.push("opensea");
  // The pools the book reads sell estimates from (sync.ts sellVenues): until
  // each has reported, the best offer is not known, even when OpenSea's read
  // completed and found none. An unread value is Unknown, never None.
  if (collection.address && (collection.chainId ?? 1) === 1) {
    const address = String(collection.address).toLowerCase();
    const versions = address === CRYPTOPUNKS_ADDRESS ? ["v4"] : nftxRoutesFor(1, address, "sell").map((route) => route.version);
    for (const version of versions) {
      const key = `nftx-${version}`;
      if ((!collection.venues || collection.venues.includes(key)) && !offerVenues.includes(key)) offerVenues.push(key);
    }
  }
  const readable = (key) => {
    if (key === "native" && nativeBidsUnread) return false;
    const source = sellSources.find((source) => source.venue === key);
    return source ? sellReadState(source, now) === "complete" : key === "native";
  };
  const prices = (levels, include, status, side) => {
    const venues = new Map();
    for (const level of levels) if (!venues.has(venueId(level))) venues.set(venueId(level), level);
    const openSea = side === "asks" ? listingFeed?.floor : depth.best.openSeaCollectionBid;
    const openSeaPrice = livePoint(openSea, now);
    if (side === "asks" && openSea !== undefined) venues.set("opensea", openSeaPrice);
    if (side === "bids" && openSeaPrice && (venues.has("opensea") || include.includes("opensea")))
      venues.set("opensea", openSeaPrice);
    const expired = openSea != null && !openSeaPrice;
    return [...new Set([...venues.keys(), ...include])].map((key) => {
      const level = venues.get(key);
      const label = level ? venue(level) : esc(key === "native" ? sourceName(key, operator) : VENUE_NAMES[key] ?? SOURCE_NAMES[key] ?? key);
      const empty = key === "opensea" || (key === "native" && depth.counts?.native[side] === 0);
      const value = !status(key) || (side === "asks" && key === "opensea" && (expired || (!level && incompleteWindow))) ? "Unknown" : level ? price(level) : empty ? "None" : "Unknown";
      return `<li>${label}<b>${value}</b></li>`;
    }).join("");
  };
  const forSale = [`<li>Distinct listed NFTs <b>${openSeaUnread || nativeAsksUnread ? "Unknown" : fmtCount(listed) + (incompleteWindow ? " observed" : "")}</b></li>`,
    ...(openSeaUnread ? [`<li>OpenSea <b>Unread</b></li>`] : []),
    ...["native", "opensea", "punks"].filter((key) => !(key === "opensea" && openSeaUnread) && (depth.counts?.[key]?.asks > 0 || (key === "native" && nativeEnabled && depth.counts)))
      .map((key) => `<li>${sourceKey(key, operator)} <b>${key === "native" && nativeAsksUnread ? "Unknown" : depth.counts[key].asks ? `${fmtCount(depth.counts[key].asks)} orders` : "None"}</b></li>`),
    ...pools.filter((pool) => pool.relevant)
    .map((pool) => `<li>${esc(poolName(pool.version))} <b>${pool.count == null ? "Unknown" : fmtCount(pool.count)}</b></li>`)];
  const v4 = liquidity?.pools.find(pool => pool.version === "v4");
  if (collection.operatorFee && collection.slug && v4?.publicListingCount > 0) {
    const listedOnVenue = poolInventoryCurrent(liquidity, v4, now) ? fmtCount(v4.publicListingCount) : "Unknown";
    forSale.push(`<li><a href="${esc(collectionPaths(collection.slug, collection.oneCollection).sale)}?venue=nftx-v4-listings">NFTX V4 public listings</a> <b>${listedOnVenue}</b></li>`);
  }
  const count = (value) => value == null ? "Unknown" : fmtCount(value);
  // A secondary figure that has not been read is marked, so an operator's site can leave it out
  // rather than show a row of Unknowns (themes/*/site.css); Pando's own pages show it as before.
  const tile = (label, value, detail = "", note = "") => `<div class="stat${detail ? " stat-main" : ""}" data-stat="${esc(label)}"${detail ? ' tabindex="0"' : value === "Unknown" ? " data-unread" : ""}><dt>${label}</dt><dd>${value}</dd>${detail ? `<div class="stat-detail"><ul>${detail}</ul>${note ? `<p>${note}</p>` : ""}</div>` : ""}</div>`;
  let floor = nativeAsksUnread || (collection.operatorFee && openSeaUnread && depth.best.ask?.source === "opensea") ? null : depth.best.ask;
  // On an operator's site: the cheapest current price among the venues read so far (never called the
  // floor), and the floor only when every venue on has settled its cheapest price.
  const shownAsk = (level) => level.source === "nftx" ? inventory.pools.some(pool => pool.id === level.poolId && poolSweepable(pool, now))
    : !["punks"].includes(level.source) && level.tokenId !== null && ["complete", "partial"].includes(inventory.states.get(level.source))
      && (level.source !== "native" || !nativeAsksUnread);
  const waiting = inventory ? floorWaiting(inventory, liquidity, now) : new Map();
  const soFar = inventory ? depth.asks.find(level => !waiting.has(venueId(level)) && livePoint(level, now) && shownAsk(level)) ?? null : null;
  if (inventory) {
    if (waiting.size) floor = null;
    else if (floor?.source === "nftx" && !inventory.pools.some(pool => pool.id === floor.poolId && poolSweepable(pool, now))) floor = null;
    else if (floor && !["nftx", "punks"].includes(floor.source) &&
      !["complete", "partial"].includes(inventory.states.get(floor.source))) floor = null;
  }
  // An unread or failed read is never shown as None; a settled, successful read that holds nothing is
  // not Unknown either. None only on an operator's site whose every venue has a current, complete read
  // (floorWaiting is empty and each state is complete), with nothing for sale and no ask on any venue.
  const settledEmpty = Boolean(inventory?.states.size && !waiting.size && [...inventory.states.values()].every(state => state === "complete")
    && inventory.exact === 0 && !depth.best.ask && !depth.asks.length);
  const figures = {
    floor: settledEmpty ? "None" : price(floor) + (floor ? venue(floor) : ""),
    offer: nativeBidsUnread || offerVenues.some(key => !readable(key)) || (inventory && best && !readable(venueId(best)))
      ? "Unknown" : best ? price(best) + venue(best) : "None",
    sale: saleCount === null && inventory?.lower > 0
      ? `<span title="A partial count: not every venue on this site gave a complete read just now.">At least ${fmtCount(inventory.lower)}</span>`
      : count(saleCount),
  };
  return { saleCount, floor, floorWaiting: waiting, soFar: floor ? null : soFar, figures, inventory, markup: [
    tile("Floor", figures.floor,
      prices(depth.asks, [...(nativeEnabled ? ["native"] : []), ...(openSeaRelevant ? ["opensea"] : []), ...pools.filter((pool) => pool.relevant).map((pool) => `nftx-${pool.version}`)], (key) => (key !== "opensea" || !openSeaUnread) && (key !== "native" || !nativeAsksUnread), "asks") || '<li>Unknown</li>', "Lowest prices in the book."),
    tile("Best offer", figures.offer,
      prices(bids, [...(nativeEnabled ? ["native"] : []), ...offerVenues], readable, "bids"), pandoCopy("After venue and applicable Hub fees, before gas. Collection offers only.", Boolean(collection.operatorFee))),
    tile("For sale", figures.sale, forSale.join(""), "Listing orders can overlap when a token is listed on more than one venue."),
    tile("7-day volume", collection.volume7d == null ? "Unknown" : `${fmtAmount(collection.volume7d)} <span class="unit">${esc(shownCurrency("ETH"))}</span>`),
    tile("Owners", count(collection.owners)),
    tile("Supply", count(collection.totalSupply)),
  ].join("") };
}

/**
 * A summary price point (a floor or best offer) only while it can still be
 * had: never past its expiry, and never a legacy NFTX entry (an NFTX spot
 * price booked before 22 November 2026, which carries no `priceKind`).
 * @template {{ id?: string, source?: string, priceKind?: string, expiresAt?: number | null } | null | undefined} P
 * @param {P} point @param {number} [nowMs]
 * @returns {P | null}
 */
export function livePoint(point, nowMs = Date.now()) {
  if (!point) return null;
  if (point.id === "nftx:pool:ask" || point.id === "nftx:pool:bid") return null;
  if (point.source === "nftx" && point.priceKind !== "estimate") return null;
  if (typeof point.expiresAt === "number" && point.expiresAt <= Math.floor(nowMs / 1000)) return null;
  return point;
}

/** Current executable-price candidates reported by the book, including older registry records. */
export function comparisonOf(record, now = Date.now()) {
  const openSeaFloor = livePoint(record.openSeaFloor, now);
  const other = livePoint(record.otherFloor ?? (record.floor?.source !== "opensea" ? record.floor : null), now);
  const bestHere = openSeaFloor && (!other || BigInt(openSeaFloor.takerWei) < BigInt(other.takerWei)) ? openSeaFloor : other;
  return { openSeaFloor, bestHere };
}

export function comparisonPrice(point) {
  const live = livePoint(point);
  return live ? `<span${live.expiresAt ? ` data-price-until="${esc(live.expiresAt)}"` : ""}>${fmtEth(live.takerWei)} ${esc(shownCurrency(live.currency))}${live.source === "nftx" ? " est." : ""}</span>` : "Unavailable";
}

export function openSeaLabel(slug, label = "OpenSea") {
  return slug ? `<a href="https://opensea.io/collection/${esc(encodeURIComponent(slug))}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
}

export function homePrices(comparison, slug) {
  return `<span class="here-label">Best here · </span>${comparisonPrice(comparison?.bestHere)}<small class="stat-note">${openSeaLabel(slug)} · ${comparisonPrice(comparison?.openSeaFloor)}</small>`;
}

export function listingSaving(level) {
  // A comparison that draws a seller away from OpenSea, shown on an operator's site only by its choice (site-voice.js).
  if (!openSeaComparisonsShown()) return "";
  if (level.source !== "native" || !/^\d{1,78}$/.test(level.sellerWei ?? "") || !/^\d{1,78}$/.test(level.royaltyWei ?? "0") || !level.takerWei || !livePoint(level)) return "";
  // A listing with a creator line is compared with nothing: what OpenSea charges
  // for the creator on that collection is not known here, and if it charges less
  // the same seller net could cost less there (review of PR #30).
  if (BigInt(level.royaltyWei ?? 0) > 0n) return "";
  // OpenSea takes floor(gross / 100). Solve for the lowest gross at the signed net.
  const net = BigInt(level.sellerWei);
  if (net <= 0n) return "";
  const equivalent = net + (net - 1n) / 99n;
  const saving = equivalent - BigInt(level.takerWei);
  // A difference too small to show as a figure is not shown.
  if (!(saving >= 10_000_000_000_000n && saving * 200n >= BigInt(level.takerWei))) return "";
  const until = level.expiresAt ? ` data-price-until="${esc(level.expiresAt)}"` : "";
  // Pando's own site keeps its headline. An operator's site states two figures side by side instead.
  if (!operatorPage()) return `<span class="price-note"${until} title="Compared with the OpenSea price that would give the seller the same proceeds after its 1% fee. Exact saving: ${exactEth(saving.toString())} ETH">Save ${fmtEth(saving.toString())} ${esc(shownCurrency("ETH"))} vs OpenSea</span>`;
  const read = Number.isSafeInteger(level.asOf) ? ` (read ${esc(new Date(level.asOf).toISOString().slice(11, 16))} UTC)` : "";
  return `<span class="price-note"${until} title="The OpenSea figure is the price that would give the seller the same proceeds after OpenSea's 1% fee. Creator fees are separate on each venue. Gas is not included.">Here ${fmtEth(level.takerWei)} ${esc(shownCurrency("ETH"))} · same seller proceeds on OpenSea ${fmtEth(equivalent.toString())} ${esc(shownCurrency("ETH"))}${read}</span>`;
}

/** OpenSea's page for an OpenSea-sourced level: the NFT's, or the collection's for a collection-wide one. */
export function openSeaUrl(level, where) {
  if (level.source !== "opensea" || !where) return null;
  const chain = { 1: "ethereum", 8453: "base", 42161: "arbitrum" }[where.chainId];
  if (!chain) return null;
  return level.tokenId != null ? `https://opensea.io/assets/${chain}/${encodeURIComponent(where.address)}/${encodeURIComponent(level.tokenId)}`
    : where.openseaSlug ? `https://opensea.io/collection/${encodeURIComponent(where.openseaSlug)}` : null;
}

export function attribution(level, where) {
  const url = openSeaUrl(level, where);
  return url ? `<a class="os-attribution" href="${esc(url)}" target="_blank" rel="noopener noreferrer">View on OpenSea</a>` : "";
}

/**
 * One collection in the list on the home page.
 * @param {{ key: string, chainId: number, address: string, slug: string, name: string, status: string, floor: {takerWei: string, source: string} | null, listed: number, volume7d: number | null }} c
 */
export function collectionRow(c) {
  const logo =
    c.status === "verified"
      ? `<img class="logo" src="/img/${c.chainId}/${esc(c.address)}" alt="" loading="lazy" decoding="async" width="88" height="88">`
      : `<span class="logo logo-plain" aria-hidden="true">${esc(c.name.slice(0, 1).toUpperCase())}</span>`;
  const comparison = comparisonOf(c);
  const live = comparison.bestHere;
  const volume = c.volume7d === null || c.volume7d === undefined ? "" : `${fmtAmount(c.volume7d)}<span class="unit"> ${esc(shownCurrency("ETH"))}</span>`;
  return `<div class="row" data-os-slug="${esc(c.openseaSlug ?? "")}" data-key="${esc(c.key)}" data-find="${esc(`${c.name} ${c.slug} ${c.address}`.toLowerCase())}"><a class="who" href="/c/${esc(c.slug)}">${logo}<span class="name">${esc(c.name)}</span></a><span class="num cell-floor" data-label="Best here">${homePrices(comparison, c.openseaSlug)}</span><span class="cell-src" data-label="Cheapest on">${live ? sourceKey(live.source) : ""}</span><span class="num cell-listed" data-label="Listed">${fmtCount(c.listed) || "0"}</span><span class="num cell-volume" data-label="7-day volume">${volume}</span></div>`;
}

// ---------------------------------------------------------------- activity

/** What each settlement venue is called on the page. */
export const ACTIVITY_VENUES = { opensea: "OpenSea", seaport: "Seaport", "nftx-v2": "NFTX V2", "nftx-v4": "NFTX V4", punks: "Punks market", "payment-processor": "Payment Processor" };
const ACTIVITY_NAMES = { sale: "Sale", mint: "Mint", transfer: "Transfer", burn: "Burn" };
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * @typedef {{ id: string, type: string, tokenId: string, from: string, to: string, venue: string | null, side: string | null, priceWei: string | null, currency: string | null, quantity: number, transaction: string, timestamp: number }} Activity
 */

/** How a sale came about, in a few words. @param {Activity} item */
export function activityNote(item) {
  if (item.type !== "sale" && !(item.type === "mint" && item.venue)) return "";
  const pool = item.venue?.startsWith("nftx");
  if (item.side === "sell") return pool ? "Sold into pool" : item.venue === "punks" ? "Bid accepted" : "Offer accepted";
  return pool ? "Bought from pool" : item.type === "mint" ? "Paid mint" : "Listing bought";
}

/** A venue as its mark and name. @param {string | null} venue */
export function activityVenue(venue) {
  if (!venue) return "";
  const family = venue.startsWith("nftx") ? "nftx" : venue === "opensea" || venue === "punks" ? venue : "other";
  return `<span class="src src-${family}"><i aria-hidden="true"></i>${esc(ACTIVITY_VENUES[venue] ?? venue)}</span>`;
}

/** A sale's price for reading: ETH and WETH as amounts, any other token named as such. @param {Activity} item */
export function activityPrice(item) {
  if (item.priceWei === null) return item.type === "sale" ? '<span class="none">Price not logged</span>' : "";
  if (item.currency !== "ETH" && item.currency !== "WETH") return '<span class="none">Paid in another token</span>';
  return `<b>${fmtEth(item.priceWei)}</b><span class="unit"> ${esc(shownCurrency(item.currency))}</span>${item.quantity > 1 ? `<span class="act-note" title="One payment bought ${fmtCount(item.quantity)} NFTs; this is an equal share of it.">÷${fmtCount(item.quantity)}</span>` : ""}`;
}

/** One end of a movement: a pool by its name, anyone else by a short address. */
function party(item, end) {
  const address = item[end];
  if (address === ZERO_ADDRESS) return '<span class="none">None</span>';
  const pooled = item.venue?.startsWith("nftx") && (item.side === "buy" ? end === "from" : end === "to");
  return pooled ? `<span title="${esc(address)}">${esc(ACTIVITY_VENUES[item.venue])} pool</span>` : `<span class="act-addr" title="${esc(address)}">${esc(shortAddress(address))}</span>`;
}

/**
 * Rows of the activity table.
 * @param {Activity[]} items @param {Where & { tokens?: string | null }} where `tokens` is where a token's page lives, when it has one
 * @param {{ now?: number, empty?: string }} [options]
 */
export function activityRows(items, where, { now = Date.now() / 1000, empty = "Nothing has been read here yet." } = {}) {
  if (items.length === 0) return `<tr><td colspan="6" class="empty">${esc(empty)}</td></tr>`;
  return items.map((item) => {
    const src = where.media ? tokenImage(where, item.tokenId) : null;
    const art = src ? `<span class="act-art"><img src="${esc(src)}" alt="" loading="lazy" decoding="async" width="64" height="64"></span>` : "";
    const token = where.tokens ? `<a href="${esc(where.tokens)}/${esc(item.tokenId)}">${art}#${esc(item.tokenId)}</a>` : `<span>${art}#${esc(item.tokenId)}</span>`;
    const when = new Date(item.timestamp * 1000).toISOString();
    return `<tr data-activity="${esc(item.id)}"><td><span class="act act-${esc(item.type)}${item.side ? ` act-${esc(item.side)}` : ""}">${esc(activityNote(item) || (ACTIVITY_NAMES[item.type] ?? item.type))}</span></td><td class="act-item">${token}</td><td class="num">${activityPrice(item)}</td><td class="act-venue">${activityVenue(item.venue)}</td><td class="act-party">${party(item, "from")}<span class="act-arrow" aria-label="to">→</span>${party(item, "to")}</td><td class="num"><a href="${esc(txLink(item.transaction))}" target="_blank" rel="noopener noreferrer" title="${esc(when.replace("T", " ").slice(0, 16))} UTC · view the transaction"><time datetime="${esc(when)}">${esc(fmtAgo(item.timestamp, now))}</time></a></td></tr>`;
  }).join("");
}

/** How far the chain has been read, in a sentence. @param {{ fromBlock: number | null, throughBlock: number | null, caughtUp: boolean, pending: number, issue: string | null, gap?: { from: number, to: number } } | undefined} index */
export function activityStatus(index) {
  if (!index || index.throughBlock === null) return index?.issue ? `The chain could not be read: ${index.issue}` : "This book has not read the chain for activity yet.";
  const parts = [`Read from the chain through block ${fmtCount(index.throughBlock)}.`];
  if (index.gap) parts.push(`This site's RPC keeps recent history only, so blocks ${fmtCount(index.gap.from)} to ${fmtCount(index.gap.to)} have not been read. An RPC that keeps full history fills them.`);
  if (!index.caughtUp) parts.push("Still catching up on the last thirty days.");
  if (index.pending > 0) parts.push(`${fmtCount(index.pending)} ${index.pending === 1 ? "transaction is" : "transactions are"} waiting to be priced.`);
  if (index.issue) parts.push(`The last read failed and will be tried again: ${index.issue}`);
  return parts.join(" ");
}

/**
 * The charts and the activity list above a collection's NFTs. `depth` is the
 * depth chart's own markup, on the page that has one.
 * @param {{ base: string, where: Where & { tokens?: string | null }, activity?: { data: Activity[], index: any, filter?: string } | null, depth?: string, offer?: string, operator?: boolean }} options
 * `activity.filter` is the type filter its rows were read with: "sale", or "" for everything.
 */
export function insightsPanel({ base, where, activity = null, depth = "", operator = operatorPage() }) {
  const shown = activity?.filter ?? "sale";
  const tab = (id, label, on) => `<button class="tab" type="button" role="tab" id="tab-${id}" data-tab="${id}" aria-controls="panel-${id}" aria-selected="${on}"${on ? "" : ' tabindex="-1"'}>${label}</button>`;
  const range = (id, label, on) => `<button type="button" data-range="${id}" aria-pressed="${on}">${label}</button>`;
  const chip = (id, label, on) => `<button class="chip" type="button" data-activity-type="${id}" aria-pressed="${on}">${label}</button>`;
  return `<section class="insights market-insights" id="insights" aria-label="Sales, floor and activity" data-base="${esc(base)}" data-chain="${esc(where.chainId)}" data-address="${esc(where.address)}" data-media="${where.media ? "1" : "0"}" data-tokens="${esc(where.tokens ?? "")}">
<div class="insights-chart market-card">
<div class="insights-bar"><div class="tabs" role="tablist" aria-label="Chart">${depth ? tab("depth", "Depth", true) : ""}${tab("sales", "Sales", !depth)}${tab("floor", "Floor", false)}</div><div class="ranges" id="insights-ranges"${depth ? " hidden" : ""} role="group" aria-label="Time range">${range("1d", "1D", false)}${range("7d", "7D", true)}${range("30d", "30D", false)}</div></div>
<div class="tab-panel" role="tabpanel" id="panel-sales" aria-labelledby="tab-sales"${depth ? " hidden" : ""}><p class="chart-summary" id="sales-summary">${operator ? "Priced sales read from the chain." : "Priced sales Pando has read from the chain."}</p><div class="chart-host" id="sales-chart"><p class="chart-empty">The chart draws once the page script has loaded. The activity list holds the same sales.</p></div></div>
${depth ? `<div class="tab-panel" role="tabpanel" id="panel-depth" aria-labelledby="tab-depth">${depth}</div>` : ""}
<div class="tab-panel" role="tabpanel" id="panel-floor" aria-labelledby="tab-floor" hidden><p class="chart-summary" id="floor-summary">The cheapest NFT and the best collection offer, as this book recorded them.</p><div class="chart-host" id="floor-chart"><p class="chart-empty">The chart draws once the page script has loaded.</p></div></div>
</div>
<section class="insights-activity market-activity" id="panel-activity" aria-labelledby="activity-title">
<div class="insights-bar"><h2 id="activity-title">Activity</h2><div class="activity-types" id="activity-types" role="group" aria-label="Show">${chip("sale", "Sales", shown === "sale")}${chip("mint", "Mints", false)}${chip("transfer,burn", "Transfers", false)}${chip("", "All", shown === "")}</div></div>
<div class="activity-scroll" id="activity-scroll" tabindex="0" role="region" aria-labelledby="activity-title"><table class="activity"><thead><tr><th>Event</th><th>NFT</th><th class="num">Price</th><th class="act-venue">Venue</th><th class="act-party">From, to</th><th class="num">When</th></tr></thead><tbody id="activity-rows">${activityRows(activity?.data ?? [], where, { empty: shown === "sale" ? "No sales have been read yet." : "Nothing has been read here yet." })}</tbody></table></div>
<p class="insights-note" id="activity-status">${esc(activityStatus(activity?.index))}</p>
<p data-latest-sale class="note"></p>
</section>
</section>`;
}

const timeLeft = (seconds) => seconds >= 86400 ? `${Math.floor(seconds / 86400)}d` : seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : `${Math.max(1, Math.floor(seconds / 60))}m`;

/**
 * OpenSea offers made on one NFT, from GET …/tokens/:id/opensea-offers.
 * `result` is that response, `null` while it loads, or an Error if it failed,
 * so a failed read never reads as "no offers".
 */
export function openseaOffersMarkup(result, nowSeconds = Math.floor(Date.now() / 1000), where = null) {
  const head = '<h3 class="os-offers-title">OpenSea offers on this NFT</h3>';
  if (result === null) return `${head}<p class="note">Reading OpenSea…</p>`;
  if (result instanceof Error) return `${head}<p class="note">OpenSea's offers could not be read just now.</p>`;
  if (!result.available) return "";
  const live = result.data.filter((o) => o.expiresAt > nowSeconds);
  if (!live.length) return `${head}<p class="note">No current WETH offers on OpenSea for this NFT.</p>`;
  const rows = live.slice(0, 10).map((o) => `<li data-price-until="${esc(o.expiresAt)}"><b>${esc(fmtEth(o.priceWei))} WETH</b><span>to the seller · ${esc(fmtEth(o.grossPriceWei))} offered</span><span>${esc(shortAddress(o.maker))} · ${esc(timeLeft(o.expiresAt - nowSeconds))} left</span>${where ? attribution({ source: "opensea", tokenId: where.tokenId }, where) : ""}</li>`).join("");
  return `${head}<ul class="os-offers">${rows}</ul><p class="note">After OpenSea's fee and the creator royalty, before gas. Its holder can sell into one from "Sell now" above, which compares every venue.</p>`;
}

/**
 * What adding this NFT to the cart would add: its cheapest way to buy it, in
 * the shape the cart holds (public/render.js's Level). Null when it is not
 * for sale. The cart looks the same NFT up in its own book first and uses
 * this only when the book has not shown it that listing.
 * @param {import("../src/catalogue-store.ts").CataloguePage["data"][number]} t
 */
export function cartLevel(t) {
  const operator = t.checkoutPoolAsk !== undefined;
  const ask = t.ask?.variablePrice || (operator && t.ask?.venue === "opensea" && t.ask.currency !== "ETH") ? null : t.ask;
  const pool = operator ? t.checkoutPoolAsk : t.poolAsk;
  if (pool && (!ask || BigInt(pool.priceWei) < BigInt(ask.priceWei))) {
    const version = pool.poolId === "v4" ? "v4" : "v2";
    return { id: `${pool.poolId}:${t.tokenId}`, source: "nftx", tokenId: t.tokenId, poolId: pool.poolId, version, priceWei: pool.priceWei, feeWei: null, takerWei: pool.priceWei, currency: "ETH" };
  }
  if (!ask) return null;
  return { id: ask.id, source: ask.venue, ...(ask.maker ? { maker: ask.maker } : {}), tokenId: t.tokenId, priceWei: ask.priceWei, feeWei: null, takerWei: ask.priceWei, currency: ask.currency };
}


/** @param {import("../src/catalogue-store.ts").CataloguePage["data"][number]} t */
export function catalogueMarket(t) {
  const route = cartLevel(t);
  if (route?.poolId || (!route && t.poolAsk)) {
    const pool = route?.poolId && route.poolId === t.checkoutPoolAsk?.poolId ? t.checkoutPoolAsk : t.poolAsk;
    if (pool) return `${fmtEth(pool.priceWei)} ${esc(shownCurrency("ETH"))} · NFTX ${esc(pool.kind)}`;
  }
  if (t.ask?.variablePrice) return "Changing price on OpenSea";
  return t.ask
    ? `${esc(fmtEth(t.ask.priceWei))} ${esc(shownCurrency(t.ask.currency))} · ${esc(t.ask.venue === "native" ? SOURCE_NAMES.native : t.ask.venue)}${listingSaving({ ...t.ask, source: t.ask.venue, takerWei: t.ask.priceWei })}`
    : t.pools.length
      ? "In NFTX pool"
      : "No indexed listing";
}
/** A minted NFT and its cheapest available cart action, shared by the first and subsequent pages.
 * @param {{slug:string, chainId:number, address:string, oneCollection?:boolean}} r
 * @param {import("../src/catalogue-store.ts").CataloguePage["data"][number]} t
 * @param {string | null} holder */
export function catalogueTile(r, t, holder = t.owner) {
  const url = collectionPaths(r.slug, r.oneCollection).tokens;
  const id = esc(t.tokenId);
  const src = tokenImage(r, t.tokenId);
  const level = cartLevel(t);
  const venue = !level ? "" : level.version ? poolName(level.version) : (SOURCE_NAMES[level.source] ?? level.source);
  const pick = level
    ? `<button class="pick" type="button" data-select-token="${id}" data-select-id="${esc(level.id)}" data-level="${esc(JSON.stringify(level))}" data-venue="${esc(level.source === "native" ? "Hub" : venue)}" aria-pressed="false" aria-label="Add token ${id} from ${esc(venue)} to cart">Add to cart</button>`
    : "";
  const variable = t.variableAsk ? openSeaUrl({ source: "opensea", tokenId: t.tokenId }, r) : null;
  const weth = t.wethAsk ? openSeaUrl({ source: "opensea", tokenId: t.tokenId }, r) : null;
  const market = weth && !level && !t.poolAsk ? "" : `<span class="price-note cat-market">${catalogueMarket(t)}</span>`;
  return `<article class="token-tile" data-selected="0"${t.ask ? ` data-ask="${esc(JSON.stringify(t.ask))}"` : ""}><a class="card" href="${url}/${id}" data-token="${id}"${holder ? ` data-owner="${esc(holder)}"` : ""}${t.traits?.length ? ` data-traits="${esc(JSON.stringify(t.traits.map((x) => [x.type, x.value])))}"` : ""}><span class="art"><img src="${esc(src)}"${rowImageSources(r, src)} loading="lazy" decoding="async" width="512" height="512" alt=""></span><span class="card-line"><strong class="tid">#${id}</strong></span>${t.name ? `<span class="price-note cat-name">${esc(t.name)}</span>` : ""}${market}${t.signedOffer ? `<span class="price-note cat-offer">Offer ${fmtEth(t.signedOffer.priceWei)} ${shownCurrency("WETH")}</span>` : ""}</a>${pick}${weth ? `<a class="price-note" href="${esc(weth)}">${fmtEth(t.wethAsk.priceWei)} WETH on OpenSea ↗</a>` : ""}${variable ? `<a class="price-note" href="${esc(variable)}">View changing price on OpenSea ↗</a>` : ""}</article>`;
}

export const searchDialog = `<dialog class="palette" aria-label="Search">
<div class="palette-top"><span aria-hidden="true">⌕</span><input autofocus role="combobox" aria-label="Search" aria-controls="palette-results" aria-expanded="false" aria-autocomplete="list" autocomplete="off" maxlength="80" placeholder="Token ID, trait, collection or action"><button type="button" aria-label="Close search">Cancel</button></div>
<div id="palette-results" role="listbox" aria-label="Search results"></div><p class="palette-status" role="status"></p>
<div class="palette-foot"><span>↑ ↓ &nbsp; Move</span><span>↵ &nbsp; Open</span><span>Esc &nbsp; Close</span></div></dialog>`;

export function searchGroup(label, rows, offset) {
  if (!rows.length) return "";
  return `<section role="group" aria-label="${esc(label)}"><h3 role="presentation">${esc(label)}</h3>${rows.map((row, i) =>
    `<div role="option" aria-selected="false" id="palette-option-${offset + i}" data-index="${offset + i}"${row.clear ? ' class="palette-clear"' : ""}><span class="palette-icon" aria-hidden="true">${row.image ? `<img alt="" src="${esc(row.image)}">` : esc(row.icon ?? "")}</span><span class="palette-name"><b>${esc(row.name)}</b> <small>${esc(row.sub)}</small></span><span class="palette-meta">${esc(row.detail)}</span></div>`
  ).join("")}</section>`;
}

export const alertsRegion = '<section data-order-alerts role="status" aria-live="polite" aria-label="Order alerts"></section>';

/** @param {{id:string, text:string}[]} alerts */
export function orderAlertsMarkup(alerts) {
  return alerts.map(({ id, text, href }) => `<p>${esc(text)}${href ? ` <a href="${esc(href)}">Sell now</a>` : ""} <button type="button" class="btn" data-dismiss-alert="${esc(id)}">Dismiss</button></p>`).join("");
}
