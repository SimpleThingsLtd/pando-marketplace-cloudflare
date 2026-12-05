import { testnetBanner, usesOrderBooks } from "../../public/chains.js";
import { alertsRegion, collectionPaths, esc } from "../../public/render.js";
import { operatorVenueCopy } from "../../public/listing-review.js";
import { operatorFeeDisclosure } from "./operator-fee.ts";
import { designFor, type Design } from "./design.ts";
import { ENGINE_FONT, fillFrame, parseFrame, type DesignLink } from "./design-check.mjs";
import { ENGINE_BASE, ENGINE_BASE_ONE_COLLECTION, ENGINE_ONE_COLLECTION_FALLBACK } from "./engine-base.mjs";
import { slugify } from "../collections.ts";
import { CREDIT_CSS, venueCredits } from "./credits.ts";

export type PageId = "home" | "landing" | "catalogue" | "token" | "collection" | "docs" | "wallet" | "none";

export interface PageOptions {
  title: string;
  description: string;
  page: string;
  body: string;
  /** Data the page script reads. Sent as inert JSON, never as code. */
  boot?: unknown;
  /** Changes with every deploy, so a browser never runs an old script against a new page. */
  version: string;
  operatorMarket?: import("../env.ts").OperatorMarket;
  operatorCollection?: string;
}

/** U+2028 and U+2029 end a line in older script parsers, so they are escaped too. */
const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]`, "g");

/** JSON that is safe inside a <script> element whatever the data contains. */
function inert(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(LINE_SEPARATORS, (ch) => `\\u${ch.charCodeAt(0).toString(16)}`);
}

const MARK = `<span class="brand-mark"><svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9v6.3" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><path d="M12 3.4v11.9" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><path d="M19 11.8v3.5" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><path d="M5 15.3a7 5.6 0 0 0 14 0M12 15.3v5.6" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" opacity=".5"/></svg></span>`;

/** The theme toggle's icons; CSS shows the one for the theme it switches to. */
const MOON = `<svg class="icon-moon" width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>`;
const SUN = `<svg class="icon-sun" width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6"/></svg>`;

/**
 * The engine's own frame, used when a design has no frame.html. A design's
 * frame places the same slots; the engine fills every one of them, escaped by
 * the engine, and keeps the head, the scripts and the boot data to itself.
 */
export const ENGINE_FRAME = `<header class="top"><div class="wrap">
<!-- slot:brand -->
<!-- slot:nav -->
<!-- slot:search -->
<!-- slot:wallet -->
<!-- slot:theme-toggle -->
</div></header>
<main class="wrap">
<!-- slot:alerts -->
<!-- slot:content -->
</main>
<footer><div class="wrap"><span><!-- slot:disclosure --></span><nav aria-label="More"><!-- slot:footer-links --></nav></div></footer>
`;
const engineFrame = parseFrame(ENGINE_FRAME).parts;

/**
 * The links an operator declares in theme.json, checked when the design was
 * built (https only, no credentials or fragment) and escaped here. They open
 * with no opener and send no referrer. They are a group of their own, with a
 * visible label and their own landmark, so that one cannot pass for an engine
 * link even when it carries the same words (a declared "Collections", say).
 */
function declaredLinks(links: DesignLink[] | undefined): string {
  if (!links?.length) return "";
  return `<nav class="theme-links" aria-label="Other sites"><span class="theme-links-label">Other sites:</span>${links.map(link =>
    `<a href="${esc(link.href)}" rel="noopener noreferrer">${esc(link.label)}</a>`).join("")}</nav>`;
}

/**
 * The slug of an operator site's one Ethereum collection, as the registry
 * gives it (registry.ts: the pin's slug, its OpenSea slug, its name, or its
 * address, each through slugify), or null on a site with several, an Ink site, or Pando's own.
 */
export function singleCollectionSlug(market: PageOptions["operatorMarket"]): string | null {
  const pin = market?.pins?.length === 1 ? market.pins[0]! : null;
  if (!pin || !usesOrderBooks(pin.chainId)) return null;
  // As the registry makes it (registry.ts freeSlug): the wanted slug through
  // slugify, so an OpenSea slug with an underscore links where the page is.
  const address = pin.address.toLowerCase();
  return slugify(pin.slug || pin.openseaSlug || slugify(pin.name) || address) || address;
}

interface PageExtras {
  /** Rules added after the design's stylesheets (the legacy layer's own). */
  style?: string;
  /** A design to use in place of the site's, for tests. */
  design?: Design;
  beforeHeader?: string;
  scripts?: string;
  hideSearch?: boolean;
  beforeApiLink?: string;
  afterApiLink?: string;
}

export function renderPage(options: PageOptions, extras: PageExtras = {}): string {
  const current = (id: PageId, also?: PageId) =>
    options.page === id || options.page === also ? ' aria-current="page"' : "";
  const market = options.operatorMarket;
  const dataConsole = options.operatorCollection ? "/operator/data?collection=" + encodeURIComponent(options.operatorCollection) : "/operator/data";
  const brand = market?.siteName ?? "Pando Exchange";
  const brandText = market ? `<bdi>${esc(brand)}</bdi>` : esc(brand);
  const branded = (text: string) => market ? text.replaceAll("Pando Exchange", () => brand) : text;
  const title = market && !options.title.includes("Pando Exchange") ? `${options.title} · ${brand}` : branded(options.title);
  const dark = market?.theme === "dark";
  const design = extras.design ?? designFor(market?.design);
  const logo = design.logo ? `<img class="brand-logo" src="${esc(design.logo)}" alt="" height="24">` : "";
  const frame = design.frame ?? engineFrame;
  const links = declaredLinks(design.links);
  const single = singleCollectionSlug(market);
  // Only a site on another chain than Ethereum names it, so an Ethereum page is what it was.
  const chainAttribute = market?.chainId && market.chainId !== 1 ? ` data-chain-id="${esc(market.chainId)}"` : "";
  let css = design.css;
  if (single) {
    if (design.oneCollectionCss && design.oneCollectionCss !== css) css = design.oneCollectionCss;
    else {
      const custom = design.customCss ?? "";
      css = css.slice(0, css.length - custom.length) + ENGINE_ONE_COLLECTION_FALLBACK + custom;
    }
    css = ENGINE_BASE_ONE_COLLECTION + css;
  }
  // A frame without the links slot shows declared links in the footer instead.
  const linksInFooter = links && !frame.some((part, index) => index % 2 === 1 && part === "links");
  // Where the data comes from, for the venues that are on (credits.ts). In the disclosure slot, which
  // every frame must place, so no design can leave it out.
  const credits = market ? venueCredits(market.venues ?? [], market.pins?.length === 1 ? market.pins[0]!.openseaSlug ?? null : null) : "";
  const body = fillFrame(frame, {
    brand: `<a class="brand" aria-label="${esc(brand)}" href="/">${logo || (market ? "" : MARK)}<span>${brandText}</span></a>`,
    nav: single
      // One collection: "Collections" would lead back to the same page. The
      // site name is the way home; the nav goes to the items. The API stays in the footer.
      ? `<nav class="main main-single" aria-label="Main"><a href="${collectionPaths(single, true).items}"${current("catalogue")}>All items</a><a href="${collectionPaths(single, true).sale}"${current("collection")}>For sale</a></nav>`
      : `<nav class="main" aria-label="Main"><a href="/"${current("home", "collection")}>Collections</a><a href="/docs"${current("docs")}>API</a></nav>`,
    search: extras.hideSearch ? "" : `<button type="button" class="theme-toggle search-launch" data-search-open aria-haspopup="dialog" aria-label="Search" title="Search (K)"><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg></button>`,
    wallet: `<div class="wallet"><button class="btn wallet-button" type="button" id="wallet-button" aria-haspopup="true" aria-expanded="false" aria-controls="wallet-menu">Connect<span class="wallet-long"> wallet</span></button><div class="wallet-menu" id="wallet-menu" hidden></div></div>`,
    "theme-toggle": `<button class="theme-toggle" type="button" data-theme-toggle aria-pressed="${dark}" aria-label="Switch to ${dark ? "light" : "dark"} mode" title="${dark ? "Light" : "Dark"} mode">${MOON}${SUN}</button>`,
    alerts: ["collection", "catalogue", "token"].includes(options.page) ? alertsRegion : "",
    content: options.body,
    disclosure: `${!market || operatorVenueCopy(market.venues).nftx ? "NFTX pool prices are indicative. " : ""}Purchase quotes include venue fees; gas is additional. Each purchase requires confirmation in your wallet. ${brandText} never holds funds or keys.${market ? " " + operatorFeeDisclosure(market.feeBps, market.feeRecipient, market.venues) : ""}${credits ? " " + credits : ""}`,
    "footer-links": `${market ? `<a href="${esc(dataConsole)}">Operator data</a>` : extras.beforeApiLink ?? ""}<a href="/docs">API reference</a>${market ? "" : extras.afterApiLink ?? ""}${linksInFooter ? links : ""}`,
    links,
  });
  return `<!doctype html>
<html lang="en" data-theme="${dark ? "dark" : "light"}" data-view="${design.defaultView}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(branded(options.description))}">
<meta name="theme-color" content="${dark ? "#0c1016" : "#ffffff"}">
<script src="/theme.js?v=${esc(options.version)}"></script>
${market ? "" : '<link rel="icon" href="/favicon.svg" type="image/svg+xml">'}
<link rel="preload" href="${ENGINE_FONT}" as="font" type="font/woff2" crossorigin>
<style>${ENGINE_BASE}${css}${extras.style ?? ""}</style>${credits ? `
<style>${CREDIT_CSS}</style>` : ""}
${extras.hideSearch ? "" : `<script type="module" src="/app.js?v=${esc(options.version)}"></script>
<script type="module" src="/search.js?v=${esc(options.version)}"></script>`}
${market && ["catalogue", "collection"].includes(options.page) ? `<script type="module" src="/market-data.js?v=${esc(options.version)}"></script>` : ""}
${extras.scripts ?? ""}
<script type="module" src="/wallet.js?v=${esc(options.version)}"></script>
</head>
<body data-page="${options.page}"${market ? ' data-operator-market=""' : ""}${market?.openSeaComparisons ? " data-opensea-comparisons" : ""}${single ? " data-one-collection" : ""}${chainAttribute}>
${testnetBanner(market?.chainId, market?.venues)}${extras.beforeHeader ?? ""}${body}${options.boot === undefined ? "" : `<script type="application/json" id="boot">${inert(options.boot)}</script>`}
</body>
</html>`;
}

/**
 * Pages run no inline script and load nothing from anywhere else, and the
 * policy says so. Styles are inline because they ship inside the page.
 */
export function pageSecurityHeaders(host: string): Record<string, string> {
  return {
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self' wss://${host}`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };
}
