import { inkPurchaseRoute, purchaseEnabled, purchasePath, purchaseScript } from "./purchase-route.ts";
import { nativeBase, nativePage, nativeRoute, type NativeHost } from "./native.ts";
import { nativeSection, type NativePage, type NativeRow } from "./native-view.ts";
import { esc } from "../../apps/api/public/render.js";
import { isCanonicalTokenId } from "../../apps/api/public/filter.js";
import { inkSettings, inkVariables, thinkers, type InkSettings } from "./config.ts";
import { inkPrice, readSource, venues, type Source, type Venue } from "./sources.ts";
import { hasPageStanding } from "../../apps/api/src/opensea-sharing.ts";
import { CREDIT_CSS, venueCredits } from "../../apps/api/src/ui/credits.ts";
import { inventoryBrowser, inventoryScript } from "./inventory-browser.ts";
import { DEFAULT_SITE_NAME, settingsFromVariables, SettingsError, VENUES, type SettingVariables } from "../operator-settings/settings.ts";
import { storefrontTheme, storefrontThemePath } from "./storefront-theme.ts";

export const inkCollectionPath = `/c/${thinkers.slug}`;
const identity = `${thinkers.chainId}/${thinkers.address}`;
const dataPath = `/operator/data/view/${identity}`;
const snapshotPath = `/v1/market-data/${identity}`;
// The API answers differ with the caller's standing (apps/api/src/opensea-sharing.ts).
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Sec-Fetch-Site, Origin" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const cssPath = "/ink-market.css";
// Ink's own colours and type, as the design tokens it reads. A host passes its
// design's tokens.css instead (the Cloudflare template does); the layout below
// stays the same. --row-line and --focus are Ink's own and fall back to the
// design's --line and --accent.
export const inkTokens = `
:root{--wash:#f5f4fa;--ink:#24223a;--raise:white;--line:#dedbeb;--row-line:#ebe8f2;--accent:#4e348d;--focus:#4e348d;--soft:#5c5670;--font:system-ui,sans-serif}
[data-theme="dark"]{--wash:#0c1016;--ink:#eef1f6;--raise:#131821;--line:#242b37;--row-line:#242b37;--accent:#3ecf95;--soft:#a2abbb}
`;
const layoutCss = `
:root{font:16px/1.55 var(--font);color:var(--ink);background:var(--wash)}
body{margin:0}main,header nav{width:min(70rem,calc(100% - 2.5rem));margin:auto}
header{border-bottom:1px solid var(--line);background:var(--raise)}nav{display:flex;align-items:center;flex-wrap:wrap;gap:.5rem 1.4rem;padding:.9rem 0}
main{padding:clamp(1.5rem,5vw,4rem) 0}h1{font-size:clamp(3rem,10vw,7rem);line-height:1;letter-spacing:-.065em;margin:.35rem 0 .8rem}
h2{line-height:1.2;margin:0 0 .5rem}p{margin:.55rem 0}a{color:var(--accent);text-underline-offset:.22em}
a:focus-visible{outline:2px solid var(--focus,var(--accent));outline-offset:4px}code{overflow-wrap:anywhere}small,time{color:var(--soft)}
.book{margin-top:1.5rem}
.book form,.source-pages{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem 1rem}
.book input,.book select{font:inherit;max-width:100%}
.book table{overflow-wrap:anywhere}
.source-pages{align-items:flex-start;margin-top:1rem;padding:0;list-style:none}
.source-pages li{flex:1 1 13rem}.source-pages nav{padding:.25rem 0}
section,.data{background:var(--raise);border:1px solid var(--line);border-radius:1rem;padding:clamp(1rem,3vw,1.6rem)}
table{width:100%;border-collapse:collapse;margin:.75rem 0;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:.55rem .2rem;border-bottom:1px solid var(--row-line,var(--line))}td:last-child,th:last-child{text-align:right}
.indexed-data-previews{display:flex;flex-wrap:wrap;gap:.75rem 2rem;margin:.75rem 0}
.indexed-data-previews>div{flex:1 1 14rem}.indexed-data-previews h3{margin:0}
.indexed-data-controls{display:flex;flex-wrap:wrap;gap:.35rem}.indexed-data-controls[hidden]{display:none}
.indexed-data-controls button[aria-disabled="true"]{opacity:.55;cursor:default}
[data-theme="dark"]{color-scheme:dark}[data-theme="dark"] header{border-color:var(--line)}[data-theme="dark"] :is(th,td){border-color:var(--row-line,var(--line))}
button{font:inherit;margin:.35rem 0}small[role=status]{display:block}.data{margin-top:1rem}.identity{color:var(--soft)}
`;
/** The Ink page's stylesheet: the tokens it is given, then its own layout. */
export const inkStylesheet = (tokens = inkTokens) => tokens + layoutCss + CREDIT_CSS;

function html(siteName: string, theme: "light" | "dark", content: string, credits = "") {
  return new Response(`<!doctype html><html lang="en" data-theme="${esc(theme)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(thinkers.name)} · ${esc(siteName)}</title>
<script src="${storefrontThemePath}"></script>
<link rel="stylesheet" href="${cssPath}"><script type="module" src="/market-data.js"></script><script type="module" src="${inventoryScript}"></script><script type="module" src="${purchaseScript}"></script></head><body><header><nav aria-label="Marketplace">
<a href="/"><bdi>${esc(siteName)}</bdi></a><a href="${dataPath}">Local data</a><a href="/setup">Setup</a><button type="button" id="theme-toggle">Dark mode</button>
</nav></header><main>${content}</main>${credits ? `<footer><small>${credits}</small></footer>` : ""}</body></html>`, {
    headers: {
      ...headers, "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "Referrer-Policy": "no-referrer",
    },
  });
}

const venueNames = { native: "Operator", opensea: venues.opensea.name, nftx: venues.nftx.name, "nftx-listings": venues["nftx-listings"].name };
type BookVenue = keyof typeof venueNames;
type BookRow =
  | { venue: "native"; row: NativeRow; ask: string | null; freshUntil: number }
  | { venue: Venue; row: Source["rows"][number]; ask: string | null; freshUntil: number };
type LocalPage = NativePage | { status: "unavailable"; rows: []; next: null; block: ""; readAt: null; freshUntil: null };

function observed(readAt: string | null, freshUntil: number | null) {
  return readAt && freshUntil ? `<small>Read <time datetime="${readAt}">${readAt}</time>.
<span data-source-until="${freshUntil}"${Date.now() < freshUntil ? " hidden" : ""}>Earlier observation. Refresh to check this source.</span></small>` : "";
}

function pageLinks(url: URL, key: BookVenue, next: string | null) {
  const query = new URLSearchParams(url.search);
  query.delete("refresh");
  query.delete(key);
  const name = key === "native" ? key : venueNames[key];
  const href = () => esc(inkCollectionPath + (query.size ? "?" + query : "") + "#inventory");
  const first = url.searchParams.has(key) ? `<a href="${href()}">First ${name} page</a>` : "";
  if (next) query.set(key, next);
  return first || next ? `<nav aria-label="${venueNames[key]} pages">${first}${next ? `<a href="${href()}">Next ${name} page</a>` : ""}</nav>` : "";
}

function sourceStatus(source: Source, url: URL) {
  const venue = venues[source.venue];
  const message = source.status === "unconfigured" ? "Add an OpenSea API key to enable this feed." :
    source.status === "unavailable" ? `${venue.name} data is currently unavailable.${source.problem ? " " + esc(source.problem) : ""}` :
    `${source.rows.length} ${source.venue === "opensea" ? "displayed asks" : source.venue === "nftx" ? "pool tokens" : "venue listings"} on this page.`;
  return `<li><a href="${venue.href}">${venue.name}</a><p>${message}</p>
${source.venue === "nftx" && source.rows.length ? "<small>Selected-token ETH pricing is unavailable.</small>" : ""}
${observed(source.readAt, source.freshUntil)}
${pageLinks(url, source.venue, source.next)}</li>`;
}

function nativeStatus(page: LocalPage, url: URL) {
  const message = page.status === "unavailable" ? "Operator listings are currently unavailable." :
    `${page.rows.length} listings on this page.${page.status === "partial" ? " Some listing checks are unavailable." : ""}`;
  return `<li><strong>Operator</strong><p>${message}</p>
${page.block ? `<small>Checked at Ink block ${esc(page.block)}</small>` : ""}
${observed(page.readAt, page.freshUntil)}
${pageLinks(url, "native", page.next)}</li>`;
}

function orderEndMs(item: BookRow) {
  // Only convert a signed end time when its milliseconds fit a JavaScript date.
  const end = Number(item.row.expires ?? Infinity) * 1000;
  return end <= 8.64e15 ? end : Infinity;
}

function bookRow(item: BookRow, checkout: boolean) {
  const { venue, row, ask, freshUntil } = item;
  const orderEnd = orderEndMs(item);
  const reviewUntil = Math.min(freshUntil, orderEnd);
  const now = Date.now();
  const status = now >= orderEnd ? "Expired ask" : now >= freshUntil ? (row.expires ? "Stale ask" : "Earlier observation") : "";
  const observation = `data-row-until="${freshUntil}"${row.expires ? " data-ask" : ""}${Number.isFinite(orderEnd) ? ' data-order-end="' + orderEnd + '"' : ""}`;
  const ends = Number.isFinite(orderEnd) ? `<noscript><small>Ends <time>${new Date(orderEnd).toISOString()}</time></small></noscript>` : "";
  if (venue === "native") {
    const state = row.state === "active" ? (status ? "" : `<button type="button" data-action="buy" data-review-until="${reviewUntil}">Review buy</button>`) :
      row.state === "suspended" ? "Suspended" : "Status unavailable";
    return `<tr ${observation} data-hash="${esc(row.orderHash)}" data-id="${esc(row.tokenId)}" data-price="${esc(row.priceWei)}" data-maker="${esc(row.maker)}">
<td>#${esc(row.tokenId)}</td><td>Operator</td><td data-ink-price>${status || (ask === null ? "Unavailable" : inkPrice(ask))}</td>
<td>${state} <button type="button" data-action="cancel" hidden>Review cancel</button>${ends}</td></tr>`;
  }
  const changing = venue === "opensea" && row.fixedPrice === false;
  const price = row.venueTerms ? esc(row.venueTerms) : ask === null ? "Unavailable" : inkPrice(ask, row.price?.currency);
  let action = "";
  if (venue === "nftx-listings") action = `<a href="${esc(row.href)}">View listing on NFTX</a>`;
  if (venue === "opensea") {
    action = `<a href="${esc(row.href)}">View on OpenSea</a>`;
    if (!status && checkout && row.price?.currency === "ETH" && row.fixedPrice && row.orderHash && ask !== null) {
      action = `<div><button type="button" data-ink-purchase data-token-id="${esc(row.tokenId)}" data-order-hash="${esc(row.orderHash)}"
data-max-value-wei="${esc(ask)}" data-price="${price}" data-review-until="${reviewUntil}">Review purchase</button>
<small role="status"></small></div>`;
    }
  }
  return `<tr ${observation}><td><a href="${esc(row.href)}">#${esc(row.tokenId)}</a></td><td>${venueNames[venue]}</td><td data-ink-price>${status || (changing ? `Changing price · observed ${price}` : price)}</td>
<td>${action}${ends}</td></tr>`;
}

function inventory(local: LocalPage | null, sources: readonly Source[], url: URL, checkout: boolean) {
  const keys: BookVenue[] = [...(local ? ["native" as const] : []), ...sources.map(source => source.venue)];
  const requested = url.searchParams.get("venue");
  const venue = keys.find(key => key === requested) ?? "";
  const token = (url.searchParams.get("token") ?? "").trim().slice(0, 100);
  const id = token.replace(/^#/, "").replace(/^0+(?=\d)/, "");
  const tokenId = isCanonicalTokenId(id) ? id : null;
  const rows: BookRow[] = [
    ...(local?.rows ?? []).map(row => ({ venue: "native" as const, row, ask: row.state === "active" ? row.priceWei : null, freshUntil: local?.freshUntil ?? 0 })),
    ...sources.flatMap(source => source.rows.map(row => ({ venue: source.venue, row, ask: row.price?.amount ?? null, freshUntil: source.freshUntil ?? 0 }))),
  ];
  const visible = rows.filter(item => (!venue || item.venue === venue) && (!token || item.row.tokenId === tokenId));
  const distinct = new Set(visible.map(item => item.row.tokenId)).size;
  // A different document URL forces a new server read even with script disabled.
  const refresh = new URLSearchParams(url.search);
  if (refresh.has("refresh")) refresh.delete("refresh");
  else refresh.set("refresh", "1");
  const refreshPath = inkCollectionPath + (refresh.size ? "?" + refresh : "") + "#inventory";
  const now = Date.now();
  // Keep the loaded pages' fixed ETH asks available even when a display filter hides their rows.
  const fixedEthAsks = rows.flatMap(item => {
    const price = item.venue === "native" ? item.ask : item.row.priceWei;
    const until = Math.min(item.freshUntil, orderEndMs(item));
    return price && until > now ? [[price, until]] : [];
  });
  const aged = (item: BookRow) => now >= Math.min(item.freshUntil, orderEndMs(item));
  const weth = (item: BookRow) => item.venue === "opensea" && item.row.price?.currency === "WETH";
  const changing = (item: BookRow) => item.venue === "opensea" && item.row.fixedPrice === false;
  visible.sort((a, b) => {
    if (aged(a) !== aged(b)) return Number(aged(a)) - Number(aged(b));
    if (a.ask === null || b.ask === null) return Number(a.ask === null) - Number(b.ask === null);
    if (changing(a) !== changing(b)) return Number(changing(a)) - Number(changing(b));
    if (changing(a)) return 0;
    if (weth(a) !== weth(b)) return Number(weth(a)) - Number(weth(b));
    const left = BigInt(a.ask), right = BigInt(b.ask);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return `<div class="book" id="inventory" data-fixed-eth-asks="${esc(JSON.stringify(fixedEthAsks))}"><h2>Collection inventory</h2>
<form method="get" action="${inkCollectionPath}#inventory">
${keys.flatMap(key => url.searchParams.getAll(key).map(value => `<input type="hidden" name="${key}" value="${esc(value)}">`)).join("")}
<label>Venue <select name="venue"><option value="">All venues</option>${keys.map(key => `<option value="${key}"${key === venue ? " selected" : ""}>${venueNames[key]}</option>`).join("")}</select></label>
<label>Token ID <input name="token" type="search" maxlength="100" size="12" value="${esc(token)}"></label>
<button type="submit">Apply filters</button>
</form>
<p>Search covers the currently loaded page from each venue. Fixed ETH asks come first, then fixed WETH asks, lowest first within each currency. Changing prices follow in venue order.
<a href="${esc(refreshPath)}">Refresh these pages</a></p>
<noscript><p>Prices reflect the read times below. Refresh to check current availability.</p></noscript>
${visible.length ? `<table aria-label="Collection inventory"><caption>Showing ${visible.length} ${visible.length === 1 ? "row" : "rows"} for ${distinct} distinct NFT${distinct === 1 ? "" : "s"} from the loaded pages.</caption><thead><tr><th scope="col">Token</th><th scope="col">Venue</th>
<th scope="col">Price</th><th scope="col">Action</th></tr></thead><tbody>
${visible.map(row => bookRow(row, checkout)).join("")}</tbody></table>` : "<p>No matching inventory on the loaded pages.</p>"}
<ul class="source-pages" aria-label="Venue status and pages">
${local ? nativeStatus(local, url) : ""}${sources.map(source => sourceStatus(source, url)).join("")}
</ul></div>`;
}

function cursor(query: URLSearchParams, key: Venue) {
  const values = query.getAll(key);
  if (values.length > 1 || (values.length === 1 && (!values[0] || values[0].length > 2048))) {
    throw new Error("Invalid cursor.");
  }
  return values[0] ?? null;
}

/** THINKERS_ marketplace entry point shared by both hosts. */
export async function inkMarket(request: Request, env: InkSettings & SettingVariables, nativeHost?: NativeHost, look: { tokens?: string } = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === storefrontThemePath && ["GET", "HEAD"].includes(request.method)) return storefrontTheme(request);
  let settings;
  try { settings = settingsFromVariables(inkVariables(env)); }
  catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return json({ error: error.message }, 503);
  }
  const enabled = settings?.venues ?? VENUES;
  const siteName = settings?.siteName ?? DEFAULT_SITE_NAME;
  const theme = settings?.theme ?? "light";
  // The site's API answers a caller without the standing of the site's own pages as with OpenSea off,
  // unless the operator shares OpenSea's data (apps/api/src/opensea-sharing.ts). The pages show it either way.
  const api = path.startsWith("/api/") || path === purchasePath;
  const openSea = enabled.includes("opensea") && !(api && !settings?.shareOpenSeaData && !hasPageStanding(request));
  const native = enabled.includes("native");
  const v4 = enabled.includes("nftx-v4");
  const venueOff = () => json({ error: "This venue is switched off for this marketplace." }, 404);
  if (!openSea && path === purchasePath) return venueOff();
  const purchase = await inkPurchaseRoute(request, env, path);
  if (purchase) return purchase;
  const config = inkSettings(env);
  if (path === "/v1/health" && request.method === "GET") return json({
    ok: true, feeBps: config.feeBps, configured: {
      feeRecipient: Boolean(config.feeRecipient), opensea: Boolean(openSea && config.openSeaKey), nftx: v4, x402: false,
    },
  });
  const checkout = openSea && purchaseEnabled(env);
  const nativeEnabled = Boolean(native && nativeHost && env.INK_RPC_URL);
  if (path === nativeBase || path.startsWith(nativeBase + "/")) {
    const makerRead = path === nativeBase && request.method === "GET" && url.searchParams.has("maker");
    if (!native && !makerRead && ![nativeBase + "/cancel", nativeBase + "/cancel-draft", nativeBase + "/receipt"].includes(path)) return venueOff();
    return nativeRoute(request, env, nativeHost);
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "Ink marketplace routes are read-only." }, 405);
  }
  if (path === inventoryScript) return new Response(request.method === "HEAD" ? null : inventoryBrowser, {
    headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" },
  });
  if (path === cssPath) return new Response(inkStylesheet(look.tokens), {
    headers: { ...headers, "Content-Type": "text/css; charset=utf-8" },
  });
  if (path === "/api/config") return json({
    collections: [{ ...thinkers, openSeaSlug: openSea ? thinkers.slug : null, canList: nativeEnabled }],
    operatorData: Boolean(env.PANDO_DATA_ORIGIN), setupRequired: false,
  });
  if (path !== "/" && path !== "/index.html" && path !== inkCollectionPath && path !== "/api/ink/market") {
    return json({ error: "No such Ink marketplace route." }, 404);
  }
  const collection = url.searchParams.get("collection");
  if (collection !== null && collection.toLowerCase() !== thinkers.address) return json({ error: "Collection outside this marketplace." }, 404);
  let openSeaCursor, nftxCursor, listingCursor;
  try {
    openSeaCursor = cursor(url.searchParams, "opensea");
    nftxCursor = cursor(url.searchParams, "nftx");
    listingCursor = cursor(url.searchParams, "nftx-listings");
  } catch {
    return json({ error: "Invalid marketplace cursor." }, 400);
  }
  if (request.method === "HEAD") return path === "/api/ink/market" ? json(null) : html(siteName, theme, "");
  const after = url.searchParams.get("native");
  if (url.searchParams.getAll("native").length > 1 || (after !== null && !/^0x[0-9a-f]{64}$/.test(after))) return json({ error: "Invalid native cursor." }, 400);
  const [local, ...sources] = await Promise.all([
    nativeEnabled && nativeHost ? (async () => {
      if (!await nativeHost.allow(false)) throw new Error("Rate limited");
      return nativePage(env, nativeHost, after);
    })().catch((): LocalPage => ({ status: "unavailable", rows: [], next: null, block: "", readAt: null, freshUntil: null })) : null,
    ...(openSea ? [readSource("opensea", openSeaCursor, config.openSeaKey)] : []),
    ...(v4 ? [readSource("nftx", nftxCursor), readSource("nftx-listings", listingCursor)] : []),
  ] as const);
  if (path === "/api/ink/market") return json({
    collection: thinkers, sources, native: local, capabilities: { nativeOrders: nativeEnabled, checkout: nativeEnabled || checkout }, dataPath, snapshotPath,
  });
  const book = inventory(local, sources, url, checkout);
  return html(siteName, theme, `
    <p class="identity">Ink mainnet · Chain 57073</p><h1>${thinkers.name}</h1>
    <p><a href="https://explorer.inkonchain.com/token/${thinkers.address}"><code>${thinkers.address}</code></a></p>
    ${local ? nativeSection(config, book, enabled) : `<section>${book}</section>`}
    ${!native && nativeHost && env.INK_RPC_URL ? nativeSection(config, "", enabled) : ""}
    <aside class="data" data-indexed-collection="${thinkers.address}" data-chain-id="57073" hidden></aside>
    ${env.PANDO_DATA_ORIGIN ? `<p><a href="/operator/data?collection=${thinkers.address}">Operator data setup</a></p>` : ""}`,
    // Where the data comes from, for the venues that are on (apps/api/src/ui/credits.ts).
    venueCredits(enabled, thinkers.slug));
}
