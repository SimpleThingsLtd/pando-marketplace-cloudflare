import { shownCurrency } from "../../public/chains.js";
import type { OperatorMarket } from "../env.ts";
import { formatEther } from "viem";
import { catalogueTile, collectionPaths, catalogueMarket, pandoCopy, attribution, esc, fmtCount, fmtEth, openSeaUrl, operatorPage, shortAddress } from "../../public/render.js";
import { emptyFilter, filterToParams, toggleTrait, VENUE_NAMES, VENUES, type ItemFilter } from "../../public/filter.js";
import type { CataloguePage, Browse } from "../catalogue-store.ts";
import type { CollectionRecord } from "../collections.ts";

type Paged = CollectionRecord & { oneCollection?: boolean };
const path = (r: Paged) => collectionPaths(r.slug, r.oneCollection);
const image = (r: CollectionRecord, id: string) => `/img/${r.chainId}/${encodeURIComponent(r.address)}/${id}`;
type Item = CataloguePage["data"][number];
export { cartLevel } from "../../public/render.js";

export function renderCatalogue(r: Paged & { venues?: OperatorMarket["venues"] }, p: CataloguePage | null, q: Browse, poolVenues: string[] = []) {
  const url = path(r).items;
  const filter: ItemFilter = { ...emptyFilter(), ...q.filter };
  const next = filterToParams(filter);
  if (q.sort) next.set("sort", q.sort);
  if (q.limit !== 50) next.set("limit", String(q.limit));
  if (q.idPrefix) next.set("idPrefix", q.idPrefix);
  if (q.owner) next.set("owner", q.owner);
  if (q.offersOnly) next.set("offers", "1");
  if (q.traitType && q.traitValue) {
    next.set("traitType", q.traitType);
    next.set("traitValue", q.traitValue);
  }
  const first = next.toString();
  if (p?.nextCursor) next.set("cursor", p.nextCursor);
  // An operator's site speaks to the people shopping on it: what the reading
  // means for the list they see, never the index's own terms or block numbers.
  const operator = operatorPage();
  const status = operator
    ? !p ? "Items could not be read just now. Try again shortly." : p.index.issue
      ? "Reading new items is delayed. These are the items read most recently."
      : !p.index.baselineComplete
        ? "Still reading earlier items, so more may appear."
        : p.index.mode === "erc721-events"
          ? "An item minted without a transfer record may only be found by its token ID."
          : ""
    : !p ? "Holdings are temporarily unavailable." : p.index.issue
      ? "Indexing delayed. Showing the last successful reads."
      : !p.index.baselineComplete
        ? "Indexing earlier tokens."
        : p.index.mode === "erc721-events"
          ? "Transfer history indexed. Constructor allocations without events may require an individual lookup."
          : "Baseline indexed.";
  const finalized = !operator && p?.index.indexedThrough != null ? ` Finalized through block ${fmtCount(p.index.indexedThrough)}.` : "";
  const groups = new Map<string, { value: string; n: number }[]>();
  for (const f of p?.facets ?? []) groups.set(f.type, [...(groups.get(f.type) ?? []), { value: f.value, n: f.n }]);
  const keep = (extra: Record<string, string>) => {
    const u = new URLSearchParams(first);
    u.delete("traitType");
    u.delete("traitValue");
    for (const [k, v] of Object.entries(extra)) u.set(k, v);
    const s = u.toString();
    return esc(s ? `${url}?${s}` : url);
  };
  const toggleOwnedTrait = (type: string, value: string) => {
    const u = new URLSearchParams(first);
    u.delete("trait");
    for (const trait of filterToParams(toggleTrait(filter, type, value)).getAll("trait")) u.append("trait", trait);
    if (q.traitType === type) {
      u.delete("traitType");
      u.delete("traitValue");
    }
    return esc(`${url}?${u}`);
  };
  const traits = [...groups].map(([type, values]) => {
    const chosen = Object.hasOwn(filter.traits, type) ? filter.traits[type]! : [];
    const active = q.traitType === type || chosen.length > 0;
    return `<details class="trait-group"${active ? " open" : ""}><summary class="trait-head"><span>${esc(type)}</span><span class="trait-meta">${active ? `<b>${fmtCount(chosen.length || 1)} chosen</b> · ` : ""}${fmtCount(values.length)}</span></summary><div class="trait-values">${values
      .map((v) => {
        const exact = q.traitType === type && q.traitValue === v.value;
        const on = exact || chosen.includes(v.value);
        const href = q.owner && !exact ? toggleOwnedTrait(type, v.value) : on ? keep({}) : keep({ traitType: type, traitValue: v.value });
        return `<a class="trait-value"${on ? ' aria-current="true"' : ""} href="${href}"><span class="trait-name">${esc(v.value)}</span><span class="trait-count">${fmtCount(v.n)}</span></a>`;
      })
      .join("")}</div></details>`;
  }).join("");
  const active = [
    q.traitType ? `<a class="chip" aria-pressed="true" href="${keep({})}">${esc(q.traitType)} · ${esc(q.traitValue ?? "")} ✕</a>` : "",
    q.owner ? `<span class="chip" aria-pressed="true">Owner ${esc(q.owner.slice(0, 6))}…${esc(q.owner.slice(-4))}</span>` : "",
    q.offersOnly ? '<span class="chip" aria-pressed="true">With token offers</span>' : "",
    ...Object.entries(filter.traits).flatMap(([type, values]) => values.map((value) =>
      `<a class="chip" aria-pressed="true" href="${toggleOwnedTrait(type, value)}">${esc(type)} · ${esc(value)} ✕</a>`)),
  ].join("");
  const filtered = q.traitType || q.offersOnly || q.filter?.q.trim() || q.filter?.venues.length || Object.keys(q.filter?.traits ?? {}).length;
  const incomplete = p && (!p.index.baselineComplete || p.index.issue);
  const upTo = p?.index.indexedThrough ? ` up to finalized block ${fmtCount(p.index.indexedThrough)}` : "";
  const coverage = p?.index.issue ? "The latest catalogue read failed. There may be more holdings."
    : incomplete ? "The catalogue is still indexing. There may be more holdings."
    // The catalogue reads finalized blocks only, some 15 minutes behind the chain.
    : q.owner ? `Holdings are read${upTo || " from finalized blocks"}, so an NFT bought or sold in the last 15 minutes or so may not show yet.` : "";
  const empty = !p ? "Couldn't read holdings for this collection. Try again shortly."
    : !q.owner ? "No indexed items match these filters."
    : incomplete ? "No matches found so far."
    : filtered || q.cursor ? "No indexed holdings match these filters."
    : p.index.mode === "erc721-events" ? "No holdings found in the indexed transfer history."
    : `None found${upTo}. An NFT bought in the last 15 minutes or so may not show yet.`;
  const venues = VENUES.filter(venue => (!r.venues || r.venues.some(enabled => enabled === venue))
    && (filter.venues.includes(venue) || poolVenues.includes(venue)
    || venue === "opensea" || (venue === "punks" && r.standard === "punks") || (venue === "native" && r.standard === "erc721")));
  const ownedControls = q.owner ? `<form method="get" action="${url}" class="filter-row">
    ${[...new URLSearchParams(first)].filter(([key]) => key !== "q" && key !== "venue").map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("")}
    <input class="filter-search" type="search" name="q" maxlength="100" placeholder="Search items" aria-label="Search items" value="${esc(q.filter?.q ?? "")}">
    <select name="venue" aria-label="Venue"><option value="">All venues</option>${venues.map((venue) => `<option value="${esc(venue)}"${q.filter?.venues.includes(venue) ? " selected" : ""}>${esc(VENUE_NAMES[venue as keyof typeof VENUE_NAMES])}</option>`).join("")}</select>
    <button class="btn">Apply</button></form>` : "";
  return `<section class="part market-inventory catalogue-inventory" aria-labelledby="catalogue-title">
    <h2 class="vh" id="catalogue-title">All items</h2>
    <p class="catalogue-status">${esc(status)}${finalized} <a href="" id="catalogue-refresh" hidden>Refresh items</a></p>
    <aside class="filters" data-desk-filter-panel aria-label="Filters"><h3 class="filters-title">Filters</h3>
    ${ownedControls}
    <form method="get" action="${url}" class="filter-row"><input class="filter-search" name="id" type="search" inputmode="numeric" maxlength="78" pattern="[0-9]+" required placeholder="Find a token ID" aria-label="Find a token ID"><button class="btn">Find</button></form>
    <form method="get" action="${url}" class="filter-row catalogue-owner">${[...new URLSearchParams(first)].filter(([key]) => key !== "owner" && key !== "offers").map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("")}<input class="filter-search" name="owner" placeholder="Owner 0x…" aria-label="Owner address" value="${esc(q.owner ?? "")}"><label class="trait-value"><input type="checkbox" name="offers" value="1"${q.offersOnly ? " checked" : ""}> With token offers</label><button class="btn">Apply</button></form>
    <div class="filter-traits catalogue-traits">${traits || '<p class="filter-none">No traits have been read for these NFTs yet.</p>'}</div></aside>
    <div class="filter-active">${active ? `<div class="filter-summary">${active}${q.owner || q.offersOnly || q.traitType ? `<a class="filter-clear" href="${url}">Clear filters</a>` : ""}</div>` : ""}
    ${q.owner && coverage ? `<p class="filter-note">${esc(coverage)}</p>` : ""}
    ${p?.nextCursor ? `<div class="bar catalogue-loading" id="catalogue-loading" hidden>
      <label><input type="checkbox" data-load-on-scroll checked> Load on scroll</label>
      <button class="btn" type="button" data-load-all>${q.cursor ? "Load remaining items" : "Load all items"}</button>
      <span class="note" role="status" data-load-status></span></div>` : ""}</div>
    <div class="grid" id="catalogue-grid">${p?.data.map((t) => catalogueTile(r, t, q.owner || t.owner)).join("") || `<p class="empty">${esc(empty)}</p>`}
    <div class="bar catalogue-pages" id="catalogue-pages">${p?.nextCursor ? `<a class="btn" rel="next" href="${url}?${esc(next.toString())}">Next ${q.limit}</a>` : ""}${q.cursor ? `<a href="${url}?${esc(first)}">First page</a>` : ""}</div></div></section>`;
}

export function renderToken(r: Paged, t: Item, trading = false, notice = "", native = true) {
  const paths = path(r);
  const base = `/v1/collections/${r.chainId}/${esc(r.address)}`;
  // The holder's choices, one card: sell into the best offer (sell.js) or list on Pando (listing.js).
  // Each draws nothing for anyone but the holder, and the card hides when both are empty.
  const trade = trading && t.owner ? `<section class="token-trade" aria-label="${native ? "Sell or list" : "Sell"} #${t.tokenId}"><div id="sell-now" class="list-nft trade-choice" data-sell-base="${base}" data-sell-token="${t.tokenId}" data-sell-owner="${esc(t.owner)}"></div>${native ? `<div class="list-nft trade-choice" data-list-base="${base}" data-list-token="${t.tokenId}" data-list-owner="${esc(t.owner)}"></div>` : ""}</section>` : "";
  const owner = t.owner ? `Owner <a class="addr" href="/w/${esc(t.owner)}" title="${esc(t.owner)}">${esc(shortAddress(t.owner))}</a>` : "Multiple-holder token";
  const market = t.ask || t.pools.length ? `<a href="${esc(paths.sale)}?q=${t.tokenId}">${catalogueMarket(t)}</a>` : catalogueMarket(t);
  const weth = t.wethAsk && openSeaUrl({ source: "opensea", tokenId: t.tokenId }, r);
  const picture = image(r, t.tokenId);
  return `<nav class="catalogue-nav"><a href="${esc(paths.items)}">← ${esc(r.name)}</a></nav><section class="token-detail">
    <div><div class="art"><img src="${picture}" width="512" height="512" alt="${esc(r.name)} #${t.tokenId}"></div><a href="${picture}?size=full">Open full size</a></div><div class="token-side"><h1>${esc(t.name || r.name + " #" + t.tokenId)}</h1>
    <p class="token-meta"><span>${owner}</span><span>${market}${weth ? `<a class="os-attribution" href="${esc(weth)}" target="_blank" rel="noopener noreferrer">${fmtEth(t.wethAsk!.priceWei)} WETH on OpenSea ↗</a>` : ""}${t.variableAsk ? "<small>Changing price on OpenSea</small>" : ""}${t.variableAsk || (!weth && t.ask) ? attribution({ source: t.variableAsk ? "opensea" : t.ask!.venue, tokenId: t.tokenId }, r) : ""}</span></p>
    ${notice ? `<p class="note compromised-notice" role="note">${esc(pandoCopy(notice))}</p>` : ""}${trade}
    ${t.traits?.length ? `<ul class="sheet-traits token-traits">${t.traits.map((x) => `<li><a class="sheet-trait" href="${esc(paths.items)}?traitType=${encodeURIComponent(x.type)}&amp;traitValue=${encodeURIComponent(x.value)}" title="Every ${esc(x.type)}: ${esc(x.value)}"><span>${esc(x.type)}</span><b>${esc(x.value)}</b></a></li>`).join("")}</ul>` : t.traits === null ? "<p class=note>Traits pending.</p>" : ""}
    <section class="part token-offers"><div class="token-offers-head"><h2>Offers on #${t.tokenId}</h2>${trading && native ? `<button class="btn" type="button" data-make-token-offer="${esc(t.tokenId)}" data-offer-name="${esc(r.name)}">Make an offer</button>` : ""}</div>${r.openseaSlug && r.standard === "erc721" ? `<div class="token-os-offers" data-opensea-offers="${base}/tokens/${t.tokenId}/opensea-offers"></div>` : ""}${t.venueBid ? `<p>${fmtEth(t.venueBid.priceWei)} ${esc(shownCurrency(t.venueBid.currency))} net · ${esc(t.venueBid.venue)}${attribution({ source: t.venueBid.venue, tokenId: t.tokenId }, r)}</p>` : ""}</section></div></section>`;
}
