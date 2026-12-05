// Who may be handed data read from OpenSea's API on an operator's site.
//
// OpenSea's Platform Terms (section 7) forbid passing API data to third parties without its written
// permission. An operator's site shows OpenSea's listings, offers, names, traits and pictures on its own
// pages, read with the operator's own key. Its public API (anything another site or program can call)
// answers as the site would with the OpenSea venue switched off, unless the operator has switched
// `shareOpenSeaData` on, saying they hold that permission.
//
// The site's own pages call the same URLs as everyone else (the page scripts are shared with Pando's own
// marketplace and build their URLs in many places), so the answer's shape is decided per request: a
// request whose browser says it comes from a page on this same site gets the fuller shape. Every other
// request, and every request that is not from a browser, gets the shape without OpenSea. Browsers set
// `Sec-Fetch-Site` themselves and a page cannot change it, so another site's page cannot ask for the fuller
// shape. A program that is not a browser can send any header it likes, just as it can read the pages; this
// stops the site offering OpenSea's data as an API, not someone determined to scrape it.
//
// No shared cache may hand the fuller shape to anyone else. On an operator's site every API answer is
// `no-store` (http.ts envelope) and each answer names the headers it depends on in `Vary`. A picture
// stored from OpenSea's copy is `private` and short-lived (`openSeaImageHeaders`).
import type { Context } from "hono";
import type { Env } from "./env.ts";

/**
 * True when the browser says this request comes from a page on this same site: `Sec-Fetch-Site:
 * same-origin`, and an `Origin` (sent on every POST and WebSocket) that is this site's own.
 */
export function hasPageStanding(request: Request): boolean {
  if (request.headers.get("Sec-Fetch-Site") !== "same-origin") return false;
  const origin = request.headers.get("Origin");
  const own = new URL(request.url).origin;
  if (origin !== null && origin !== own) return false;
  const reads = request.method === "GET" || request.method === "HEAD";
  const socket = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  // A browser always sends Origin on a POST and a WebSocket. One without it is not a page of this site.
  if ((!reads || socket) && origin !== own) return false;
  return true;
}

/** Whether this operator's site keeps OpenSea's data out of its public API. False on Pando's own marketplace. */
export function keepsOpenSeaPrivate(env: Pick<Env, "operatorMarket">): boolean {
  const market = env.operatorMarket;
  return Boolean(market && market.venues.includes("opensea") && !market.shareOpenSeaData);
}

/** Whether this request is answered without OpenSea's data. */
export function withholdsOpenSea(env: Pick<Env, "operatorMarket">, request: Request): boolean {
  return keepsOpenSeaPrivate(env) && !hasPageStanding(request);
}

/**
 * Book reads answered for a caller without the page's standing as the book would answer with OpenSea
 * switched off (book.ts `withheldCall`). Anything else a route calls on a book is passed through
 * unchanged: writes, and reads that carry nothing from OpenSea.
 */
export const WITHHELD_BOOK_READS = [
  "depth", "page", "items", "catalogue", "findToken", "traitIndex", "offerTraits", "traitSet", "liquidity", "poolTokenPage",
  "poolCurveResource", "basketComparison", "walletHoldings", "stats", "floorHistory", "hubOffers", "alertOrders",
  "makerListingRows", "hubOrdersBy", "recentActivity", "activity",
] as const;
export type WithheldBookRead = typeof WITHHELD_BOOK_READS[number];

/**
 * The header the Worker puts on a WebSocket it forwards to a book for a caller without the page's standing
 * ("outside"), whatever the setting is then: the book decides at every message, from its own current
 * settings, whether that socket hears OpenSea, so switching sharing off reaches sockets already open.
 */
export const WITHHELD_SOCKET_HEADER = "X-Marketplace-Audience";

/** The settings as a caller without the page's standing sees them: OpenSea switched off, and its key out of reach. */
export function withheldMarket<T extends Pick<Env, "operatorMarket" | "OPENSEA_API_KEY">>(env: T): T {
  const market = env.operatorMarket!;
  return {
    ...env,
    operatorMarket: { ...market, venues: market.venues.filter(venue => venue !== "opensea"), openSeaWithheld: true },
    OPENSEA_API_KEY: undefined,
  };
}

/**
 * The Worker's environment for one request without the page's standing: the withheld settings, and a
 * book namespace whose reads in WITHHELD_BOOK_READS go to `withheldCall` and whose WebSockets are marked.
 */
export function withheldEnv(env: Env): Env {
  const books = env.BOOK;
  const reads = new Set<string>(WITHHELD_BOOK_READS);
  const BOOK = new Proxy(books, {
    get(target, key) {
      if (key === "get") {
        return (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions) => {
          const stub = target.get(id, options);
          return new Proxy(stub, {
            get(inner, method) {
              if (typeof method === "string" && reads.has(method)) {
                return (...args: unknown[]) => inner.withheldCall(method as WithheldBookRead, args);
              }
              if (method === "fetch") {
                return (request: Request) => {
                  const marked = new Request(request);
                  marked.headers.set(WITHHELD_SOCKET_HEADER, "withheld");
                  return inner.fetch(marked);
                };
              }
              const value = Reflect.get(inner, method);
              return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, inner, args) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...withheldMarket(env), BOOK };
}

/** The headers every API answer on a site that keeps OpenSea's data private depends on. */
export function varyOnStanding(c: Context): void {
  c.header("Vary", "Sec-Fetch-Site, Origin", { append: true });
}

/**
 * True for a picture stored from OpenSea's copy: its record says so (`source`), or it was stored before
 * that field existed and its free-text origin says it was OpenSea's copy.
 */
export function fromOpenSea(object: Pick<R2Object, "customMetadata">): boolean {
  const meta = object.customMetadata ?? {};
  return meta.source === "opensea" || (meta.source === undefined && /^OpenSea's copy/.test(meta.origin ?? ""));
}
