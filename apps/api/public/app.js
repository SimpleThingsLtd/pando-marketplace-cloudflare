import { pageBoot } from "./page-context.js";
// Adds live updates, filters, timings and the listing sheet to the
// server-rendered page.
import { usesOrderBooks } from "./chains.js";
import { chooseVenue, emptyFilter, facetCounts, filterFromParams, filterToParams, isFiltered, itemMatches, itemQueryMatcher, likeness, loadedFilterCounts, needsTraits, operatorTokenQuery, toggleTrait, traitWeights, venueOf } from "./filter.js";
import { chosenProvider } from "./wallet-provider.js";

// The templates are shared with the Worker. They are loaded with the same
// version tag this script was, so a deploy can never pair an old copy of one
// with a new copy of the other.
const { catalogueTile, collectionPaths, shownCurrency, allocateSellOptions, unspentSellOption, sellCapacity, sellQuoteFor, unavailableCheckout, collectionSellOptions, sellerAsk, sellerActions, sellerTile, sellerControls, sellBasket, pandoCopy, homePrices, activeFilters, checkoutActions, checkoutDetails, depthRows, openseaOffersMarkup, esc, exactEth, fmtAmount, fmtCount, fmtEth, gridEntries, listingSplitMarkup, liveDepth, livePoint, depthNextExpiry, offerFor, openSeaUrl, poolName, poolPrice, poolPriced, poolSweepable, poolToken, renderEntries, selectItem, selectionKey, selectionSummary, sellSourceNote, similarList, SOURCE_NAMES, sourceKey, specificNextWei, collectionStats, canSweepPool, pricedSweepListing, poolRandomCurve, sweepTileUnit, sweepPoolInputs, poolPriceReading, poolPriceUnread, traitReadProgress, traitPanel, venueChips } = await import(
  `./render.js${new URL(import.meta.url).search}`
);
// Fills a [data-opensea-offers] box with that NFT's OpenSea offers, after the page or sheet shows.
async function loadOpenseaOffers(host) {
  host.innerHTML = openseaOffersMarkup(null);
  let result;
  try {
    const res = await fetch(host.dataset.openseaOffers);
    if (!res.ok) throw new Error(String(res.status));
    result = await res.json();
  } catch (error) {
    result = error instanceof Error ? error : new Error("failed");
  }
  if (host.isConnected) {
    const match = host.dataset.openseaOffers.match(/collections\/(\d+)\/(0x[a-f0-9]{40})\/tokens\/(\d+)\//i);
    const where = match && { chainId: Number(match[1]), address: match[2], tokenId: match[3] };
    host.innerHTML = openseaOffersMarkup(result, Math.floor(Date.now() / 1000), where);
    expireComparisonPrices();
  }
}
const $ = (id) => document.getElementById(id);
const page = document.body.dataset.page;
const boot = pageBoot(document);
const moduleVersion = new URL(import.meta.url).search;
const extension = boot?.legacyExtension === true ? import(`./legacy-app.js${moduleVersion}`).catch(() => null) : null;

const alertsHost = document.querySelector("[data-order-alerts]");
const alertsBase = boot && `/v1/collections/${boot.chainId}/${boot.address}`;
const refreshAlerts = alertsHost && alertsBase
  ? await import(`./alerts.js${new URL(import.meta.url).search}`)
    .then(module => module.mountAlerts(alertsHost, alertsBase, boot.slug)).catch(() => null)
  : null;
// Token pages share the account lifecycle with their alert socket.
if (page === "token" && refreshAlerts) {
  let socket, retry, owner;
  function connect() {
    if (!owner || socket) return;
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${alertsBase}/ws`);
    socket = ws;
    ws.onmessage = event => {
      if (event.data !== "pong") {
        try { refreshAlerts(JSON.parse(event.data)); } catch { /* Unknown message. */ }
      }
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      if (owner) retry = setTimeout(connect, 15000);
    };
  }
  function account(value) {
    owner = value;
    clearTimeout(retry);
    if (owner) connect();
    else {
      const previous = socket;
      socket = null;
      previous?.close();
    }
  }
  window.addEventListener("hub:wallet", e => account(e.detail?.account));
  account(document.documentElement.dataset.wallet);
}

// ---------------------------------------------------------------- everywhere

// Small images are pixel art: scale them with hard edges. Images that fail
// to load step aside for the placeholder underneath.
function settle(img) {
  if (!(img instanceof HTMLImageElement)) return;
  if (img.naturalWidth > 0 && img.naturalWidth <= 128) img.classList.add("px");
}
function fallBack(img) {
  if (!(img instanceof HTMLImageElement)) return;
  const art = img.closest(".art");
  if (art) {
    const token = img.closest(".card")?.dataset.token;
    art.classList.add("gone", "art-plain");
    if (token && !art.querySelector("span")) art.insertAdjacentHTML("beforeend", `<span>#${esc(token)}</span>`);
  } else {
    img.style.visibility = "hidden";
  }
}

// Keep token cards, random cards and decoded images in place during live
// repricing. Moving a card should not reload its art or interrupt a click.
function updateMarkup(parent, markup) {
  const template = document.createElement("template");
  template.innerHTML = markup;
  const key = (node) => {
    if (!(node instanceof Element)) return null;
    if (node.dataset.sellerId) return `seller:${node.dataset.sellerId}`;
    if (node.classList.contains("token-tile")) return `token:${node.querySelector("[data-id]")?.dataset.id}`;
    if (node.tagName === "LI" && node.querySelector("[data-remove-token]")) return `cart:${node.querySelector("[data-remove-token]").dataset.removeToken}`;
    if (node.tagName === "LI" && node.dataset.bundle) return `bundle:${node.dataset.bundle}`;
    if (node.dataset.randomPool) return `random:${node.dataset.randomPool}`;
    if (node.classList.contains("grid-more")) return "grid-more";
    // Never reuse the button being clicked as a different control: the same
    // click would then reach that control's handler too.
    if (node.id === "load-more") return "load-more";
    if (node.dataset.stat) return `stat:${node.dataset.stat}`;
    return null;
  };
  const patch = (target, source) => {
    const known = new Map([...target.childNodes].filter((node) => key(node)).map((node) => [key(node), node]));
    for (const [i, next] of [...source.childNodes].entries()) {
      const identity = key(next);
      const position = target.childNodes[i];
      let node = identity ? known.get(identity) : position;
      if (!node || key(node) !== identity || node.nodeType !== next.nodeType || node.nodeName !== next.nodeName) {
        node = next.cloneNode(true);
        target.insertBefore(node, position ?? null);
        continue;
      }
      if (node !== position) target.insertBefore(node, position ?? null);
      if (node instanceof Element && next instanceof Element) {
        // Preserve error fallbacks, pixel-art styling and decoded image data
        // while the same NFTs remain in this preview/card.
        if (node.matches(".art, .selection-art") && next.matches(".art, .selection-art")
          && JSON.stringify([...node.querySelectorAll("img")].map((img) => img.getAttribute("src")))
            === JSON.stringify([...next.querySelectorAll("img")].map((img) => img.getAttribute("src")))) continue;
        for (const attr of [...node.attributes]) if (!next.hasAttribute(attr.name)) node.removeAttribute(attr.name);
        for (const attr of [...next.attributes]) if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value);
        patch(node, next);
      } else if (node.nodeValue !== next.nodeValue) node.nodeValue = next.nodeValue;
    }
    while (target.childNodes.length > source.childNodes.length) target.lastChild.remove();
  };
  patch(parent, template.content);
}

if (page === "landing") {
  const landing = document.querySelector("[data-live-landing]");
  // The least the page can do and still be true:
  // - While every dated claim is current it asks the site nothing.
  // - At the first moment a dated claim stops being current (data-landing-until), the page itself,
  //   with no request, puts Unknown in place of its figures, hides the sentence that names a price,
  //   and says they have not been read recently; it then asks for itself once, no sooner than a
  //   minute after it last asked. An unchanged answer leaves Refresh as the next step.
  // - While a read is outstanding (state "reading" or "failed") it asks at 5, 10, 20, 40 and 60
  //   seconds and then once a minute.
  // - It asks for itself with the token it holds; the site answers "unchanged" (304, no body) or
  //   sends the page. Ten minutes after the last touch (or the load) it stops, in every state, and
  //   says from when its figures are, with a Refresh button.
  const ASK_AT_S = [5, 10, 20, 40, 60], EVERY_MS = 60_000, PAUSE_AFTER_MS = 600_000;
  let windowStart = Date.now(), lastTouch = Date.now(), asked = 0, lastAsked = Date.now(), drawnAt = Date.now();
  let timer = 0, expiry = 0, inFlight = false, withdrawn = false, paused = false, askedSinceExpiry = false;
  const state = () => landing?.dataset.landingState || "current";
  const hhmm = at => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const AGED = "Not every venue on this site has been read recently, so what depends on it says Unknown.";
  const fromWhen = () => `These figures are from ${hhmm(drawnAt)}.`;
  const note = (name, text) => {
    for (const old of landing?.querySelectorAll("[data-landing-aged], [data-landing-paused]") ?? []) old.remove();
    const host = document.getElementById("landing-title")?.parentElement;
    if (!host || !text) return;
    const line = document.createElement("p");
    line.className = "landing-lead";
    line.setAttribute("role", "status");
    line.setAttribute("data-" + name, "");
    line.append(text + " ");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn";
    button.dataset.landingRefresh = "";
    button.textContent = "Refresh";
    line.append(button);
    host.append(line);
  };
  const showNote = () => {
    if (paused) note("landing-paused", `${withdrawn ? AGED + " " : ""}${fromWhen()} Move the pointer or press a key to bring them up to date.`);
    else if (withdrawn) note("landing-aged", `${AGED} ${fromWhen()}`);
    else note("landing-aged", "");
  };
  const offset = n => n < ASK_AT_S.length ? ASK_AT_S[n] * 1000 : ASK_AT_S.at(-1) * 1000 + (n - ASK_AT_S.length + 1) * EVERY_MS;
  const schedule = () => {
    clearTimeout(timer);
    if (!landing || paused || document.hidden) return;
    const end = Math.max(windowStart, lastTouch) + PAUSE_AFTER_MS;
    const at = state() !== "current" ? windowStart + offset(asked)
      : withdrawn && !askedSinceExpiry ? Math.max(Date.now(), lastAsked + EVERY_MS) : null;
    timer = at === null || at >= end ? setTimeout(pause, Math.max(0, end - Date.now())) : setTimeout(ask, Math.max(0, at - Date.now()));
  };
  const withdraw = () => {
    if (!landing || withdrawn) return;
    withdrawn = true;
    for (const value of landing.querySelectorAll(".landing-figures dd")) value.textContent = "Unknown";
    // The lead's sentence that names the floor's price is as dated as the figure.
    for (const lead of landing.querySelectorAll(".landing-lead")) if (lead.querySelector(".landing-price")) lead.hidden = true;
    showNote();
    schedule();
  };
  const armExpiry = () => {
    clearTimeout(expiry);
    const until = Number(landing?.dataset.landingUntil);
    if (until > 0) expiry = setTimeout(withdraw, Math.max(0, until - Date.now()));
  };
  const pause = () => {
    clearTimeout(timer);
    paused = true;
    showNote();
  };
  const ask = async () => {
    if (!landing || inFlight) return;
    asked++;
    lastAsked = Date.now();
    if (withdrawn) askedSinceExpiry = true;
    inFlight = true;
    try {
      // The same tag as the site's ETag (landing.ts landingTag): the token and the first expiry.
      const token = landing.dataset.landingToken;
      const tag = token ? `"${token}.${Number(landing.dataset.landingUntil) || 0}"` : null;
      const response = await fetch(location.pathname, { cache: "no-store", headers: tag ? { "If-None-Match": tag } : {}, signal: AbortSignal.timeout(10_000) });
      const next = response.status === 200 ? new DOMParser().parseFromString(await response.text(), "text/html").querySelector("[data-live-landing]") : null;
      // "Unchanged" (304) keeps what the page shows, withdrawn figures included. A page sent is
      // taken, also when only its expiry moved: its figures are current again.
      if (next) {
        if (landing.innerHTML !== next.innerHTML || withdrawn) updateMarkup(landing, next.innerHTML);
        for (const name of ["landingToken", "landingState", "landingUntil"]) {
          if (next.dataset[name] === undefined) delete landing.dataset[name];
          else landing.dataset[name] = next.dataset[name];
        }
        drawnAt = Date.now();
        withdrawn = false;
        askedSinceExpiry = false;
        showNote();
        armExpiry();
      } else if (response.status === 304 && !withdrawn) drawnAt = Date.now();
    } catch { /* Asked again at the next step. */ } finally { inFlight = false; }
    schedule();
  };
  const restart = () => {
    windowStart = lastTouch = Date.now();
    asked = 0;
    paused = false;
    askedSinceExpiry = false;
    showNote();
  };
  const touched = () => {
    if (!landing || document.hidden) return;
    // Any touch moves the ten minutes on; a paused page starts again.
    lastTouch = Date.now();
    if (!paused) return schedule();
    restart();
    if (state() !== "current" && Date.now() - lastAsked >= EVERY_MS) void ask();
    else schedule();
  };
  landing?.addEventListener("click", event => {
    if (!(event.target instanceof Element) || !event.target.closest("[data-landing-refresh]")) return;
    restart();
    void ask();
  });
  for (const name of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"]) addEventListener(name, touched, { passive: true });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { touched(); schedule(); } });
  armExpiry();
  schedule();
}
document.addEventListener("load", (e) => settle(e.target), true);
document.addEventListener("error", (e) => fallBack(e.target), true);
for (const img of document.images) {
  if (img.complete) (img.naturalWidth > 0 ? settle : fallBack)(img);
}

document.addEventListener("click", async (e) => {
  const button = e.target instanceof Element ? e.target.closest("[data-copy]") : null;
  if (!button) return;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    const was = button.textContent;
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = was), 1200);
  } catch {
    // Clipboard access was refused. The text is on the page to select.
  }
});

function pretty(text) {
  let shown = text;
  try {
    shown = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // Not JSON. Show it as it came.
  }
  return shown.length > 6000 ? `${shown.slice(0, 6000)}\n… ${shown.length - 6000} more characters` : shown;
}

/** Sends one GET and reports how long it took from this device. */
async function run(url, timing, out, button) {
  if (button) button.disabled = true;
  if (out) timing.textContent = "Running";
  const started = performance.now();
  try {
    const response = await fetch(url, { cache: "no-store" });
    const text = await response.text();
    const ms = Math.max(1, Math.round(performance.now() - started));
    const cached = response.headers.get("cf-cache-status") === "HIT" ? ", served from the edge cache" : "";
    timing.innerHTML = out
      ? `Answered ${response.status} in <b>${ms} ms</b>${cached}`
      : `That request took <b>${ms} ms</b> from your device just now${cached}.`;
    if (out) {
      out.textContent = pretty(text);
      out.hidden = false;
    }
  } catch (error) {
    timing.textContent = `The request did not complete: ${error.message}`;
  }
  if (button) button.disabled = false;
}

// ---------------------------------------------------------------- home

// One timer for the visible prices, including when a network refresh fails.
let priceExpiryTimer;
function expireComparisonPrices() {
  clearTimeout(priceExpiryTimer);
  const now = Date.now();
  let next = Infinity;
  for (const el of document.querySelectorAll("[data-price-until]")) {
    const deadline = Number(el.dataset.priceUntil) * 1000;
    if (deadline <= now) el.replaceWith("Unavailable");
    else next = Math.min(next, deadline);
  }
  if (Number.isFinite(next)) priceExpiryTimer = setTimeout(expireComparisonPrices, Math.min(next - now, 2147483647));
}
expireComparisonPrices();

if (page === "home") {
  const rows = [...document.querySelectorAll(".row")];
  const find = $("find");
  const found = $("found");
  const count = (n) => `${n} ${n === 1 ? "collection" : "collections"}`;
  find?.addEventListener("input", () => {
    const query = find.value.trim().toLowerCase();
    let shown = 0;
    for (const row of rows) {
      const match = !query || row.dataset.find.includes(query);
      row.hidden = !match;
      if (match) shown += 1;
    }
    found.textContent = query && shown === 0 ? "No collection matches" : count(shown);
  });

  // Floors move. Refresh the figures in place, without reloading any image.
  const byKey = new Map(rows.map((row) => [row.dataset.key, row]));
  const set = (row, selector, html) => {
    const cell = row.querySelector(selector);
    if (cell && cell.innerHTML !== html) cell.innerHTML = html;
  };
  const refresh = async () => {
    if (document.hidden) return;
    try {
      const list = await (await fetch("/v1/collections?limit=100")).json();
      for (const c of list.data ?? []) {
        const row = byKey.get(c.id);
        if (!row) continue;
        const unit = `<span class="unit"> ${shownCurrency("ETH")}</span>`;
        set(row, ".cell-floor", homePrices(c.comparison, row.dataset.osSlug));
        set(row, ".cell-src", c.comparison?.bestHere ? sourceKey(c.comparison.bestHere.source) : "");
        set(row, ".cell-listed", fmtCount(c.listed) || "0");
        set(row, ".cell-volume", c.volume?.sevenDay === null || c.volume?.sevenDay === undefined ? "" : `${fmtAmount(c.volume.sevenDay)}${unit}`);
      }
      expireComparisonPrices();
    } catch {
      // Offline or mid-deploy. The next round will catch up.
    }
  };
  setInterval(refresh, 20000);
}

// ---------------------------------------------------------------- insights

// Sales, floor and activity above a collection's NFTs. Each token's latest
// sale is kept for the list's "Last sale" column.
const lastSales = new Map();
let onLastSales = () => {};
// Any visitor can offer on any NFT in the collection (hub-offers.js). The
// form loads when the button is first pressed.
const tokenOfferButton = page === "token" ? document.querySelector("[data-make-token-offer]") : null;
const offerButtons = tokenOfferButton ? [tokenOfferButton]
  : (page === "collection" || page === "catalogue") && boot?.listing ? [...document.querySelectorAll("[data-make-collection-offer]")] : [];
if (offerButtons.length) {
  const dialog = document.createElement("dialog");
  dialog.className = "sheet offer-dialog";
  dialog.setAttribute("aria-label", "Make an offer");
  const name = tokenOfferButton?.dataset.offerName || document.querySelector(".col-head h1")?.textContent?.trim() || "NFT";
  const tokenAttribute = tokenOfferButton ? ` data-offer-token="${esc(tokenOfferButton.dataset.makeTokenOffer)}"` : "";
  dialog.innerHTML = `<div class="in"><section class="list-nft" data-offer-base="/v1/collections/${esc(boot.chainId)}/${esc(boot.address)}" data-offer-name="${esc(name)}"${tokenAttribute}></section><div class="bar"><button class="btn" type="button" data-offer-close>Close</button></div></div>`;
  document.body.append(dialog);
  dialog.addEventListener("click", (e) => { if (e.target === dialog || (e.target instanceof Element && e.target.closest("[data-offer-close]"))) dialog.close(); });
  for (const button of offerButtons) button.addEventListener("click", async () => {
    const { mountOffer } = await import(`./hub-offers.js${new URL(import.meta.url).search}`);
    mountOffer(dialog.querySelector("[data-offer-base]"));
    dialog.showModal();
  });
}
if ((page === "collection" || page === "catalogue") && $("insights")) {
  const { insightsView } = await import(`./insights.js${new URL(import.meta.url).search}`);
  insightsView($("insights"), {
    onSales: (items) => {
      lastSales.clear();
      // Newest first, so the first sale seen for a token is its latest.
      for (const item of items) {
        if (item.priceWei === null || !["ETH", "WETH"].includes(item.currency) || lastSales.has(item.tokenId)) continue;
        lastSales.set(item.tokenId, { priceWei: item.priceWei, currency: item.currency, timestamp: item.timestamp });
      }
      onLastSales();
    },
  });
}

// ---------------------------------------------------------------- collection

// The For sale page, and the All items page (boot.catalogue), which carries
// the same cart with the server's own list of every minted NFT. There the
// For sale list is in the page but out of sight: the cart still prices and
// checks a selection against it.
if ((page === "collection" || page === "catalogue") && boot?.depth) {
  const catalogueLoading = $("catalogue-loading");
  const catalogueModule = catalogueLoading && await import(`./catalogue.js${new URL(import.meta.url).search}`);
  const { SellerQuoteReads } = await import(`./sell.js${new URL(import.meta.url).search}`);
  const { parseEth, formatEth } = await import(`./listing.js${new URL(import.meta.url).search}`);
  const { PurchaseQueue } = await import(`./checkout.js${new URL(import.meta.url).search}`);
  const { SWEEP_MAX, PARTIAL_OWNERSHIP_NOTE, UNINDEXED_OWNERSHIP_NOTE, createHoldingsReader, curveCost, excludesBuyer, marketListingsChanged, planSweep, randomCard, randomCurve, sweepBreakdown, sweepLimit, unitCost, vaultBundles } = await import(`./sweep.js${new URL(import.meta.url).search}`);
  const { PoolImpactLoader } = await import(`./impact.js${new URL(import.meta.url).search}`);
  const { depthSeries, depthView } = await import(`./depth.js${new URL(import.meta.url).search}`);
  const where = { chainId: boot.chainId, address: boot.address, media: boot.media };
  const { collectionCapabilities, checkoutQueueable, supportsNftxPurchase, supportsPoolImpact, venueCheckoutOnly } = await import(`./capabilities.js${new URL(import.meta.url).search}`);
  let capabilities = collectionCapabilities(boot);
  const venueEnabled = (venue) => !boot.venues || boot.venues.includes(venue);
  const selling = boot.selling ?? boot.listing;
  let cartExtension;
  const cartLocked = () => purchaseQueue.locked || Boolean(cartExtension?.locked);
  // A review waiting for the visitor with nothing in flight can still be edited.
  const cartEditable = () => !cartExtension?.locked && !purchaseQueue.pending && ["ready", "paused", "quoted"].includes(purchaseQueue.phase);
  const invalidateCartReview = () => cartExtension?.invalidate();
  const base = `/v1/collections/${boot.chainId}/${boot.address}`;
  const venueTools = boot.operatorFee && await import(`./venue-pages.js${new URL(import.meta.url).search}`);
  const openSeaPages = venueTools && new venueTools.VenuePages();
  const vaultPages = venueTools && new venueTools.VenuePages();
  const listedNfts = venueTools && venueEnabled("nftx-v4") && !boot.catalogue && boot.standard === "erc721" && new venueTools.NftxListingPages();
  const deskSort = document.querySelector(".desk-sort");
  const sortEntries = (a, b) => {
    const byToken = () => {
      if (a.tokenId == null) return b.tokenId == null ? 0 : -1;
      if (b.tokenId == null) return 1;
      const x = BigInt(a.tokenId), y = BigInt(b.tokenId);
      return x < y ? -1 : x > y ? 1 : 0;
    };
    if (deskSort.value === "token") return a.tokenId == null || b.tokenId == null ? -byToken() : byToken();
    if (a.price == null) return b.price == null ? byToken() : 1;
    if (b.price == null) return -1;
    const x = BigInt(a.price), y = BigInt(b.price);
    return x === y ? byToken() : (x < y ? -1 : 1) * (deskSort.value === "high" ? -1 : 1);
  };
  const signature = (depth) => JSON.stringify([depth.asks, depth.bids, depth.listed, depth.best.collectionBid, depth.best.openSeaCollectionBid,
    depth.sellSources, depth.openSeaListings, depth.nativeOrderHealth, depth.counts, depth.observedInventory]);
  let drawn = signature(boot.depth);
  const firstListings = boot.firstItems?.data.filter((item) => item.poolId === null);
  let current = firstListings ? { ...boot.depth, asks: firstListings } : boot.depth;
  /** The last depth the book sent, as sent; redrawn through liveDepth when an order in it expires. */
  let lastDepth = boot.depth;
  // Show 50 rows at a time from the combined, price-adjusted inventory.
  const PAGE_ROWS = 50;
  const MORE_ROWS = 50;
  let visible = PAGE_ROWS;
  let asksCursor = boot.firstItems
    ? (boot.firstItems.hasMore ? `o:${firstListings.length}` : null)
    : !boot.operatorFee && boot.depth.asks.length >= boot.depth.listed && (boot.catalogue || deskSort?.value === "low") ? null : "o:0";
  let asksExhausted = asksCursor === null;
  let asksLoading = null;
  let asksFailedAt = 0;
  let pendingRefreshSize = 0;
  let checkedOpenSeaExpiry = 0;
  let refreshSize = 0;
  let listingSeq = boot.depth.seq;
  let hasReadListings = Boolean(boot.firstItems || current.asks.length || asksExhausted);
  // Pools come with the page, as the book last read them. Only a book that
  // has not read its pools yet leaves the page to ask /liquidity.
  let liquidity = boot.liquidity ?? null;
  let pools = Array.isArray(boot.liquidity?.pools) ? boot.liquidity.pools : [];
  let curves = Array.isArray(boot.curves) ? boot.curves : [];
  let curvesLoaded = Boolean(boot.liquidity);
  // The sweep owns only what it added. Manual picks are never replaced or
  // removed by it, and items a person removes are not re-added by it until
  // the slider returns to 0 or the cart is cleared.
  let sweepCount = 0;
  let sweepReady = false;
  let sweepPending = false;
  let sweepError = "";
  let sweepOwnershipPartial = false;
  let sweepRequest = 0;
  let sweepTokenIds = new Set();
  const sweepSkip = { tokens: new Set(), pools: new Set() };
  const randomPicks = new Map(); // poolId → { manual, sweep } random V2 redeems
  const unitPicks = new Map(); // poolId → { sweep, priceWei, version, estimated }
  const randomQty = new Map(); // poolId → quantity typed in the tile's Random row
  let summaryLoading = false;
  const poolStates = new Map();
  // Venue, trait and text filters, kept in the address so a view can be shared.
  let filter = filterFromParams(new URLSearchParams(location.search), Boolean(boot.operatorFee));
  let traitIndex = null;
  let traitReading = true;
  let traitReadFailed = false;
  let traitsAt = 0;
  let traitsOpen = false;
  // Matches the stylesheet's three-column layout, where the filters have a
  // column of their own on the left.
  const sideFilters = matchMedia("(min-width:1180px) and (min-height:601px)");
  sideFilters.addEventListener("change", () => drawFilters());
  // The Owned by you chip shows and hides with the wallet; let it settle first.
  window.addEventListener("hub:wallet", () => queueMicrotask(() => drawFilters()));
  const openTraitGroups = new Set();
  // All items tiles carry every NFT's traits, for NFTs the index of those for sale lacks.
  const tileTraits = new Map();
  const traitsOf = (tokenId) => traitIndex?.tokens?.[tokenId] ?? tileTraits.get(tokenId);
  // Rarity weights for likeness, rebuilt only when the traits or the items change.
  let weightsCache = { key: "", weights: new Map() };
  const likenessTo = (tokenId) => {
    const items = filterItems();
    const key = `${traitsAt}:${items.length}:${pools.length}`;
    if (weightsCache.key !== key) weightsCache = { key, weights: traitWeights(items.map((item) => traitsOf(selectionKey(item.tokenId)))) };
    const target = traitsOf(tokenId);
    const { weights } = weightsCache;
    return (candidate) => likeness(target, traitsOf(candidate), weights);
  };
  let gridTotal = 0;
  let selected = new Map();
  let buyOwnershipKey = null;
  const grid = $("grid");
  const selection = $("selection");
  // The chosen NFTs are kept for this tab, so the cart is the same on All
  // items and For sale and survives a reload. A level is plain data; what
  // comes back is checked field by field, then against the live book once
  // that has loaded (pruneRestored), since a listing can sell meanwhile.
  const CART_KEY = `nft-hub:cart:${boot.chainId}:${String(boot.address).toLowerCase()}`;
  const wei = (value) => value === null || (typeof value === "string" && /^\d{1,78}$/.test(value));
  const storedLevel = (item) => {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || item.id.length > 200) return null;
    if (typeof item.tokenId !== "string" || !/^\d{1,78}$/.test(item.tokenId) || !["opensea", "nftx", "native", "punks"].includes(item.source)) return null;
    if (!wei(item.takerWei ?? null) || !wei(item.priceWei ?? null) || !wei(item.feeWei ?? null)) return null;
    const pooled = item.source === "nftx";
    if (pooled !== (typeof item.poolId === "string" && /^[a-z0-9-]{1,100}$/.test(item.poolId)) || (pooled && !["v2", "v4"].includes(item.version))) return null;
    if (!venueEnabled(pooled ? "nftx-" + item.version : item.source)) return null;
    return {
      id: item.id, source: item.source, tokenId: item.tokenId, priceWei: item.priceWei ?? null, feeWei: item.feeWei ?? null, takerWei: item.takerWei ?? null,
      currency: typeof item.currency === "string" && /^[A-Za-z0-9]{1,12}$/.test(item.currency) ? item.currency : "ETH",
      ...(item.source === "opensea" && item.openSeaContinuation === true ? { openSeaContinuation: true } : {}),
      ...(pooled ? { poolId: item.poolId, version: item.version } : {}),
      ...(typeof item.maker === "string" && /^0x[0-9a-fA-F]{40}$/.test(item.maker) ? { maker: item.maker } : {}),
    };
  };
  const restored = new Set();
  let appliedReceipt = null;
  let hasCartSnapshot = false;
  const saveCart = () => {
    try {
      if (boot.operatorFee) {
        const random = [...randomPicks].map(([poolId, pick]) => [poolId, pick.manual + pick.sweep]);
        window.sessionStorage.setItem(CART_KEY, JSON.stringify({ version: 2, items: [...selected.values()], random, appliedReceipt }));
      } else if (selected.size === 0) window.sessionStorage.removeItem(CART_KEY);
      else window.sessionStorage.setItem(CART_KEY, JSON.stringify([...selected.values()]));
    } catch {
      // Storage is blocked or full: the cart lasts for this page only.
    }
  };
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(CART_KEY) ?? "[]");
    hasCartSnapshot = Boolean(boot.operatorFee && saved?.version === 2 && Array.isArray(saved.items));
    if (hasCartSnapshot) {
      appliedReceipt = typeof saved.appliedReceipt === "string" ? saved.appliedReceipt.toLowerCase() : null;
      for (const line of Array.isArray(saved.random) ? saved.random.slice(0, 200) : []) {
        if (!Array.isArray(line)) continue;
        const [poolId, quantity] = line;
        if (typeof poolId === "string" && /^v2-(0|[1-9][0-9]{0,5})$/.test(poolId) && Number.isInteger(quantity) && quantity > 0 && quantity <= 100) {
          if (venueEnabled("nftx-v2")) randomPicks.set(poolId, { manual: quantity, sweep: 0 });
        }
      }
    }
    const levels = hasCartSnapshot ? saved.items : saved;
    for (const item of Array.isArray(levels) ? levels.slice(0, 200) : []) {
      const level = storedLevel(item);
      if (!level) continue;
      selected.set(selectionKey(level.tokenId), level);
      restored.add(level.id);
    }
  } catch {
    // Nothing usable was kept.
  }
  const restoredNote = (text) => {
    const note = $("cart-restored");
    if (!note) return;
    note.textContent = text;
    note.hidden = !text;
  };

  const focusKey = (element) => {
    if (!(element instanceof HTMLElement)) return null;
    for (const key of ["selectId", "id", "randomQty", "addRandom", "venue", "venueListing", "traitToggle"]) {
      if (element.dataset[key]) return { key, value: element.dataset[key] };
    }
    return null;
  };
  // Every read of the book's orders goes through liveDepth: nothing past its expiry, by this page's clock.
  const liveAsks = () => liveDepth(current).asks;
  const openSeaFresh = () => openSeaPages.direct
    ? openSeaPages.readAt + 180_000 > Date.now()
    : venueTools.openSeaInventoryCurrent(lastDepth.openSeaListings);
  const openSeaUsable = level => !venueTools || level.source !== "opensea" || (openSeaFresh() &&
    ((!openSeaPages.direct && !level.openSeaContinuation) || (!openSeaPages.retained && openSeaPages.rows.some(row => row.id === level.id))));
  const marketAsks = () => {
    const rows = liveAsks().filter(level => level.source !== "nftx");
    return venueTools ? venueTools.observedOpenSeaLevels(rows, openSeaPages, openSeaFresh()) : rows;
  };
  const gridAsks = () => listedNfts?.attempted ? [...marketAsks(), ...listedNfts.levels()] : marketAsks();
  const randomHave = (poolId) => {
    const pick = randomPicks.get(poolId);
    return pick ? pick.manual + pick.sweep : 0;
  };
  const randomCards = () => {
    const cards = new Map();
    for (const pool of pools) {
      const curve = poolRandomCurve(pool, curves, Boolean(venueTools));
      if (curve) cards.set(pool.id, { ...randomCard(curve, { quantity: randomQty.get(pool.id) ?? 1, have: randomHave(pool.id), locked: cartLocked() }), version: pool.version });
    }
    return cards;
  };
  const poolQuantity = (poolId) => [...selected.values()].filter((item) => item.poolId === poolId).length;
  const poolLevel = (pool, tokenId) => {
    const state = getState(pool.id);
    const earlier = venueTools && state.tokens.some(row => row.tokenId === tokenId && row.priorObservation);
    return poolToken(pool, tokenId, state, specificNextWei(curves, pool.id, poolQuantity(pool.id)), earlier);
  };
  // Every NFT on offer, for the filter counts. A random redeem is not an NFT
  // anyone can filter by trait, so it is left out.
  const filterItems = () => {
    const items = gridAsks().filter((level) => level.tokenId !== null);
    for (const pool of pools) {
      if (pool.status !== "available") continue;
      for (const token of getState(pool.id).tokens) items.push({ source: "nftx", poolId: pool.id, version: pool.version, tokenId: token.tokenId });
    }
    return items;
  };
  const drawFilters = () => {
    const items = filterItems();
    const matchesQuery = itemQueryMatcher(filter.q, (id) => items.some((item) => item.tokenId === id));
    const counts = facetCounts(items, (item) => traitsOf(selectionKey(item.tokenId)), filter, matchesQuery);
    const present = [...new Set(items.map(venueOf))];
    updateMarkup($("filter-venues"), venueChips(counts.venues, filter, present));
    const hasTraits = Object.keys(counts.traits).length > 0 || Object.keys(filter.traits).length > 0;
    const toggle = $("filter-traits-toggle");
    const chosen = Object.values(filter.traits).reduce((sum, values) => sum + values.length, 0);
    toggle.hidden = !hasTraits;
    const label = `Traits${chosen ? ` (${chosen})` : ""}`;
    if (toggle.textContent !== label) toggle.textContent = label;
    // In the left filter column the traits are always open; above the grid
    // on narrower screens they sit behind the Traits button.
    const open = (traitsOpen || sideFilters.matches) && hasTraits;
    toggle.setAttribute("aria-expanded", String(open));
    const panel = $("filter-traits");
    panel.hidden = !open;
    if (!panel.hidden) {
      const progress = traitReadFailed ? "" : traitReadProgress(traitIndex, Boolean(boot.media));
      const note = progress ? `<p class="filter-none">${esc(progress)}</p>` : "";
      updateMarkup(panel, `${note}${traitPanel(counts.traits, filter, openTraitGroups)}`);
      // A box someone has clicked no longer follows its attribute; set it.
      for (const box of panel.querySelectorAll("input[data-trait-type]")) box.checked = box.hasAttribute("checked");
    }
    const near = filter.like ? likenessTo(filter.like) : null;
    const matched = items.filter((item) => {
      const key = selectionKey(item.tokenId);
      if (!itemMatches(item, traitsOf(key), filter, "", null, matchesQuery)) return false;
      return !near || (key !== filter.like && (near(key)?.score ?? 0) > 0);
    });
    const operatorSale = Boolean(boot.operatorFee && !boot.catalogue);
    const summary = operatorSale ? loadedFilterCounts(items, matched, filter, item => traitsOf(selectionKey(item.tokenId))) :
      { matched: matched.length, total: items.length, unknown: counts.unknown };
    updateMarkup($("filter-active"), activeFilters(filter, summary));
    $("filters").hidden = items.length === 0 && !isFiltered(filter);
    $("filter-active").hidden = !operatorSale && $("filters").hidden;
  };
  const setFilter = (next) => {
    filter = boot.operatorFee ? { ...next, q: operatorTokenQuery(next.q) } : next;
    visible = PAGE_ROWS;
    const params = new URLSearchParams(location.search);
    for (const key of ["venue", "trait", "q", "like", "owner", "cursor"]) params.delete(key);
    for (const [key, value] of filterToParams(filter)) params.append(key, value);
    const query = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
    drawGrid();
    drawSweep();
    if (isFiltered(filter)) void fetchAsks();
    if (sweepCount && !cartLocked()) void applySweep();
  };
  const loadTraits = async () => {
    try {
      const body = await getJson(`${base}/traits`);
      if (!body || typeof body.tokens !== "object" || body.tokens === null) {
        traitReadFailed = true;
        return;
      }
      traitReadFailed = false;
      traitIndex = body;
      traitsAt = Date.now();
      for (const query of pricePages.keys()) if (query) pricePages.delete(query);
      if (sweepCount && !cartLocked()) void applySweep();
    } catch {
      // Traits are an aid to browsing. The list works without them.
      traitReadFailed = true;
    } finally {
      traitReading = false;
      scheduleGrid();
    }
  };
  let watchedMore = null;
  // Set once the pool helpers it needs are defined, further down.
  let drawDepth = () => {};
  // The button shows the next rows. They never appear by themselves: the book
  // and the API call sit below the grid and must stay reachable. As the end
  // of the grid comes near, more listings are fetched ahead of the click.
  const revealMore = () => {
    if (asksFailedAt) return prefetchMore();
    if (gridTotal > visible) {
      visible += MORE_ROWS;
      drawGrid();
      void prefetchMore();
      return Promise.resolve(true);
    }
    return prefetchMore().then((grew) => {
      if (!grew) return false;
      visible += MORE_ROWS;
      drawGrid();
      return true;
    });
  };
  const moreWatch = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
    if (!asksFailedAt && entries.some((entry) => entry.isIntersecting)) void prefetchMore();
  }, { rootMargin: "600px" }) : null;
  let refreshSheetTerms = null;
  const drawGrid = () => {
    refreshSheetTerms?.();
    const venueNote = venueTools ? drawVenuePages() : "";
    const readStatus = $("listing-read-status");
    readStatus.hidden = !asksFailedAt;
    readStatus.textContent = asksFailedAt ? "Listings could not be refreshed. Use Retry listings to try again." : "";
    const focus = grid.contains(document.activeElement) ? focusKey(document.activeElement) : null;
    const onScreen = (element) => {
      const rect = element.getBoundingClientRect();
      return rect.top >= 0 && rect.top < window.innerHeight - 60;
    };
    // Anchor cards only once the page is already scrolled.
    const anchor = window.scrollY <= 0 ? null : (focus && onScreen(document.activeElement) ? document.activeElement : null)
      ?? [...grid.querySelectorAll("button.card, a.venue-listing")].find(onScreen);
    const anchorKey = focusKey(anchor);
    const anchorTop = anchor?.getBoundingClientRect().top;
    const entries = gridEntries({ asks: gridAsks() }, where, pools, poolStates, selected, {
      curves, random: randomCards(), filter, traitsOf,
      ...(filter.like ? { likeness: likenessTo(filter.like), likeOf: filter.like } : {}),
    });
    if (deskSort && !filter.like)
      entries.sort((a, b) => sortEntries({ price: a.price, tokenId: a.level?.tokenId }, { price: b.price, tokenId: b.level?.tokenId }));
    gridTotal = entries.length;
    const shown = entries.slice(0, visible);
    const waiting = entries.length - shown.length;
    let more = "";
    if (waiting > 0 || !asksExhausted || asksFailedAt) {
      const label = asksFailedAt ? "Retry listings" : waiting > 0 ? `Show next ${Math.min(MORE_ROWS, waiting)}` : asksLoading ? `Loading more listings…` : `Load more listings`;
      const count = waiting > 0 ? `${fmtCount(shown.length)} of ${fmtCount(entries.length)} shown`
        : `${fmtCount(shown.length)} shown${asksFailedAt ? "" : " · more are listed"}`;
      more = `<div class="grid-more"><button class="btn" id="load-more" type="button"${waiting === 0 && asksLoading ? " disabled" : ""}>${label}</button><span>${count}</span></div>`;
    } else if (isFiltered(filter) && entries.length > 0) {
      const label = venueNote ? `${fmtCount(entries.length)} matches in the loaded inventory.` : `All ${fmtCount(entries.length)} that match your filters are shown.`;
      more = `<div class="grid-more"><span>${label}</span><button class="filter-clear" type="button" data-clear-filters>Clear filters to see everything</button></div>`;
    } else if (entries.length > PAGE_ROWS) {
      more = `<div class="grid-more"><span>${venueNote ? "Loaded inventory · " : "All "}${fmtCount(entries.length)} shown</span></div>`;
    }
    const firstInventoryRead = venueTools && (
      (boot.openseaSlug && venueTools.openSeaReadState(lastDepth.openSeaListings) === "pending") ||
      ["v2", "v4"].some(version => venueEnabled("nftx-" + version) && venueTools.poolReadState(liquidity, version) === "pending")
    );
    const empty = entries.length > 0 ? ""
      : asksFailedAt ? ""
      : firstInventoryRead ? '<p class="empty" role="status">Reading listings and inventory…</p>'
      : !hasReadListings || (isFiltered(filter) && (!asksExhausted || asksLoading || refreshSize)) ? '<p class="empty" role="status">Reading listings…</p>'
      : traitReading && needsTraits(filter) ? '<p class="empty" role="status">Reading traits…</p>'
      : filter.like && !traitsOf(filter.like) ? `<p class="empty">The traits of #${esc(filter.like)} have not been read yet, so nothing can be matched to it. <button class="filter-clear" type="button" data-remove-like>Show everything</button></p>`
      : venueTools && (venueNote || openSeaPages.cursor || vaultPages.cursor) ? '<p class="empty">No matching listings in the loaded inventory.</p>'
      : isFiltered(filter) ? '<p class="empty">Nothing on offer matches these filters. <button class="filter-clear" type="button" data-clear-filters>Clear filters</button></p>'
        : '<p class="empty">No listings or pool inventory are available right now.</p>';
    const estimate = !boot.catalogue && walletAccount && selling ? collectionSellOptions(lastDepth, walletAccount, Date.now(), boot.operatorFee ? boot : null).find(availableSellOption) : null;
    updateMarkup(grid, `${empty}${renderEntries(shown, where, selected, {
      locked: cartLocked(),
      selectableOf: level => !blocksPurchase(level),
      sellerOf: level => !boot.catalogue && isMine(level.tokenId) ? sellerData(level.tokenId, level, estimate) : null,
      offerOf: (tokenId) => offerFor(current, tokenId),
      lastOf: (tokenId) => lastSales.get(selectionKey(tokenId)),
    })}${more}`);
    drawFilters();
    for (const input of grid.querySelectorAll("[data-random-qty]")) {
      if (input !== document.activeElement && input.value !== input.getAttribute("value")) input.value = input.getAttribute("value");
    }
    if (anchorKey) {
      const replacement = [...grid.querySelectorAll("button, input, a.venue-listing")].find((candidate) => candidate.dataset[anchorKey.key] === anchorKey.value);
      if (replacement) window.scrollBy({ top: replacement.getBoundingClientRect().top - anchorTop, behavior: "instant" });
    }
    if (focus) {
      const control = [...grid.querySelectorAll("button, input, a.venue-listing")].find((candidate) => candidate.dataset[focus.key] === focus.value);
      if (control && control !== document.activeElement) control.focus({ preventScroll: true });
    }
    drawDepth();
    drawSweep();
    const loadMore = $("load-more");
    if (loadMore !== watchedMore) {
      if (watchedMore) moreWatch?.unobserve(watchedMore);
      if (loadMore) moreWatch?.observe(loadMore);
      watchedMore = loadMore;
    }
  };
  let gridFrame = 0;
  const scheduleGrid = () => {
    if (gridFrame) return;
    gridFrame = requestAnimationFrame(() => { gridFrame = 0; drawGrid(); });
  };
  onLastSales = scheduleGrid;
  const bundles = () => vaultBundles({ curves, randomPicks, unitPicks, pools });
  const drawSelection = () => {
    const random = bundles();
    updateMarkup(selection, selectionSummary([...selected.values()], cartLocked() && !cartEditable(), false, {
      where, pools, states: poolStates, capabilities, random,
    }));
    if (!selected.has(buyOwnershipKey)) buyOwnershipKey = null;
    $("cart-buy-ownership").hidden = buyOwnershipKey === null;
    const count = selected.size + random.reduce((sum, bundle) => sum + bundle.quantity, 0);
    $("selection-count").textContent = count ? `${fmtCount(count)} selected` : "";
    const totalElement = selection.querySelector("[data-cart-total]");
    const total = totalElement?.textContent;
    const partial = totalElement?.dataset.priced === "1" && totalElement.dataset.partial === "1";
    if (!ownedView() || cartLocked() || showPurchaseResult) drawBarCart("Cart", count, total ? total + (partial ? " known" : "") : "");
    saveCart();
    drawCataloguePicks();
    drawPurchase();
    if (document.body.classList.contains("seller-mode")) drawSeller();
    drawSweep();
    scheduleGrid();
  };
  // All items: the list is the server's. Its cart buttons say what the cart holds.
  const catalogueGrid = boot.catalogue ? $("catalogue-grid") : null;
  const drawCataloguePicks = (scope = catalogueGrid) => {
    if (!scope) return;
    for (const button of scope.querySelectorAll("button[data-select-id]")) {
      const chosen = selected.get(selectionKey(button.dataset.selectToken));
      const on = chosen?.id === button.dataset.selectId;
      const label = on ? "In cart ✓" : chosen ? "Use this source" : "Add to cart";
      if (button.textContent !== label) button.textContent = label;
      button.setAttribute("aria-pressed", String(on));
      button.setAttribute("aria-label", `${on ? "Remove" : "Add"} token ${button.dataset.selectToken} ${on ? "from cart" : `from ${pandoCopy(button.dataset.venue)} to cart`}`);
      const level = catalogueTiles.get(button.dataset.selectToken)?.level;
      button.hidden = Boolean(level && blocksPurchase(level));
      button.disabled = button.hidden || cartLocked();
      button.closest(".token-tile").dataset.selected = on ? "1" : "0";
    }
  };
  // The tile's own level, from the server's list, for an NFT the cart's copy of the book does not hold.
  const tileLevel = (button) => {
    try {
      return storedLevel(JSON.parse(button.dataset.level));
    } catch {
      return null;
    }
  };
  catalogueGrid?.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // A tile opens the same sheet as on For sale. A modified click still opens the token's page.
    const card = target?.closest("a.card[data-token]");
    if (card && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) {
      event.preventDefault();
      try {
        const pairs = JSON.parse(card.dataset.traits ?? "null");
        if (Array.isArray(pairs) && pairs.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === "string"))) tileTraits.set(selectionKey(card.dataset.token), pairs);
      } catch {
        // No traits on the tile: the sheet says they have not been read.
      }
      const pick = card.closest(".token-tile")?.querySelector("button[data-select-id]");
      openSheet(pick?.dataset.selectId ?? null, { tokenId: card.dataset.token, level: pick ? tileLevel(pick) : null, owner: card.dataset.owner ?? null });
      return;
    }
    const button = target?.closest("button[data-select-id]");
    if (!button || button.disabled) return;
    // The cart's own copy of this listing or pool NFT, where its book holds one: it is the fresher.
    toggleLevel(findLevel(button.dataset.selectId) ?? tileLevel(button));
  });
  // A restored NFT that is no longer for sale leaves the cart, and the cart says so.
  const pruneRestored = () => {
    if (restored.size === 0 || cartLocked()) return;
    const feed = lastDepth.openSeaListings;
    const allOpenSeaRead = venueTools && openSeaFresh() && !openSeaPages.retained &&
      (openSeaPages.direct ? !openSeaPages.cursor : feed.nextCursor === null ||
        (feed.nextCursor && openSeaPages.seed === feed.nextCursor && !openSeaPages.cursor));
    let gone = 0;
    for (const [key, item] of [...selected]) {
      if (!restored.has(item.id)) continue;
      if (item.poolId) {
        const state = getState(item.poolId);
        if (!state.loaded) continue;
        const pool = pools.find(pool => pool.id === item.poolId);
        const held = pool?.status === "available" && state.tokens.some(token => !token.priorObservation && token.tokenId === key);
        if (!held && venueTools && (state.error || state.hasMore || venueTools.inventoryStatus(liquidity, item.version) !== "ok" ||
          (pool && (venueTools.floorInventoryCount(pool) !== state.tokens.filter(token => !token.priorObservation).length || (pool.inventoryNextCursor &&
          ((!vaultPages.direct && vaultPages.seed !== pool.inventoryNextCursor) || vaultPages.retained || vaultPages.cursor)))))) continue;
        restored.delete(item.id);
        if (!held) { selected.delete(key); gone += 1; }
      } else {
        const live = marketAsks().find((level) => level.id === item.id);
        if (live && !live.priorObservation) { selected.set(key, { ...live }); restored.delete(item.id); }
        // Every listing the book holds is on the page: this one is no longer among them.
        else if (asksExhausted && !(boot.operatorFee && item.source === "opensea" && (!allOpenSeaRead ||
          marketAsks().some(ask => ask.source === "opensea" && ask.tokenId === key && ask.currency === item.currency)))) {
          selected.delete(key); restored.delete(item.id); gone += 1;
        }
      }
    }
    if (gone === 0) return;
    restoredNote(`${fmtCount(gone)} ${gone === 1 ? "NFT from your earlier cart is" : "NFTs from your earlier cart are"} no longer for sale and ${gone === 1 ? "was" : "were"} removed.`);
    updateImpacts();
    drawSelection();
  };
  // Keep the current prefix until the replacement is complete. Refresh only
  // the visible range, then continue paging from its new cursor.
  const marketVenues = ["opensea", "punks", "native"];
  const expiredOpenSeaAsk = (ask, at) => ask.source === "opensea" && ask.expiresAt > 0 && ask.expiresAt * 1000 <= at;
  const readListingPage = (sort, limit, cursor, seq, filters = "") => {
    const params = new URLSearchParams(filters);
    if (!params.has("venue")) params.set("venue", marketVenues.join(","));
    params.set("limit", String(limit));
    params.set("sort", sort);
    params.set("cursor", cursor);
    params.set("seq", String(seq));
    return getJson(`${base}/items?${params}`, undefined, "no-store");
  };
  const readAsks = (count = PAGE_ROWS) => {
    if (asksLoading) return asksLoading;
    if (asksExhausted && !refreshSize) return Promise.resolve(true);
    asksFailedAt = 0;
    asksLoading = (async () => {
      const replace = refreshSize > 0 || asksCursor === "o:0";
      const seq = listingSeq;
      let cursor = replace ? "o:0" : asksCursor;
      const target = replace || count === Infinity ? count : current.asks.length + count;
      const asks = new Map((replace ? [] : current.asks).map((level) => [level.id, level]));
      try {
        do {
          const limit = Math.min(1000, target - asks.size);
          const page = await readListingPage(deskSort?.value ?? "low", limit, cursor, seq);
          if (checkedOpenSeaExpiry && page.data.some(ask => expiredOpenSeaAsk(ask, checkedOpenSeaExpiry))) {
            throw new Error("The book still returned an expired OpenSea listing.");
          }
          for (const level of page.data) asks.set(level.id, level);
          if (page.nextCursor && page.nextCursor === cursor) throw new Error("The listing page did not advance.");
          cursor = page.nextCursor;
        } while (cursor && asks.size < target);
        current = { ...current, asks: [...asks.values()] };
        asksCursor = cursor;
        asksExhausted = cursor === null;
        hasReadListings = true;
        refreshSize = 0;
        scheduleQuoteExpiry();
        return true;
      } catch {
        asksFailedAt = Date.now();
        return false;
      } finally {
        asksLoading = null;
        scheduleGrid();
        if (pendingRefreshSize) {
          const size = Math.max(pendingRefreshSize, current.asks.length);
          pendingRefreshSize = 0;
          refreshAsks(size);
        }
      }
    })();
    return asksLoading;
  };
  const refreshAsks = (size = isFiltered(filter) ? Infinity : visible) => {
    if (asksLoading) {
      pendingRefreshSize = Math.max(pendingRefreshSize, size);
      return;
    }
    refreshSize = size;
    void readAsks(size).then(pruneRestored);
  };
  const prefetchMore = () => readAsks(refreshSize || (isFiltered(filter) ? Infinity : PAGE_ROWS));
  const fetchAsks = async () => {
    while (asksLoading) if (!await asksLoading) return false;
    return readAsks(Infinity);
  };
  const getJson = async (url, signal, cache) => {
    const timeout = AbortSignal.timeout(25000);
    const response = await fetch(url, { cache, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? `Request failed (${response.status})`);
    return body;
  };
  const getState = (id) => {
    if (!poolStates.has(id)) poolStates.set(id, {
      expanded: false, loaded: false, loading: false, tokens: [], hasMore: false,
      requireUsableQuote: Boolean(venueTools),
      nextCursor: null, seenCursors: new Set(), error: "",
    });
    return poolStates.get(id);
  };
  const vaultPublication = () => liquidity?.checkedAt?.v4 ?? liquidity?.asOf;
  function observeVaultPages() {
    const v4 = pools.find(pool => pool.id === "v4");
    const fresh = venueTools.inventoryStatus(liquidity, "v4") === "ok";
    if (fresh) vaultPages.observe(v4?.inventoryNextCursor, Date.now(), true, vaultPublication());
    else vaultPages.pause();
    const state = getState("v4");
    if (state.baseTokens && (state.pagesEpoch !== vaultPages.epoch || state.pagesRows !== vaultPages.rows ||
        state.pagesCount !== vaultPages.rows.length || state.pagesRetained !== vaultPages.retained)) {
      state.tokens = venueTools.observedVaultTokens(state.baseTokens, vaultPages, fresh);
      state.pagesEpoch = vaultPages.epoch;
      state.pagesRows = vaultPages.rows;
      state.pagesCount = vaultPages.rows.length;
      state.pagesRetained = vaultPages.retained;
    }
  }
  function drawVenuePages() {
    const feed = lastDepth.openSeaListings;
    if (venueTools.openSeaInventoryCurrent(feed) && feed.nextCursor !== undefined) {
      openSeaPages.observe(feed.nextCursor, Date.now(), true, feed.validUntil);
    } else if (openSeaPages.direct) openSeaPages.observe(null, Date.now(), true, openSeaPages.publication);
    else openSeaPages.pause();
    observeVaultPages();
    const nativeNotice = venueTools.nativeHealthNotice(lastDepth.nativeOrderHealth);
    const nativeStatus = $("native-health-status");
    if (nativeStatus) {
      nativeStatus.textContent = nativeNotice;
      nativeStatus.hidden = !nativeNotice;
    }
    const notes = [venueTools.inventoryNotice(feed, liquidity, Date.now(), boot.venues)];
    if (listedNfts?.attempted) {
      const { pages, refreshFailed, busy } = listedNfts;
      const stale = pages.readAt && pages.readAt + 180_000 <= Date.now();
      const more = $("more-v4-listings");
      more.hidden = !pages.cursor || Boolean(stale) || refreshFailed;
      more.disabled = busy;
      more.textContent = pages.error ? "Retry next NFTX V4 listing page" : "Load more NFTX V4 listings";
      const refresh = $("refresh-v4-listings");
      refresh.hidden = !(pages.error || refreshFailed || stale);
      refresh.disabled = busy;
      if (refreshFailed || pages.error) notes.push("NFTX V4 listings could not be refreshed. Previously loaded listings may still be shown.");
      else if (stale) notes.push("NFTX V4 listing terms await refresh.");
      else if (busy) notes.push("Reading NFTX V4 listings…");
      else if (pages.cursor) notes.push("More NFTX V4 listings are available from the venue.");
    }
    for (const [id, label, pages] of [["opensea", "OpenSea listings", openSeaPages], ["v4", "NFTX V4 inventory", vaultPages]]) {
      const button = $("more-" + id);
      button.hidden = !pages.cursor || pages.paused;
      button.disabled = pages.busy;
      button.textContent = (pages.busy ? "Loading " : pages.error ? "Retry " : pages.restarting ? "Refresh " : "Load more ") + label;
      const restart = $("restart-" + id);
      restart.hidden = !(pages.error || (pages.direct && pages.paused));
      restart.disabled = pages.busy;
      if (pages.error) notes.push(`${label} could not be continued. Earlier rows are still shown.`);
      else if (pages.retained && pages.rows.length) notes.push(`Previously observed ${label} are shown until these pages are refreshed.`);
      else if (pages.cursor && !pages.paused) notes.push(`More ${label} are available from the venue.`);
    }
    const livePools = pools.filter(pool => {
      const local = getState(pool.id);
      return !liquidity?.tokens && (local.hasMore || local.error);
    });
    updateMarkup($("more-live-pools"), livePools.map(pool => {
      const local = getState(pool.id);
      notes.push(local.error ? `NFTX ${pool.id} inventory could not be read.` : `More NFTX ${pool.id} inventory is available.`);
      const button = (label, restart = false) => `<button class="btn" type="button" data-live-pool="${esc(pool.id)}"${restart ? ' data-restart="true"' : ""}${local.loading ? " disabled" : ""}>${label} NFTX ${esc(pool.id)} inventory</button>`;
      return button(local.error ? "Retry" : "Load more") + (local.error && local.nextCursor ? " " + button("Restart", true) : "");
    }).join(" "));
    const note = $("venue-read-status");
    note.textContent = notes.filter(Boolean).join(" ");
    note.hidden = !note.textContent;
    return note.textContent || nativeNotice;
  }
  async function readListedNfts(restart) {
    const load = listedNfts.load(async cursor => {
      const params = new URLSearchParams({ limit: "24" });
      if (cursor) params.set("cursor", cursor);
      const page = await getJson(base + "/nftx-v4-listings?" + params, undefined, "no-store");
      if (page.chainId !== boot.chainId || page.collection !== boot.address) throw new Error("Unexpected NFTX collection.");
      return page;
    }, restart);
    scheduleGrid();
    await load;
    scheduleGrid();
    scheduleQuoteExpiry();
  }
  if (venueTools) {
    if (listedNfts) {
      $("more-v4-listings").addEventListener("click", () => readListedNfts(false));
      $("refresh-v4-listings").addEventListener("click", () => readListedNfts(true));
    }
    $("more-live-pools").addEventListener("click", event => {
      const button = event.target.closest("button[data-live-pool]");
      if (button && !button.disabled) void loadPool(button.dataset.livePool, button.dataset.restart === "true").then(() => {
        visible += MORE_ROWS;
        drawGrid();
      });
    });
    for (const [id, pages, path] of [["opensea", openSeaPages, "/opensea-listings"], ["v4", vaultPages, "/liquidity/v4/tokens"]]) {
      const read = async restart => {
        const getPage = async cursor => {
          const params = new URLSearchParams({ limit: "100" });
          if (cursor) params.set("cursor", cursor);
          else if (pages === vaultPages) params.set("live", "1");
          const page = await getJson(base + path + "?" + params, undefined, "no-store");
          if (pages === openSeaPages ? page.chainId !== boot.chainId || page.collection !== boot.address : page.poolId !== "v4") {
            throw new Error("The venue returned another collection or pool.");
          }
          return pages === openSeaPages ? { ...page, data: page.data.map(row => ({ ...row, openSeaContinuation: true })) } : page;
        };
        const request = restart ? pages.restart(getPage, pages === openSeaPages ? lastDepth.openSeaListings?.validUntil : vaultPublication()) : pages.load(getPage);
        drawGrid();
        await request;
        if (!pages.error) visible += MORE_ROWS;
        drawGrid();
        if (pages === vaultPages) updateImpacts();
        void loadDepthAsks();
        if (sweepCount && !cartLocked()) void applySweep();
        scheduleQuoteExpiry();
      };
      $("more-" + id).addEventListener("click", () => read(false));
      $("restart-" + id).addEventListener("click", () => read(true));
    }
  }
  const impactLoader = new PoolImpactLoader({
    stateFor: getState,
    retainPendingPrice: !venueTools,
    request: async (id, quantity, signal) => {
      const result = await getJson(`${base}/liquidity/${encodeURIComponent(id)}/impact?quantity=${quantity}`, signal);
      if (result.chainId !== capabilities.chainId || result.collection !== capabilities.collection
        || typeof result.blockNumber !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(result.blockNumber)
        || result.feeCoverage !== (id === "v4" ? "collection-token-swap" : "targeted-redemption-and-swap")
        || result.basis !== (id === "v4" ? "v4-floor-token-swap" : "v2-targeted-redemption")
        || result.nftRedemptionSimulated !== false || typeof result.note !== "string" || !result.note || result.note.length > 800) {
        throw new Error("The pool returned an estimate for an unexpected collection or route. Refresh pools to retry.");
      }
      if (venueTools) {
        const pool = pools.find(pool => pool.id === id);
        if (!poolSweepable(pool) || venueTools.inventoryStatus(liquidity, pool.version) !== "ok" ||
            result.addedFeeWei !== "0" || result.currentUnitPriceWei !== pool.quote.takerWei) {
          throw new Error("The one-NFT comparison changed. Refresh pools to check the basket again.");
        }
        result.validUntil = Math.min(result.validUntil ?? 0, pool.quote.validUntil, venueTools.inventoryValidUntil(liquidity, pool.version));
      }
      return result;
    },
    onChange: () => drawSelection(),
    // The pool cards and an open item panel say "Reading…" from here, not from the schedule.
    onStart: () => drawGrid(),
  });
  const updateImpacts = (force = false) => {
    for (const id of poolStates.keys()) {
      if (!pools.some((pool) => pool.id === id && pool.status === "available")) {
        impactLoader.invalidate(id, "The vault is unavailable. Refresh pools to retry.");
      }
    }
    for (const pool of pools) {
      if (pool.status !== "available") continue;
      const picks = [...selected.values()].filter(item => item.poolId === pool.id);
      if (venueTools) {
        const state = getState(pool.id);
        state.requireBasket = picks.length > 0;
        if (!poolSweepable(pool) || pool.quote.kind !== "specific" || venueTools.inventoryStatus(liquidity, pool.version) !== "ok") {
          impactLoader.invalidate(pool.id, pool.quote?.reason ?? "A current one-NFT comparison is unavailable.");
          continue;
        }
        if (picks.length && (state.error || !picks.every(item => state.tokens.some(row => !row.priorObservation && row.tokenId === item.tokenId)))) {
          impactLoader.invalidate(pool.id, "Load the selected NFTs in the current inventory to compare basket prices.");
          continue;
        }
      }
      if (!supportsPoolImpact(capabilities, pool.id)) {
        impactLoader.invalidate(pool.id, capabilities.poolImpactNote);
        continue;
      }
      impactLoader.schedule(pool.id, picks.length, force);
    }
  };
  const loadPool = async (id, reset = false) => {
    const pool = pools.find((p) => p.id === id);
    if (!pool || pool.status !== "available") return;
    const state = getState(id);
    if (state.loading || (!reset && state.loaded && !state.hasMore && !state.error)) return;
    reset ||= state.retryReset === true;
    state.loading = true;
    state.error = "";
    // Before the first book snapshot, operator markets read one live page at a time.
    const source = liquidity;
    const tokens = reset ? [] : [...state.tokens];
    const ids = new Set(tokens.map(token => token.tokenId));
    const seen = reset ? new Set() : new Set(state.seenCursors);
    let cursor = reset ? null : state.nextCursor;
    let hasMore = false;
    try {
      do {
        const params = new URLSearchParams({ limit: "100" });
        if (cursor !== null) params.set("cursor", cursor);
        const body = await getJson(`${base}/liquidity/${encodeURIComponent(id)}/tokens?${params}`);
        if (body.poolId !== id || !Array.isArray(body.data)) throw new Error("The pool returned an unexpected inventory response.");
        for (const token of body.data) {
          if (typeof token.tokenId !== "string" || !/^\d{1,78}$/.test(token.tokenId)) throw new Error("The pool returned an invalid token ID.");
          const tokenId = selectionKey(token.tokenId);
          if (!ids.has(tokenId)) { ids.add(tokenId); tokens.push({ tokenId, ...(body.priorObservation ? { priorObservation: true } : {}) }); }
        }
        if (cursor !== null) seen.add(cursor);
        hasMore = body.hasMore === true;
        cursor = hasMore ? body.nextCursor : null;
        if (hasMore && (typeof cursor !== "string" || !cursor || seen.has(cursor))) throw new Error("The pool repeated an inventory page. Try refreshing it.");
      } while (!venueTools && hasMore && seen.size < 50);
      if (source !== liquidity) return;
      state.tokens = tokens;
      state.hasMore = hasMore;
      state.nextCursor = cursor;
      state.seenCursors = seen;
      state.loaded = true;
      state.retryReset = false;
    } catch (error) {
      if (source !== liquidity) return;
      state.error = `${state.loaded ? "The last inventory is shown. " : ""}${error.message}`;
      state.retryReset = reset;
    } finally {
      state.loading = false;
      if (venueTools && source === liquidity) updateImpacts();
      scheduleGrid();
    }
  };
  // Every price on the page stops at its time, by this page's clock, whether
  // or not the poll or the socket is answering: a pool's quote at its
  // validUntil (tiles, sweep, chart), an order at its expiresAt (the floor,
  // the Listings table, the grid). The page redraws at the next such moment.
  let quoteTimer = 0;
  function scheduleQuoteExpiry() {
    clearTimeout(quoteTimer);
    const now = Date.now();
    // /items returns the cheapest local OpenSea order per token and currency.
    // When it expires, a live runner-up may still be in the book. Re-read only
    // the local prefix already loaded. A failed read leaves its cursor and
    // venue continuation pages in place for the visitor's retry.
    if (venueTools && current.asks.some(ask => ask.expiresAt * 1000 > checkedOpenSeaExpiry && expiredOpenSeaAsk(ask, now))) {
      checkedOpenSeaExpiry = now;
      refreshAsks(current.asks.length);
    }
    const next = Math.min(
      ...pools.map((pool) => pool.quote?.validUntil).filter((at) => typeof at === "number" && at > now),
      depthNextExpiry(current, now) ?? Infinity,
      depthNextExpiry({ asks: depthAsks ?? [] }, now) ?? Infinity,
      depthNextExpiry(lastDepth, now) ?? Infinity,
      depthNextExpiry({ asks: openSeaPages?.rows ?? [] }, now) ?? Infinity,
      ...[openSeaPages?.readAt, vaultPages?.readAt, listedNfts?.pages?.readAt].filter(Boolean).map(at => at + 180_000).filter(at => at > now),
      ...(venueTools ? ["v2", "v4"].map(version => venueTools.inventoryValidUntil(liquidity, version)).filter(at => at > now) : []),
    );
    if (!Number.isFinite(next)) return;
    quoteTimer = setTimeout(() => {
      if (depthAsks?.some((level) => !livePoint(level))) {
        pricePages = new Map();
        void loadDepthAsks();
      }
      const wasRetained = vaultPages?.retained;
      draw(lastDepth, true);
      if (!wasRetained && vaultPages?.retained) updateImpacts();
      if (sweepCount > 0 && !cartLocked()) applySweep();
      drawSelection();
      scheduleQuoteExpiry();
    }, Math.min(next - now + 50, 2_147_000_000));
  }
  // Token IDs as the book listed them, replacing what each pool held.
  const applyLiquidity = (body) => {
    const priorV4 = pools.find(pool => pool.id === "v4");
    liquidity = body;
    pools = body.pools;
    if (venueTools && priorV4?.status === "available" && venueTools.inventoryStatus(liquidity, "v4") === "unavailable" &&
        !pools.some(pool => pool.id === "v4") && getState("v4").tokens.length) {
      pools = [...pools, { ...priorV4, quote: null }];
    }
    if (listedNfts && !listedNfts.attempted && (pools.some(pool => pool.id === "v4") || body.errors?.some(error => error.version === "v4"))) {
      void readListedNfts(true);
    }
    drawDeskStats(liveDepth(lastDepth));
    scheduleQuoteExpiry();
    for (const pool of pools) {
      const ids = body.tokens?.[pool.id];
      if (!Array.isArray(ids)) continue;
      const state = getState(pool.id);
      state.tokens = ids.filter((id) => typeof id === "string" && /^\d{1,78}$/.test(id)).map((id) => ({
        tokenId: selectionKey(id), ...(pool.priorInventoryAsOf === undefined ? {} : { priorObservation: true }),
      }));
      if (venueTools && pool.id === "v4") { state.baseTokens = state.tokens; state.pagesCount = -1; }
      state.loaded = true;
      state.hasMore = false;
      state.error = "";
    }
    if (venueTools) observeVaultPages();
  };
  const refreshPools = async () => {
    if (summaryLoading) return;
    summaryLoading = true;
    try {
      // Pools, their quotes (with validUntil) and the curves those quotes were
      // built from, in one response: one publication, never two mixed.
      const body = await getJson(`${base}/liquidity?include=tokens,curves`, undefined, venueTools ? "no-store" : undefined);
      if (!Array.isArray(body.pools) || !Array.isArray(body.errors)) throw new Error("The pool summary could not be read.");
      curves = Array.isArray(body.curves) ? body.curves : [];
      applyLiquidity(body);
      curvesLoaded = true;
      updateImpacts(true);
      drawSelection();
      if (sweepCount && !cartLocked() && sweepCount > sweepMax()) void applySweep();
      // A live read, before the book has a snapshot, carries no token IDs.
      if (!body.tokens) await Promise.allSettled(pools.map((pool) => loadPool(pool.id, true)));
    } catch {
      // Keep the last inventory visible while marking its totals unknown.
      liquidity = null;
      if (venueTools) {
        curves = [];
        updateImpacts();
      }
      drawDeskStats(liveDepth(lastDepth));
      curvesLoaded = true;
      drawSelection();
      if (sweepCount && !cartLocked() && sweepCount > sweepMax()) void applySweep();
    } finally {
      summaryLoading = false;
      if (refreshPublishedPools) {
        refreshPublishedPools = false;
        void refreshPools();
      }
    }
  };
  const findLevel = (id) => {
    const inCart = [...selected.values()].find((item) => item.id === id);
    if (inCart) return inCart;
    const listed = marketAsks().find((level) => level.id === id);
    if (listed) return listed;
    for (const pool of pools) {
      const token = getState(pool.id).tokens.find((item) => `${pool.id}:${item.tokenId}` === id);
      if (token) return poolLevel(pool, token.tokenId);
    }
    return null;
  };
  // A person who removes or re-routes an item the sweep added takes it over:
  // the sweep's count drops by one and it will not add that token again.
  const releaseSweepToken = (key) => {
    if (!sweepTokenIds.delete(key)) return;
    sweepSkip.tokens.add(key);
    sweepCount = Math.max(0, sweepCount - 1);
  };
  const toggleLevel = (level) => {
    if (cartLocked() || !level || level.tokenId === null) return;
    if (blocksPurchase(level) && selected.get(selectionKey(level.tokenId))?.id !== level.id) return;
    releaseSweepToken(selectionKey(level.tokenId));
    selected = selectItem(selected, { ...level });
    restoredNote("");
    invalidateCartReview();
    updateImpacts();
    drawSelection();
    if (sweepCount && !cartLocked() && (level.poolId || sweepCount > sweepMax())) void applySweep();
  };
  const toggleSelection = (id) => toggleLevel(findLevel(id));

  const checkout = $("checkout");
  const checkoutFooter = $("checkout-actions");
  const storage = (() => {
    try { return window.sessionStorage; }
    catch { return { getItem: () => null, setItem: () => { throw new Error("Session storage unavailable."); } }; }
  })();
  let revealedStep = "";
  let showPurchaseResult = false;
  const applyCartDelivery = (tokenIds, poolId, quantity) => {
    const bought = new Set(tokenIds.map(selectionKey));
    for (const id of bought) {
      selected.delete(id);
      if (sweepTokenIds.delete(id)) sweepCount = Math.max(0, sweepCount - 1);
    }
    // A random redeem leaves the cart by its count; the sweep's share first.
    if (quantity) {
      const pick = randomPicks.get(poolId);
      if (pick) {
        const fromSweep = Math.min(pick.sweep, quantity);
        pick.sweep -= fromSweep;
        sweepCount = Math.max(0, sweepCount - fromSweep);
        pick.manual = Math.max(0, pick.manual - (quantity - fromSweep));
        if (pick.manual + pick.sweep === 0) randomPicks.delete(poolId);
      }
    }
    return bought;
  };
  const purchaseQueue = new PurchaseQueue({
    // Buys OpenSea and Hub listings in one Seaport transaction when there are
    // two or more, NFTX pools one transaction each, where the collection
    // allows it (boot.purchases). It listens to the
    // wallet but never asks it for anything until the visitor presses a
    // purchase button; the header's button does the connecting. It has no
    // wallet until the header names one (followWallet below), so a restored
    // purchase asks nothing of window.ethereum before Connect.
    provider: null,
    storage,
    storageKey: `nft-hub:purchases:${boot.chainId}:${boot.address.toLowerCase()}`,
    collection: boot.address,
    quote: async (body) => {
      const response = await fetch(`${base}/purchases/quote`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        cache: "no-store", signal: AbortSignal.timeout(25000),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message ?? `The purchase could not be quoted (${response.status}).`);
      return data;
    },
    onChange: (queue) => {
      const step = `${queue.phase}:${queue.index}`;
      if (step !== revealedStep) {
        revealedStep = step;
        if (["confirming", "quoted", "paused", "uncertain", "complete"].includes(queue.phase) || (queue.phase === "ready" && queue.index > 0 && !queue.autoContinue)) {
          showPurchaseResult = queue.phase === "complete";
          setCartOpen(true);
        }
      }
      drawSelection();
    },
    onSuccess: (step, receipt) => {
      const hash = receipt.transactionHash.toLowerCase();
      if (boot.operatorFee && appliedReceipt === hash) return;
      const bought = applyCartDelivery(step.tokenIds, step.poolId, step.random);
      if (boot.operatorFee) {
        appliedReceipt = hash;
        saveCart();
      }
      current = { ...current, asks: current.asks.filter((level) => level.tokenId === null || !bought.has(selectionKey(level.tokenId))) };
      for (const state of poolStates.values()) state.tokens = state.tokens.filter((token) => !bought.has(selectionKey(token.tokenId)));
      updateImpacts(true);
      void refreshPools();
    },
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && (purchaseQueue.review || purchaseQueue.reviewing)) purchaseQueue.pauseSequence();
  });
  if (purchaseQueue.restored) {
    if (boot.operatorFee) {
      // Pre-snapshot carts saved only named tokens. Recover a still-active queue's
      // random counts and queued tokens while retaining selections outside it.
      if (!hasCartSnapshot && purchaseQueue.step) {
        for (const step of purchaseQueue.steps) {
          for (const item of step.items) {
            if (item.random) {
              const pick = randomPicks.get(item.poolId) ?? { manual: 0, sweep: 0 };
              pick.manual += item.random;
              randomPicks.set(item.poolId, pick);
            } else if (!selected.has(selectionKey(item.tokenId))) selected.set(selectionKey(item.tokenId), item);
          }
        }
      }
      // Queue persistence precedes the cart write. Replay each unapplied receipt
      // once, including partial delivery, without replacing the rest of the cart.
      const receipts = purchaseQueue.receipts;
      // A failed queue write can leave a verified delivery recorded in the cart
      // while the queue still holds that transaction as pending.
      const alreadyDelivered = appliedReceipt && purchaseQueue.pending?.hash?.toLowerCase() === appliedReceipt;
      if (!alreadyDelivered && (hasCartSnapshot || purchaseQueue.step)) {
        const last = receipts.findIndex(receipt => receipt.hash.toLowerCase() === appliedReceipt);
        for (let i = last + 1; i < receipts.length; i++) {
          const step = purchaseQueue.steps[i];
          applyCartDelivery(receipts[i].tokenIds, step?.poolId, Math.min(step?.random ?? 0, receipts[i].tokenIds.length));
        }
      }
      // A completed legacy queue has no way to distinguish later manual edits.
      if (!alreadyDelivered && receipts.length) appliedReceipt = receipts.at(-1).hash.toLowerCase();
      saveCart();
    } else {
      const remaining = purchaseQueue.remainingItems;
      selected = new Map(remaining.filter((item) => item.random === undefined).map((item) => [selectionKey(item.tokenId), item]));
      for (const item of remaining) {
        if (item.random === undefined) continue;
        const pick = randomPicks.get(item.poolId) ?? { manual: 0, sweep: 0 };
        pick.manual += item.random;
        randomPicks.set(item.poolId, pick);
      }
    }
  }
  const queueable = (item) => checkoutQueueable(capabilities, item);
  const queueItems = () => [...selected.values()].filter(item => queueable(item) && !blocksPurchase(item));
  // The cart's random V2 lines, as purchase items: a count per vault, no token IDs.
  const randomItems = () => [...randomPicks].map(([poolId, pick]) => ({
    id: `random:${poolId}`, source: "nftx", poolId, version: pools.find((pool) => pool.id === poolId)?.version ?? "v2", random: pick.manual + pick.sweep,
  })).filter((item) => item.random > 0 && item.version === "v2");
  // The sweep's "N from vault" V4 lines name no NFTs, and a V4 purchase must.
  // Every NFT a V4 vault holds costs the same floor price, so at review each
  // line becomes that many of the vault's NFTs, which the cart then shows.
  const claimUnits = () => {
    let claimed = 0;
    for (const [poolId, pick] of unitPicks) {
      const pool = pools.find((item) => item.id === poolId);
      if (!pool || !supportsNftxPurchase(capabilities, { source: "nftx", poolId })) continue;
      const free = getState(poolId).tokens.filter((token) => !token.priorObservation && !selected.has(selectionKey(token.tokenId))).slice(0, pick.sweep);
      for (const token of free) {
        const key = selectionKey(token.tokenId);
        selected.set(key, { ...poolLevel(pool, token.tokenId) });
        sweepTokenIds.add(key);
        claimed += 1;
      }
      unitPicks.delete(poolId);
    }
    if (claimed) {
      invalidateCartReview();
      updateImpacts();
    }
  };
  const drawPurchase = () => {
    const items = [...selected.values()];
    const randoms = randomItems();
    const units = [...unitPicks].filter(([, pick]) => pick.sweep > 0).map(([poolId, pick]) => ({ source: "nftx", poolId, quantity: pick.sweep }));
    const forQueue = [...items.filter(item => queueable(item) && observationUsable(item)), ...randoms.filter(queueable), ...units.filter(queueable)];
    const showQueue = Boolean(boot.purchases) && (forQueue.length > 0 || purchaseQueue.steps.length > 0 || purchaseQueue.receipts.length > 0 || Boolean(purchaseQueue.pending));
    const pooled = items.filter((item) => item.source === "nftx" && !queueable(item)).length
      + randoms.filter((item) => !queueable(item)).reduce((sum, item) => sum + item.random, 0)
      + units.filter((item) => !queueable(item)).reduce((sum, item) => sum + item.quantity, 0);
    const details = showQueue ? checkoutDetails(purchaseQueue) : "";
    checkout.hidden = details === "";
    if (details) updateMarkup(checkout, details);
    const leftOut = pooled ? `<p class="note">${pooled} NFTX ${pooled === 1 ? "item is" : "items are"} left out because their pools are unavailable for checkout.</p>` : "";
    const footer = showQueue ? `<div class="purchase-queue">${checkoutActions(purchaseQueue, { hasSelection: forQueue.length > 0 })}${leftOut}</div>`
      // Earlier queue work on a collection that no longer buys keeps its evidence.
      : !boot.purchases && (purchaseQueue.locked || purchaseQueue.pending) ? (cartExtension?.earlierPurchase(items, purchaseQueue) ?? unavailableCheckout(purchaseQueue))
      : items.length === 0 && randoms.length === 0 && units.length === 0 ? ""
      : `<p class="purchase-status" role="status">${!boot.purchases ? esc(pandoCopy(capabilities.reason)) : "Add a listing or an NFT from a pool available for checkout."}</p>`;
    updateMarkup(checkoutFooter, footer);
    checkoutFooter.hidden = footer === "";
    cartExtension?.draw(items, purchaseQueue, updateMarkup);
    const tracking = purchaseQueue.locked;
    updateChartsAvailability();
    const extraAction = cartExtension?.action;
    cart.classList.toggle("tracking-purchase", cartLocked() || showPurchaseResult);
    cartToggle.dataset.queue = tracking || extraAction ? "1" : "0";
    cartToggle.dataset.wait = purchaseQueue.pending?.hash || extraAction?.hash ? "1" : "0";
    cartToggle.dataset.need = ["confirming", "quoted", "paused", "uncertain"].includes(purchaseQueue.phase) ? "1" : "0";
    if (tracking || extraAction) {
      const heading = tracking ? checkoutFooter.querySelector(".checkout-action-heading > span")?.textContent ?? "Checkout" : extraAction.heading;
      const action = tracking ? checkoutFooter.querySelector(".purchase-primary button")?.textContent
        || checkoutFooter.querySelector(".purchase-status")?.textContent || "Track purchase" : extraAction.label;
      cartToggle.querySelector(".strip b").textContent = heading;
      cartToggle.querySelector(".strip span").textContent = action;
      cartToggle.setAttribute("aria-label", `${heading}. ${action}`);
    } else cartToggle.removeAttribute("aria-label");
  };
  // The purchase queue's buttons, in the cart's footer and its details.
  $("cart").addEventListener("click", async (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-purchase-action]") : null;
    if (!button || button.disabled) return;
    const action = button.dataset.purchaseAction;
    if (!boot.purchases && action !== "edit") return;
    try {
      if (action === "connect") {
        // The header's button connects; the queue then reads the account it was given.
        if (document.documentElement.dataset.wallet) await purchaseQueue.refreshWallet(false);
        else $("wallet-button")?.click();
      } else if (action === "switch") await purchaseQueue.switchToEthereum();
      else if (action === "begin") {
        claimUnits();
        purchaseQueue.begin([...queueItems(), ...randomItems().filter(queueable)]);
        await purchaseQueue.prepareSequence();
      } else if (action === "quote") await purchaseQueue.prepareSequence();
      else if (action === "confirm") await (purchaseQueue.review ? purchaseQueue.confirmSequence() : purchaseQueue.confirm());
      else if (action === "receipt") await purchaseQueue.checkReceipt();
      else if (action === "discard-unsent") await purchaseQueue.discardUnsent($("purchase-checked-wallet")?.checked === true);
      else if (action === "track") await purchaseQueue.trackHash(String($("purchase-hash")?.value ?? "").trim());
      else if (action === "recover") $("purchase-hash")?.focus();
      else if (action === "pause-auto") purchaseQueue.pauseSequence();
      else if (action === "edit") purchaseQueue.edit();
    } catch (error) {
      purchaseQueue.notice = error instanceof Error ? error.message : String(error);
    }
    drawSelection();
  });
  const cart = $("cart");
  const cartToggle = $("cart-toggle");
  const mobileCart = matchMedia("(max-width: 900px), (max-height: 600px)");
  const root = document.documentElement;
  const market = $("market-column");
  const marketToggle = document.querySelector("[data-market-toggle]");
  const marketClose = market.querySelector(".market-close");
  const backdrop = $("cart-backdrop");
  const dockedMarket = matchMedia("(min-width: 1280px) and (min-height: 601px)");
  let panelOpen = false;
  let modal = null;
  const inerted = new Set();

  function updateChartsAvailability() {
    marketToggle.disabled = mobileCart.matches && purchaseQueue.locked;
  }

  function updatePanels() {
    updateChartsAvailability();
    if (marketToggle.disabled) panelOpen = false;
    const cartOpen = cart.dataset.open === "1";
    const chartsOpen = dockedMarket.matches ? root.dataset.marketPreference !== "closed" : panelOpen;
    root.dataset.market = chartsOpen ? "open" : "closed";
    cartToggle.setAttribute("aria-expanded", String(cartOpen));
    marketToggle.setAttribute("aria-expanded", String(chartsOpen));
    const nextModal = mobileCart.matches ? cartOpen ? cart : chartsOpen ? market : null : null;
    for (const element of inerted) element.inert = false;
    inerted.clear();
    cart.inert = !cartOpen;
    market.inert = !chartsOpen || cartOpen;
    for (const panel of [cart, market]) {
      panel.setAttribute("role", panel === nextModal ? "dialog" : "complementary");
      if (panel === nextModal) panel.setAttribute("aria-modal", "true");
      else panel.removeAttribute("aria-modal");
    }
    modal = nextModal;
    backdrop.hidden = !modal;
    document.body.classList.toggle("cart-open", Boolean(modal));
    if (modal) {
      for (let branch = modal; branch !== document.body; branch = branch.parentElement) {
        for (const sibling of branch.parentElement.children) {
          if (sibling === branch || sibling === backdrop || sibling.matches("dialog") || sibling.inert) continue;
          sibling.inert = true;
          inerted.add(sibling);
        }
      }
    }
  }

  function setCartOpen(open, restoreFocus = false) {
    const wasOpen = cart.dataset.open === "1";
    if (open) panelOpen = false;
    cart.dataset.open = open ? "1" : "0";
    updatePanels();
    if (open && !wasOpen) $("cart-close").focus({ preventScroll: true });
    if (!open && restoreFocus) cartToggle.focus({ preventScroll: true });
    if (!open && wasOpen && showPurchaseResult) {
      showPurchaseResult = false;
      drawSelection();
    }
  }

  function setChartsOpen(open) {
    if (open && mobileCart.matches && purchaseQueue.locked) return;
    if (dockedMarket.matches) {
      root.dataset.marketPreference = open ? "open" : "closed";
      try { localStorage.setItem("nft-hub:market", root.dataset.marketPreference); } catch {}
    } else {
      if (open) setCartOpen(false);
      panelOpen = open;
    }
    updatePanels();
    (open && !dockedMarket.matches ? marketClose : marketToggle).focus({ preventScroll: true });
  }
  marketToggle.addEventListener("click", () => setChartsOpen(root.dataset.market !== "open"));
  marketClose.addEventListener("click", () => setChartsOpen(false));
  cartToggle.addEventListener("click", () => setCartOpen(cart.dataset.open !== "1", true));
  $("cart-close").addEventListener("click", () => setCartOpen(false, true));
  backdrop.addEventListener("click", () => modal === cart ? setCartOpen(false, true) : setChartsOpen(false));
  mobileCart.addEventListener("change", () => {
    updatePanels();
    if (modal && !modal.contains(document.activeElement)) {
      (modal === cart ? $("cart-close") : marketClose).focus({ preventScroll: true });
    }
  });
  dockedMarket.addEventListener("change", () => { panelOpen = false; updatePanels(); });
  window.addEventListener("storage", (event) => { if (event.key === "nft-hub:market") updatePanels(); });
  document.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && (cart.dataset.open === "1" || panelOpen)) {
      event.preventDefault();
      if (cart.dataset.open === "1") setCartOpen(false, true);
      else setChartsOpen(false);
    } else if (event.key === "Tab" && modal) {
      const controls = [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], summary, [tabindex="0"]')]
        .filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
        event.preventDefault(); first?.focus();
      }
    }
  });
  setCartOpen(purchaseQueue.locked);

  function drawBarCart(name, count, total) {
    const output = $("cart-button-count");
    if (output.textContent !== fmtCount(count)) {
      output.textContent = fmtCount(count);
      cartToggle.classList.remove("bump");
      requestAnimationFrame(() => cartToggle.classList.add("bump"));
    }
    cartToggle.dataset.has = count ? "1" : "0";
    cartToggle.querySelector("[data-cart-button-name]").textContent = name;
    $("cart-button-total").textContent = total;
  }

  let refreshPublishedPools = false;
  const drawDeskStats = (depth) => {
    const stats = collectionStats(depth, boot, liquidity);
    updateMarkup($("stats"), stats.markup);
    const count = document.querySelector("[data-sale-count]");
    if (count) {
      if (boot.operatorFee) {
        updateMarkup(count, stats.figures.sale);
        return;
      }
      count.textContent = stats.saleCount === null ? "—" : fmtCount(stats.saleCount);
      // The dash is named as unread, as the server draws it (render.js UNREAD_COUNT).
      if (stats.saleCount === null) { count.setAttribute("aria-label", "Not read yet"); count.title = "This count has not been read yet"; }
      else { count.removeAttribute("aria-label"); count.removeAttribute("title"); }
    }
  };
  const draw = (depth, force = false, message = null, reconnectSnapshot = false) => {
    if (!force) {
      const changed = message?.listingWindowChanged || marketListingsChanged(lastDepth, depth, message?.events, current.asks, reconnectSnapshot);
      current = { ...depth, asks: current.asks };
      if (changed) {
        listingSeq = depth.seq;
        pricePages = new Map();
        refreshAsks();
        void loadDepthAsks();
        if (sweepCount && !cartLocked()) void applySweep();
      }
      if (venueTools && depth.observedInventory?.asOf && depth.observedInventory.asOf !== liquidity?.asOf) {
        if (summaryLoading) refreshPublishedPools = true;
        else void refreshPools();
      }
    }
    let releasedPool = false;
    for (const [venue, spentAt] of unknownPoolSpendAt) {
      if (depth.seq <= spentAt) continue;
      unknownPoolSpendAt.delete(venue);
      releasedPool = true;
    }
    lastDepth = depth;
    // The floor and the Listings table show only what is still valid by this page's clock.
    const shown = liveDepth(depth);
    const next = signature(shown);
    scheduleQuoteExpiry();
    if (next === drawn && !force && !releasedPool) return;
    drawn = next;
    if (boot.catalogue && walletAccount) drawSeller();
    drawGrid();
    $("asks").innerHTML = depthRows(shown.asks.filter(openSeaUsable).slice(0, 12), "ask", boot);
    $("bids").innerHTML = depthRows(shown.bids.slice(0, 12), "bid", boot);
    $("sell-status").textContent = sellSourceNote(shown.sellSources);
    drawDeskStats(shown);
  };
  const ownedTab = document.querySelector("[data-owned-tab]");
  const ownershipNote = ownedTab ? PARTIAL_OWNERSHIP_NOTE : UNINDEXED_OWNERSHIP_NOTE;
  const sweepHost = $("sweep");
  $("sweep-ownership").textContent = ownershipNote;
  const sweepRange = $("sweep-range");
  const sweepSteps = [...sweepHost.querySelectorAll("[data-sweep-step]")];
  const marketLayout = document.querySelector(".market-layout");
  const placeBar = () => {
    const bar = sweepHost.getBoundingClientRect();
    const layout = marketLayout.getBoundingClientRect();
    root.style.setProperty("--bar-h", `${bar.height}px`);
    root.style.setProperty("--edge", `${Math.max(0, root.clientWidth - layout.right)}px`);
    root.style.setProperty("--side-top", `${Math.min(Math.max(76, layout.top), Math.max(76, bar.top - 180))}px`);
  };
  const barSpace = new ResizeObserver(placeBar);
  barSpace.observe(sweepHost);
  barSpace.observe(document.querySelector(".col-head"));
  barSpace.observe(marketLayout);
  window.addEventListener("resize", placeBar);
  let barFrame = 0;
  window.addEventListener("scroll", () => {
    if (barFrame) return;
    barFrame = requestAnimationFrame(() => {
      barFrame = 0;
      placeBar();
    });
  }, { passive: true });
  placeBar();
  // A V4 vault's sweep price follows its stored curve (NFTX's quotes for
  // each quantity), after the vault's NFTs already in the cart. Without a
  // curve it is the unit estimate its tile shows, for one NFT only.
  const tileUnit = (pool, quantity = poolQuantity(pool.id)) =>
    sweepTileUnit(pool, getState(pool.id), curves, quantity, Boolean(venueTools));
  // The depth chart reads the whole book, not the filters or the cart: the
  // cheapest 100 NFTs in the order the sweep would buy them, and every
  // collection offer.
  // Only a pool whose quote is usable is swept or charted (render.js):
  // never a thin, stale, pending or unquoted one, and never at spot.
  const sweepable = pool => canSweepPool(pool, liquidity, Boolean(venueTools));
  const depthHost = $("depth");
  const depthChart = depthHost ? depthView(depthHost) : null;
  // Start with a price-ordered prefix for the chart. The sweep can extend it
  // past that prefix when filters, ownership or cart picks exclude cheap NFTs.
  let depthAsks = null;
  let pricePages = new Map();
  const pricedListing = (level) => pricedSweepListing(level, openSeaUsable);
  const readPriceAsks = async (count, matches = pricedListing, filters = "") => {
    const seq = listingSeq;
    const pages = pricePages;
    if (!pages.has(filters)) pages.set(filters, new Map());
    const listingPages = pages.get(filters);
    const asks = [];
    const tokens = new Set();
    let cursor = "o:0";
    while (cursor && tokens.size < count && pages === pricePages && pages.get(filters) === listingPages) {
      if (!listingPages.has(cursor)) {
        const key = cursor;
        listingPages.set(key, readListingPage("low", key === "o:0" ? SWEEP_MAX : 1000, key, seq, filters).catch((error) => {
          listingPages.delete(key);
          throw error;
        }));
      }
      const page = await listingPages.get(cursor);
      for (const ask of page.data) {
        if (tokens.has(ask.tokenId) || !matches(ask)) continue;
        tokens.add(ask.tokenId);
        asks.push(ask);
      }
      if (page.nextCursor === cursor) throw new Error("The listing page did not advance.");
      cursor = page.nextCursor;
    }
    if (!openSeaPages?.rows.length || openSeaPages.retained) return asks.slice(0, count);
    const scope = filterFromParams(new URLSearchParams(filters));
    const query = itemQueryMatcher(scope.q, id => marketAsks().some(row => row.tokenId === id));
    const extra = openSeaPages.rows.filter(ask => matches(ask) && itemMatches(ask, traitsOf(ask.tokenId), scope, "", null, query));
    const eligible = venueTools.withOpenSeaPages(asks, extra);
    eligible.sort((a, b) => BigInt(a.takerWei) < BigInt(b.takerWei) ? -1 : BigInt(a.takerWei) > BigInt(b.takerWei) ? 1 : 0);
    tokens.clear();
    return eligible.filter(ask => {
      if (tokens.has(ask.tokenId)) return false;
      tokens.add(ask.tokenId);
      return true;
    }).slice(0, count);
  };
  const loadDepthAsks = async () => {
    if (!depthChart) return;
    const pages = pricePages;
    try {
      const asks = await readPriceAsks(SWEEP_MAX);
      if (pages !== pricePages) return;
      depthAsks = asks;
      drawDepth();
      drawSweep();
      scheduleQuoteExpiry();
    } catch {
      if (!depthAsks && pages === pricePages) depthChart.showStatus("Listings could not be read.");
    }
  };
  drawDepth = () => {
    if (!depthChart || !depthAsks) return;
    const units = new Map();
    for (const pool of pools) {
      if (pool.version !== "v4" || !sweepable(pool)) continue;
      const unit = tileUnit(pool, 0);
      if ((unit.priceWei !== null || unit.totalsWei) && unit.available > 0) units.set(pool.id, unit);
    }
    const plan = planSweep({
      asks: depthAsks.filter(pricedListing),
      curves: curves.filter((curve) => pools.some((pool) => pool.id === curve.poolId && sweepable(pool))),
      count: SWEEP_MAX,
      units,
    });
    depthChart.redraw(depthSeries(plan.steps, liveDepth(current).bids ?? []));
  };
  void loadDepthAsks();
  const sweepIsWaiting = () => {
    if (sweepReady) return false;
    if (!curvesLoaded) return true;
    const v4Pending = pools.some((pool) => pool.version === "v4" && pool.status === "available"
      && supportsPoolImpact(capabilities, pool.id) && getState(pool.id).impactLoading === true);
    if (v4Pending) return true;
    sweepReady = true;
    return false;
  };
  const manualPoolQuantity = (poolId) => [...selected.entries()].filter(([key, item]) => item.poolId === poolId && !sweepTokenIds.has(key)).length;
  const sweepTileUnitFor = (pool) => tileUnit(pool, manualPoolQuantity(pool.id));
  const sweepCapKey = () => JSON.stringify([
    listingSeq, current.asks.length, asksExhausted, openSeaPages?.rows.length ?? 0, openSeaPages?.retained ?? false,
    liquidity?.asOf ?? 0, curves.map((curve) => `${curve.poolId}:${curve.kind}:${curve.totalsWei?.length ?? 0}:${curve.asOf ?? 0}`),
    filter, walletAccount, heldIds.size,
    [...selected.entries()].filter(([key]) => !sweepTokenIds.has(key)).map(([, item]) => item.id).sort(),
    [...randomPicks].map(([id, pick]) => [id, pick.manual]),
    [...sweepSkip.tokens].sort(), [...sweepSkip.pools].sort(),
  ]);
  let sweepShortCap = null;
  const sweepMax = () => {
    const traitBound = needsTraits(filter);
    const venueShown = (venue) => filter.venues.length === 0 || filter.venues.includes(venue);
    const inputs = sweepPoolInputs(pools, curves, liquidity, { operator: Boolean(venueTools), tileUnit: sweepTileUnitFor, venueShown, traitBound });
    const venues = filter.venues.filter((venue) => marketVenues.includes(venue));
    const marketIncluded = venues.length > 0 || filter.venues.length === 0;
    const manual = new Set([...selected.keys()].filter((key) => !sweepTokenIds.has(key)));
    const skipTokens = new Set([...manual, ...sweepSkip.tokens]);
    let knownAsks = null;
    if (!marketIncluded) {
      knownAsks = [];
    } else if (asksExhausted || (!isFiltered(filter) && depthAsks !== null && depthAsks.length < SWEEP_MAX)) {
      const sourceAsks = asksExhausted ? marketAsks() : depthAsks;
      const near = filter.like ? likenessTo(filter.like) : null;
      const matchesQuery = filter.q.trim() ? itemQueryMatcher(filter.q, (id) => sourceAsks.some((row) => row.tokenId === id)) : undefined;
      knownAsks = sourceAsks.filter((level) => {
        if (!pricedListing(level) || excludesBuyer(level, walletAccount, heldIds) || isMine(level.tokenId)) return false;
        const key = selectionKey(level.tokenId);
        if (skipTokens.has(key)) return false;
        if (!itemMatches(level, traitsOf(key), filter, "", null, matchesQuery)) return false;
        return !near || (key !== filter.like && (near(key)?.score ?? 0) > 0);
      });
    }
    const max = sweepLimit({
      asks: knownAsks,
      ...inputs,
      randomStart: new Map([...randomPicks].map(([poolId, pick]) => [poolId, pick.manual])),
      skipTokens,
      skipPools: sweepSkip.pools,
    });
    if (sweepShortCap && sweepShortCap.key === sweepCapKey()) return Math.min(max, sweepShortCap.max);
    return max;
  };
  const drawSweep = () => {
    let total = 0n;
    let complete = true;
    const listingCounts = new Map();
    const claimedUnits = new Map();
    for (const key of sweepTokenIds) {
      const level = selected.get(key);
      if (level?.takerWei) total += BigInt(level.takerWei);
      if (!level) continue;
      if (level.source === "nftx") {
        const version = level.version ?? "v4";
        claimedUnits.set(version, (claimedUnits.get(version) ?? 0) + 1);
      } else {
        const source = level.source || "native";
        listingCounts.set(source, (listingCounts.get(source) ?? 0) + 1);
      }
    }
    const random = [];
    for (const [poolId, pick] of randomPicks) {
      if (!pick.sweep) continue;
      const curve = randomCurve(curves, poolId);
      const cost = curve ? curveCost(curve.totalsWei, pick.manual, pick.sweep) : null;
      if (cost === null) complete = false;
      else total += cost;
      random.push({ version: curve?.version ?? "v2", quantity: pick.sweep });
    }
    const units = [];
    for (const pick of unitPicks.values()) {
      const cost = unitCost(pick);
      if (cost === null) complete = false;
      else total += cost;
      units.push({ version: pick.version, quantity: pick.sweep, estimated: pick.estimated, curve: Array.isArray(pick.totalsWei) });
    }
    for (const [version, quantity] of claimedUnits) {
      units.push({ version, quantity, curve: true });
    }
    const sourceOrder = ["native", "opensea", "punks"];
    const listings = [
      ...sourceOrder.filter((source) => listingCounts.has(source)),
      ...[...listingCounts.keys()].filter((source) => !sourceOrder.includes(source)),
    ].map((source) => ({ source, quantity: listingCounts.get(source) }));
    const listingTotal = listings.reduce((sum, item) => sum + item.quantity, 0);
    const added = listingTotal + random.reduce((sum, item) => sum + item.quantity, 0) + units.reduce((sum, item) => sum + item.quantity, 0);
    const max = sweepMax();
    const sliderMax = cartLocked() || sweepPending ? Math.max(max, sweepCount) : max;
    if (sweepRange.max !== String(sliderMax)) sweepRange.max = String(sliderMax);
    $("sweep-count").textContent = String(sweepCount);
    $("sweep-summary").textContent = `${fmtEth(total)} ${shownCurrency("ETH")}${complete ? "" : " known"}`;
    if (document.activeElement !== sweepRange || Number(sweepRange.value) !== sweepCount) sweepRange.value = String(sweepCount);
    const waiting = sweepIsWaiting();
    sweepRange.disabled = waiting || cartLocked() || (sliderMax === 0 && sweepCount === 0);
    for (const button of sweepSteps) button.disabled = waiting || cartLocked()
      || (button.dataset.sweepStep === "-1" ? sweepCount === 0 : sweepCount >= sliderMax);
    const detail = $("sweep-detail-text");
    $("sweep-ownership").hidden = !sweepCount || !sweepOwnershipPartial;
    let text;
    if (sweepPending) text = "Reading listings and checking eligibility…";
    else if (sweepError) text = sweepError;
    else if (waiting) text = "Reading vault prices… The sweep starts once the V2 curve and V4 estimate have loaded.";
    else if (cartLocked()) text = "The cart is locked while a purchase review is open.";
    else if (sweepCount === 0 && max === 0) text = isFiltered(filter) ? "No matching items are available to sweep." : "No items are available to sweep right now.";
    else if (sweepCount === 0 && isFiltered(filter)) text = `Adds the cheapest next item that matches your filters${needsTraits(filter) ? ": marketplace listings only, since pool NFTs are priced one at a time" : ""}. Fills the cart; nothing is bought.`;
    else if (sweepCount === 0) text = "Adds the cheapest next item across listings and pools with usable quotes. Fills the cart; nothing is bought.";
    else {
      text = sweepBreakdown({ random, units, listings });
      const flat = units.filter((unit) => !unit.curve);
      if (flat.length) text += `. V4 adds one NFT at the tile's ${flat.every((unit) => unit.estimated) ? "unit estimate" : "spot price"} until its curve has loaded`;
      if (added < sweepCount) text += `. Only ${fmtCount(added)} available`;
      text += ".";
    }
    if (detail.textContent !== text) detail.textContent = text;
  };
  const applySweep = async () => {
    const request = ++sweepRequest;
    const pages = pricePages;
    const account = walletAccount;
    let asks = [];
    let ownershipPartial = false;
    const chosenFilter = filter;
    const near = chosenFilter.like ? likenessTo(chosenFilter.like) : null;
    sweepError = "";
    sweepPending = sweepCount > 0;
    if (sweepPending) {
      drawSweep();
      try {
        const venues = chosenFilter.venues.filter((venue) => marketVenues.includes(venue));
        if (venues.length || !chosenFilter.venues.length) {
          // Apply likeness locally so its ranking cannot reorder a price sweep.
          const filters = filterToParams({ ...chosenFilter, venues, like: "", owner: "" }).toString();
          const owned = await holdingsReader?.ownedIds();
          ownershipPartial = Boolean(account && !owned?.complete);
          if (request !== sweepRequest) return;
          const manual = new Set([...selected.keys()].filter((key) => !sweepTokenIds.has(key)));
          asks = await readPriceAsks(sweepCount, (level) => {
            if (!pricedListing(level) || excludesBuyer(level, account, owned?.ids) || isMine(level.tokenId)) return false;
            const key = selectionKey(level.tokenId);
            if (manual.has(key) || sweepSkip.tokens.has(key)) return false;
            // The paginated search already resolved token-ID priority against the whole book.
            if (!itemMatches(level, traitsOf(key), chosenFilter, "q")) return false;
            return !near || (key !== chosenFilter.like && (near(key)?.score ?? 0) > 0);
          }, filters);
        }
        if (request !== sweepRequest || pages !== pricePages || account !== walletAccount) return;
        if (cartLocked()) {
          sweepPending = false;
          drawSweep();
          return;
        }
      } catch (error) {
        if (request === sweepRequest && account === walletAccount) {
          sweepError = error.message;
          sweepOwnershipPartial = ownershipPartial;
          sweepPending = false;
          drawSweep();
        }
        return;
      }
    }
    sweepPending = false;
    sweepOwnershipPartial = ownershipPartial;
    for (const key of sweepTokenIds) selected.delete(key);
    sweepTokenIds = new Set();
    for (const [poolId, pick] of randomPicks) {
      pick.sweep = 0;
      if (!pick.manual) randomPicks.delete(poolId);
    }
    unitPicks.clear();
    if (sweepCount === 0) {
      sweepSkip.tokens.clear();
      sweepSkip.pools.clear();
    }
    // The sweep takes what the filters show. A trait or text filter leaves
    // only listings: a random redeem or a vault's unit price cannot honour it.
    const traitBound = needsTraits(filter);
    const venueShown = (venue) => filter.venues.length === 0 || filter.venues.includes(venue);
    const inputs = sweepPoolInputs(pools, curves, liquidity, { operator: Boolean(venueTools), tileUnit, venueShown, traitBound });
    const plan = planSweep({
      asks: asks.filter(pricedListing),
      ...inputs,
      count: sweepCount,
      randomStart: new Map([...randomPicks].map(([poolId, pick]) => [poolId, pick.manual])),
      skipTokens: new Set([...selected.keys(), ...sweepSkip.tokens]),
      skipPools: sweepSkip.pools,
    });
    for (const level of plan.listings) {
      const key = selectionKey(level.tokenId);
      selected.set(key, { ...level });
      sweepTokenIds.add(key);
    }
    for (const [poolId, quantity] of plan.random) {
      const pick = randomPicks.get(poolId) ?? { manual: 0, sweep: 0 };
      pick.sweep = quantity;
      randomPicks.set(poolId, pick);
    }
    for (const [poolId, quantity] of plan.units) {
      const unit = inputs.units.get(poolId);
      unitPicks.set(poolId, { sweep: quantity, priceWei: unit.priceWei, version: unit.version, estimated: unit.estimated, totalsWei: unit.totalsWei, start: unit.start });
    }
    if (plan.short) {
      sweepCount = plan.steps.length;
      sweepShortCap = { key: sweepCapKey(), max: plan.steps.length };
    } else if (sweepShortCap && (sweepShortCap.key !== sweepCapKey() || plan.steps.length > sweepShortCap.max)) {
      sweepShortCap = null;
    }
    drawSelection();
  };
  deskSort?.addEventListener("change", () => {
    const url = new URL(location.href);
    url.searchParams.delete("cursor");
    url.searchParams.delete("like");
    url.searchParams.set("sort", deskSort.value);
    location.assign(url.href);
  });

  const buyButtons = [...document.querySelectorAll("[data-buy-cheapest]")];
  const setBuyDisabled = disabled => { for (const button of buyButtons) button.disabled = disabled; };
  const saleTab = document.querySelector('.desk-tabs a[href*="/sale?"]');
  const tradeButtons = document.querySelectorAll("[data-trade]");
  const tradeSell = document.querySelector('[data-trade="sell"]');
  for (const button of tradeButtons) button.addEventListener("click", () => {
    if (button.dataset.trade === "buy") {
      if (boot.catalogue && saleTab) location.assign(saleTab.href);
    } else if (!ownedView()) {
      if (ownedTab?.hasAttribute("href")) location.assign(ownedTab.href);
      else $("wallet-button")?.focus();
    }
  });
  const buyStatus = document.querySelector("[data-buy-status]");
  const buyOwnership = $("cart-buy-ownership");
  buyOwnership.textContent = ownershipNote;
  let walletAccount = null;
  let walletRead;
  let holdingsReader;
  let heldIds = new Set();
  let catalogueOwnersCurrent = true;
  let ownershipComplete = false;
  // The catalogue is rendered for any visitor. Keep its original tiles so
  // changing wallets also restores the appropriate buyer controls.
  const catalogueTiles = new Map();
  function registerTiles(scope) {
    const added = new Map();
    for (const tile of scope.querySelectorAll(".token-tile")) {
      const card = tile.querySelector(".card");
      const id = card.dataset.token;
      // Repricing can move a token past a cursor we already read.
      if (catalogueTiles.has(id)) { tile.remove(); continue; }
      const pick = tile.querySelector("[data-select-id]");
      const entry = { tile, owner: card.dataset.owner, level: pick && tileLevel(pick),
        ask: JSON.parse(tile.dataset.ask ?? "null"), host: null };
      catalogueTiles.set(id, entry);
      added.set(id, entry);
    }
    return added;
  }
  if (catalogueGrid) registerTiles(catalogueGrid);
  const sellerOrders = new Map(), pendingOrderIds = new Set(), remainingAfterSale = new Map(), spentPools = new Map(), unknownPoolSpendAt = new Map();
  const sellQuotes = new SellerQuoteReads(async (id, signal) => {
    const response = await fetch(`${base}/sell/${id}/options`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ seller: walletAccount }), cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
    if (!response.ok) throw new Error();
    return response.json();
  }, () => { drawSeller(); scheduleSellerExpiry(); });
  const sellPicks = new Set(), listPrices = new Map(), soldIds = new Set();
  let pricing = false, commonPrice = "", sellerTimer, ordersGeneration = 0;
  const ownedView = () => Boolean(walletAccount && boot.catalogue && filter.owner === walletAccount);
  function isMine(id) {
    if (!walletAccount || id == null) return false;
    const entry = catalogueTiles.get(String(id));
    // Both the catalogue and wallet holdings reflect the finalized ownership index.
    return heldIds.has(String(id)) || (!ownershipComplete && catalogueOwnersCurrent && entry?.owner?.toLowerCase() === walletAccount);
  }
  function observationUsable(level) {
    return !level.priorObservation && openSeaUsable(level) &&
      (!venueTools || !level.poolId || pools.find(pool => pool.id === level.poolId)?.priorInventoryAsOf === undefined) &&
      (!venueTools || level.poolId !== "v4" ||
      (venueTools.inventoryStatus(liquidity, "v4") === "ok" &&
        getState("v4").tokens.some(row => row.tokenId === level.tokenId && !row.priorObservation)));
  }
  function blocksPurchase(level) {
    return !observationUsable(level)
      || (boot.operatorFee && venueCheckoutOnly(capabilities, level)) || excludesBuyer(level, walletAccount, heldIds) || isMine(level.tokenId);
  }
  function scheduleSellerExpiry() {
    clearTimeout(sellerTimer);
    const now = Date.now();
    const expires = [...[...sellerOrders.values()].flatMap(state => state.rows ?? []), ...[...sellPicks].flatMap(id => sellQuotes.get(id)?.options ?? []), ...lastDepth.bids,
      ...[...catalogueTiles.values()].map(entry => entry.ask)].map(o => o?.expiresAt * 1000).filter(t => t > now);
    if (expires.length) sellerTimer = setTimeout(() => { drawSeller(); scheduleSellerExpiry(); }, Math.min(Math.min(...expires) - now, 2147483647));
  }
  const listed = id => sellerOrders.get(id)?.rows?.find(o => livePoint(o));
  function sellerData(id, level, estimate, planned, quote) {
    const entry = catalogueTiles.get(id);
    const snapshot = entry ? entry.ask : level && !level.poolId ? { ...level, venue: level.source } : null;
    const ask = sellerAsk(snapshot, walletAccount);
    const staleAsk = Boolean(snapshot && !livePoint(snapshot));
    if (boot.listing && !sellerOrders.has(id)) {
      // Coalesce all newly displayed holders into one scoped book lookup per page.
      sellerOrders.set(id, { rows: null });
      if (!pendingOrderIds.size) queueMicrotask(flushOrderReads);
      pendingOrderIds.add(id);
    }
    const ordersKnown = Array.isArray(sellerOrders.get(id)?.rows);
    const listing = listed(id) ?? (!ordersKnown && ask?.venue === "native" ? ask : null);
    return { tokenId: id, level, where, listing, ask, staleAsk, ordersKnown: ordersKnown || !boot.listing,
      estimate, planned,
      supported: selling, canList: boot.listing, selecting: ownedView(), checked: sellPicks.has(id), pricing, price: listPrices.get(id) ?? "",
      quote, sold: soldIds.has(id) };
  }
  const selectableIds = () => [...catalogueTiles.keys()].filter(id => isMine(id) && !soldIds.has(id));
  function availableSellOption(option) {
    return unspentSellOption(option, spentPools, unknownPoolSpendAt);
  }
  function drawSeller(tiles = catalogueTiles) {
    const own = ownedView();
    document.body.classList.toggle("seller-mode", own);
    root.dataset.collectionView = own ? "owned" : boot.catalogue ? "all" : "sale";
    for (const button of tradeButtons) button.setAttribute("aria-pressed", String(
      button.dataset.trade === "sell" ? own : !boot.catalogue,
    ));
    const tracking = cartLocked() || showPurchaseResult;
    const collection = { options: boot.catalogue && walletAccount && selling ? collectionSellOptions(lastDepth, walletAccount, Date.now(), boot.operatorFee ? boot : null) : [], collectionEstimate: true };
    const quoteFor = id => sellQuoteFor(collection, sellQuotes.get(id));
    const estimate = collection.options.find(availableSellOption);
    const items = [...sellPicks].map(tokenId => ({ tokenId, price: listPrices.get(tokenId), priceWei: parseEth(listPrices.get(tokenId)), quote: quoteFor(tokenId) }));
    const plan = pricing ? new Map() : allocateSellOptions(items, remainingAfterSale, spentPools, unknownPoolSpendAt);
    for (const [id, entry] of tiles) {
      if (!isMine(id)) {
        if (entry.host) { entry.host.replaceWith(entry.tile); entry.host = null; }
        continue;
      }
      if (!entry.host) {
        entry.host = document.createElement("div");
        entry.host.className = "seller-wrap";
        entry.markup = null;
        entry.tile.replaceWith(entry.host);
      }
      const quote = !pricing && sellPicks.has(id) ? quoteFor(id) : null;
      const markup = sellerTile(sellerData(id, entry.level, estimate, plan.get(id), quote));
      if (markup !== entry.markup) {
        updateMarkup(entry.host, markup);
        entry.markup = markup;
      }
      const check = entry.host.querySelector("[data-seller-check]");
      if (check) check.checked = sellPicks.has(id);
      const price = entry.host.querySelector("[data-seller-price]");
      if (price && price !== document.activeElement) price.value = listPrices.get(id) ?? "";
    }
    const controls = $("seller-controls");
    if (controls) controls.hidden = !own || !selling;
    // A purchase already in progress keeps its tracking and recovery controls.
    $("sell-basket").hidden = !own || tracking;
    if (own && !tracking) {
      const count = selectableIds().length;
      if (controls && selling) {
        updateMarkup(controls, sellerControls(count, sellPicks.size, pricing, boot.listing));
        controls.querySelector("[data-seller-range]").value = sellPicks.size;
        const all = controls.querySelector("[data-seller-all]");
        all.checked = count > 0 && sellPicks.size === count;
        all.indeterminate = sellPicks.size > 0 && sellPicks.size < count;
      }
      updateMarkup($("sell-basket"), selling ? sellBasket(items, pricing, commonPrice, plan) : `<p>${pandoCopy("Selling and listing through Pando are unavailable for this collection.").replace("through Marketplace", "on this site")}</p>`);
      $("selection-count").textContent = sellPicks.size ? String(sellPicks.size) : "";
      const totals = new Map();
      for (const item of items) {
        const best = pricing ? item.priceWei && { currency: "ETH", sellerWei: item.priceWei } : plan.get(item.tokenId);
        if (best) totals.set(best.currency, (totals.get(best.currency) ?? 0n) + BigInt(best.sellerWei));
      }
      drawBarCart(pricing ? "Listings" : "Sell basket", sellPicks.size,
        [...totals].map(([currency, amount]) => `${fmtEth(amount)} ${shownCurrency(currency)}`).join(" + "));
    }
    for (const name of document.querySelectorAll("[data-cart-name]")) name.textContent = own && !tracking ? (pricing ? "List for sale" : "Sell basket") : "Your cart";
    scheduleGrid();
  }
  async function readListingOrders(ids, account, signal) {
    const tokenId = ids.join(",");
    const result = await getJson(`${base}/hub-orders?maker=${account}&tokenId=${tokenId}`, signal, "no-store");
    // Older Workers can ignore the filter and return a capped maker summary.
    if (result.tokenIds?.join(",") !== tokenId || !Array.isArray(result.data)) throw new Error("Incomplete listing read");
    return result.data.sort((a, b) => Number(Boolean(a.suspended)) - Number(Boolean(b.suspended))
      || (BigInt(a.priceWei) < BigInt(b.priceWei) ? -1 : BigInt(a.priceWei) > BigInt(b.priceWei) ? 1 : 0));
  }
  async function flushOrderReads() {
    const ids = [...pendingOrderIds], account = walletAccount, generation = ordersGeneration;
    pendingOrderIds.clear();
    const pending = new Map(ids.map(id => [id, sellerOrders.get(id)]));
    const signal = walletRead.signal;
    for (let start = 0; start < ids.length; start += 50) {
      const page = ids.slice(start, start + 50);
      let orders;
      try { orders = await readListingOrders(page, account, signal); }
      catch { continue; } // Each unresolved row keeps its Check listings action.
      if (signal.aborted || generation !== ordersGeneration) return;
      for (const id of page) {
        if (sellerOrders.get(id) === pending.get(id)) sellerOrders.set(id, { rows: orders.filter(o => o.tokenId === id) });
      }
      drawSeller();
      scheduleSellerExpiry();
    }
  }
  const quoteSelection = (refresh = false) => sellQuotes.select(pricing ? [] : sellPicks, refresh);
  const reviewDialog = $("seller-review");
  // Remove the mounted forms when dismissed so old wallet listeners cannot
  // keep rendering into a subsequent review.
  reviewDialog.addEventListener("close", () => reviewDialog.replaceChildren());
  async function sellerReview(id, action) {
    if (!isMine(id) || soldIds.has(id) || !selling || (action !== "sell" && !boot.listing)) return;
    const account = walletAccount, signal = walletRead.signal;
    const title = { sell: "Sell", list: "List", edit: "Edit price for", cancel: "Cancel listing for", check: "Check listings for" }[action];
    reviewDialog.innerHTML = `<div class="seller-review-head"><h2 id="seller-review-title">${title} #${esc(id)}</h2><form method="dialog"><button class="btn">Close</button></form></div><div data-review-body></div>`;
    if (!reviewDialog.open) reviewDialog.showModal();
    const body = reviewDialog.querySelector("[data-review-body]");
    const currentReview = () => body.isConnected && reviewDialog.open && !signal.aborted && isMine(id);
    if (action === "sell") {
      const { mountSell } = await import(`./sell.js${new URL(import.meta.url).search}`);
      if (!currentReview()) return;
      Object.assign(body.dataset, { sellBase: base, sellToken: id, sellOwner: account });
      mountSell(body);
      return;
    }
    body.textContent = "Checking your current listings…";
    // Re-read every signed listing, including suspended listings, before a
    // replacement. A withdrawn approval can be restored later.
    let existing;
    try {
      existing = (await readListingOrders([id], account, signal)).filter(o => livePoint(o));
    } catch {
      if (currentReview()) {
        sellerOrders.set(id, { rows: null });
        drawSeller();
        body.textContent = "Your listings could not be checked. Close and try again.";
      }
      return;
    }
    if (!currentReview()) return;
    sellerOrders.set(id, { rows: existing });
    drawSeller();
    if (existing.length) {
      if (action === "edit" && !listPrices.has(id)) listPrices.set(id, formatEth(listed(id)?.priceWei ?? existing[0].priceWei));
      const { mountYourOrders } = await import(`./cancel.js${new URL(import.meta.url).search}`);
      if (!currentReview()) return;
      body.innerHTML = `<section></section>${action === "cancel" ? "" : '<button class="btn" data-continue-list>Check before listing</button>'}`;
      const host = body.querySelector("section");
      Object.assign(host.dataset, { cancelBase: base, cancelSide: "ask", cancelToken: id });
      mountYourOrders(host, { replacingListing: action !== "cancel" });
      body.querySelector("[data-continue-list]")?.addEventListener("click", () => sellerReview(id, "list"));
      return;
    }
    if (action === "cancel") { body.textContent = pandoCopy("There are no current Pando listings to cancel.").replace("current Marketplace listings", "current listings made here"); return; }
    const { mountListing } = await import(`./listing.js${new URL(import.meta.url).search}`);
    if (!currentReview()) return;
    Object.assign(body.dataset, { listBase: base, listOwner: account, listToken: id, initialPrice: listPrices.get(id) ?? "" });
    mountListing(body);
  }
  document.addEventListener("click", event => {
    const button = event.target.closest("[data-seller-action],[data-seller-mode],[data-seller-apply]");
    if (!button) return;
    if (button.dataset.sellerMode) { pricing = boot.listing && button.dataset.sellerMode === "list"; quoteSelection(); drawSeller(); return; }
    if (button.hasAttribute("data-seller-apply")) {
      const input = $("sell-basket").querySelector("[data-seller-common]");
      if (!parseEth(commonPrice)) {
        input.setCustomValidity(`Enter a positive ${shownCurrency("ETH")} price with up to 18 decimal places.`);
        input.reportValidity();
        return;
      }
      for (const id of sellPicks) listPrices.set(id, commonPrice);
      drawSeller(); return;
    }
    const id = button.closest("[data-seller-id]").dataset.sellerId;
    if (!isMine(id)) return;
    const entry = catalogueTiles.get(id);
    const level = entry?.level ?? current.asks.find(o => o.tokenId === id);
    if (button.dataset.sellerAction === "open") {
      const traits = entry?.tile.querySelector("[data-traits]")?.dataset.traits;
      if (traits) tileTraits.set(id, JSON.parse(traits));
      openSheet(level?.id, { tokenId: id, level, owner: walletAccount });
    }
    else void sellerReview(id, button.dataset.sellerAction);
  });
  document.addEventListener("input", event => {
    const input = event.target;
    if (!ownedView() || !(input instanceof HTMLInputElement)) return;
    if (input.hasAttribute("data-seller-common")) { commonPrice = input.value; input.setCustomValidity(""); return; }
    if (input.hasAttribute("data-seller-price")) listPrices.set(input.closest("[data-seller-id]").dataset.sellerId, input.value);
    else if (input.hasAttribute("data-seller-check")) {
      const id = input.closest("[data-seller-id]").dataset.sellerId;
      if (input.checked) sellPicks.add(id); else sellPicks.delete(id);
    } else if (input.matches("[data-seller-range],[data-seller-all]")) {
      const ids = selectableIds();
      const count = input.type === "range" ? Number(input.value) : input.checked ? ids.length : 0;
      sellPicks.clear();
      for (const id of ids.slice(0, count)) sellPicks.add(id);
    } else return;
    quoteSelection();
    drawSeller();
  });
  window.addEventListener("hub:orders", event => {
    if (event.detail?.owner === walletAccount && event.detail?.tokenId) sellPicks.delete(event.detail.tokenId);
    ordersGeneration++;
    sellerOrders.clear();
    pendingOrderIds.clear();
    quoteSelection();
    drawSeller();
  });
  window.addEventListener("hub:sold", event => {
    if (event.detail.owner !== walletAccount) return;
    const sale = event.detail.sale;
    if (sale?.venue === "nftx-v2" || sale?.venue === "nftx-v4") {
      // Each refreshed pool estimate carries a new expiry. A completed sale
      // has already used the pre-sale snapshot, even if the book still has it.
      const previous = collectionSellOptions(lastDepth, walletAccount, Date.now(), boot.operatorFee ? boot : null).find(o => o.venue === sale.venue);
      const expiry = sale.quoteExpiresAt > 0 ? sale.quoteExpiresAt : previous?.expiresAt;
      if (expiry > 0) {
        spentPools.set(sale.venue, Math.max(expiry, spentPools.get(sale.venue) ?? 0));
      } else {
        // A new book releases this hold. Earlier sales still rule out their quotes.
        unknownPoolSpendAt.set(sale.venue, lastDepth.seq);
      }
    } else if (sale?.id && ["hub", "opensea"].includes(sale.venue)) {
      const key = sale.venue + ":" + sale.id;
      const capacity = sellCapacity([{ options: collectionSellOptions(lastDepth, walletAccount, Date.now(), boot.operatorFee ? boot : null) }, sellQuotes.get(sellPicks.values().next().value)], remainingAfterSale);
      const beforeSale = Math.min(capacity.get(key) ?? Infinity, sale.remainingQuantity ?? 1);
      remainingAfterSale.set(key, Math.max(0, beforeSale - 1));
    }
    sellPicks.delete(event.detail.tokenId);
    soldIds.add(event.detail.tokenId);
    quoteSelection(true);
    drawSeller();
  });
  const readHoldings = async (account, cursor, signal) => {
    const url = new URL(`/v1/wallets/${account}`, location.origin);
    url.searchParams.set("collection", boot.address);
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const result = await getJson(url, signal, "no-store");
    return result.collections?.[0];
  };
  function removeOwnPicks() {
    if (cartLocked()) return;
    const before = selected.size;
    for (const [id, item] of selected) if (blocksPurchase(item)) {
      releaseSweepToken(id);
      selected.delete(id);
    }
    if (selected.size !== before) {
      invalidateCartReview();
      updateImpacts();
      drawSelection();
    }
  }

  function showDeskHoldings(page, ownership) {
    const knownPage = page?.status === "ok";
    const count = knownPage && page.index?.complete && !page.index.issue && ownership?.complete !== false ? page.held : null;
    ownedTab.querySelector("[data-owned-count]").textContent = count == null ? "—" : fmtCount(count);
    // Keep positive evidence even when a later page fails or hits the limit.
    ownershipComplete = Boolean(ownership?.complete);
    heldIds = ownership?.ids ?? new Set(knownPage ? page.holdings.map(item => selectionKey(item.tokenId)) : []);
    tradeSell?.toggleAttribute("data-has-holdings", Boolean(selling && (heldIds.size || (knownPage && page.held > 0))));
    for (const id of sellPicks) if (!isMine(id)) sellPicks.delete(id);
    quoteSelection();
    removeOwnPicks();
    drawSeller();
    drawCataloguePicks();
    drawSweep();
    if ($("sheet").open && sheetLevel && isMine(sheetLevel.tokenId) && $("sheet").querySelector("[data-sheet-select]:not([hidden])"))
      openSheet(sheetLevel.id, { tokenId: sheetLevel.tokenId, level: sheetLevel, owner: walletAccount });
  }

  function refreshDeskHoldings() {
    // Catalogue rows already carry their server-indexed owners. For sale and
    // a restored cart also need the IDs beyond the first wallet page.
    if (boot.catalogue && catalogueOwnersCurrent && !selected.size) void holdingsReader?.firstPage();
    else void holdingsReader?.ownedIds();
    if (ownedView()) scheduleSellerExpiry();
  }

  const refreshDeskWallet = () => {
    const account = document.documentElement.dataset.wallet?.toLowerCase() ?? "";
    if (account === walletAccount) return;
    const viewedOwner = new URLSearchParams(location.search).get("owner")?.toLowerCase();
    const previousAccount = walletAccount;
    sweepRequest++;
    walletRead?.abort();
    if (reviewDialog.open) reviewDialog.close();
    if ($("sheet")?.open) $("sheet").close();
    if (viewedOwner && walletAccount === viewedOwner && ownedTab) {
      const next = new URL(ownedTab.dataset.collectionPath, location.origin);
      if (account) next.searchParams.set("owner", account);
      location.replace(next.href);
      return;
    }
    walletAccount = account;
    tradeSell?.removeAttribute("data-has-holdings");
    ownershipComplete = false;
    heldIds = new Set(); sellPicks.clear(); listPrices.clear(); sellQuotes.select([]); remainingAfterSale.clear(); spentPools.clear(); unknownPoolSpendAt.clear(); soldIds.clear();
    sellerOrders.clear(); pendingOrderIds.clear(); ordersGeneration++; commonPrice = ""; pricing = false;
    clearTimeout(sellerTimer);
    walletRead = new AbortController();
    const { signal } = walletRead;
    holdingsReader = account && ownedTab ? createHoldingsReader(cursor => readHoldings(account, cursor, signal),
      (page, ownership) => { if (!signal.aborted) showDeskHoldings(page, ownership); }) : null;
    buyOwnershipKey = null;
    buyOwnership.hidden = true;
    if (sweepCount && !cartLocked()) void applySweep();
    if (ownedTab) {
      const ownView = Boolean(account && account === viewedOwner);
      const allTab = ownedTab.closest("nav").firstElementChild;
      if (ownView) {
        ownedTab.setAttribute("aria-current", "page");
        allTab.removeAttribute("aria-current");
      } else {
        ownedTab.removeAttribute("aria-current");
        if (boot.catalogue) allTab.setAttribute("aria-current", "page");
      }
      ownedTab.querySelector("[data-owned-count]").textContent = "—";
      if (account) {
        ownedTab.href = `${ownedTab.dataset.collectionPath}?owner=${encodeURIComponent(account)}`;
        ownedTab.removeAttribute("aria-disabled");
      } else {
        ownedTab.removeAttribute("href");
        ownedTab.setAttribute("aria-disabled", "true");
      }
    }
    setBuyDisabled(false);
    if (buyStatus) buyStatus.hidden = true;
    drawSeller();
    removeOwnPicks();
    if (previousAccount || account) drawSelection();
    refreshDeskHoldings();
  };
  window.addEventListener("hub:wallet", refreshDeskWallet);
  void refreshDeskWallet();

  for (const button of buyButtons) button.addEventListener("click", async () => {
    if (cartLocked()) {
      buyStatus.textContent = "Finish or exit the current checkout before adding another NFT.";
      buyStatus.hidden = false;
      return;
    }
    const account = walletAccount;
    const { signal } = walletRead;
    setBuyDisabled(true);
    buyStatus.hidden = true;
    try {
      const [owned, loaded] = await Promise.all([
        holdingsReader?.ownedIds(),
        fetchAsks(),
        refreshPools(),
      ]);
      if (!loaded) throw new Error("Could not read the listings. Try again.");
      if (signal.aborted) return;
      if (cartLocked()) {
        buyStatus.textContent = "Finish or exit the current checkout before adding another NFT.";
        buyStatus.hidden = false;
        return;
      }
      const eligible = (level) => level.takerWei != null && level.tokenId != null && ["ETH", "WETH"].includes(level.currency)
        && !excludesBuyer(level, account, owned?.ids) && !blocksPurchase(level);
      const entries = gridEntries({ asks: marketAsks() }, where, pools, poolStates, selected, { curves });
      const candidate = entries.find(({ level }) => eligible(level) && !selected.has(selectionKey(level.tokenId)))?.level;
      const note = account && !owned?.complete ? ownershipNote : "";
      if (candidate) {
        if (note) buyOwnershipKey = selectionKey(candidate.tokenId);
        toggleLevel(candidate);
      } else {
        const hasEligible = entries.some(({ level }) => eligible(level));
        const message = hasEligible ? "The eligible NFTs are already in your cart." : "No eligible NFT found in the priced book.";
        buyStatus.textContent = note ? `${message} ${note}` : message;
        buyStatus.hidden = false;
        if (!hasEligible) return;
      }
      setCartOpen(true);
    } catch (error) {
      if (!signal.aborted) {
        buyStatus.textContent = error instanceof Error ? error.message : "Could not read the cheapest NFT.";
        buyStatus.hidden = false;
      }
    } finally {
      if (!signal.aborted) setBuyDisabled(false);
    }
  });

  const filterButton = document.querySelector("[data-desk-filters]");
  filterButton?.addEventListener("click", () => {
    const on = filterButton.getAttribute("aria-expanded") !== "true";
    filterButton.setAttribute("aria-expanded", String(on));
    document.body.classList.toggle("desk-filters-open", on);
  });

  if (boot.liquidity) {
    applyLiquidity(boot.liquidity);
    updateImpacts(true);
  } else void refreshPools().then(pruneRestored);
  $("filter-q").value = filter.q;
  drawSelection();
  void extension?.then(module => {
    if (!module) return;
    capabilities = module.collectionCapabilities(boot);
    cartExtension = module.createCart(capabilities);
    cartExtension.mount({
      purchaseQueue, cartLocked, items: () => [...selected.values()], setCartOpen, drawSelection,
      delivered: (id) => {
        const tokenId = selectionKey(id);
        selected.delete(tokenId);
        current = { ...current, asks: current.asks.filter((level) => level.tokenId === null || selectionKey(level.tokenId) !== tokenId) };
        for (const pool of poolStates.values()) pool.tokens = pool.tokens.filter((token) => selectionKey(token.tokenId) !== tokenId);
        updateImpacts(true);
        void refreshPools();
      },
    });
    drawSelection();
  }).catch(() => {});
  if (boot.purchases) {
    // Follow the header's connection. A remembered one was already read by wallet.js.
    // Disconnect, or another wallet, withdraws a reviewed checkout (checkout.js followWallet).
    const followHeader = (account) => {
      purchaseQueue.followWallet({ provider: account ? chosenProvider(window) : null, account });
      if (account) void purchaseQueue.refreshWallet(false).catch(() => {}).then(drawSelection);
      else drawSelection();
    };
    window.addEventListener("hub:wallet", (event) => followHeader(event.detail?.account ?? null));
    if (document.documentElement.dataset.wallet) followHeader(document.documentElement.dataset.wallet);
    // A submitted purchase is followed to its receipt; an old quote is withdrawn.
    setInterval(() => {
      if (purchaseQueue.pending?.hash && !purchaseQueue.checking) void purchaseQueue.checkReceipt();
      if (purchaseQueue.phase === "quoted") purchaseQueue.expireQuote();
    }, 4000);
  }
  const initialTraits = loadTraits();
  if (!boot.catalogue) {
    let lastSearch = 0;
    window.addEventListener("hub:search-filter", async (event) => {
      event.preventDefault();
      const search = ++lastSearch;
      const previous = filter;
      const next = filterFromParams(new URLSearchParams(event.detail), Boolean(boot.operatorFee));
      // Keep the current rows until we can filter the full book, including
      // matches beyond the server-rendered first page.
      await Promise.all([initialTraits, fetchAsks()]);
      if (search !== lastSearch || filter !== previous) return;
      $("filter-q").value = next.q;
      setFilter(next);
    });
  }
  if (boot.catalogue || isFiltered(filter) || restored.size) void fetchAsks().then(pruneRestored);
  else if (!asksExhausted && (!firstListings || firstListings.length < PAGE_ROWS)) void prefetchMore();
  if (asksExhausted) pruneRestored();
  for (const button of sweepSteps) button.addEventListener("click", () => {
    const max = sweepMax();
    const next = Math.max(0, Math.min(max, sweepCount + Number(button.dataset.sweepStep)));
    if (sweepRange.max !== String(max)) sweepRange.max = String(max);
    sweepRange.value = String(next);
    sweepRange.dispatchEvent(new Event("input"));
  });
  sweepRange.addEventListener("input", () => {
    if (cartLocked() || sweepIsWaiting()) {
      sweepRange.value = String(sweepCount);
      return;
    }
    const max = sweepMax();
    if (sweepRange.max !== String(max)) sweepRange.max = String(max);
    sweepCount = Math.max(0, Math.min(max, Math.trunc(Number(sweepRange.value)) || 0));
    if (Number(sweepRange.value) !== sweepCount) sweepRange.value = String(sweepCount);
    $("sweep-count").textContent = String(sweepCount);
    applySweep();
  });
  grid.addEventListener("input", (event) => {
    const input = event.target instanceof HTMLInputElement ? event.target : null;
    const poolId = input?.dataset.randomQty;
    if (!poolId) return;
    const curve = randomCurve(curves, poolId);
    const have = randomHave(poolId);
    const qty = Number(input.value);
    const price = input.closest(".random-redeem")?.querySelector("[data-random-price]");
    const add = input.closest(".random-redeem")?.querySelector("[data-add-random]");
    const valid = curve && Number.isInteger(qty) && qty >= 1 && have + qty <= curve.totalsWei.length;
    if (valid) randomQty.set(poolId, qty);
    if (price) price.textContent = valid ? `${fmtEth(curveCost(curve.totalsWei, have, qty))} ETH` : "—";
    if (add) add.disabled = !valid || cartLocked();
  });
  grid.addEventListener("click", (event) => {
    const add = event.target instanceof Element ? event.target.closest("[data-add-random]") : null;
    if (!add || add.disabled || cartLocked()) return;
    const poolId = add.dataset.addRandom;
    const curve = randomCurve(curves, poolId);
    const qty = Number(add.closest(".random-redeem")?.querySelector("[data-random-qty]")?.value);
    const pick = randomPicks.get(poolId) ?? { manual: 0, sweep: 0 };
    if (!curve || !Number.isInteger(qty) || qty < 1 || pick.manual + pick.sweep + qty > curve.totalsWei.length) return;
    pick.manual += qty;
    randomPicks.set(poolId, pick);
    randomQty.set(poolId, 1);
    drawSelection();
    if (sweepCount && !cartLocked() && sweepCount > sweepMax()) void applySweep();
  });
  setInterval(() => {
    if (document.hidden) return;
    void refreshPools();
    // Traits are re-read while some are still being read, and now and then after.
    if (!traitIndex || traitIndex.pending > 0 || Date.now() - traitsAt > 300000) void loadTraits();
  }, 60000);

  // Filters: search, venue chips, the trait panel and the active pills.
  let typing = 0;
  $("filter-q").addEventListener("input", (event) => {
    clearTimeout(typing);
    const q = event.target.value.slice(0, 100);
    typing = setTimeout(() => setFilter({ ...filter, q }), 120);
  });
  $("filter-q").addEventListener("keydown", (event) => {
    if (event.key === "Enter") { clearTimeout(typing); setFilter({ ...filter, q: event.target.value.slice(0, 100) }); }
  });
  $("filter-traits-toggle").addEventListener("click", () => {
    traitsOpen = !traitsOpen;
    drawFilters();
  });
  // The pills that remove a filter sit above the grid, outside the filter
  // column, so both share this handler.
  const filters = $("filters");
  const onFilterClick = (event) => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (!button) return;
    if (button.dataset.venue !== undefined) setFilter(chooseVenue(filter, button.dataset.venue));
    else if (button.dataset.traitToggle !== undefined) {
      const type = button.dataset.traitToggle;
      if (openTraitGroups.has(type)) openTraitGroups.delete(type);
      else openTraitGroups.add(type);
      drawFilters();
    } else if (button.dataset.removeTraitType !== undefined) {
      setFilter(toggleTrait(filter, button.dataset.removeTraitType, button.dataset.removeTraitValue));
    }
  };
  filters.addEventListener("click", onFilterClick);
  $("filter-active").addEventListener("click", onFilterClick);
  filters.addEventListener("change", (event) => {
    const box = event.target instanceof HTMLInputElement ? event.target : null;
    if (box?.dataset.traitType === undefined) return;
    setFilter(toggleTrait(filter, box.dataset.traitType, box.dataset.traitValue));
  });
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest("[data-remove-like]")) setFilter({ ...filter, like: "" });
    else if (event.target.closest("[data-clear-filters]")) {
      $("filter-q").value = "";
      setFilter(emptyFilter());
    }
  });
  selection.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (!button || !button.matches("[data-clear-selection],[data-remove-random],[data-remove-unit],[data-remove-token]")) return;
    if (cartLocked()) {
      if (!cartEditable()) return;
      purchaseQueue.edit();
    }
    if (button.hasAttribute("data-clear-selection")) {
      selected.clear();
      randomPicks.clear();
      unitPicks.clear();
      sweepTokenIds = new Set();
      sweepSkip.tokens.clear();
      sweepSkip.pools.clear();
      sweepCount = 0;
      sweepRequest += 1;
      sweepPending = false;
      sweepError = "";
    } else if (button.dataset.removeRandom) {
      const poolId = button.dataset.removeRandom;
      const pick = randomPicks.get(poolId);
      if (pick?.sweep) {
        sweepCount = Math.max(0, sweepCount - pick.sweep);
        sweepSkip.pools.add(poolId);
      }
      randomPicks.delete(poolId);
    } else if (button.dataset.removeUnit) {
      const poolId = button.dataset.removeUnit;
      const pick = unitPicks.get(poolId);
      if (pick?.sweep) {
        sweepCount = Math.max(0, sweepCount - pick.sweep);
        sweepSkip.pools.add(poolId);
      }
      unitPicks.delete(poolId);
    } else if (button.dataset.removeToken) {
      const key = selectionKey(button.dataset.removeToken);
      releaseSweepToken(key);
      selected.delete(key);
    } else return;
    invalidateCartReview();
    updateImpacts();
    drawSelection();
    $("selection-title").focus({ preventScroll: true });
  });

  // Live book. Reconnects by itself, a little more slowly each time it fails.
  const live = $("live");
  const say = (on, text) => {
    live.dataset.on = on ? "1" : "0";
    live.lastElementChild.textContent = text;
  };
  let wait = 1000;
  let beat;
  const connect = () => {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${base}/ws`);
    let firstDepth = true;
    ws.onopen = () => {
      wait = 1000;
      say(true, "Live");
      beat = setInterval(() => ws.readyState === 1 && ws.send("ping"), 30000);
    };
    ws.onmessage = (e) => {
      if (e.data === "pong") return;
      try {
        const message = JSON.parse(e.data);
        if (message.depth) {
          draw(message.depth, false, message, firstDepth && message.type === "snapshot");
          firstDepth = false;
          refreshAlerts?.(message);
        }
      } catch {
        // Not a message we know. Ignore it.
      }
    };
    ws.onclose = () => {
      clearInterval(beat);
      say(false, "Reconnecting");
      setTimeout(connect, wait);
      wait = Math.min(wait * 2, 30000);
    };
  };
  connect();

  const nextCataloguePage = catalogueGrid?.querySelector('a[rel="next"]');
  if (catalogueLoading && nextCataloguePage) {
    const owner = new URL(nextCataloguePage.href).searchParams.get("owner");
    const footer = nextCataloguePage.parentElement;
    catalogueModule.mountCatalogueLoading({
      controls: catalogueLoading, next: nextCataloguePage, count: () => catalogueTiles.size,
      getPage: (params, signal) => getJson(`${base}/tokens?${params}`, signal),
      append(items) {
        const template = document.createElement("template");
        template.innerHTML = items.map(item => catalogueTile(boot, item, owner || item.owner)).join("");
        const added = registerTiles(template.content);
        drawCataloguePicks(template.content);
        footer.before(template.content);
        if (walletAccount && added.size) { drawSeller(added); scheduleSellerExpiry(); }
        const first = added.values().next().value;
        return (first?.host ?? first?.tile)?.querySelector(".card");
      },
    });
  }

  // Only a changed catalogue version refreshes the displayed ownership.
  // Trading deltas and same-version reconnects reuse the wallet snapshot.
  if (ownedTab) {
    const url = new URL(boot.ws ?? `${base}/ws?view=catalogue`, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    let socket;
    let catalogueVersion = boot.version;
    const connectCatalogue = () => {
      if (!boot.catalogue && !walletAccount) {
        if (socket?.readyState < WebSocket.CLOSING) socket.close();
        return;
      }
      if (document.hidden || socket?.readyState < WebSocket.CLOSING) return;
      const ws = new WebSocket(url);
      socket = ws;
      ws.onmessage = (event) => {
        if (socket !== ws) return;
        const message = JSON.parse(event.data);
        if (message.type !== "catalogue" || typeof message.version !== "string" || message.version === catalogueVersion) return;
        if (catalogueVersion !== undefined) {
          catalogueOwnersCurrent = false;
          holdingsReader?.invalidate();
          refreshDeskHoldings();
          if (sweepCount && !cartLocked()) void applySweep();
        }
        catalogueVersion = message.version;
        if (boot.catalogue && catalogueVersion !== boot.version) $("catalogue-refresh").hidden = false;
      };
      ws.onclose = () => setTimeout(connectCatalogue, 15000);
    };
    document.addEventListener("visibilitychange", connectCatalogue);
    window.addEventListener("hub:wallet", connectCatalogue);
    connectCatalogue();
  }

  // The API call that built this page, timed from this device.
  const runButton = $("run");
  runButton?.addEventListener("click", () => run(runButton.dataset.url, $("timing"), $("out"), runButton));
  const measure = () => run(runButton.dataset.url, $("timing"), null, null);
  if (runButton) {
    if ("requestIdleCallback" in window) requestIdleCallback(measure, { timeout: 2000 });
    else setTimeout(measure, 600);
  }

  // Pool expansion and token selection share the grid's event delegation.
  const sheet = $("sheet");
  grid.addEventListener("click", (e) => {
    const button = e.target instanceof Element ? e.target.closest("button") : null;
    if (!button) return;
    if (button.id === "load-more") {
      void revealMore();
      return;
    }
    if (button.dataset.addRandom) return;
    if (button.dataset.selectId) {
      toggleSelection(button.dataset.selectId);
      return;
    }
    if (button.dataset.sellerAction || !button.classList.contains("card")) return;
    openSheet(button.dataset.id);
  });
  // Shows one NFT: its price, its traits, and the closest matches on offer.
  // On All items an NFT can be opened that is not for sale: `token` names it.
  let sheetLevel = null;
  let sheetMatches = new Map();
  let sheetExpiry;
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshSheetTerms?.(); });
  sheet.addEventListener("close", () => {
    if (sheet.open) return;
    clearTimeout(sheetExpiry);
    refreshSheetTerms = null;
  });
  const openSheet = (itemId, token = null) => {
    const found = itemId ? findLevel(itemId) ?? token?.level ?? null : null;
    const level = found && found.tokenId !== null ? found
      : token ? { id: "", source: "", tokenId: token.tokenId, priceWei: null, feeWei: null, takerWei: null, poolId: null, version: null, unlisted: true }
        : null;
    if (!level || level.tokenId === null) return;
    const { id, source, tokenId, poolId, version } = level;
    const unlisted = level.unlisted === true;
    sheetLevel = unlisted ? null : level;
    const venue = unlisted ? "" : version ? poolName(version) : SOURCE_NAMES[source] ?? source;
    const currency = level.currency ?? "ETH";
    // The grid's image is already in the browser: show it at once in a
    // reserved square, then swap in the full-size one when it has loaded.
    const thumb = `/img/${where.chainId}/${esc(where.address)}/${esc(tokenId)}`;
    const art = where.media
      ? `<div class="art sheet-art"><img src="${thumb}" data-full="${thumb}?size=full" alt="NFT #${esc(tokenId)}" width="512" height="512"></div>`
      : `<div class="art sheet-art art-plain"><span>#${esc(tokenId)}</span></div>`;
    const priceText = value => `${fmtEth(value)} ${shownCurrency(currency)}`;
    const priceTitle = value => `${exactEth(value)} ${shownCurrency(currency)}`;
    const amount = (value, reading = false, unread = false) => value == null ? reading ? "Reading pool price…" : unread ? "Not read yet" : "Unavailable"
      : `<span title="${esc(priceTitle(value))}">${esc(priceText(value))}</span>`;
    const bookListing = () => marketAsks().find(row => row.id === id);
    const initialListing = boot.operatorFee && !poolId && !unlisted ? bookListing() : null;
    const original = initialListing ?? level;
    let seenInBook = Boolean(initialListing);
    const catalogueAsk = catalogueTiles.get(selectionKey(tokenId))?.ask;
    const expiresAt = original.expiresAt ?? (catalogueAsk?.id === id ? catalogueAsk.expiresAt : null);
    const terms = () => {
      let displayed = original;
      let unavailable = "", readingInventory = false;
      const pool = poolId ? pools.find(row => row.id === poolId) : null;
      const poolState = poolId ? getState(poolId) : null;
      if (boot.operatorFee && !unlisted) {
        if (poolId) {
          const inventoryState = venueTools.poolReadState(liquidity, version);
          if (!pool || pool.status !== "available" || venueTools.inventoryStatus(liquidity, version) !== "ok" ||
              !poolState.tokens.some(row => !row.priorObservation && row.tokenId === tokenId)) {
            readingInventory = inventoryState === "pending" && !poolState.error;
            unavailable = readingInventory ? "Reading vault inventory…" : "Current vault inventory is unavailable for this NFT.";
          } else {
            displayed = poolLevel(pool, tokenId);
          }
        } else {
          const fresh = bookListing();
          if (fresh) seenInBook = true;
          displayed = fresh ?? original;
          if (expiresAt != null && expiresAt * 1000 <= Date.now()) unavailable = "This listing has expired.";
          else if ((seenInBook && !fresh) || displayed.priorObservation || !openSeaUsable(displayed) || asksFailedAt) {
            unavailable = "Current availability of this listing could not be verified.";
          }
        }
      } else if (pool && original.takerWei == null && poolPriced(pool)) {
        displayed = poolLevel(pool, tokenId);
      }
      const isSelected = selected.get(selectionKey(tokenId))?.id === id;
      const { takerWei, priceWei, feeWei } = displayed;
      const candidate = poolState?.impact;
      const quantity = [...selected.values()].filter((item) => item.poolId === poolId).length;
      const impact = supportsPoolImpact(capabilities, poolId) && candidate?.poolId === poolId
        && (!boot.operatorFee || poolSweepable(pools.find(pool => pool.id === poolId)))
        && (candidate.validUntil === undefined || candidate.validUntil > Date.now())
        && candidate.quantity === quantity && candidate.chainId === capabilities.chainId
        && candidate.collection === capabilities.collection ? candidate : null;
      const curveWei = poolId && !impact && priceWei != null ? specificNextWei(curves, poolId, quantity) : null;
      const isEstimated = Boolean(impact || curveWei !== null) && !isSelected;
      // In flight: a pool estimate request this page has made and not yet had answered.
      const readingPrice = poolPriceReading(pool, poolState);
      // Never read: the book has no buy quote for one NFT from this pool yet.
      const unreadPrice = !readingPrice && poolPriceUnread(pool, poolState);
      const basis = impact ? "Swap fees and price impact included" : curveWei !== null ? "Stored chosen-NFT curve · fees included"
        : readingPrice ? "Reading the pool estimate…" : unreadPrice ? "The pool's price has not been read yet"
        : supportsPoolImpact(capabilities, poolId) && !poolState?.impactError ? "Awaiting estimate" : "Basket estimate unavailable";
      const operatorListing = boot.operatorFee && source === "native";
      const signedPayouts = !unavailable && operatorListing && displayed.feeRecipient !== undefined
        ? listingSplitMarkup({ ...displayed, hubFeeWei: feeWei })
        : "";
      const selectedPoolLabel = boot.operatorFee ? "Current basket estimate" : "Price when added";
      const selectedPoolBasis = boot.operatorFee
        ? readingPrice ? "Reading the pool estimate…" : unreadPrice ? "The pool's price has not been read yet" : "Basket estimate unavailable"
        : "Price when added";
      const detail = unavailable ? `<dt>Availability</dt><dd>${esc(unavailable)}</dd>` : unlisted ? (boot.operatorFee ? "<dt>Market</dt><dd>No listing observed</dd>" : "<dt>Market</dt><dd>Not for sale on any venue Pando reads</dd>")
        : poolId
        ? isSelected && impact
          ? `<dt>Pool basket (${impact.quantity} ${impact.quantity === 1 ? "NFT" : "NFTs"})</dt><dd>${amount(impact.basketPriceWei)}</dd><dt>This item</dt><dd>Included in basket estimate</dd>`
          : `<dt>${isEstimated ? "Estimated NFT price" : isSelected ? selectedPoolLabel : "Pool price"}</dt><dd>${amount(boot.operatorFee && isSelected ? null : priceWei, readingPrice, unreadPrice)}</dd><dt>Pool estimate</dt><dd>${isSelected ? selectedPoolBasis : basis}</dd>`
        : operatorListing ? `<dt>Listed price</dt><dd>${amount(takerWei)}</dd>`
        : `<dt>Listed at</dt><dd>${amount(priceWei)}</dd><dt>${pandoCopy("Hub fee")} in book</dt><dd>${feeWei === "0" ? "None" : amount(feeWei)}</dd><dt class="total">Book total</dt><dd class="total">${amount(takerWei)}</dd>`;
      const note = unavailable ? readingInventory ? "" : "Refresh the inventory to check current terms." : unlisted ? (boot.operatorFee ? "This marketplace has no listing for this NFT in its loaded inventory." : "No listing or pool holds this NFT right now. Its page shows its owner and any offers on it.")
        : boot.operatorFee && venueCheckoutOnly(capabilities, level) ? `Review this NFT and its checkout terms on ${venue}.`
        : poolId
        ? supportsPoolImpact(capabilities, poolId)
          ? `${impact?.note ?? capabilities.poolImpactNote} The cart estimates the whole basket and the next NFT's price after it. Selecting an NFT does not reserve or buy it.`
          : "This NFT is held in the vault. It is priced only from the pool's current quote; without one its price is unavailable. Selecting it does not reserve or buy it."
        : "This is a listing snapshot. Price and availability need to be checked again before a purchase.";
      const basketSelected = boot.operatorFee && poolId && isSelected;
      const headerPrice = unlisted || unavailable || basketSelected ? null : takerWei;
      const header = unlisted ? (boot.operatorFee ? "No listing observed" : "Not for sale")
        : unavailable ? readingInventory ? unavailable : "Unavailable"
        : basketSelected ? impact ? "Included in basket estimate" : readingPrice ? "Reading basket estimate…" : "Basket estimate unavailable"
        : headerPrice != null ? priceText(headerPrice) : readingPrice ? "Reading pool price…" : unreadPrice ? "Price not read yet" : "Unavailable";
      const canSelect = !unlisted && ((boot.operatorFee && isSelected) || (!unavailable && !blocksPurchase(displayed)));
      return { header, title: headerPrice != null ? priceTitle(headerPrice) : "", detail, signedPayouts: signedPayouts || (operatorListing && !unavailable ? '<p class="note">Review the listing to check its signed payouts.</p>' : ""),
        note, isSelected, canSelect, displayed };
    };
    const key = selectionKey(tokenId);
    const pairsFor = () => traitsOf(key) ?? level.traits?.map(({ type, value }) => [type, value]);
    const pairs = pairsFor();
    const traitMarkup = () => {
      const known = pairsFor();
      if (known?.length) return `<ul class="sheet-traits" aria-label="Traits">${known.map(([type, value]) => `<li><button class="sheet-trait" type="button" data-sheet-trait-type="${esc(type)}" data-sheet-trait-value="${esc(value)}" title="Show only ${esc(type)}: ${esc(value)}"><span>${esc(type)}</span><b>${esc(value)}</b></button></li>`).join("")}</ul>`;
      if (known) return "";
      const progress = !unlisted && !traitReadFailed ? traitReadProgress(traitIndex, Boolean(boot.media)) : "";
      return `<p class="note"${progress || traitReading ? ' role="status"' : ""}>${esc(progress || (traitReading
        ? "Checking which traits have been read…" : "Traits for this NFT have not been read yet."))}</p>`;
    };
    const traitList = traitMarkup();
    const tokenPage = boot.slug && boot.status === "verified" && usesOrderBooks(boot.chainId) ? `${collectionPaths(boot.slug, boot.oneCollection).tokens}/${key}` : null;
    // The holder of an NFT on All items can list it from here (listing.js).
    // and sell it into the best offer across venues (sell.js).
    const ownToken = isMine(key);
    const listHost = ownToken && selling ? `<section class="seller-actions" data-seller-id="${esc(key)}">${sellerActions(sellerData(key, level))}</section>` : "";
    sheetMatches = new Map();
    const similar = pairs?.length
      ? `<section class="sheet-similar" aria-labelledby="similar-title"><div class="sheet-similar-head"><h3 id="similar-title">Closest matches for sale</h3></div><div class="similar-scroll" tabindex="0" aria-label="Closest matches, scrollable"><p class="note" role="status">Reading closest matches…</p></div><p class="similar-caption">Most traits in common first, then rarer ones, then cheapest. "None" values are not counted.</p></section>`
      : "";
    const nftxUrl = boot.operatorFee && source === "nftx" && (poolId === "v4" ? venueTools.nftxV4VenueUrl(pools.find(pool => pool.id === "v4")?.nftxSlug, key)
      : /^v2-\d+$/.test(poolId) ? `https://v2.nftx.io/vault/${poolId.slice(3)}/` : null);
    const listingUrl = unlisted ? null : openSeaUrl(level, where) || nftxUrl;
    const venueBadge = listingUrl
      ? `<a class="src src-${esc(source)} src-link" href="${esc(listingUrl)}" target="_blank" rel="noopener noreferrer" title="View ${esc(venue)}" aria-label="View ${esc(venue)} (opens in a new tab)"><i aria-hidden="true"></i>${esc(venue)}<span class="ext" aria-hidden="true">↗</span></a>`
      : `<span class="src src-${esc(source)}"><i aria-hidden="true"></i>${esc(venue)}</span>`;
    // On a wide screen the image and traits sit left of the details (styles.ts).
    sheet.innerHTML = `<div class="sheet-media">${art}${traitList ? `<div class="sheet-attrs" data-sheet-traits>${traitList}</div>` : ""}</div><div class="in">
<div class="sheet-head"><h2 id="sheet-title">#${esc(tokenId)}</h2><p class="sheet-price"><b data-sheet-price></b>${unlisted ? "" : venueBadge}</p></div>
<div class="bar"><button class="btn primary" type="button" data-sheet-select="${esc(id)}" hidden></button>${tokenPage ? `<a class="btn" href="${esc(tokenPage)}">Owner and offers</a>` : ""}<button class="btn" type="button" id="sheet-close">Close</button></div>
${listHost}
${tokenPage && venueEnabled("opensea") && boot.standard !== "erc1155" ? `<section class="sheet-os-offers" data-opensea-offers="${esc(`${base}/tokens/${key}/opensea-offers`)}"></section>` : ""}
${similar}
<div data-sheet-terms></div>
</div>`;
    const priceElement = sheet.querySelector("[data-sheet-price]");
    const termsElement = sheet.querySelector("[data-sheet-terms]");
    const selectButton = sheet.querySelector("[data-sheet-select]");
    const traitHost = sheet.querySelector("[data-sheet-traits]");
    let previousMarkup;
    function renderTerms() {
      const current = terms();
      if (priceElement.textContent !== current.header) priceElement.textContent = current.header;
      if (current.title) priceElement.title = current.title;
      else priceElement.removeAttribute("title");
      const markup = `<dl>${unlisted ? "" : `<dt>Source</dt><dd>${esc(venue)}</dd>`}${current.detail}</dl>${current.signedPayouts}${current.note ? `<p class="note">${esc(pandoCopy(current.note))}</p>` : ""}`;
      if (markup !== previousMarkup) { termsElement.innerHTML = markup; previousMarkup = markup; }
      selectButton.hidden = !current.canSelect;
      selectButton.disabled = !current.canSelect || cartLocked();
      const label = current.isSelected ? "Remove from cart" : "Add to cart";
      if (selectButton.textContent !== label) selectButton.textContent = label;
      sheetLevel = unlisted ? null : current.displayed;
    }
    clearTimeout(sheetExpiry);
    refreshSheetTerms = () => {
      if (boot.operatorFee || poolId) renderTerms();
      // An operator's open panel takes traits as they arrive; Pando's keeps what it opened with.
      if (traitHost && boot.operatorFee) {
        const markup = traitMarkup();
        if (traitHost.innerHTML !== markup) updateMarkup(traitHost, markup);
      }
    };
    // Catalogue and closest-match rows can carry an expiry outside the loaded grid.
    function atListingExpiry() {
      const remaining = expiresAt * 1000 - Date.now();
      if (remaining > 0) sheetExpiry = setTimeout(atListingExpiry, Math.min(remaining, 2_147_483_647));
      else renderTerms();
    }
    if (refreshSheetTerms && expiresAt != null) atListingExpiry();
    renderTerms();
    const matches = sheet.querySelector(".similar-scroll");
    if (matches) {
      const params = new URLSearchParams({ like: key, sort: "low", limit: "40", seq: String(listingSeq) });
      void getJson(`${base}/items?${params}`).then((page) => {
        if (!matches.isConnected || !sheet.open) return;
        const entries = page.data.map((item) => ({
          level: { ...item, version: item.poolId === "v4" ? "v4" : item.poolId ? "v2" : null },
          match: item.match,
        }));
        sheetMatches = new Map(entries.map(({ level }) => [level.id, level]));
        matches.innerHTML = similarList(entries, where);
        if (page.total > 2) sheet.querySelector(".sheet-similar-head").insertAdjacentHTML("beforeend",
          `<button class="filter-clear" type="button" data-sheet-like="${esc(key)}">Show all in the list</button>`);
        if (page.total) sheet.querySelector("#similar-title").insertAdjacentHTML("beforeend", ` <span>${fmtCount(page.total)}</span>`);
      }).catch(() => {
        if (matches.isConnected) matches.textContent = "Closest matches could not be read.";
      });
    }
    const image = sheet.querySelector(".sheet-art img[data-full]");
    if (image) {
      const full = new Image();
      full.onload = () => { if (image.isConnected) image.src = full.src; };
      full.src = image.dataset.full;
    }
    const offersHost = sheet.querySelector("[data-opensea-offers]");
    if (offersHost) void loadOpenseaOffers(offersHost);
    if (!sheet.open) sheet.showModal();
    sheet.scrollTop = 0;
    sheet.querySelector(".similar-scroll")?.scrollTo({ top: 0 });
  };
  sheet.addEventListener("click", (e) => {
    const button = e.target instanceof Element ? e.target.closest("button") : null;
    if (button?.dataset.sheetSelect) {
      // On All items the NFT may not be in the cart's copy of the book: use the tile's level.
      refreshSheetTerms?.();
      if (button.disabled || button.hidden) return;
      toggleLevel(sheetLevel);
      sheet.close();
    } else if (boot.catalogue && button?.dataset.sheetLike) {
      location.href = `${collectionPaths(boot.slug, boot.oneCollection).sale}?like=${encodeURIComponent(button.dataset.sheetLike)}`;
    } else if (boot.catalogue && button?.dataset.sheetTraitType !== undefined) {
      const params = new URLSearchParams({ traitType: button.dataset.sheetTraitType, traitValue: button.dataset.sheetTraitValue });
      // Keep the owner view when a trait is chosen from it.
      const owner = new URLSearchParams(location.search).get("owner");
      if (owner) params.set("owner", owner);
      location.href = `${collectionPaths(boot.slug, boot.oneCollection).items}?${params}`;
    } else if (button?.dataset.similarId) {
      const level = sheetMatches.get(button.dataset.similarId);
      if (level) openSheet(level.id, { tokenId: level.tokenId, level });
    } else if (button?.dataset.sheetLike) {
      const like = button.dataset.sheetLike;
      sheet.close();
      setFilter({ ...filter, like });
      grid.scrollIntoView({ block: "start", behavior: "smooth" });
    } else if (button?.dataset.sheetTraitType !== undefined) {
      // Show more like this one: add its trait to the filter.
      const { sheetTraitType: type, sheetTraitValue: value } = button.dataset;
      sheet.close();
      if (!(filter.traits[type] ?? []).includes(value)) setFilter(toggleTrait(filter, type, value));
      grid.scrollIntoView({ block: "start", behavior: "smooth" });
    } else if (e.target === sheet || button?.id === "sheet-close") sheet.close();
  });
}

// ---------------------------------------------------------------- docs

if (page === "docs") {
  document.addEventListener("click", (e) => {
    const button = e.target instanceof Element ? e.target.closest("[data-run]") : null;
    if (!button) return;
    const article = button.closest(".ep");
    run(button.dataset.run, article.querySelector(".timing"), article.querySelector(".out"), button);
  });
}

void extension?.then(module => module?.mountPage?.(page, boot)).catch(() => {});

for (const host of page === "token" ? document.querySelectorAll("[data-opensea-offers]") : []) void loadOpenseaOffers(host);
if (page === "token" && document.querySelector("[data-list-base]")) await import(`./listing.js${new URL(import.meta.url).search}`);
if (page === "token" && document.querySelector("[data-sell-base]")) await import(`./sell.js${new URL(import.meta.url).search}`);

if (page === "wallet") {
  const suggestPrice = extension && (async (...args) => (await extension)?.suggestPrice?.(...args));
  if (document.querySelector("[data-mirror]")) {
    const { mountOrderForms } = await import(`./wallet-order-forms.js${moduleVersion}`);
    mountOrderForms(suggestPrice);
  }
  if (document.querySelector("[data-bulk-listings]")) {
    const { mountBulkListings } = await import(`./bulk-listings.js${moduleVersion}`);
    for (const host of document.querySelectorAll("[data-bulk-listings]")) mountBulkListings(host, { suggestPrice });
  }
}
if (page === "wallet" && document.querySelector("[data-cancel-owner]")) {
  const { mountYourOrders } = await import(`./cancel.js${new URL(import.meta.url).search}`);
  document.querySelectorAll("[data-cancel-owner]").forEach(host => mountYourOrders(host));
}
