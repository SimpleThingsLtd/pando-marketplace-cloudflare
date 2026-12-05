// Engine. Whose site the page is: Pando's own, or an operator's, where no text
// may name Pando as the venue or the owner. Shared by the Worker and the browser.
//
// In the browser the page says so on <body data-operator-market>. On the
// server, the Worker registers how to tell for the request being rendered
// (src/ui/operator-copy.ts, one AsyncLocalStorage scope per request).

let serverOperator = () => false;
let serverComparisons = () => true;

/**
 * Whether features that compare a listing with OpenSea, to draw a seller away from it, are shown: always
 * on Pando's own site; on an operator's only with their openSeaComparisons setting. The browser reads
 * <body data-opensea-comparisons>.
 */
export function openSeaComparisonsShown() {
  if (typeof document !== "undefined") return !operatorPage() || document.body?.dataset?.openseaComparisons !== undefined;
  return serverComparisons();
}

/** @param {() => boolean} read */
export function setServerComparisons(read) { serverComparisons = read; }

/** True while drawing an operator's site. */
export function operatorPage() {
  return typeof document !== "undefined" ? document.body?.dataset?.operatorMarket !== undefined : serverOperator();
}

/** @param {() => boolean} read */
export function setServerOperator(read) { serverOperator = read; }

/** What the site's own orders are called as a venue: "Pando" on Pando, "Marketplace" on an operator's site. */
export function ownVenueName(operator = operatorPage()) {
  return operator ? "Marketplace" : "Pando";
}
