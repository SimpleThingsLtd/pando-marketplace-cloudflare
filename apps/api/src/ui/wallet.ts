import { chainOf, shownCurrency, siteChain } from "../../public/chains.js";
import { collectionPaths, esc, fmtCount, fmtEth, listHead, openSeaUrl, shortAddress, tokenCard, tokenImage, viewToggle } from "../../public/render.js";
import { openSeaComparisonsShown } from "../../public/site-voice.js";
import { closedOrderNotice, operatorVenueCopy } from "../../public/listing-review.js";
import type { OperatorMarket } from "../env.ts";
import { withOperatorCopy } from "./operator-copy.ts";
import { singleCollectionSlug } from "./layout.ts";
import { DEFAULT_PER_COLLECTION, type WalletCollection, type WalletResource } from "../wallet.ts";

/**
 * The wallet page, /w/:address: what an address holds on the hub's
 * collections, one row per NFT in the same markup as the collection lists
 * (public/render.js), plus a Floor cell. Each row links to the NFT's own
 * page, where Sell now and List live. This page asks no wallet for anything.
 */

type Holding = WalletCollection["holdings"][number];

const VENUES: Record<string, string> = { opensea: "OpenSea", "nftx-v2": "NFTX V2", "nftx-v4": "NFTX V4" };
/** "OpenSea", "OpenSea and NFTX V4": the venues whose offers could not be read. */
const venues = (ids: string[]) => ids.map((id) => VENUES[id] ?? id).join(" and ");

const amount = (wei: string | null | undefined, currency = "ETH") =>
  wei == null ? '<span class="none">None</span>' : `${fmtEth(wei)}<span class="unit"> ${esc(shownCurrency(currency))}</span>`;

/**
 * The row's level: the wallet's own Hub listing if it has one, else its OpenSea listing. With both, the OpenSea one
 * is shown under the price. With neither, the row says none is known here: the book reads only the cheapest OpenSea
 * listing per NFT, so absence is not proof the NFT is unlisted.
 */
function row(c: WalletCollection, h: Holding, one = false) {
  const listing = h.hubListing ?? h.openseaListing;
  const source = h.hubListing ? "native" : h.openseaListing ? "opensea" : "none";
  const level = {
    id: listing?.id ?? `held:${h.tokenId}`,
    source,
    tokenId: h.tokenId,
    priceWei: listing?.priceWei ?? null,
    feeWei: listing?.feeWei ?? null,
    takerWei: listing ? (source === "opensea" ? listing.priceWei : listing.takerWei) : null,
    currency: listing?.currency ?? "ETH",
  };
  const where = { chainId: c.chainId, address: c.address, media: h.image !== null };
  return tokenCard(level, where, {
    href: `${collectionPaths(c.slug, one).tokens}/${h.tokenId}`,
    unlisted: !listing,
    also: h.hubListing && h.openseaListing ? { venue: "OpenSea", takerWei: h.openseaListing.priceWei, currency: h.openseaListing.currency } : null,
    last: h.lastSale ? { priceWei: h.lastSale.priceWei, currency: h.lastSale.currency ?? "ETH", timestamp: h.lastSale.timestamp } : null,
  });
}

function offers(c: WalletCollection, operator: boolean) {
  if (!c.hubOffers.length) return "";
  const items = c.hubOffers.map((o) => {
    const scope = o.scope?.kind === "tokens" ? `${esc(o.scope.traitType)}: ${esc(o.scope.traitValue)} (${fmtCount(o.scope.count)} NFTs)` : o.scope?.kind === "token" ? `NFT #${esc(o.scope.tokenId)}` : "Any NFT in the collection";
    const ends = o.expiresAt ? ` · ends ${esc(new Date(o.expiresAt * 1000).toISOString().slice(0, 10))}` : "";
    return `<li>${amount(o.priceWei, o.currency)} · ${scope}${ends}</li>`;
  }).join("");
  return `<div class="wallet-offers"><h3>${operator ? "Your offers made here" : "Your Pando offers"}</h3><ul>${items}</ul><p class="note">Cancel an offer from the collection's Make an offer dialog.</p></div>`;
}

function cancelOnly(wallet: WalletResource, c: WalletCollection) {
  if (!c.makerOrders?.length) return "";
  const rows = c.makerOrders.map(order => {
    const label = order.side === "ask" ? `Listing for #${order.tokenId}`
      : order.scope?.kind === "token" ? `Offer for #${order.scope.tokenId}`
        : order.scope?.kind === "tokens" ? `Offer for ${order.scope.traitType}: ${order.scope.traitValue}` : "Collection offer";
    return `<li>${esc(label)} · ${amount(order.priceWei, order.currency)} <button class="btn" type="button" disabled>Cancel</button></li>`;
  }).join("");
  return `<div class="wallet-offers" data-cancel-base="/v1/collections/${esc(c.chainId)}/${esc(c.address)}" data-cancel-side="all" data-cancel-owner="${esc(wallet.address)}"><h3>Your listings and offers</h3><ul class="os-offers your-orders">${rows}</ul><p class="note">Connect the wallet shown above to cancel an order.</p></div>`;
}

function mirror(wallet: WalletResource, c: WalletCollection, token: string | null, net?: string | null, offer?: WalletCollection["openseaOffers"][number]) {
  // A prompt that draws a holder away from OpenSea, shown on an operator's site only by its choice (openSeaComparisons).
  if (!c.mirrorEligible || !openSeaComparisonsShown()) return "";
  // The offer's net is shown only with the pre-fill on (decision 2): with it off, nothing from OpenSea's API sits beside the price the maker types.
  // Each OpenSea order shown links to it on OpenSea (OpenSea's attribution guidance).
  const item = token === null ? null : openSeaUrl({ source: "opensea", tokenId: token }, { chainId: c.chainId, address: c.address });
  const label = token === null && offer ? `OpenSea collection offer${net ? ` · ${amount(net, "WETH")} net` : ""} · ${esc(offer.id.slice(8, 18))}…`
    : item ? `<a class="os-attribution" href="${esc(item)}" target="_blank" rel="noopener noreferrer">#${esc(token)} on OpenSea</a>` : `#${esc(token)} on OpenSea`;
  return `<details data-mirror data-owner="${esc(wallet.address)}" data-base="/v1/collections/${esc(c.chainId)}/${esc(c.address)}" data-name="${esc(c.name)}"${token === null ? "" : ` data-token="${esc(token)}"`}${net ? ` data-net="${esc(net)}"` : ""}><summary>${label} · List here too</summary><p class="note">Connect the wallet shown above. An existing ${token === null ? "WETH allowance that covers the offer" : "OpenSea conduit approval"} lets you sign without gas. Approval costs gas if needed.${token === null ? " Both offers can fill if you fund both." : ""}</p><p data-mirror-status role="status"></p><section class="list-nft"></section></details>`;
}

function section(wallet: WalletResource, c: WalletCollection, prefill: boolean, operator: boolean, one = false) {
  const link = `<a href="${esc(collectionPaths(c.slug, one).items)}">${esc(c.name)}</a>`;
  if (c.status === "unavailable")
    return `<section class="part wallet-collection" data-wallet-collection="${esc(c.address)}"><header class="wallet-coll-head"><span class="wallet-thumb" aria-hidden="true"></span><div class="wallet-coll-name"><h2>${link}</h2></div></header><p class="note" role="status">${esc(c.error ?? "Unavailable.")}</p></section>`;
  const first = c.holdings.find((h) => h.image !== null);
  const thumb = first
    ? `<img class="wallet-thumb" src="${esc(tokenImage({ chainId: c.chainId, address: c.address, media: true }, first.tokenId))}" alt="" loading="lazy" decoding="async" width="40" height="40">`
    : '<span class="wallet-thumb" aria-hidden="true"></span>';
  // The floor and best offer are the collection's, the same for every NFT in it, so they are shown once here, not on each row.
  // An offer feed that could not be read is not an empty market: the best offer is unknown, or may be beaten.
  const unread = c.offersUnread.length ? `Offers on ${venues(c.offersUnread)} could not be read just now` : "";
  const offer = c.bestOffer ? amount(c.bestOffer.takerWei, c.bestOffer.currency) : unread ? '<span class="none">Unknown</span>' : amount(null);
  const figures = `<dl class="wallet-figs"><div><dt>Floor</dt><dd>${amount(c.floor?.takerWei, c.floor?.currency)}</dd></div><div><dt title="Indicative: the collection's best offer after fees, leaving out your own offers. One offer may buy only one NFT.">Best offer, net</dt><dd>${offer}</dd></div></dl>`;
  const notes = [
    unread ? `${unread}${c.bestOffer ? ", so there may be a better one." : "."}` : "",
    !c.index?.complete ? "This collection's catalogue is still reading earlier tokens, so the wallet may hold more here." : c.index.issue ? "Indexing is delayed; these are the last successful reads." : "",
    c.holdingsAtBlock === null ? "" : `Holdings as of block ${fmtCount(c.holdingsAtBlock)}.`,
  ].filter(Boolean).map((n) => esc(n)).join(" ");
  const head = `<header class="wallet-coll-head">${thumb}<div class="wallet-coll-name"><h2>${link}</h2><span>${fmtCount(c.held ?? 0)} held</span></div>${figures}</header>${notes ? `<p class="wallet-coll-note">${notes}</p>` : ""}`;
  const more = c.nextCursor
    ? `<div class="bar wallet-pages"><a class="btn" rel="next" href="/w/${esc(wallet.address)}?collection=${esc(c.address)}&amp;cursor=${esc(c.nextCursor)}${wallet.limits.perCollection === DEFAULT_PER_COLLECTION ? "" : `&amp;limit=${wallet.limits.perCollection}`}">More from ${esc(c.name)}</a></div>`
    : "";
  const list = c.holdings.length
    ? `<div class="list-wrap wallet-list">${listHead()}<div class="grid">${c.holdings.map((h) => row(c, h, one) + (h.openseaListing ? mirror(wallet, c, h.tokenId, prefill ? h.openseaListing.mirrorSellerWei : null) : "")).join("")}</div></div>${more}`
    : "";
  return `<section class="part wallet-collection" data-wallet-collection="${esc(c.address)}">${head}${list}${cancelOnly(wallet, c) || offers(c, operator)}${c.openseaOffers.map(o => mirror(wallet, c, null, prefill ? o.sellerWei : null, o)).join("")}</section>`;
}

function bulkListings(wallet: WalletResource, prefill: boolean) {
  const rows = wallet.collections.filter(c => c.mirrorEligible).flatMap(c => c.holdings.map(h => {
    const net = prefill ? h.openseaListing?.mirrorSellerWei : null;
    return `<div data-bulk-row data-name="${esc(c.name)}" data-collection="${esc(c.address)}" data-token="${esc(h.tokenId)}"${h.openseaListing ? " data-mirrorable" : ""}${net ? ` data-net="${esc(net)}"` : ""}>
<label><input type="checkbox"> ${esc(c.name)} #${esc(h.tokenId)}</label>
<label>Price in ${shownCurrency("ETH")} <input type="text" inputmode="decimal" autocomplete="off"></label></div>`;
  }));
  if (!rows.length) return "";
  return `<section class="part list-nft" data-bulk-listings data-owner="${esc(wallet.address)}">
<button class="btn" type="button" data-bulk-action="select">List selected</button>
${openSeaComparisonsShown() && rows.some(row => row.includes(" data-mirrorable")) ? '<button class="btn" type="button" data-bulk-action="mirror">Mirror all</button>' : ""}
<form hidden><p class="note">Listings last seven days. Choose up to 100 NFTs from this page and enter a price for each.</p>
<fieldset>${rows.join("")}</fieldset><button class="btn" type="submit">Review listings</button></form>
<div data-bulk-review></div><p role="status" data-bulk-status></p></section>`;
}

export function renderWallet(wallet: WalletResource, prefill = false, bulkEnabled = false, market?: OperatorMarket): string {
  // The shared rows name the site's own orders for the site being drawn (operator-copy.ts).
  return withOperatorCopy(Boolean(market), () => drawWallet(wallet, prefill, bulkEnabled, market), !market || market.openSeaComparisons === true);
}

function drawWallet(wallet: WalletResource, prefill: boolean, bulkEnabled: boolean, market?: OperatorMarket): string {
  const t = wallet.totals;
  // A site with one collection says "the collection", never "1 collection".
  const single = market?.pins?.length === 1 && wallet.collections.length === 1 ? wallet.collections[0]! : null;
  // A total is shown only where some collection the wallet holds has that figure; otherwise it is None, not 0.
  const held = wallet.collections.filter((c) => (c.held ?? 0) > 0);
  const atFloor = held.some((c) => c.floor) ? t.atFloorWei : null;
  const atOffer = held.some((c) => c.bestOffer) ? t.atBestOfferWei : null;
  // With a book unread, no total can be stood behind: each figure says Unknown and why.
  const unknown = t.unavailable > 0
    ? `<span class="none">Unknown</span><span class="stat-note">${single ? "The collection could not be read" : `${fmtCount(t.unavailable)} of ${fmtCount(wallet.collections.length)} collection${wallet.collections.length === 1 ? "" : "s"} could not be read`}</span>`
    : null;
  // The same for the best-offer total when a collection the wallet holds NFTs in had an offer feed unread.
  const offersUnread = held.filter((c) => c.offersUnread.length > 0).length;
  const offerUnknown = offersUnread > 0
    ? `<span class="none">Unknown</span><span class="stat-note">${single ? "Offers could not be read" : `Offers could not be read for ${fmtCount(offersUnread)} collection${offersUnread === 1 ? "" : "s"}`}</span>`
    : null;
  const soFar = t.indexing > 0 ? '<span class="stat-note">So far: still indexing</span>' : "";
  const shown = wallet.collections.filter((c) => c.status === "unavailable" || (c.held ?? 0) > 0 || c.hubOffers.length > 0 || c.makerOrders?.length || (c.mirrorEligible && c.openseaOffers.length > 0));
  const hasClosedOrders = shown.some(c => c.makerOrders?.length);
  const { openSea } = operatorVenueCopy(market?.venues);
  const gaps = single ? [
    t.unavailable ? `${single.name} could not be read just now, so what this address holds is unknown.` : "",
    t.indexing ? `${single.name} is still indexing, so there may be more.` : "",
  ].filter(Boolean).join(" ") : [
    t.unavailable ? `${fmtCount(t.unavailable)} collection${t.unavailable === 1 ? "" : "s"} could not be read just now, so what this address holds there is unknown.` : "",
    t.indexing ? `${fmtCount(t.indexing)} collection${t.indexing === 1 ? " is" : "s are"} still indexing, so there may be more.` : "",
  ].filter(Boolean).join(" ");
  const empty = shown.length
    ? ""
    : `<p class="empty">${t.complete ? single ? `This address holds no ${esc(single.name)}.` : `This address holds nothing in the ${fmtCount(wallet.collections.length)} collections ${market ? "on this marketplace" : "Pando catalogues"}.` : "Nothing found so far."}</p>`;
  // NFTs shown on this page with a listing known here (a Pando listing, or the cheapest OpenSea listing read).
  const listed = held.reduce((n, c) => n + c.holdings.filter((h) => h.hubListing || h.openseaListing).length, 0);
  const drawn = held.reduce((n, c) => n + c.holdings.length, 0);
  return `<section class="col-head wallet-head"><div><h1>Portfolio</h1><div class="where"><button class="addr" type="button" data-copy="${esc(wallet.address)}" title="Copy the address">${esc(shortAddress(wallet.address))}</button><span>${esc(siteChain() === 1 ? "Ethereum" : chainOf(siteChain())?.shortName ?? "")}</span>${single ? "" : `<span>${fmtCount(wallet.collections.length)} collection${wallet.collections.length === 1 ? "" : "s"} read</span>`}</div></div></section>
<dl class="stats wallet-stats"><div><dt>NFTs</dt><dd>${unknown ?? `${fmtCount(t.held) || "0"}${soFar}`}</dd></div><div><dt title="Each NFT at its collection's floor">At floor</dt><dd>${unknown ?? amount(atFloor)}</dd></div><div><dt title="Each NFT at its collection's best offer after fees, leaving out your own offers. One offer may buy only one NFT.">At best offer, net</dt><dd>${unknown ?? offerUnknown ?? `${amount(atOffer)}<span class="stat-note">Indicative</span>`}</dd></div>${unknown || !drawn ? "" : `<div><dt title="${market ? "Of the NFTs shown on this page, those with a listing made here or an OpenSea listing known here" : "Of the NFTs shown on this page, those with a Pando listing or an OpenSea listing known here"}">Listed</dt><dd>${fmtCount(listed)}<span class="unit"> of ${fmtCount(drawn)} shown</span></dd></div>`}</dl>
<details class="wallet-about"><summary>About these figures${gaps ? single ? " · incomplete" : " · some collections are incomplete" : ""}</summary><p class="note">${market
  ? `Holdings, listings and sales come from the collection books.${openSea ? " Only the cheapest known OpenSea listing for each NFT is shown." : ""} The total at best offer is indicative. One offer may buy only one NFT.`
  : `Read from Pando's books for ${fmtCount(wallet.collections.length)} collection${wallet.collections.length === 1 ? "" : "s"}: holdings, listings this address made on Pando or OpenSea, and sales read from the chain. Only the cheapest OpenSea listing for each NFT is read, so "None known here" does not mean an NFT is unlisted. A total at best offer is indicative: one offer may buy only one NFT. Viewing this page requires no sign-in. Open an NFT to sell or list it.`}${gaps ? ` ${esc(gaps)}` : ""}</p></details>
<div class="view-bar"><div class="view-controls">${viewToggle()}</div></div>
${bulkEnabled ? bulkListings(wallet, prefill) : ""}
${hasClosedOrders ? `<p class="note">${closedOrderNotice}</p>` : ""}
${shown.map((c) => section(wallet, c, prefill, Boolean(market), c.slug === singleCollectionSlug(market))).join("")}${empty}`;
}
