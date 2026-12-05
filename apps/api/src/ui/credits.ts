// The credit line in the footer of every page of an operator's site: where its data comes from, built
// from the venues that are on. OpenSea's Platform Terms (section 7) ask for attribution, and OpenSea's
// logo page (https://docs.opensea.io/docs/logos, read 4 December 2026) asks for one of its logo files,
// used as provided. The engine renders the line inside the disclosure slot, which every design's frame
// must place (design-check.mjs), so an operator's edited theme cannot drop it.
//
// Sources, read 4 December 2026:
//   OpenSea's mark, unmodified: https://raw2.seadn.io/app_logos/brand-2026/opensea-mark-black.svg and
//     opensea-mark-white.svg, from OpenSea's logo page ("Use the logo files as provided, and pick the
//     version with the most contrast against your background"; "Use the mark on its own where the full
//     logo won't fit, such as favicons and small UI"). Copied to public/venues/.
//   NFTX and Flayer: no official logo file or brand page could be found (NFTX's former brand kit at
//     docs.nftx.org no longer resolves; docs.nftx.io, nftx.io, flayer.io and vision.flayer.io have none),
//     so they are credited by name and link, with no icon. NFTX's own documentation (docs.nftx.io,
//     Audits) calls Flayer "the codebase that NFTX v4 is built on", and its contracts are published by
//     Flayer Labs (github.com/flayerlabs/nftx-v4-protocol); Flayer Labs' site is flayer.io.
//
// The wording says where data comes from and nothing more: no partnership or endorsement.
import { esc } from "../../public/render.js";

export const CREDIT_LINKS = {
  opensea: "https://opensea.io",
  nftx: "https://nftx.io",
  flayer: "https://flayer.io",
} as const;

/** OpenSea's mark, as provided, for light and for dark themes (public/venues/). */
export const OPENSEA_MARKS = { light: "/venues/opensea-mark-black.svg", dark: "/venues/opensea-mark-white.svg" } as const;

/** Shows the mark with the most contrast for the theme in use. */
export const CREDIT_CSS = `.venue-credits .credit-mark{height:.95em;width:auto;vertical-align:-.12em;margin-right:.3em}
html[data-theme="dark"] .venue-credits .credit-on-light,html:not([data-theme="dark"]) .venue-credits .credit-on-dark{display:none}`;

const link = (venue: keyof typeof CREDIT_LINKS, href: string, inner: string) =>
  `<a data-venue-credit="${venue}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;

/**
 * The credit line for these venues, or "" when none needs one (a site that shows only its own orders).
 * With one collection, the OpenSea link goes to that collection on OpenSea.
 */
export function venueCredits(venues: readonly string[], openseaSlug: string | null = null, marks = true): string {
  const openSea = venues.includes("opensea");
  const nftx = venues.some(venue => venue === "nftx-v2" || venue === "nftx-v4" || venue === "nftx");
  const flayer = venues.includes("nftx-v4") || venues.includes("nftx");
  const named: string[] = [];
  if (openSea) {
    const href = openseaSlug ? `${CREDIT_LINKS.opensea}/collection/${encodeURIComponent(openseaSlug)}` : CREDIT_LINKS.opensea;
    const icons = marks
      ? `<img class="credit-mark credit-on-light" src="${OPENSEA_MARKS.light}" alt="" width="14" height="13"><img class="credit-mark credit-on-dark" src="${OPENSEA_MARKS.dark}" alt="" width="14" height="13">`
      : "";
    named.push(link("opensea", href, `${icons}OpenSea`));
  }
  if (nftx) named.push(link("nftx", CREDIT_LINKS.nftx, "NFTX"));
  if (!named.length) return "";
  const v4 = flayer ? ` NFTX V4 is powered by ${link("flayer", CREDIT_LINKS.flayer, "Flayer")}.` : "";
  return `<span class="venue-credits" data-venue-credits>This site retrieves data from ${named.join(" and ")}.${v4}</span>`;
}

/** The venues whose credit a rendered page must carry, for the setup check. */
export function creditsExpected(venues: readonly string[]): (keyof typeof CREDIT_LINKS)[] {
  const expected: (keyof typeof CREDIT_LINKS)[] = [];
  if (venues.includes("opensea")) expected.push("opensea");
  if (venues.some(venue => venue === "nftx-v2" || venue === "nftx-v4" || venue === "nftx")) expected.push("nftx");
  if (venues.includes("nftx-v4") || venues.includes("nftx")) expected.push("flayer");
  return expected;
}

/** The credits a rendered page carries, as the setup check reads them. */
export function creditsFound(html: string): string[] {
  return [...html.matchAll(/data-venue-credit="([a-z]+)"/g)].map(match => match[1]!);
}
