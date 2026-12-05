/** Engine copy for the home page of an operator's one-collection site. */
import { chainHasVenue, shownCurrency, usesOrderBooks } from "../../public/chains.js";
import type { Depth } from "@hub/shared";
import { checkoutQueueable, collectionCapabilities, supportsPoolImpact, venueCheckoutOnly } from "../../public/capabilities.js";
import {
  SELL_SOURCE_MAX_AGE_MS, SWEEP_MAX, basketSize, collectionPaths, canSweepPool, collectionCatalogued, collectionSellOptions, collectionStats,
  depthNextExpiry, esc, fmtCount, fmtEth, gridEntries, liveDepth, marginal, planSweep, poolRandomCurve, pricedSweepListing,
  rowImageSources, saleArtCurrent, sellReadState, shortAddress, specificNextWei, sweepPoolInputs, sweepTileUnit,
} from "../../public/render.js";
import { floorInventoryCount, inventoryValidUntil, openSeaInventoryCurrent } from "../../public/venue-pages.js";
import type { CollectionRecord } from "../collections.ts";
import { withOperatorCopy } from "./operator-copy.ts";
import type { OperatorMarket } from "../env.ts";
import type { LiquidityPool, LiquidityResource, LiquiditySnapshot } from "../sources/liquidity.ts";
import type { PoolCurve } from "../sources/pool-curve.ts";

export interface LandingInput {
  /** The collection as its page shows it (OpenSea slug and description cleared when OpenSea is off). */
  record: CollectionRecord;
  /** The site has this one collection, so its pages are at the root (collectionPaths). */
  oneCollection?: boolean;
  market: Pick<OperatorMarket, "venues" | "feeBps" | "feeRecipient" | "openSeaComparisons">;
  depth: Depth;
  /** The book's last read of the collection's pools; null before its first read. */
  liquidity: (LiquidityResource & Partial<LiquiditySnapshot>) | null;
  curves: PoolCurve[];
  /** Holders can list here and anyone can make an offer: native venue on and a Seaport listing route (listingRoute). */
  listing: boolean;
  /** The cart's purchase steps can run here (purchasable and the listing wallet on). */
  purchases: boolean;
  /** Holders can sell from the page (sellSupported). */
  selling: boolean;
  /** The operator's own line from theme.json, checked when the design was built. */
  intro?: string;
  /** NFTs to show as art, cheapest first, from the same read as the For sale page. */
  art?: { tokenId: string; id?: string; source?: string; poolId?: string | null; takerWei?: string | null; expiresAt?: number | null }[];
  /** The collection's picture is in the site's own storage, so its image route (/img/<chain>/<address>) serves it. */
  logo?: boolean;
  /** The render's clock (Unix ms). Every quote is judged against it. */
  now?: number;
  /** Other moments a claim drawn from this input stops being current (V4 sizes, the art's read). */
  until?: number | null;
}

/** Whether `/` shows the landing page: an operator site with one Ethereum collection, unless its design says "home": "collection". */
export function showsLanding(design: { home?: "landing" | "collection" }, record: Pick<CollectionRecord, "status" | "chainId">): boolean {
  return design.home !== "collection" && record.status !== "hidden" && usesOrderBooks(record.chainId);
}

export type LandingSection = "venues" | "sweep" | "random" | "pools" | "find" | "sell" | "list" | "wallet";

/** A list in words: "A", "A and B", "A, B and C". */
const words = (items: string[]) => items.length < 2 ? items.join("")
  // A serial comma when an item has its own "and", so the list still reads as a list.
  : `${items.slice(0, -1).join(", ")}${items.length > 2 && items.some(item => item.includes(" and ")) ? "," : ""} and ${items.at(-1)}`;

const COUNT_WORDS = ["No", "One", "Two", "Three", "Four", "Five"];
const poolsPhrase = (versions: string[]) => `the NFTX ${versions.map(version => version.toUpperCase()).join(" and ")} ${versions.length > 1 ? "pools" : "pool"}`;

const poolVersion = (level: { poolId?: string | null; venueVersion?: string | null }) =>
  level.venueVersion ?? (level.poolId === "v4" ? "v4" : "v2");
const venueKey = (level: { source: string; poolId?: string | null; venueVersion?: string | null }) =>
  level.source === "nftx" ? `nftx-${poolVersion(level)}` : level.source;
const venueWords = (keys: string[], native: string) => {
  const versions = [...new Set(keys.filter(key => key.startsWith("nftx-")).map(key => key.slice(5)))].sort();
  return [...(keys.includes("opensea") ? ["OpenSea"] : []),
    ...(versions.length ? [poolsPhrase(versions)] : []), ...(keys.includes("native") ? [native] : [])];
};
const SELL_NAMES: Record<string, string> = {
  hub: "offers made on this site", opensea: "OpenSea offers", "nftx-v2": "the NFTX V2 pool", "nftx-v4": "the NFTX V4 pool",
};

/** Facts returned by the same inventory, cart planner and seller controls as For sale. */
function landingFacts(input: LandingInput) {
  const { record, market, liquidity, curves } = input;
  const now = input.now ?? Date.now();
  const collection = { ...record, operatorFee: market, venues: market.venues };
  const capabilities = collectionCapabilities(collection);
  const depth = liveDepth(input.depth, now);
  const stats = collectionStats(depth, collection, liquidity, now);
  const inventory = stats.inventory!;
  const catalogued = collectionCatalogued(record);
  const openSea = inventory.states.has("opensea");
  const checkout = input.purchases && capabilities.walletPurchases;
  const openSeaUsable = (level: { source: string }) => level.source !== "opensea" || openSeaInventoryCurrent(depth.openSeaListings, now);
  // One representative current token suffices to establish that a source is in the list.
  const states = new Map(inventory.pools.map(pool => [pool.id, {
    requireUsableQuote: true, tokens: (liquidity?.tokens?.[pool.id] ?? []).slice(0, 1).map(tokenId => ({ tokenId })),
  }]));
  const rows = gridEntries({ asks: inventory.asks }, { ...collection, media: catalogued }, inventory.pools, states, new Map(), { curves, now });
  const places = [...new Set(rows.flatMap(row => row.price != null && row.level ? [venueKey(row.level)] : []))];
  const buySources = venueWords(places, "this site's own listings");
  const checkoutPools = inventory.pools.filter(pool => checkoutQueueable(capabilities, { source: "nftx", poolId: pool.id }));
  const sweep = checkout ? planSweep({
    asks: inventory.asks.filter(level => checkoutQueueable(capabilities, level) &&
      !venueCheckoutOnly(capabilities, level) && pricedSweepListing(level, openSeaUsable, now)),
    ...sweepPoolInputs(checkoutPools, curves, liquidity, {
      operator: true, now, tileUnit: (pool: LiquidityPool) => sweepTileUnit(pool, { requireUsableQuote: true }, curves, 0, true, now),
    }),
    count: SWEEP_MAX,
  }) : null;
  const sweepSources = venueWords(sweep?.steps.map(step => step.level ? venueKey(step.level) : `nftx-${step.version}`) ?? [], "the listings made on this site");
  const random = checkout ? checkoutPools.flatMap(pool => {
    if (!canSweepPool(pool, liquidity, true, now) || (floorInventoryCount(pool) ?? 0) === 0) return [];
    const curve = poolRandomCurve(pool, curves, true, now);
    const randomWei = marginal(curve?.totalsWei, 0);
    if (randomWei === null) return [];
    const chosenWei = specificNextWei(curves, pool.id, 0);
    const cheaper = chosenWei !== null && randomWei < BigInt(chosenWei) && fmtEth(randomWei) !== fmtEth(chosenWei);
    return [{ randomWei, chosenWei, cheaper }];
  })[0] ?? null : null;
  const basket = checkout ? checkoutPools.filter(pool => supportsPoolImpact(capabilities, pool.id) && canSweepPool(pool, liquidity, true, now))
    .map(pool => ({ version: pool.version, size: basketSize(pool, curves, now) }))
    .find(pool => pool.size > 1) ?? null : null;
  const sellVenues = input.selling
    ? [...new Set(collectionSellOptions(depth, null, now, market).flatMap(option => SELL_NAMES[option.venue] ?? []))]
    : [];
  return {
    buySources, places, sweepSources, sweepCount: sweep?.steps.length ?? 0, sellVenues, random, basket, catalogued, openSea, stats, inventory,
    firstRead: [...inventory.states].some(([venue, state]) => venue !== "native" && state === "pending"),
    canBuy: Boolean(sweep?.steps.length),
    // A listing the site's own checkout cannot take: its link opens on the venue.
    venueOnly: (level: { source: string; currency?: string | null; poolId?: string | null; variablePrice?: boolean }) => venueCheckoutOnly(capabilities, level),
    externalOpenSea: inventory.asks.some(level => level.source === "opensea" && venueCheckoutOnly(capabilities, level)),
    openSeaPartial: inventory.states.get("opensea") === "partial",
  };
}

type LandingFacts = ReturnType<typeof landingFacts>;

export type LandingReadState = "reading" | "failed" | "current";

/**
 * Where the page's reads stand when it is drawn, for the sentence that says so and for whether the
 * visitor's page asks the site again (app.js): "reading" while any read it depends on has not
 * happened yet, "failed" while none is pending but one failed or has aged out, and "current"
 * otherwise. A read that failed and a good read that aged out are kept apart (`failed`, `stale`),
 * so the page never says a read failed when it succeeded. `until` is the first moment a dated
 * claim on the page stops being current.
 */
function readProgress(input: LandingInput, f: LandingFacts, now: number) {
  const reading = new Set<string>(), failed = new Set<string>(), stale = new Set<string>(), partial = new Set<string>();
  for (const [venue, state] of f.inventory.states) if (state === "pending") reading.add(venue);
  // floorWaiting says, for each venue on, whether its read is pending, failed or aged out. A pool
  // whose inventory was read but whose price was not is named by its price.
  for (const [venue, state] of f.stats.floorWaiting) {
    const read = f.inventory.states.get(venue);
    const key = venue.startsWith("nftx-") && read !== "unavailable" && read !== "pending" ? `price:${venue}` : venue;
    // OpenSea read in part says so in its own sentence (openSeaPartial) and is not current either.
    (state === "pending" ? reading : state === "failed" ? failed : state === "stale" ? stale : partial).add(key);
  }
  const sources = (input.depth.sellSources ?? []).filter(source => input.market.venues.includes(source.venue));
  for (const source of sources) {
    const state = sellReadState(source, now);
    if (state === "pending") reading.add(`offers:${source.venue}`);
    else if (state === "unavailable") (source.status === "ok" || source.status === "stale" ? stale : failed).add(`offers:${source.venue}`);
  }
  for (const key of reading) { failed.delete(key); stale.delete(key); }
  for (const key of failed) stale.delete(key);
  const liquidity = input.liquidity;
  const until = [depthNextExpiry(input.depth, now), input.until ?? null,
    ...((liquidity?.pools ?? []) as { quote?: { validUntil?: number | null } }[]).map(pool => pool.quote?.validUntil ?? null),
    ...(["v2", "v4"] as const).filter(version => liquidity?.pools.some(pool => pool.version === version)).map(version => inventoryValidUntil(liquidity, version)),
    ...sources.filter(source => source.status === "ok").map(source => source.asOf + SELL_SOURCE_MAX_AGE_MS + 1),
  ].filter((at): at is number => typeof at === "number" && Number.isFinite(at) && at > now);
  const state: LandingReadState = reading.size ? "reading" : failed.size || stale.size || partial.size ? "failed" : "current";
  return { state, reading: [...reading], failed: [...failed], stale: [...stale], until: until.length ? Math.min(...until) : null };
}

const FAILED_NAMES: Record<string, string> = {
  opensea: "OpenSea's listings", native: "this site's own listings", "nftx-v2": "the NFTX V2 pool", "nftx-v4": "the NFTX V4 pool",
  "price:nftx-v2": "the NFTX V2 pool's price", "price:nftx-v4": "the NFTX V4 pool's price",
};

/** Each claim has one precondition and its associated copy. */
function landingClaims(input: LandingInput, f: LandingFacts, items: string, sale: string): Record<LandingSection, string> {
  const { market } = input;
  const fee = market.feeBps > 0
    ? `New listings and offers signed here carry this site's ${esc(market.feeBps / 100)}% fee, paid to <code title="${esc(market.feeRecipient)}">${esc(shortAddress(market.feeRecipient))}</code>.`
    : "This site takes no fee from new listings and offers made here.";
  // The phrases in the sentences below are the engine's own constants; only the
  // collection's name and the fee wallet come from outside, and those are escaped.
  // Each section: a heading, what it does for you, and the feature it names (a link where it has a page).
  const section = (id: LandingSection, title: string, body: string, feature: string, href?: string, level = 2, tag = "section") =>
    `<${tag} class="landing-point" data-landing="${id}"><h${level}>${title}</h${level}><p>${body}</p><p class="landing-feature">${href ? `<a href="${href}">${feature}</a>` : feature}</p></${tag}>`;
  const random = f.random;
  const sweepFrom = f.sweepSources.length > 1 ? `across ${words(f.sweepSources)}` : `from ${f.sweepSources[0] ?? ""}`;
  return {
    venues: f.places.length > 1 ? section("venues", `${COUNT_WORDS[f.places.length] ?? fmtCount(f.places.length)} places to buy, one list`,
      `Listings from ${words(f.buySources)} sit together in the For sale list, so you can compare the prices in one place.`,
      "Open For sale", sale) : "",
    sweep: f.sweepCount > 1 ? section("sweep", "Sweep the floor",
      `Pick a number and the cart fills with the cheapest NFTs this site can buy for you, ${sweepFrom}.${f.externalOpenSea ? " OpenSea listings that can only be bought on OpenSea are left out." : ""} Review what the purchases can spend before you confirm them in your wallet.`,
      "The sweep bar, on For sale", sale) : "",
    random: random ? section("random", random.cheaper ? "Let the pool choose, and pay less" : "Let the pool choose",
      `The NFTX V2 pool can hand you an NFT it picks at random.${random.cheaper && random.chosenWei !== null
        ? ` Right now that costs ${esc(fmtEth(random.randomWei))} ETH, against ${esc(fmtEth(random.chosenWei))} ETH to choose one yourself, fees included and gas extra.`
        : " Fees are included in the estimate and gas is extra."} The receipt shows which NFT you got.`,
      "Random NFT, on For sale", sale, 3, "div") : "",
    pools: f.basket ? section("pools", "A basket priced as a basket",
      `The cart uses the NFTX ${esc(f.basket.version.toUpperCase())} pool's quote for the whole basket. The current estimate covers up to ${fmtCount(f.basket.size)} ${f.basket.version === "v2" ? "random " : ""}NFTs.`,
      "Pool estimates in the cart", undefined, 3, "div") : "",
    wallet: section("wallet", "You keep the keys",
      `This site never holds your funds or keys.${f.canBuy
        ? " A purchase through its own checkout is simulated from your address first, and nothing is sent until you confirm it in your wallet. You pay the gas, as on any venue."
        : " Nothing is sent from your wallet until you confirm it there."}`,
      f.canBuy ? "Checkout from your own wallet" : "Connect from the header", undefined, 2, "aside"),
    find: f.catalogued ? section("find", "Find the one you want",
      "Browse the collection and search by token ID. As traits are read, you can filter by trait and see similar listings.",
      "All items", items) : "",
    sell: f.sellVenues.length > 1 ? section("sell", "Compare offers before you sell",
      `Open an NFT you hold and the page sets out what ${words(f.sellVenues)} currently offer for the collection, after fees. Review the options for that NFT before asking your wallet.`,
      "Sell now, on each NFT you hold") : "",
    list: input.listing && market.venues.includes("native") ? section("list", "List here, on your terms",
      `Set your price and how long it lasts, or make an offer on any NFT in the collection. ${fee}`,
      "Listings and offers made on this site") : "",
  };
}

export function landingFeatures(input: LandingInput) {
  const f = landingFacts(input);
  const claims = landingClaims(input, f, "", "");
  return { ...f, progress: readProgress(input, f, input.now ?? Date.now()), sections: (Object.keys(claims) as LandingSection[]).filter(section => claims[section]) };
}

/** The landing page, always an operator's: the shared markup it draws from speaks for the site (operator-copy.ts). */
export function renderLanding(input: LandingInput): string {
  return withOperatorCopy(true, () => drawLanding(input), input.market.openSeaComparisons === true);
}

function drawLanding(input: LandingInput): string {
  const { record } = input;
  const now = input.now ?? Date.now();
  const name = esc(record.name);
  const paths = collectionPaths(record.slug, input.oneCollection);
  const items = esc(paths.items);
  const sale = esc(paths.sale);
  const f = landingFacts({ ...input, now });
  const blocks = landingClaims(input, f, items, sale);
  const figures = [
    ["Floor", f.stats.figures.floor],
    ["For sale", f.stats.figures.sale],
    ["Best offer", f.stats.figures.offer],
  ];
  const showArt = record.status === "verified";
  // The collection's picture, from its one route: OpenSea's record where that venue is on, else the
  // picture the site has stored (a token's own, standing in). Drawn whenever the site serves one,
  // whether or not anything is for sale. On a chain OpenSea does not serve (Sepolia) the route also
  // stands in a token's picture on demand, so it is drawn while there are NFTs for sale to show.
  const saleArt = showArt ? (input.art ?? []).filter(item => saleArtCurrent(item, f.inventory, input.liquidity, input.curves, now)) : [];
  const logo = showArt && (f.openSea || input.logo === true || (!chainHasVenue(record.chainId, "opensea") && saleArt.length > 0))
    ? `<img class="landing-logo" src="/img/${record.chainId}/${esc(record.address)}" alt="" width="96" height="96">`
    : `<span class="landing-logo landing-logo-plain" aria-hidden="true">${esc(record.name.slice(0, 1).toUpperCase())}</span>`;

  const has = (id: LandingSection) => Boolean(blocks[id]);
  // The floor only when every venue on has settled its cheapest price (floorWaiting); before that,
  // the lowest price read so far, said to be no more than that.
  const floor = f.stats.floor;
  const soFar = f.stats.soFar;
  const named = floor ?? soFar;
  const floorKey = named ? venueKey(named) : null;
  const amount = named ? `<strong class="landing-price">${esc(fmtEth(named.takerWei))} ${esc(shownCurrency(named.currency))}</strong>` : "";
  const where = !named ? "" : named.source === "opensea" ? "on OpenSea" : named.source === "native" ? "on this site"
    : named.source === "nftx" ? `from the NFTX ${esc(poolVersion(named).toUpperCase())} pool` : "";
  // Picked by what happened: a read that failed, one not made yet, or a good one that has aged out.
  const waits = [...f.stats.floorWaiting.values()];
  const floorSentence = !named || !where ? ""
    : !floor ? `The lowest price read so far is ${amount}, ${where}, before gas. ${waits.includes("failed")
      ? "A venue on this site could not be read just now, so it may not be the floor."
      : waits.includes("pending") ? "Not every venue on this site has been read yet, so it may not be the floor."
      : waits.includes("stale") ? "Not every venue on this site has been read recently, so it may not be the floor."
      : "OpenSea's listings were read only in part, so it may not be the floor."}`
    : floor.source === "opensea" ? `One is listed on OpenSea for ${amount} at the last read, before gas.`
    : floor.source === "native" ? `One is listed on this site for ${amount} at the last read, before gas.`
    : `One costs about ${amount} ${where} at the last read, before gas.`;
  // A price this site's checkout cannot take is never set beside a promise that it can.
  const elsewhere = named && where && f.venueOnly(named) ? ` It is bought on ${named.source === "opensea" ? "OpenSea" : "its venue"}, not through this site's checkout.` : "";
  const others = words(venueWords(f.places.filter(key => !floorSentence || key !== floorKey), "this site's own listings"));
  const reason = has("venues") && others ? (floorSentence ? `Compare it with ${others} in one list.` : `Compare ${others} in one list.`)
    : has("sweep") && !elsewhere ? "Buy one or sweep several, from your own wallet."
    : floorSentence ? "" : `Browse ${name} here.`;
  const lead = `<p class="landing-lead">${input.intro ? esc(input.intro) : [floorSentence + elsewhere, reason].filter(Boolean).join(" ")}</p>`;
  const progress = readProgress(input, f, now);
  // A listing or pool read that failed is said to have failed, in place of "reading for the first time".
  const failedNames = progress.failed.flatMap(key => FAILED_NAMES[key] ?? []);
  // One that succeeded and has aged out is said not to have been read recently, never to have failed.
  const status = failedNames.length
    ? `The last read of ${words(failedNames)} failed, so what depends on ${failedNames.length > 1 ? "them" : "it"} says Unknown. The site tries again on its own.${f.firstRead ? " Other venues are still being read for the first time." : ""}`
    : f.firstRead ? "This site is reading the collection for the first time. Prices appear as each venue is read."
    : progress.stale.length ? "Not every venue on this site has been read recently, so what depends on it says Unknown. The site reads it again on its own." : "";
  const partial = f.openSeaPartial ? "The For sale list shows the listings OpenSea has returned so far." : "";
  // A failed offer read makes Best offer Unknown. One fixed sentence says why, naming no venue: a
  // venue whose offers could not be read is not mentioned as a place to sell.
  const offersFailed = progress.failed.some(key => key.startsWith("offers:"))
    ? "Offers could not be read from every venue just now, so Best offer says Unknown." : "";
  const notices = status || partial || offersFailed ? `<p class="landing-lead" role="status">${[status, offersFailed, partial].filter(Boolean).join(" ")}</p>` : "";
  const artItems = saleArt;
  const art = artItems.length
    ? `<ul class="landing-art" aria-label="Some of the NFTs for sale">${artItems.slice(0, 6).map(item => {
      const src = `/img/${record.chainId}/${record.address}/${item.tokenId}`;
      return `<li><a href="${esc(paths.tokens)}/${esc(item.tokenId)}" aria-label="${name} #${esc(item.tokenId)}"><img src="${esc(src)}"${rowImageSources(record, src)} alt="" loading="lazy" decoding="async" width="200" height="200"></a></li>`;
    }).join("")}</ul>`
    : "";
  const hero = `<section class="landing-hero" aria-labelledby="landing-title">
<div class="landing-id">${logo}<div><h1 id="landing-title">${name}</h1>${lead}${notices}</div></div>
<div class="landing-actions"><a class="btn primary lg landing-enter" href="${items}">Browse ${f.catalogued ? "all items" : "the items"}</a>${f.catalogued ? `<a class="btn lg landing-sale" href="${sale}">For sale</a>` : ""}</div>
<dl class="landing-figures">${figures.map(([label, value]) => `<div class="landing-figure"><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>
${art}
</section>`;

  // Buying leads and gets the room; the wallet note sits beside it. Finding,
  // selling and listing follow, smaller.
  const subpoints = [blocks.random, blocks.pools].filter(Boolean).join("");
  const poolDetails = subpoints ? `<div class="landing-subpoints">${subpoints}</div>` : "";
  const sweepBlock = blocks.sweep ? blocks.sweep.replace(/<\/section>$/, `${poolDetails}</section>`) : poolDetails;
  const buying = [blocks.venues, sweepBlock].filter(Boolean).join("\n");
  const more = [blocks.find, blocks.sell, blocks.list].filter(Boolean).join("\n");
  const body = `
${hero}
<div class="landing-points">
<div class="landing-buy${buying ? "" : " landing-buy-empty"}">${buying}${blocks.wallet}</div>
${more ? `<div class="landing-more">${more}</div>` : ""}
</div>
<section class="landing-close"><h2>Have a look</h2><a class="btn primary lg" href="${items}">Browse ${f.catalogued ? "all items" : "the items"}</a></section>
`;
  // The token names this markup, so the visitor's page fetches the page again only when it changed.
  return `<div class="landing" data-live-landing data-landing-token="${landingToken(body)}" data-landing-state="${progress.state}"${progress.until ? ` data-landing-until="${progress.until}"` : ""}>${body}</div>`;
}

/** A short fingerprint of the landing markup (FNV-1a, two seeds): equal markup, equal token. */
export function landingToken(markup: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ markup.length;
  for (let i = 0; i < markup.length; i++) {
    const c = markup.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

/** The landing page's ETag: its markup's token and when its first dated claim expires (app.js builds the same). */
export const landingTag = (token: string, until: number | null) => `"${token}.${until ?? 0}"`;

/** What the visitor's page asks for while it waits: the token of the page as drawn now, and its read state. */
export function landingStateOf(html: string): { token: string | null; state: LandingReadState; until: number | null } {
  const head = /<div class="landing" data-live-landing([^>]*)>/.exec(html)?.[1] ?? "";
  const attr = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(head)?.[1] ?? null;
  const until = Number(attr("data-landing-until"));
  return { token: attr("data-landing-token"), state: (attr("data-landing-state") as LandingReadState | null) ?? "current", until: Number.isFinite(until) && until > 0 ? until : null };
}
