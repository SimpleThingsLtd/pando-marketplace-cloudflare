import { chainOf, shownCurrency, usesOrderBooks } from "../../public/chains.js";
import { listingRoute, SEAPORT_REFUSED, SEAPORT_REFUSED_REASON } from "../listings.ts";
import { operatorVenueCopy } from "../../public/listing-review.js";
import { withOperatorCopy } from "./operator-copy.ts";
import type { OperatorMarket } from "../env.ts";
import type { BookItemList } from "../book.ts";
import type { Depth } from "@hub/shared";
import { collectionPaths, pandoCopy, collectionCatalogued, collectionDescription, collectionStats, collectionToolbar, depthRows, esc, insightsPanel, listHead, offerFor, poolPriceUnread, renderEntries, selectionSummary, sellSourceNote, shortAddress, sweepBar, tokenGrid } from "../../public/render.js";
import { collectionCapabilities, venueCheckoutOnly } from "../../public/capabilities.js";
import type { ActivityPage } from "../activity-store.ts";
import type { CollectionRecord } from "../collections.ts";
import type { LiquidityPool, LiquidityResource, LiquiditySnapshot } from "../sources/liquidity.ts";
import type { PoolCurve } from "../sources/pool-curve.ts";
import { inventoryNotice, nativeHealthNotice, openSeaInventoryCurrent, priorOpenSeaObservation } from "../../public/venue-pages.js";
import { nftxV4VenueUrl } from "../../public/nftx-venue.js";

const CHAIN_NAMES: Record<number, string> = { 1: "Ethereum", 8453: "Base", 42161: "Arbitrum", 11155111: "Sepolia" };

export interface CollectionBoot {
  chainId: number;
  address: string;
  slug: string;
  /** The site has this one collection, so its pages are at the root (collectionPaths in render.js). */
  oneCollection?: boolean;
  standard: CollectionRecord["standard"];
  media: boolean;
  forceTesting?: boolean;
  operatorFee?: { feeBps: number; feeRecipient: string; openSeaComparisons?: boolean };
  venues?: OperatorMarket["venues"];
  status?: CollectionRecord["status"];
  limit: number;
  depth: Depth;
  firstItems?: Pick<BookItemList, "data" | "hasMore"> | null;
  openseaSlug?: string | null;
  volume7d: number | null;
  owners: number | null;
  totalSupply: number | null;
  liquidity?: { pools: LiquidityPool[]; tokens: Record<string, string[]>; errors: LiquidityResource["errors"]; asOf: number; checkedAt?: LiquiditySnapshot["checkedAt"]; triedAt?: LiquiditySnapshot["triedAt"] } | null;
  curves?: PoolCurve[];
  /** Holders can list an NFT from its sheet (listing.js). */
  listing?: boolean;
  selling?: boolean;
  /** The cart's purchase steps can buy OpenSea and Hub listings here. */
  purchases?: boolean;
  /** True on the All items page: the list is the server's, and the cart adds from it. */
  catalogue?: boolean;
  /** The All items page's refresh socket and the version of the list it was drawn from. */
  ws?: string;
  version?: string;
}

/** Collections whose sales, mints and transfers the book reads from the chain. See book.ts. */
export const hasActivity = (record: Pick<CollectionRecord, "status" | "chainId" | "standard">) =>
  record.status === "verified" && usesOrderBooks(record.chainId) && record.standard !== "erc1155";

/**
 * A collection's page. `catalogue`, when given, draws the All items list
 * before the market column; without it the page is the For sale list.
 * Both carry the same cart and the markup its script works on.
 */
type CollectionView = CollectionRecord & Pick<CollectionBoot, "operatorFee" | "venues" | "forceTesting" | "oneCollection">;
export type CollectionCart = (record: CollectionView) => { panel: string; note: string } | undefined;

export function renderCollection(record: CollectionView, depth: Depth, origin: string, limit: number, catalogue?: () => string, activity: (ActivityPage & { filter?: "sale" | "" }) | null = null, desk: { liquidity?: LiquidityResource | null; allCount?: number | null; sort?: import("../catalogue-store.ts").ItemSort; firstItems?: BookItemList | null; filtered?: boolean; cart?: CollectionCart } = {}): string {
  // The shared markup names the site's own orders for the site being drawn (operator-copy.ts).
  return withOperatorCopy(Boolean(record.operatorFee), () => drawCollection(record, depth, origin, limit, catalogue, activity, desk),
    !record.operatorFee || record.operatorFee.openSeaComparisons === true);
}

function drawCollection(record: CollectionView, depth: Depth, origin: string, limit: number, catalogue: (() => string) | undefined, activity: (ActivityPage & { filter?: "sale" | "" }) | null, desk: { liquidity?: LiquidityResource | null; allCount?: number | null; sort?: import("../catalogue-store.ts").ItemSort; firstItems?: BookItemList | null; filtered?: boolean; cart?: CollectionCart }): string {
  const { openSea, nftx } = operatorVenueCopy(record.venues);
  const catalogued = collectionCatalogued(record);
  const where = { openseaSlug: record.openseaSlug, chainId: record.chainId, address: record.address, media: record.status === "verified", tokens: catalogued ? collectionPaths(record.slug, record.oneCollection).tokens : null };
  const capabilities = collectionCapabilities(record);
  const extraCart = desk.cart?.(record);
  const logo = where.media && (!record.venues || openSea)
    ? `<img class="logo-lg" id="logo" src="/img/${record.chainId}/${esc(record.address)}" alt="" width="136" height="136">`
    : `<span class="logo-lg logo logo-plain" aria-hidden="true">${esc(record.name.slice(0, 1).toUpperCase())}</span>`;
  const call = `${origin}/v1/collections/${record.chainId}/${record.address}/depth?limit=${limit}`;
  // The figures in the header come from this read of the book, so they agree
  // with the grid below even when the registry's summary is a minute old.
  const stats = collectionStats(depth, record, desk.liquidity);
  const toolbar = collectionToolbar({
    slug: record.slug, oneCollection: record.oneCollection, catalogued, sale: catalogue === undefined, sort: desk.sort,
    allCount: desk.allCount ?? record.totalSupply, saleCount: stats.saleCount,
    ...(record.operatorFee && { saleFigure: stats.figures.sale }),
  });
  const offer = (record.venues?.includes("native") ?? true) && listingRoute(record) !== null ? '<button class="btn primary" type="button" data-make-collection-offer data-search-offer>Make an offer</button>' : "";
  const nativeNotice = record.operatorFee && nativeHealthNotice(depth.nativeOrderHealth);
  const header = `<section class="col-head desk-band">
${logo}
<div>
<h1>${esc(record.name)}</h1>
<div class="where">
<button class="addr" type="button" data-copy="${esc(record.address)}" title="Copy the contract address">${esc(shortAddress(record.address))}</button>
<span>${esc(CHAIN_NAMES[record.chainId] ?? `Chain ${record.chainId}`)}</span>
${record.status === "verified" ? "" : `<span class="tag">Not reviewed</span>`}
${collectionDescription(record.description)}
<span class="live" id="live" data-on="0"><i></i><span>Connecting</span></span>
</div>
</div>
<dl class="stats desk-stats" id="stats">${stats.markup}</dl>
<div class="bar desk-actions"><button class="btn ink" type="button" data-buy-cheapest>Buy cheapest</button>${offer}</div>
</section>
${record.operatorFee ? `<p class="note" id="native-health-status" role="status"${nativeNotice ? "" : " hidden"}>${esc(nativeNotice)}</p>` : ""}
<p class="note" data-buy-status role="status" hidden></p>
${SEAPORT_REFUSED.has(record.address.toLowerCase()) ? `<p class="note compromised-notice" role="note">${esc(pandoCopy(SEAPORT_REFUSED_REASON, Boolean(record.operatorFee)))}</p>` : ""}
`;
  const depthFigure = `<figure class="depth" aria-label="Depth">
<div class="depth-head"><ul class="depth-key" aria-label="Key"><li class="depth-key-bid">Offers, what you receive</li><li class="depth-key-ask">Listings, what you pay</li></ul></div>
<div class="depth-host" id="depth"><p class="depth-empty">The chart draws once the page script has loaded. The tables below hold the same book.</p></div>
<figcaption class="note"><details><summary>How to read depth</summary>Offers are net of venue fees, before gas. The ask side shows up to 100 NFTs, with pool prices rising as you buy. Each pool sell estimate covers one NFT. ${shownCurrency("ETH")} and ${shownCurrency("WETH")} are counted 1:1.</details></figcaption>
</figure>`;
  const base = `/v1/collections/${record.chainId}/${record.address}`;
  const insights = hasActivity(record) ? insightsPanel({ base, where, activity, depth: depthFigure, operator: Boolean(record.operatorFee) }) : `<section class="market-card">${depthFigure}</section>`;
  const openSeaUnread = Boolean(record.operatorFee) && (record.venues?.includes("opensea") ?? true) && !openSeaInventoryCurrent(depth.openSeaListings);
  const listedItems = desk.firstItems?.data.map(item => openSeaUnread && item.source === "opensea" ? priorOpenSeaObservation(item) : item);
  const firstRows = listedItems ? renderEntries(listedItems.map((item) => ({
    price: item.takerWei,
    level: { ...item, version: item.poolId === "v4" ? "v4" : item.poolId ? "v2" : null,
      priceUnread: item.poolId ? poolPriceUnread(desk.liquidity?.pools.find(pool => pool.id === item.poolId)) : false },
    estimated: item.priceKind === "estimate",
  })), where, new Map(), { offerOf: (id) => offerFor(depth, id),
    selectableOf: (level) => !level.priorObservation && (!record.operatorFee || !venueCheckoutOnly(capabilities, level)) }) : tokenGrid(depth, where);
  const listedPool = record.operatorFee && desk.liquidity?.pools.find(pool => pool.version === "v4" && pool.publicListingCount);
  const readingInventory = stats.inventory && [...stats.inventory.states.values()].includes("pending");
  const inventory = `<section class="part market-inventory" aria-labelledby="inventory-title">
<header class="inventory-head">
<h2 id="inventory-title">For sale</h2>
<p class="lede">${capabilities.poolImpact ? "Pool NFTs reprice as your cart grows." : "Add NFTs to your cart to compare venues; purchase availability is shown beside your selection."}</p>
</header>
<aside class="filters" id="filters" data-desk-filter-panel aria-label="Filters" hidden>
<h3 class="filters-title">Filters</h3>
<div class="filter-row">
<input class="filter-search" id="filter-q" type="search" placeholder="Token ID or trait" aria-label="Search a token ID or trait">
<button class="btn filter-toggle" id="filter-traits-toggle" type="button" aria-expanded="false" aria-controls="filter-traits" hidden>Traits</button>
</div>
<div class="filter-venues" id="filter-venues" role="group" aria-label="Venue"></div>
<div class="filter-traits" id="filter-traits" hidden></div>
</aside>
<div class="filter-active" id="filter-active"></div>
${desk.filtered ? '<noscript><p class="note">Listing filters require JavaScript. The unfiltered listings are shown below.</p></noscript>' : ""}
${listedPool ? `<noscript><p><a href="${esc(nftxV4VenueUrl(listedPool.nftxSlug))}">View this collection’s public V4 listings on NFTX</a></p></noscript>` : ""}
<div class="list-wrap">${listHead()}<div class="grid" id="grid">${firstRows || (record.operatorFee
    ? readingInventory ? '<p class="empty" role="status">Reading listings and inventory…</p>' : '<p class="empty">No listings in the loaded inventory.</p>'
    : tokenGrid({ asks: [] }, where))}</div></div>
${record.operatorFee ? `<p class="note" id="venue-read-status" role="status">${esc(inventoryNotice(depth.openSeaListings, desk.liquidity, Date.now(), record.venues))}</p>
<div class="bar" id="venue-pages"><button class="btn" id="more-opensea" type="button" hidden>Load more OpenSea listings</button><button class="btn" id="restart-opensea" type="button" hidden>Restart OpenSea listings</button><button class="btn" id="more-v4" type="button" hidden>Load more NFTX V4 inventory</button><button class="btn" id="restart-v4" type="button" hidden>Restart NFTX V4 inventory</button><button class="btn" id="more-v4-listings" type="button" hidden>Load more NFTX V4 listings</button><button class="btn" id="refresh-v4-listings" type="button" hidden>Refresh NFTX V4 listings</button><span id="more-live-pools"></span></div>` : ""}
<p class="note" id="listing-read-status" role="status" hidden></p>
</section>`;
  const cart = `<aside class="selection cart drawer" id="cart" data-open="0" inert aria-labelledby="selection-title" tabindex="-1">
<div class="cart-heading"><h2 id="selection-title" tabindex="-1"><span data-cart-name>Your cart</span> <span id="selection-count" class="tag" role="status"></span></h2><button class="cart-close" id="cart-close" type="button" aria-label="Close cart">×</button></div>
<div id="sell-basket" class="cart-body" hidden></div>
<div class="cart-body" id="cart-body">
<div id="selection">${selectionSummary([], false, Boolean(extraCart), { capabilities })}</div>
<p class="note cart-note" id="cart-restored" role="status" hidden></p>
<p class="note cart-note" id="cart-buy-ownership" role="status" hidden></p>
<div class="checkout" id="checkout" hidden></div>
${extraCart?.panel ?? ""}
</div>
<div class="checkout-actions" id="checkout-actions" aria-label="Next action" hidden></div>
</aside>`;
  const overlays = `<button class="cart-backdrop" id="cart-backdrop" type="button" aria-label="Close panel" tabindex="-1" hidden></button>
<div class="sweep actionbar" id="sweep">${sweepBar({ catalogued, offer, sale: catalogue === undefined })}</div>`;
  const book = `<section class="part">
<h2>The book</h2>
<p class="lede">Marketplace entries reflect book prices.${!record.operatorFee || nftx ? " NFTX rows are indicative pool prices; fees and price movement can change what a purchase costs." : ""}</p>
<div class="books">
<div><h3>Listings</h3><div class="scroll"><table><thead><tr><th>Source</th><th>Token</th><th class="num">Listed at</th><th class="num">Fee</th><th class="num">You pay</th></tr></thead><tbody id="asks">${depthRows(depth.asks.slice(0, 12), "ask", where)}</tbody></table></div></div>
<div><h3>Offers</h3><div class="scroll"><table><thead><tr><th>Source</th><th>Token</th><th class="num">Venue net</th><th class="num">${record.operatorFee ? "Marketplace" : "Pando"} fee</th><th class="num">You receive</th></tr></thead><tbody id="bids">${depthRows(depth.bids.slice(0, 12), "bid", where)}</tbody></table></div><p class="note" id="sell-status">${esc(sellSourceNote(depth.sellSources, Boolean(record.operatorFee)))}</p></div>
</div>
</section>`;
  const sheet = `<dialog class="sheet" id="sheet" aria-labelledby="sheet-title"></dialog><dialog class="seller-review" id="seller-review" aria-labelledby="seller-review-title"></dialog>`;
  const market = `<aside class="market-col" id="market-column" aria-label="Market charts and activity">
<button class="market-close" type="button" aria-label="Close charts">×</button>${insights}</aside>`;
  // The data service's preview, only on a chain the service covers (public/chains.js), and for that chain:
  // without it the browser takes Ethereum and asks for data a Sepolia site does not have.
  const dataChain = record.chainId ?? 1;
  const indexedData = record.operatorFee && chainOf(dataChain)?.dataService
    ? `<section class="indexed-data market-card" data-indexed-collection="${esc(record.address)}" data-chain-id="${esc(dataChain)}" hidden></section>` : "";
  const frame = `${header}${toolbar}${indexedData}<div class="market-layout">${catalogue?.() ?? inventory}${market}</div>`;
  if (catalogue !== undefined) return `${frame}<div class="offstage" hidden>${inventory}${book}</div>${overlays}${cart}${sheet}`;
  return `${frame}

${book}

<section class="part">
<h2>This page as an API call</h2>
<p class="lede">The book comes from this request.${!record.operatorFee ? " Available NFTX V2 and V4 inventory is read through <code>/liquidity</code>; source support and purchase availability are checked separately." : nftx ? " Read pool inventory through <code>/liquidity</code>." : ""}</p>
<pre class="code wrapline"><code id="call">curl ${esc(call)}</code></pre>
<div class="bar">
<button class="btn primary" type="button" id="run" data-url="${esc(call)}">Run it</button>
<button class="btn" type="button" data-copy="curl ${esc(call)}">Copy</button>
<span class="timing" id="timing" role="status"></span>
</div>
<pre class="code out" id="out" hidden></pre>
<p class="note">${record.operatorFee ? "The cart checks each selected purchase against the buyer’s wallet." : extraCart?.note ?? (capabilities.nftxPurchasePoolIds.length ? "The cart supports checkout for reviewed NFTX pools. Adding an NFT does not reserve it." : `${esc(capabilities.reason)} The cart supports comparison; adding an NFT does not reserve it or enable checkout.`)} See the <a href="/docs#fills">API reference</a> for supported fill routes.</p>
</section>

${overlays}${cart}${sheet}`;
}

/** `home` names where "/" leads: all collections, or a one-collection site's home page. */
export function renderNotFound(what: string, home = "all collections"): string {
  return `<section class="intro"><h1>Not here</h1><p>${esc(what)} Go back to <a href="/">${esc(home)}</a>.</p></section>`;
}
