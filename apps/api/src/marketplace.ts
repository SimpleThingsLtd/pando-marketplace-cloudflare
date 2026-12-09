import { secureHttp } from "./transport.ts";
import { attemptKey } from "./attempt-key.ts";
import { reviewedCollectionsPhrase } from "./chain.ts";
import { testnetFacts, usesOrderBooks } from "../public/chains.js";
import { ITEM_SORTS } from "./catalogue-store.ts";
import {
  Address,
  buildNativeFill,
  type Depth,
  type DepthLevel,
  encodeFulfillment,
  type HubEvent,
  orderHash,
  SignedListing,
  UnsupportedFulfillment,
  WeiString,
} from "@hub/shared";
import { ACTIVITY_TYPES, type ActivityType } from "./activity.ts";
import { validTokenId } from "./catalogue.ts";
import { renderCatalogue, renderToken } from "./ui/catalogue.ts";
import { fetchTokenOffers } from "./sources/opensea-offers.ts";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import { zeroAddress } from "viem";
import { z } from "zod";
import { collectionCapabilities, hasRowThumbnails, supportsPoolImpact } from "../public/capabilities.js";
import { emptyFilter, filterFromParams, ownerAddress } from "../public/filter.js";
import { type CollectionRecord, syncConfigOf } from "./collections.ts";
import { bookFor, collectionKey, type Env, feeBps, feeRecipient, poolVenue, publicMessage, registryFor, rpcFor, siteChainId, venueEnabled } from "./env.ts";
import { comparisonOf } from "../public/render.js";
import { type AppEnv, cacheFor, cacheUntil, depthUntil, earliest, envelope, fail, quotesUntil, refuseCompromised, validate } from "./http.ts";
import { getFirst, logoKey, logoStored, readDisplayImage, tokenImageKey } from "./media/store.ts";
import { readRowImage } from "./media/rows.ts";
import { reviewSwap, SwapError, swapOptions, SwapOptionsQuery, SwapReviewInput, swapSupported } from "./nftx-swap.ts";
import { royaltiesEnabled } from "./royalties.ts";
import { reviewSale, SellError, sellOptions, SellOptionsInput, SellReviewInput, sellSupported } from "./sell.ts";
import { acceptOffer as acceptHubOffer, AcceptInput, HubOfferError, listOffers, OfferInput, offerRoute, OfferSubmission, offerWalletEnabled, prepareOffer as prepareHubOffer, submitOffer } from "./hub-offers.ts";
import { CancelError, CancelInput, confirmCancel, MakerQuery, MakerOrdersQuery, makerOrders, prepareCancel } from "./cancel.ts";
import { mountWalletRoutes } from "./wallet.ts";
import { hubListingForFill, ListingError, ListingInput, ListingSubmission, listingRoute, listingWallet, prepareListing, purchasable, quoteHubListing, SEAPORT_REFUSED, SEAPORT_REFUSED_REASON, submitListing } from "./listings.ts";
import { PurchaseInvalidRequest, PurchaseSelectionUnavailable, PurchaseUnavailable, PurchaseSimulationFailed, quoteNftxPurchase } from "./purchases.ts";
import { buildBulkListings, BulkListingBuild, BulkListingSubmit, submitBulkListings } from "./bulk-listings.ts";
import { quoteOpenSeaPurchase } from "./purchases-opensea.ts";
import { MAX_SEAPORT_CART_LISTINGS, quoteSeaportCart } from "./purchases-seaport-cart.ts";
import { pendingQuote } from "./pool-quotes.ts";
import { LiquidityInvalidRequest, LiquidityNotFound, LiquidityUpstreamError, readLiquidity, readPoolTokens } from "./sources/liquidity.ts";
import { readNftxV4Listings } from "./sources/nftx-listings.ts";
import type { PoolCurve } from "./sources/pool-curve.ts";
import { PoolComparisonChanged, PoolImpactInputError, PoolImpactUnavailableError, readComparedPoolImpact, readPoolImpact, v4CurveNow, v4SizesUntil } from "./sources/pool-impact.ts";
import { fetchBestListingsPage, SourceNotConfigured, variableOpenSeaPrice } from "./sources/opensea.ts";
import { type CollectionBoot, type CollectionCart, hasActivity, renderCollection, renderNotFound } from "./ui/collection.ts";
import { renderDocs } from "./ui/docs.ts";
import { singleCollectionSlug } from "./ui/layout.ts";
import { collectionPaths } from "../public/render.js";
import { renderHome } from "./ui/home.ts";
import { landingStateOf, landingTag, renderLanding, showsLanding } from "./ui/landing.ts";
import { withOperatorCopy, withSiteChain } from "./ui/operator-copy.ts";
import { designFor } from "./ui/design.ts";
import { pageSecurityHeaders, type PageOptions, renderPage } from "./ui/layout.ts";
import { OPENSEA_IMAGE_MAX_AGE_SECONDS } from "./opensea-retention.ts";
import { fromOpenSea, hasPageStanding, keepsOpenSeaPrivate, varyOnStanding, WITHHELD_SOCKET_HEADER, withheldEnv } from "./opensea-sharing.ts";


export interface MarketplaceOptions {
  beforeRoutes?: MiddlewareHandler<AppEnv>;
  capabilities?: typeof collectionCapabilities;
  collectionCart?: CollectionCart;
  docs?: (origin: string, sample: Parameters<typeof renderDocs>[1], market?: Env["operatorMarket"]) => string;
  page?: (options: PageOptions, env: Env) => string;
  health?: (env: Env) => { configured: Record<string, boolean>; x402: boolean };
  orderAdmission?: MiddlewareHandler<AppEnv>;
  versionAsset?: (asset: Response, tag: string) => Promise<Response>;
  mountExtraRoutes?: (app: Hono<AppEnv>, routes: MarketplaceRoutes) => void;
}

export interface MarketplaceRoutes {
  chainReads: typeof chainReads;
  pricedWallet: MiddlewareHandler<AppEnv>;
  CollectionParams: typeof CollectionParams;
  DepthQuery: typeof DepthQuery;
  lookup: typeof lookup;
  originOf: typeof originOf;
  unavailableHere: typeof unavailableHere;
  collectionResource: (record: CollectionRecord, origin: string, forceTesting?: boolean, market?: Env["operatorMarket"]) => unknown;
  html: (c: Context<AppEnv>, page: string, title: string, description: string, body: string, boot?: unknown, status?: 200 | 404 | 503, operatorCollection?: string) => Response;
}

const CollectionParams = z.object({
  chainId: z.coerce.number().int().positive(),
  collection: Address,
});

const TokenId = z.string().refine(validTokenId, "Expected a decimal token ID within uint256.");
const CatalogueParams = CollectionParams.extend({ tokenId: TokenId });
const optionalText = z
  .string()
  .max(150)
  .transform((s) => s || undefined)
  .optional();
const walletAddress = z
  .string()
  .refine((s) => Boolean(ownerAddress(s)), "Expected a wallet address.")
  .transform((s) => ownerAddress(s) as `0x${string}`);
const SortQuery = z.enum(ITEM_SORTS).optional();
const BrowseQuery = z
  .object({
    sort: SortQuery,
    limit: z.coerce.number().int().min(1).max(50).default(50),
    cursor: z.string().regex(/^(z|\d{78})\.\d{1,78}$/, "expected a cursor from a previous page").optional(),
    id: TokenId.optional(),
    idPrefix: TokenId.optional(),
    facets: z.literal("0").optional(),
    owner: z.union([walletAddress, z.literal("").transform(() => undefined)]).optional(),
    traitType: optionalText,
    traitValue: optionalText,
    offers: z.literal("1").optional(),
    q: z.string().max(100).optional(),
    venue: z.union([z.string(), z.array(z.string())]).optional(),
    trait: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .refine((q) => !!q.traitType === !!q.traitValue, "Use both a trait and its value.")
  .transform(({ offers, venue, trait, q, ...browse }) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    for (const [key, values] of [["venue", venue], ["trait", trait]] as const) {
      for (const value of typeof values === "string" ? [values] : values ?? []) params.append(key, value);
    }
    const filter = filterFromParams(params);
    return { ...browse, offersOnly: !!offers, filter };
  });

/**
 * True when this visitor has made too many requests needing a fresh chain
 * read this minute. Sets the 429's Retry-After. No limiter bound (tests,
 * local runs without one) means no limit.
 */
async function overChainReadLimit(c: Context<AppEnv>, units = 1): Promise<boolean> {
  const limiter = c.env.CHAIN_READS;
  if (!limiter) return false;
  const { success } = await limiter.limit({ key: attemptKey(c.req.header("cf-connecting-ip")), delta: units });
  if (!success) c.header("Retry-After", "60");
  return !success;
}
const tooManyChainReads = (c: Context<AppEnv>) =>
  fail(c, 429, "rate_limited", "Too many requests that need a fresh chain read. Try again in a minute.");
const chainReads = createMiddleware<AppEnv>(async (c, next) => {
  if (await overChainReadLimit(c)) return tooManyChainReads(c);
  await next();
});

// ---------------------------------------------------------------- registry reads

/**
 * Collections this isolate has looked up recently. Only hits are kept: a
 * collection that was missing a moment ago may have just been added.
 */
const known = new Map<string, { at: number; record: CollectionRecord }>();
const KNOWN_FOR_MS = 20_000;

async function lookup(env: Env, key: string): Promise<CollectionRecord | null> {
  // A cached record for a removed collection cannot admit a bulk order after reconfiguration.
  if (env.operatorMarket) {
    if (!env.operatorMarket.pins.some(pin => key === collectionKey({ chainId: pin.chainId, collection: pin.address }))) return null;
    return registryFor(env).get(key);
  }
  const hit = known.get(key);
  if (hit && Date.now() - hit.at < KNOWN_FOR_MS) return hit.record;
  const record = await registryFor(env).get(key);
  if (record) known.set(key, { at: Date.now(), record });
  return record;
}

const originOf = (c: Context) => new URL(c.req.url).origin;

/**
 * A collection that takes no Hub orders. One whose only allowed exchange is
 * compromised (Syzygy Bodies) says so, with what to revoke; anything else is
 * simply not offered.
 */
function unavailableHere(c: Context<AppEnv>, generic: string) {
  const collection = (c.req.param("collection") ?? "").toLowerCase();
  return SEAPORT_REFUSED.has(collection)
    ? fail(c, 422, "unprocessable", SEAPORT_REFUSED_REASON, "collection")
    : fail(c, 404, "not_found", generic, "collection");
}

/**
 * The curves a response built now may carry, and when the first of their V4
 * sizes stops counting (Unix ms). The book left out any size it may not use
 * when it answered (`v4CurveNow`); a route can take a while after that, so the
 * same rule is applied again here, at the moment the response is built. No
 * cached copy may outlive `until`.
 */
function curvesNow(curves: PoolCurve[] | null | undefined): { curves: PoolCurve[]; until: number | null } {
  const now = Date.now();
  const shown = (curves ?? []).map((curve) => v4CurveNow(curve, now));
  return { curves: shown, until: earliest(...shown.map(v4SizesUntil)) };
}

/** A collection as the API returns it. */
/** When the first price a collection record shows stops being valid (Unix ms): its floor or its best bid. */
const recordUntil = (record: Pick<CollectionRecord, "floor" | "bestBid" | "openSeaFloor" | "otherFloor">) =>
  earliest(...[record.floor, record.bestBid, record.openSeaFloor, record.otherFloor].map((p) => (p?.expiresAt ? p.expiresAt * 1000 : null)));

/** Depth with an image address on every entry that is for one token. */
function withImages(depth: Depth, record: CollectionRecord | null, origin: string): Depth {
  const shown = record?.status === "verified";
  const add = (level: DepthLevel): DepthLevel => ({
    ...level,
    image: shown && level.tokenId !== null ? `${origin}/img/${depth.chainId}/${depth.collection}/${level.tokenId}` : null,
  });
  const asks = depth.asks.map(add);
  const bids = depth.bids.map(add);
  return { ...depth, asks, bids, best: { ...depth.best, ask: asks[0] ?? null, bid: bids[0] ?? null,
    collectionBid: depth.best.collectionBid ? add(depth.best.collectionBid) : null } };
}

const DepthQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(25) });

const FillRequest = z.object({
  orderHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte order hash"),
  fulfiller: Address,
});

const defaultPage = (options: PageOptions) => renderPage(options);


/**
 * True for a collection picture stored before pictures recorded their source, on an operator's site, from
 * the picture address OpenSea gave (the only source of `imageSource` there: marketplace-scheduled.ts). A
 * stand-in token picture says so in its origin.
 */
function logoFromOpenSea(record: CollectionRecord, object: Pick<R2Object, "customMetadata">): boolean {
  const meta = object.customMetadata ?? {};
  return meta.source === undefined && Boolean(record.imageSource) && !/^token \d+, standing in/.test(meta.origin ?? "");
}

/**
 * A collection record as a reader for whom OpenSea is off may see it: an operator's site with the OpenSea
 * venue switched off, or a caller of the public API while the site keeps OpenSea's data out of it
 * (opensea-sharing.ts). On an operator's site the description, picture source, supply, owners and volume
 * all come from OpenSea's API (marketplace-scheduled.ts and the book's statistics read), so they go; the
 * floor, best offer and listing count are those of the other venues.
 */
export function withoutOpenSea(record: CollectionRecord, env: Pick<Env, "operatorMarket">): CollectionRecord {
  if (venueEnabled(env, "opensea")) return record;
  const other = (point: CollectionRecord["floor"], kept: CollectionRecord["floor"] | undefined) =>
    kept !== undefined ? kept : point?.source === "opensea" ? null : point;
  return {
    ...record,
    description: null, imageSource: null, totalSupply: null, owners: null, volume7d: null, volumeAll: null, statsAt: null,
    openseaSlug: null,
    floor: other(record.floor, record.otherFloor), bestBid: other(record.bestBid, record.otherBestBid),
    openSeaFloor: null, otherFloor: other(record.floor, record.otherFloor),
    listed: record.otherListed ?? (record.sources.includes("opensea") ? 0 : record.listed),
    sources: record.sources.filter(source => source !== "opensea"),
  };
}

export function createMarketplace(options: MarketplaceOptions = {}) {
  const app = new Hono<AppEnv>();
  app.use("*", secureHttp);

  // The shared markup names an operator's own orders as the marketplace's (ui/operator-copy.ts).
  app.use("*", (c, next) => withOperatorCopy(Boolean(c.env.operatorMarket), () => withSiteChain(siteChainId(c.env), next),
    !c.env.operatorMarket || c.env.operatorMarket.openSeaComparisons === true));
  app.use("*", envelope);
  if (options.beforeRoutes) app.use("*", options.beforeRoutes);
  // An operator's site that keeps OpenSea's data out of its public API answers every API and picture
  // request without the standing of its own pages as it would with OpenSea switched off
  // (opensea-sharing.ts). This runs before the venue checks below, so they see OpenSea off too.
  app.use("*", async (c, next) => {
    const path = c.req.path;
    if (keepsOpenSeaPrivate(c.env) && (path === "/v1" || path.startsWith("/v1/") || path.startsWith("/img/"))) {
      varyOnStanding(c);
      if (!hasPageStanding(c.req.raw)) c.env = withheldEnv(c.env);
    }
    await next();
  });
  // Public reads are an API first: any origin may call them, and embed the images.
  app.use("/v1/*", cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], exposeHeaders: ["Request-Id", "Server-Timing"] }));
  app.use("/img/*", cors({ origin: "*", allowMethods: ["GET"] }));
  app.use("/img/*", async (c, next) => {
    const limiter = c.env.MEDIA_READS;
    if (limiter && !(await limiter.limit({ key: attemptKey(c.req.header("cf-connecting-ip")) })).success) {
      c.header("Retry-After", "60");
      return fail(c, 429, "rate_limited", "Too many picture requests. Try again in a minute.");
    }
    await next();
  });
  // Nothing a wallet is handed may name a compromised contract (http.ts refuseCompromised).
  app.use("/v1/*", refuseCompromised);

  // Reject venue-specific routes before validation, book reads or wallet work.
  const venueOff = (c: Context<AppEnv>) => fail(c, 404, "not_found", "This venue is switched off for this marketplace.");
  app.use("/v1/*", async (c, next) => {
    if (c.env.operatorMarket) {
      const path = c.req.path;
      if (!venueEnabled(c.env, "native") &&
          /^\/v1\/(?:listings\/bulk|collections\/[^/]+\/[^/]+\/(?:listings|offers|fills\/native))(?:\/|$)/.test(path)) return venueOff(c);
      if (!venueEnabled(c.env, "opensea") &&
          /\/(?:opensea-listings|opensea-offers|fills\/opensea)\/?$/.test(path)) return venueOff(c);
      if (!venueEnabled(c.env, "nftx-v4") && /\/(?:nftx-v4-listings\/?$|swap\/)/.test(path)) return venueOff(c);
    }
    await next();
  });

  // Attach this only to handlers that quote or admit trades. Retired routes,
  // browsing and cancellation have no payment terms to prepare.
  const pricedWallet = createMiddleware<AppEnv>(async (c, next) => {
    if (siteChainId(c.env) === 1 && (feeBps(c.env) > 0n || royaltiesEnabled(c.env)) && !rpcFor(c.env, 1)?.configured) {
      return fail(c, 503, "not_configured", "Set RPC_URL to your own Ethereum endpoint before reviewing mainnet wallet actions.");
    }
    await next();
  });

  app.onError((error, c) => {
    if (error instanceof PoolImpactInputError) return fail(c, 400, "invalid_request", error.message);
    if (error instanceof PoolComparisonChanged) return fail(c, 409, "unprocessable", error.message);
    if (error instanceof PoolImpactUnavailableError) return fail(c, 502, "upstream_error", error.message);
    if (error instanceof ListingError || error instanceof HubOfferError || error instanceof CancelError || error instanceof SellError) return fail(c, 422, "unprocessable", error.message);
    if (error instanceof PurchaseInvalidRequest) return fail(c, 400, "invalid_request", error.message);
    if (error instanceof PurchaseSelectionUnavailable && c.env.operatorMarket) return fail(c, 422, "unprocessable", error.message);
    if (error instanceof PurchaseUnavailable) return fail(c, 502, "upstream_error", error.message);
    if (error instanceof PurchaseSimulationFailed) return fail(c, 422, "unprocessable", error.message);
    if (error instanceof LiquidityInvalidRequest) return fail(c, 400, "invalid_request", error.message);
    if (error instanceof LiquidityNotFound) return fail(c, 404, "not_found", error.message);
    if (error instanceof LiquidityUpstreamError) return fail(c, 502, "upstream_error", error.message);
    if (error instanceof SourceNotConfigured) return fail(c, 503, "not_configured", error.message);
    if (error instanceof UnsupportedFulfillment) return fail(c, 422, "unprocessable", error.message);
    console.error(publicMessage(error));
    return fail(c, 500, "internal_error", "Something failed on our side. Quote the Request-Id header if you report it.");
  });

  app.notFound((c) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith("/v1/") || path.startsWith("/img/")) return fail(c, 404, "not_found", "No such route.");
    return html(c, "none", "Not found", "This page does not exist.", renderNotFound("There is no page at this address.", c.env.operatorMarket?.pins.length === 1 ? "the home page" : undefined), undefined, 404);
  });

  // ---------------------------------------------------------------- browser modules

  // Modules are tagged ?v=<deploy id> and cached for a year. While a deploy
  // rolls out, an older version can answer a request for the new tag with its
  // own copy; the edge would then keep that stale copy under the new tag for a
  // year. So a module is cacheable only when its tag names the version serving
  // it. An untagged module is always revalidated.
  app.get("/:module{[a-z][a-z0-9-]*\\.js}", async (c) => {
    let asset = await c.env.ASSETS.fetch(c.req.raw);
    const tag = new URL(c.req.url).searchParams.get("v");
    if (!asset.ok) return asset;
    if (tag === null) {
      const untagged = new Response(asset.body, asset);
      untagged.headers.set("Cache-Control", "no-cache");
      return untagged;
    }
    if (options.versionAsset) asset = await options.versionAsset(asset, tag);
    if (tag === c.env.CF_VERSION?.id) {
      const versioned = new Response(asset.body, asset);
      versioned.headers.set("Cache-Control", "public, max-age=31536000, immutable");
      return versioned;
    }
    const headers = new Headers(asset.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(asset.body, { status: asset.status, headers });
  });

  function collectionResource(full: CollectionRecord, origin: string, forceTesting = false, market?: Env["operatorMarket"]) {
    // With OpenSea off for this reader, nothing in the resource comes from OpenSea (withoutOpenSea).
    const record = withoutOpenSea(full, { operatorMarket: market });
    const self = `${origin}/v1/collections/${record.chainId}/${record.address}`;
    const shown = record.status === "verified";
    const point = (p: CollectionRecord["floor"]) =>
      p && !(p.expiresAt && p.expiresAt <= Math.floor(Date.now() / 1000))
        ? { ...p, image: shown && p.tokenId !== null ? `${origin}/img/${record.chainId}/${record.address}/${p.tokenId}` : null } : null;
    return {
      object: "collection" as const,
      id: record.key,
      chainId: record.chainId,
      ...testnetFacts(record.chainId),
      address: record.address,
      slug: record.slug,
      name: record.name,
      description: record.description,
      standard: record.standard,
      status: record.status,
      capabilities: (options.capabilities ?? collectionCapabilities)({ ...record, forceTesting, operatorFee: market, venues: market?.venues }),
      // The collection's picture: none for a reader with OpenSea off when OpenSea supplied it (the route refuses it too).
      image: shown && !(full.imageSource && !record.imageSource) ? `${origin}/img/${record.chainId}/${record.address}` : null,
      floor: point(record.floor),
      comparison: comparisonOf(record),
      bestBid: point(record.bestBid),
      listed: record.listed,
      sources: record.sources,
      volume: { sevenDay: record.volume7d, allTime: record.volumeAll, currency: "ETH" },
      owners: record.owners,
      totalSupply: record.totalSupply,
      updatedAt: record.bookAt,
      links: {
        self,
        tokens: `${self}/tokens`,
        depth: `${self}/depth`,
        activity: `${self}/activity`,
        floorHistory: `${self}/floor-history`,
        liquidity: `${self}/liquidity`,
        live: `${self.replace(/^http/, "ws")}/ws`,
        page: `${origin}${collectionPaths(record.slug, record.slug === singleCollectionSlug(market)).items}`,
      },
    };
  }

  // ---------------------------------------------------------------- pages

  function html(c: Context<AppEnv>, page: string, title: string, description: string, body: string, boot?: unknown, status: 200 | 404 | 503 = 200, operatorCollection?: string) {
    const url = new URL(c.req.url);
    for (const [name, value] of Object.entries(pageSecurityHeaders(url.host))) c.header(name, value);
    if (page === "catalogue") c.header("Content-Security-Policy",pageSecurityHeaders(url.host)["Content-Security-Policy"]!.replace("form-action 'none'","form-action 'self'"));
    const version = c.env.CF_VERSION?.id || "dev";
    const operatorMarket = c.env.operatorMarket;
    const pageBoot = boot && ["collection", "catalogue", "token", "wallet"].includes(page)
      ? { ...(boot as object), feePolicy: { feeBps: Number(feeBps(c.env)), feeRecipient: feeRecipient(c.env) ?? "" } } : boot;
    return c.html((options.page ?? defaultPage)({ title, description, page, body, boot: pageBoot, version, operatorMarket, operatorCollection }, c.env), status);
  }

  /**
   * The landing page of an operator's site with one collection, drawn at most once every few
   * seconds per Worker isolate and shared by every visitor it serves, so a site's first visitors
   * share one render while they wait for its first read. Requests that arrive while a render is in
   * flight wait for that render rather than start their own. A render is never reused past the
   * first moment one of its dated claims stops being current, or after the settings change.
   */
  const LANDING_SHARE_MS = 3_000;
  type LandingView = { html: string; record: CollectionRecord; until: number | null } | { redirect: string } | { data: CollectionRecord[] };
  let sharedLanding: { key: string; at: number; until: number; settled: boolean; view: Promise<LandingView> } | null = null;

  function landingView(c: Context<AppEnv>): Promise<LandingView> {
    const market = c.env.operatorMarket;
    if (!market) return drawLandingView(c);
    const key = JSON.stringify([new URL(c.req.url).host, market]);
    const now = Date.now();
    // A render still in flight is shared however long it takes; a finished one for a few seconds.
    if (sharedLanding?.key === key && (!sharedLanding.settled || (now < sharedLanding.at + LANDING_SHARE_MS && now < sharedLanding.until))) return sharedLanding.view;
    const entry = { key, at: now, until: Number.POSITIVE_INFINITY, settled: false, view: drawLandingView(c) };
    sharedLanding = entry;
    // The render runs to its end even if the visitor who started it leaves, since others may be waiting on it.
    try { c.executionCtx.waitUntil(entry.view.catch(() => undefined)); } catch { /* No execution context (tests). */ }
    // Only a landing page is shared past its own flight; a failed render is never shared.
    entry.view.then(view => {
      if (sharedLanding !== entry) return;
      entry.settled = true;
      entry.at = Date.now();
      if ("html" in view) entry.until = landingStateOf(view.html).until ?? Number.POSITIVE_INFINITY;
      else sharedLanding = null;
    }, () => { if (sharedLanding === entry) sharedLanding = null; });
    return entry.view;
  }

  async function drawLandingView(c: Context<AppEnv>): Promise<LandingView> {
    const market = c.env.operatorMarket;
    const { data } = await registryFor(c.env).list({ limit: 100 });
    if (!market || data.length !== 1) return { data };
    // A site with one collection: its landing page, unless the design asks
    // for the collection's items as the home page ("home": "collection").
    const record = data[0]!;
    const design = designFor(market.design);
    if (!showsLanding(design, record)) return { redirect: record.slug } as const;
    const ident = { chainId: record.chainId, collection: record.address };
    const book = bookFor(c.env, ident);
    const native = venueEnabled(c.env, "native") && listingWallet(c.env);
    const shown = withoutOpenSea(record, c.env);
    const [page, firstItems, logo] = await Promise.all([
      book.page(ident, PAGE_DEPTH).catch(async () => ({ depth: await book.depth(ident, PAGE_DEPTH), liquidity: null, curves: [], activity: null })),
      book.items(emptyFilter(), { limit: 6, offset: 0 }).catch(() => null),
      record.status === "verified" ? logoStored(c.env, record.chainId, record.address) : false,
    ]);
    const sizes = curvesNow(page.curves);
    const until = earliest(depthUntil(page.depth), quotesUntil(page.liquidity?.pools as { quote?: { validUntil?: number | null } }[] | undefined), sizes.until, firstItems?.validUntil ?? null, recordUntil(record));
    const html = renderLanding({
      record: shown, oneCollection: record.slug === singleCollectionSlug(market), market, depth: page.depth, liquidity: page.liquidity, curves: sizes.curves,
      listing: native && listingRoute(record) !== null, purchases: purchasable(record) && listingWallet(c.env), selling: sellSupported(record),
      intro: design.intro, until, logo,
      art: firstItems?.data.flatMap(item => item.tokenId === null ? [] : [{ ...item, tokenId: String(item.tokenId) }]),
    });
    return { html, record, until };
  }

  app.get("/", async (c) => {
    const view = await landingView(c);
    if ("redirect" in view) {
      const url = new URL(c.req.url);
      return c.redirect(`${collectionPaths(view.redirect, view.redirect === singleCollectionSlug(c.env.operatorMarket)).items}${url.search}`, 302);
    }
    if ("html" in view) {
      // The visitor's page asks for itself with the tag it holds and is told "unchanged" (304, no
      // body) until the page differs (app.js). The tag is the markup's token and the moment its first
      // dated claim expires, so a render whose figures are the same but current again is sent.
      // There is no other route for it to ask.
      const drawn = landingStateOf(view.html);
      if (drawn.token) {
        const etag = landingTag(drawn.token, drawn.until);
        c.header("ETag", etag);
        if (c.req.header("If-None-Match")?.split(",").some(tag => tag.trim() === etag)) {
          c.header("Cache-Control", "no-store");
          return c.body(null, 304);
        }
      }
      // As at 4ee1833: cacheable for five seconds, never past a dated claim (on an operator's site the
      // envelope makes every page no-store; the shared render above is what visitors share).
      cacheUntil(c, 5, view.until);
      return html(c, "landing", view.record.name, `Browse ${view.record.name} on this marketplace.`, view.html, undefined, 200, view.record.address);
    }
    const { data } = view;
    cacheUntil(c, 5, earliest(...data.map(recordUntil)));
    return html(
      c,
      "home",
      "Pando Exchange: every NFT listing, one book",
      c.env.operatorMarket ? "Browse the collections, venue prices and orders on this marketplace." : "Listings from OpenSea, NFTX, the CryptoPunks contract and Pando Exchange’s own book, merged per collection and ranked by what you pay.",
      renderHome(data, Boolean(c.env.operatorMarket)),
    );
  });

  /** No more than the book pushes over its socket, so a live update can redraw the whole first page. */
  const PAGE_DEPTH = 50;

  const catalogueQuery = (params: URLSearchParams) => ({
    ...Object.fromEntries(params),
    venue: params.getAll("venue"),
    trait: params.getAll("trait"),
  });

  // A site with one collection has its pages at its root: /items, /for-sale and /items/<id>
  // (collectionPaths). Its /c/<slug> addresses still work and lead there; on any other site
  // the root addresses are not pages.
  const oneSlug = (c: Context<AppEnv>) => singleCollectionSlug(c.env.operatorMarket);
  const notOneCollection = (c: Context<AppEnv>) => html(c, "none", "Not found", "No such page.",
    renderNotFound(c.env.operatorMarket ? "This marketplace has no page at this address." : "Pando Exchange has no page at this address."), undefined, 404);
  const toRoot = (c: Context<AppEnv>, path: string) => c.redirect(`${path}${new URL(c.req.url).search}`, 302);

  app.get("/items", async (c) => { const slug = oneSlug(c); return slug ? collectionPage(c, slug, false) : notOneCollection(c); });
  app.get("/for-sale", async (c) => { const slug = oneSlug(c); return slug ? collectionPage(c, slug, true) : notOneCollection(c); });
  app.get("/items/:tokenId", async (c) => {
    const slug = oneSlug(c);
    if (!slug) return notOneCollection(c);
    const tokenId = TokenId.safeParse(c.req.param("tokenId"));
    if (!tokenId.success) return fail(c, 400, "invalid_request", tokenId.error.issues[0]!.message, "tokenId");
    return tokenPage(c, slug, tokenId.data);
  });

  app.on("GET",["/c/:slug","/c/:slug/sale"], async (c) => {
    const slug = c.req.param("slug").toLowerCase();
    const sale = c.req.path.endsWith("/sale");
    if (slug === oneSlug(c)) { const paths = collectionPaths(slug, true); return toRoot(c, sale ? paths.sale : paths.items); }
    return collectionPage(c, slug, sale);
  });

  async function collectionPage(c: Context<AppEnv>, slug: string, sale: boolean): Promise<Response> {
    const registry = registryFor(c.env);
    const one = slug === oneSlug(c);
    // A contract address works too, and lands on the collection's own address.
    if (/^0x[0-9a-f]{40}$/.test(slug)) {
      const byAddress = await registry.get(collectionKey({ chainId: siteChainId(c.env), collection: slug }));
      if (byAddress) return c.redirect(collectionPaths(byAddress.slug, byAddress.slug === oneSlug(c)).items, 302);
    }
    const record = await registry.getBySlug(slug);
    if (!record || record.status === "hidden") {
      const single = c.env.operatorMarket?.pins.length === 1;
      return html(c, "none", "Not found", "No such collection.", renderNotFound(c.env.operatorMarket ? "This marketplace has no collection by that name." : "Pando Exchange has no collection by that name.", single ? "the home page" : undefined), undefined, 404);
    }
    const ident = { chainId: record.chainId, collection: record.address };
    const book = bookFor(c.env, ident);
    const queries = new URL(c.req.url).searchParams;
    const sort = SortQuery.safeParse(queries.get("sort") ?? undefined);
    if (!sort.success) return fail(c, 400, "invalid_request", "Invalid item sort.", "sort");
    const native = venueEnabled(c.env, "native");
    // With OpenSea off, nothing OpenSea supplied about the collection is shown (withoutOpenSea).
    const shown = { ...withoutOpenSea(record, c.env),
      ...(c.env.operatorMarket && { venues: c.env.operatorMarket.venues }), forceTesting: c.env.FORCE_TESTING === "true", operatorFee: c.env.operatorMarket,
      ...(one && { oneCollection: true }) };
    // Right after a deploy, running books can lack the newest methods for a
    // minute or two. The page then draws from the depth alone and asks
    // /liquidity for its pools.
    const readPage = () => book.page(ident, PAGE_DEPTH)
      .catch(async () => ({ depth: await book.depth(ident, PAGE_DEPTH), liquidity: null, curves: [], activity: null }));
    // `curves` are the page's, as a response built now may carry them (`curvesNow`).
    const bootOf = ({ depth, liquidity }: Awaited<ReturnType<typeof readPage>>, curves: PoolCurve[]): CollectionBoot => ({
      chainId: record.chainId,
      address: record.address,
      slug: record.slug,
      ...(one && { oneCollection: true }),
      standard: record.standard,
      media: record.status === "verified",
      limit: PAGE_DEPTH,
      depth,
      openseaSlug: shown.openseaSlug,
      volume7d: shown.volume7d,
      owners: shown.owners,
      totalSupply: shown.totalSupply,
      forceTesting: c.env.FORCE_TESTING === "true",
      ...(c.env.operatorMarket && { operatorFee: { feeBps: c.env.operatorMarket.feeBps, feeRecipient: c.env.operatorMarket.feeRecipient } }),
      status: record.status,
      // Holders can list here, and the cart can buy OpenSea and Hub listings.
      venues: shown.venues,
      listing: native && listingRoute(record) !== null,
      ...(c.env.operatorMarket && { selling: sellSupported(record) }),
      purchases: purchasable(record) && listingWallet(c.env),
      // Pools as last read by the book. Null only before its first read, when
      // the page asks /liquidity instead.
      liquidity: liquidity ? { pools: liquidity.pools, tokens: liquidity.tokens, errors: liquidity.errors, asOf: liquidity.asOf,
        checkedAt: liquidity.checkedAt, ...(c.env.operatorMarket && { triedAt: liquidity.triedAt }) } : null,
      curves,
    });
    const filtered = ["q", "like", "venue", "trait"].some((key) => queries.has(key));
    const trading = sale || filtered;
    if (record.status === "verified" && usesOrderBooks(record.chainId) && (!trading || queries.has("owner"))) {
      const parsed = BrowseQuery.safeParse(catalogueQuery(queries));
      if (!parsed.success) return fail(c, 400, "invalid_request", parsed.error.issues[0]!.message);
      if (parsed.data.id) return c.redirect(`${collectionPaths(record.slug, one).tokens}/${parsed.data.id}`, 302);
      const [catalogue, page] = await Promise.all([
        book.catalogue(parsed.data).catch((error: unknown) => {
          if (!parsed.data.owner) throw error;
          return null;
        }),
        readPage(),
      ]);
      const sizes = curvesNow(page.curves);
      if (!parsed.data.owner && catalogue) cacheUntil(c, 3, earliest(depthUntil(page.depth), quotesUntil(page.liquidity?.pools as { quote?: { validUntil?: number | null } }[] | undefined), sizes.until, catalogue.validUntil ?? null, recordUntil(record)));
      const poolVenues = page.liquidity?.pools.map((pool) => `nftx-${pool.version}`);
      return html(
        c,
        "catalogue",
        `${record.name} · All items · Pando Exchange`,
        `Browse minted items in ${record.name} on Pando Exchange.`,
        renderCollection(shown, page.depth, originOf(c), PAGE_DEPTH, () => renderCatalogue(shown, catalogue, parsed.data, poolVenues), hasActivity(record) ? page.activity : null, {
          liquidity: page.liquidity,
          sort: sort.data,
          cart: options.collectionCart,
          allCount: catalogue?.index.baselineComplete && !catalogue.index.issue ? catalogue.total : null,
        }),
        // The cart works the same on both pages, so both are sent the same book.
        { ...bootOf(page, sizes.curves), catalogue: true, ws: `/v1/collections/${record.chainId}/${record.address}/ws?view=catalogue`, version: catalogue?.version },
        catalogue ? 200 : 503,
        record.address,
      );
    }
    const [page, firstItems] = await Promise.all([
      readPage(),
      book.items(emptyFilter(), { limit: PAGE_DEPTH, offset: 0, sort: sort.data })
        .catch(() => null),
    ]);
    const sizes = curvesNow(page.curves);
    cacheUntil(c, 5, earliest(depthUntil(page.depth), quotesUntil(page.liquidity?.pools as { quote?: { validUntil?: number | null } }[] | undefined), sizes.until, firstItems?.validUntil ?? null, ...(firstItems?.data.map((item) => item.expiresAt ? item.expiresAt * 1000 : null) ?? []), recordUntil(record)));
    return html(
      c,
      "collection",
      `${record.name} on Pando Exchange`,
      `Every ${record.name} listing Pando Exchange can find, across every source it reads, ranked by what you pay.`,
      renderCollection(shown, page.depth, originOf(c), PAGE_DEPTH, undefined, page.activity ?? null, { liquidity: page.liquidity, sort: sort.data, firstItems, filtered, cart: options.collectionCart }),
      { ...bootOf(page, sizes.curves), firstItems: firstItems && { data: firstItems.data, hasMore: firstItems.hasMore } },
      200, record.address,
    );
  }

  app.get("/c/:slug/tokens/:tokenId", validate("param", z.object({ slug: z.string(), tokenId: TokenId })), async (c) => {
    const { slug, tokenId } = c.req.valid("param");
    if (slug.toLowerCase() === oneSlug(c)) return toRoot(c, `${collectionPaths(slug, true).tokens}/${tokenId}`);
    return tokenPage(c, slug, tokenId);
  });

  async function tokenPage(c: Context<AppEnv>, slug: string, tokenId: string): Promise<Response> {
    const one = slug === oneSlug(c);
    const record = await registryFor(c.env).getBySlug(slug);
    if (!record || record.status !== "verified" || !usesOrderBooks(record.chainId))
      return html(
        c,
        "none",
        "Not found",
        "Collection unavailable.",
        renderNotFound("This collection has no public catalogue.", c.env.operatorMarket?.pins.length === 1 ? "the home page" : undefined),
        undefined,
        404,
      );
    const book = bookFor(c.env, { chainId: record.chainId, collection: record.address });
    let item = (await book.catalogue({ limit: 1, id: tokenId })).data[0];
    if (!item) {
      if (await overChainReadLimit(c)) return tooManyChainReads(c);
      const found = await book.findToken(syncConfigOf(record), tokenId);
      if (!found.item)
        return html(
          c,
          "none",
          "Item lookup",
          record.name,
          renderNotFound(
            found.status === "missing"
              ? "This token did not exist at the indexed block."
              : "The index has not confirmed this token yet. Try again shortly.",
            c.env.operatorMarket?.pins.length === 1 ? "the home page" : undefined,
          ),
          undefined,
          found.status === "missing" ? 404 : 503,
          record.address,
        );
      item = found.item;
    }
    return html(
      c,
      "token",
      `${record.name} #${tokenId} · Pando Exchange`,
      `Ownership, listing and offers for token #${tokenId} on Pando Exchange.`,
      renderToken(
        { ...withoutOpenSea(record, c.env), ...(one && { oneCollection: true }) },
        item, listingRoute(record) !== null, SEAPORT_REFUSED.has(record.address.toLowerCase()) ? SEAPORT_REFUSED_REASON : "",
        venueEnabled(c.env, "native"),
      ),
      { base: `/v1/collections/${record.chainId}/${record.address}/tokens/${tokenId}`, chainId: record.chainId, address: record.address, slug: record.slug, ...(one && { oneCollection: true }), owner: item.owner },
      200, record.address,
    );
  }

  app.get("/docs", async (c) => {
    const { data } = await registryFor(c.env).list({ limit: 100 });
    const sample =
      data.find((r) => r.address === c.env.DEFAULT_COLLECTION.toLowerCase()) ?? data.find((r) => r.floor?.tokenId) ?? data[0];
    if (c.env.operatorMarket) c.header("Cache-Control", "no-store");
    else cacheFor(c, 60);
    return html(
      c,
      "docs",
      "API reference: Pando Exchange",
      "Collections, the merged order book, listings, fills and images, with examples that run against the live Pando Exchange book.",
      (options.docs ?? renderDocs)(originOf(c), {
        chainId: sample?.chainId ?? Number(c.env.DEFAULT_CHAIN_ID),
        address: sample?.address ?? c.env.DEFAULT_COLLECTION.toLowerCase(),
        slug: sample?.slug ?? c.env.DEFAULT_OPENSEA_SLUG,
        tokenId: sample?.floor?.tokenId ?? "1",
      }, c.env.operatorMarket),
    );
  });

  // A wallet's NFTs across every catalogued collection, read from the books (wallet.ts).
  mountWalletRoutes(app, {
    html: (c, title, description, body, status = 200, walletCollections) => html(c, "wallet", title, description, body, { chainId: siteChainId(c.env), walletCollections }, status),
    notFound: renderNotFound,
  });

  // Browsers ask for this whatever the page says. The real icon is /favicon.svg.
  app.get("/favicon.ico", (c) => c.body(null, 204));

  // ---------------------------------------------------------------- reads

  app.get("/v1", (c) => {
    const origin = originOf(c);
    cacheFor(c, 300);
    return c.json({
      object: "api",
      docs: `${origin}/docs`,
      collections: `${origin}/v1/collections`,
      health: `${origin}/v1/health`,
    });
  });

  app.get("/v1/health", (c) => {
    const health = options.health?.(c.env);
    return c.json({
      ok: true,
      ...testnetFacts(siteChainId(c.env)),
      feeBps: Number(feeBps(c.env)),
      configured: {
        feeRecipient: feeRecipient(c.env) !== null,
        ...health?.configured,
        opensea: Boolean(c.env.OPENSEA_API_KEY),
        nftx: Boolean(c.env.NFTX_API_BASE),
        x402: health?.x402 ?? false,
      },
    });
  });

  const ListQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(64).optional(),
    q: z.string().max(80).optional(),
  });

  app.get("/v1/collections", validate("query", ListQuery), async (c) => {
    const { limit, cursor, q } = c.req.valid("query");
    const page = await registryFor(c.env).list({ limit, cursor, query: q });
    const origin = originOf(c);
    // These three show each record's floor and best bid, so no cached copy outlives either's expiry: an NFTX
    // sell estimate that is the best bid ends at its own quote's expiry, which can come before the floor's.
    cacheUntil(c, 5, earliest(...page.data.map(recordUntil)));
    return c.json({
      object: "list" as const,
      data: page.data.map((record) => collectionResource(record, origin, c.env.FORCE_TESTING === "true", c.env.operatorMarket)),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    });
  });

  app.get("/v1/collections/:slug", async (c) => {
    const record = await registryFor(c.env).getBySlug(c.req.param("slug"));
    if (!record || record.status === "hidden") return fail(c, 404, "not_found", "No collection has that slug.", "slug");
    cacheUntil(c, 5, recordUntil(record));
    return c.json(collectionResource(record, originOf(c), c.env.FORCE_TESTING === "true", c.env.operatorMarket));
  });

  app.get("/v1/collections/:chainId/:collection", validate("param", CollectionParams), async (c) => {
    const record = await registryFor(c.env).get(collectionKey(c.req.valid("param")));
    if (!record || record.status === "hidden") {
      return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
    }
    cacheUntil(c, 5, recordUntil(record));
    return c.json(collectionResource(record, originOf(c), c.env.FORCE_TESTING === "true", c.env.operatorMarket));
  });

  // Pool inventory is separate from signed listings: a pool's spot price is
  // indicative, and a specific NFT needs a fresh redemption quote to be bought.
  // The book re-reads its pools in the background (V2 every minute, V4 every
  // five), so this answers from that snapshot at once. Only a book that has
  // not read its pools yet falls back to reading them now.
  app.get(
    "/v1/collections/:chainId/:collection/liquidity",
    validate("param", CollectionParams),
    validate("query", z.object({
      include: z.string().max(40).optional()
        .transform((value) => (value ? value.split(",").map((part) => part.trim()).filter(Boolean) : []))
        .refine((parts) => parts.every((part) => part === "tokens" || part === "curves"), "expected tokens, curves, or both separated by a comma"),
    })),
    async (c) => {
      const ident = c.req.valid("param");
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status === "hidden") return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
      const include = c.req.valid("query").include ?? [];
      const stored = await bookFor(c.env, ident).liquidity({ tokens: include.includes("tokens"), curves: include.includes("curves") }).catch(() => null);
      if (stored) {
        // With `include=curves` the answer carries the curves, and their sizes bound it as the quotes do.
        const held = (stored as { curves?: PoolCurve[] }).curves;
        const sizes = curvesNow(held);
        cacheUntil(c, 5, earliest(quotesUntil(stored.pools as { quote?: { validUntil?: number | null } }[]), sizes.until));
        return c.json(held ? { ...stored, curves: sizes.curves } : stored);
      }
      if (await overChainReadLimit(c)) return tooManyChainReads(c);
      const read = await readLiquidity(c.env, ident.chainId, ident.collection);
      // A live read before the book has stored anything: no pool has a quote yet.
      const result = { ...read, pools: read.pools.map((pool) => ({ ...pool, quote: pendingQuote(pool) })),
        // Discovery can show holdings before the book has a publication to count.
        ...(c.env.operatorMarket && { checkedAt: { v2: null, v4: null } }) };
      // Partial failures must be retried, not cached as an empty venue.
      if (result.errors.length === 0) c.header("Cache-Control", "public, max-age=15");
      return c.json(result);
    },
  );

  app.get("/v1/collections/:chainId/:collection/traits", validate("param", CollectionParams), async (c) => {
    const ident = c.req.valid("param");
    const record = await lookup(c.env, collectionKey(ident));
    if (!record || record.status === "hidden") return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
    cacheFor(c, 15);
    return c.json(await bookFor(c.env, ident).traitIndex());
  });

  const ActivityQuery = z.object({
    limit: z.coerce.number().int().min(1).max(1000).default(50),
    cursor: z.string().regex(/^\d{1,12}:\d{1,9}$/, "expected a cursor from a previous page").optional(),
    type: z
      .string()
      .max(60)
      .transform((text) => text.split(",").map((part) => part.trim()).filter(Boolean))
      .refine((list) => list.every((part) => (ACTIVITY_TYPES as readonly string[]).includes(part)), "expected sale, mint, transfer or burn, separated by commas")
      .optional(),
    tokenId: TokenId.optional(),
    /** Unix seconds. */
    since: z.coerce.number().int().min(0).max(4_102_444_800).optional(),
  });

  // Sales, mints, transfers and burns, newest first, as the book has read them
  // from the chain. `index` says how far that read has got.
  app.get(
    "/v1/collections/:chainId/:collection/activity",
    validate("param", CollectionParams),
    validate("query", ActivityQuery),
    async (c) => {
      const ident = c.req.valid("param");
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status === "hidden") return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
      const { limit, cursor, type, tokenId, since } = c.req.valid("query");
      const [block, logIndex] = (cursor ?? "").split(":").map(Number);
      const page = await bookFor(c.env, ident).activity({
        limit, tokenId, since,
        ...(type?.length ? { types: type as ActivityType[] } : {}),
        ...(cursor ? { cursor: { block: block!, logIndex: logIndex! } } : {}),
      });
      const shown = record.status === "verified";
      const origin = originOf(c);
      cacheFor(c, 5);
      return c.json({
        ...page,
        data: page.data.map((item) => ({ ...item, image: shown ? `${origin}/img/${ident.chainId}/${ident.collection}/${item.tokenId}` : null })),
      });
    },
  );

  const FLOOR_RANGES = { "1d": 86_400, "7d": 7 * 86_400, "30d": 30 * 86_400, "90d": 90 * 86_400 } as const;

  // The floor and the best collection offer over time. A book records them as
  // it syncs; nothing earlier than its first record can be read back.
  app.get(
    "/v1/collections/:chainId/:collection/floor-history",
    validate("param", CollectionParams),
    validate("query", z.object({ range: z.enum(["1d", "7d", "30d", "90d"]).default("7d") })),
    async (c) => {
      const ident = c.req.valid("param");
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status === "hidden") return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
      const { range } = c.req.valid("query");
      const since = Math.floor(Date.now() / 1000) - FLOOR_RANGES[range];
      cacheFor(c, 30);
      return c.json({ ...(await bookFor(c.env, ident).floorHistory(since)), range, since });
    },
  );

  const tokensPath = "/v1/collections/:chainId/:collection/tokens" as const;
  const tokenPath = `${tokensPath}/:tokenId` as const;
  app.use(tokensPath, catalogueAccess);
  app.use(`${tokensPath}/*`, catalogueAccess);
  async function catalogueAccess(c: Context<AppEnv>, next: () => Promise<void>) {
    const ident = CollectionParams.safeParse(c.req.param());
    if (!ident.success) return fail(c, 400, "invalid_request", "Invalid collection address or chain.");
    const record = await lookup(c.env, collectionKey(ident.data));
    if (!record || record.status !== "verified" || !usesOrderBooks(record.chainId))
      return fail(c, 404, "not_found", "No catalogue for this collection.");
    await next();
  }
  app.get(tokensPath, validate("param", CollectionParams), validate("query", BrowseQuery), async (c) => {
    const query = c.req.valid("query");
    try {
      const result = await bookFor(c.env, c.req.valid("param")).catalogue(query);
      if (!query.owner) cacheUntil(c, 3, result.validUntil ?? null);
      return c.json(result);
    } catch (error) {
      if (!query.owner) throw error;
      return fail(c, 503, "upstream_error", "Couldn't read holdings for this collection. Try again shortly.");
    }
  });
  app.get(tokenPath, validate("param", CatalogueParams), async (c) => {
    const { tokenId, ...ident } = c.req.valid("param"),
      book = bookFor(c.env, ident);
    const stored = await book.catalogue({ id: tokenId, limit: 1 });
    if (stored.data[0]) {
      cacheUntil(c, 3, stored.validUntil ?? null);
      return c.json(stored.data[0]);
    }
    if (await overChainReadLimit(c)) return tooManyChainReads(c);
    const record = (await lookup(c.env, collectionKey(ident)))!;
    const found = await book.findToken(syncConfigOf(record), tokenId);
    return found.item
      ? c.json(found.item)
      : found.status === "missing"
        ? fail(c, 404, "not_found", "Token did not exist at the indexed block.")
        : fail(c, 503, "upstream_error", "Existence has not been confirmed yet.");
  });
  // OpenSea offers made on this one NFT, read on request. Shown, not yet acceptable here.
  app.get(`${tokenPath}/opensea-offers`, chainReads, validate("param", CatalogueParams), async (c) => {
    const { tokenId, ...ident } = c.req.valid("param");
    const record = (await lookup(c.env, collectionKey(ident)))!;
    if (!record.openseaSlug || record.standard !== "erc721") return c.json({ data: [], available: false });
    try {
      const data = await fetchTokenOffers(c.env, record.openseaSlug, record.chainId, record.address, tokenId);
      cacheUntil(c, 30, earliest(...data.map((offer) => offer.expiresAt * 1000)));
      return c.json({ data, available: true });
    } catch (e) {
      return fail(c, 502, "upstream_error", publicMessage(e));
    }
  });
  const ItemsQuery = z.object({
    sort: SortQuery,
    limit: z.coerce.number().int().min(1).max(1000).default(100),
    cursor: z.string().regex(/^o:(0|[1-9][0-9]{0,6})$/, "expected a cursor from a previous page").optional(),
    q: z.string().max(100).optional(),
    like: z.string().regex(/^#?(0|[1-9][0-9]{0,77})$/, "expected a token ID").optional(),
  });

  // Operator-owned OpenSea key. Start at the venue's first page or continue from an opaque cursor.
  // Only for a slug the collection's book has had OpenSea confirm as this contract's, as the book's own reads
  // (book.ts hasConfirmedOpenSeaSlug): until then, and if the book cannot say, it is no feed at all.
  app.get(
    "/v1/collections/:chainId/:collection/opensea-listings",
    validate("param", CollectionParams),
    validate("query", z.object({ cursor: z.string().min(1).max(2048).optional() })),
    async (c) => {
      const { chainId, collection } = c.req.valid("param");
      const pin = c.env.operatorMarket?.pins.find(pin => pin.chainId === chainId && pin.address === collection);
      if (!pin?.openseaSlug) return fail(c, 404, "not_found", "No such marketplace feed.");
      const confirmed = await bookFor(c.env, { chainId, collection }).hasConfirmedOpenSeaSlug(pin.openseaSlug).catch(() => false);
      if (!confirmed) return fail(c, 404, "not_found", "No such marketplace feed.");
      if (await overChainReadLimit(c)) return tooManyChainReads(c);
      const { cursor } = c.req.valid("query");
      try {
        const { events, nextCursor } = await fetchBestListingsPage(c.env, pin.openseaSlug, 100, collection, cursor, chainId);
        const data = events.map(({ order }) => ({
          id: order.id, source: order.source, tokenId: order.tokenId, maker: order.maker,
          currency: order.currency, priceWei: order.priceWei, takerWei: order.priceWei, feeWei: "0", expiresAt: order.expiresAt,
          ...(variableOpenSeaPrice(order.payload) ? { variablePrice: true } : {}),
        }));
        c.header("Cache-Control", "no-store");
        return c.json({ chainId, collection, data, nextCursor });
      } catch {
        return fail(c, 502, "upstream_error", "OpenSea could not return the requested listing page.");
      }
    },
  );

  // Listings and pooled NFTs in one list. Venue, trait, token and likeness filters apply to the local book.
  app.get(
    "/v1/collections/:chainId/:collection/items",
    validate("param", CollectionParams),
    validate("query", ItemsQuery),
    async (c) => {
      const ident = c.req.valid("param");
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status === "hidden") return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
      const { limit, cursor, sort } = c.req.valid("query");
      const filter = filterFromParams(new URL(c.req.url).searchParams, Boolean(c.env.operatorMarket));
      const list = await bookFor(c.env, ident).items(filter, { limit, sort, offset: cursor ? Number(cursor.slice(2)) : 0 });
      cacheUntil(c, 2, earliest(list.validUntil, ...list.data.map((item) => (item.expiresAt ? item.expiresAt * 1000 : null))));
      return c.json(list);
    },
  );

  app.get("/v1/collections/:chainId/:collection/pool-curves", validate("param", CollectionParams), async (c) => {
    const ident = c.req.valid("param");
    const record = await lookup(c.env, collectionKey(ident));
    if (!record || record.status === "hidden") return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
    c.header("Cache-Control", "no-store");
    // Only pools whose stored quote may price them now, as /liquidity and /depth.
    const resource = await bookFor(c.env, ident).poolCurveResource();
    return c.json({
      object: "pool_curves",
      ...resource,
      curves: curvesNow(resource.curves).curves,
      note: "V2 totals are worked out from the vault's reserves and fees, and refreshed when they or the inventory change. V4 totals are NFTX's quotes for each quantity, ending where no route can fill a larger one; they are re-quoted when NFTX's pool record or its one-NFT quote changes, checked every five minutes, and every ten minutes or so in any case, and no response is built with one more than fifteen minutes after its curve was begun. Estimates only: fees and price impact included, gas excluded.",
    });
  });

  const PoolParams = CollectionParams.extend({ poolId: z.string().regex(/^[a-z0-9-]{1,100}$/, "expected a pool id") });
  const PoolTokensQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(100),
    cursor: z.string().min(1).max(2048).optional(),
  });

  app.get("/v1/collections/:chainId/:collection/nftx-v4-listings", validate("param", CollectionParams), validate("query", PoolTokensQuery), async (c) => {
    const { chainId, collection } = c.req.valid("param");
    if (chainId !== 1 || !c.env.operatorMarket?.pins.some(pin => pin.chainId === chainId && pin.address === collection && pin.standard === "erc721")) {
      return fail(c, 404, "not_found", "No such marketplace feed.");
    }
    if (await overChainReadLimit(c)) return tooManyChainReads(c);
    try {
      const page = await readNftxV4Listings(c.env, chainId, collection, c.req.valid("query"));
      c.header("Cache-Control", "no-store");
      return c.json({ chainId, collection, ...page });
    } catch (error) {
      if (error instanceof LiquidityInvalidRequest) return fail(c, 400, "invalid_request", error.message);
      return fail(c, 502, "upstream_error", "NFTX V4 listings could not be verified. Refresh and try again.");
    }
  });

  app.get(
    "/v1/collections/:chainId/:collection/liquidity/:poolId/impact",
    chainReads,
    validate("param", PoolParams),
    validate("query", z.object({ quantity: z.coerce.number().int().min(0).max(100).default(0) })),
    async (c) => {
      const { poolId, ...ident } = c.req.valid("param");
      if (!venueEnabled(c.env, poolVenue(poolId))) return venueOff(c);
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status !== "verified") return fail(c, 404, "not_found", "That contract is not a reviewed collection on this hub.", "collection");
      if (!supportsPoolImpact(collectionCapabilities({ ...record, forceTesting: c.env.FORCE_TESTING === "true" }), poolId)) return fail(c, 400, "invalid_request", ident.chainId === 1 ? "Pool basket estimates require a reviewed Ethereum ERC-721 collection and a supported NFTX pool." : `Pool basket estimates cover ${reviewedCollectionsPhrase()} with a supported NFTX pool.`, "poolId");
      // A basket preview is neither a signed quote nor a state change. Always
      // request a fresh estimate; stale marginal prices must not reorder cards.
      c.header("Cache-Control", "no-store");
      if (c.env.operatorMarket) {
        const comparison = await bookFor(c.env, ident).basketComparison(poolId);
        return c.json(await readComparedPoolImpact(c.env, ident.collection, poolId, c.req.valid("query").quantity, comparison, ident.chainId));
      }
      return c.json(await readPoolImpact(c.env, ident.chainId, ident.collection, poolId, c.req.valid("query").quantity));
    },
  );

  app.get(
    "/v1/collections/:chainId/:collection/liquidity/:poolId/tokens",
    validate("param", PoolParams),
    validate("query", PoolTokensQuery.extend({ live: z.literal("1").optional() })),
    async (c) => {
      const { poolId, ...ident } = c.req.valid("param");
      if (!venueEnabled(c.env, poolVenue(poolId))) return venueOff(c);
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status === "hidden") return fail(c, 404, "not_found", "That contract is not a collection on this hub.", "collection");
      const query = c.req.valid("query");
      if (query.live && (!c.env.operatorMarket || poolId !== "v4" || query.cursor)) {
        return fail(c, 400, "invalid_request", "A live first page is available for operator NFTX V4 inventory.");
      }
      // The book's snapshot answers first pages and its own "s:" cursors.
      const snapshotCursor = query.cursor ? /^s:([1-9][0-9]{0,5})$/.exec(query.cursor) : null;
      if (!query.live && (!query.cursor || snapshotCursor)) {
        const offset = snapshotCursor ? Number(snapshotCursor[1]) : 0;
        const stored = await bookFor(c.env, ident).poolTokenPage(poolId, offset, query.limit).catch(() => null);
        if (stored) {
          if (snapshotCursor && offset >= stored.total) return fail(c, 400, "invalid_request", "That inventory page has expired. Reload the pool.", "cursor");
          const localRows = offset + stored.tokenIds.length < stored.total;
          const nextCursor = localRows ? `s:${offset + stored.tokenIds.length}` : stored.nextVenueCursor ?? null;
          c.header("Cache-Control", stored.priorObservation ? "no-store" : "public, max-age=5");
          return c.json({
            ...(stored.priorObservation ? { priorObservation: true } : {}),
            object: "list", poolId, data: stored.tokenIds.map((tokenId) => ({ tokenId })), hasMore: nextCursor !== null,
            nextCursor, asOf: stored.asOf,
          });
        }
        if (snapshotCursor) return fail(c, 400, "invalid_request", "That inventory page has expired. Reload the pool.", "cursor");
      }
      if (await overChainReadLimit(c)) return tooManyChainReads(c);
      const result = await readPoolTokens(c.env, ident.chainId, ident.collection, poolId, query);
      c.header("Cache-Control", query.live ? "no-store" : "public, max-age=5");
      return c.json(result);
    },
  );

  app.get(
    "/v1/collections/:chainId/:collection/depth",
    validate("param", CollectionParams),
    validate("query", DepthQuery),
    async (c) => {
      const ident = c.req.valid("param");
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status === "hidden") return fail(c, 404, "not_found", "No such collection.", "collection");
      const depth = await bookFor(c.env, ident).depth(ident, c.req.valid("query").limit);
      // A second is long enough to absorb a burst and short enough not to matter.
      cacheUntil(c, 1, depthUntil(depth), 2);
      return c.json(withImages(depth, record, originOf(c)));
    },
  );

  app.get("/v1/collections/:chainId/:collection/stats", validate("param", CollectionParams), async (c) => {
    const ident = c.req.valid("param");
    const record = await lookup(c.env, collectionKey(ident));
    if (!record || record.status === "hidden") return fail(c, 404, "not_found", "No such collection.", "collection");
    return c.json(await bookFor(c.env, ident).stats());
  });

  /** Live book: a snapshot on connect, then every change as it is applied. */
  app.get("/v1/collections/:chainId/:collection/ws", validate("param", CollectionParams), async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return fail(c, 426, "invalid_request", "This address is a WebSocket. Connect with a WebSocket client.");
    }
    const ident = c.req.valid("param");
    const record = await lookup(c.env, collectionKey(ident));
    if (!record || record.status === "hidden") return fail(c, 404, "not_found", "No such collection.", "collection");
    const url = new URL(c.req.url);
    url.searchParams.set("chainId", String(ident.chainId));
    url.searchParams.set("collection", ident.collection);
    const forwarded = new Request(url, c.req.raw);
    // An operator's book is told which sockets lack the pages' standing, so it can withhold OpenSea from
    // them whenever the site's setting says so, including after a later change (opensea-sharing.ts).
    forwarded.headers.delete(WITHHELD_SOCKET_HEADER);
    if (c.env.operatorMarket && !hasPageStanding(c.req.raw)) forwarded.headers.set(WITHHELD_SOCKET_HEADER, "outside");
    return (c.get("socketSession") ?? bookFor(c.env, ident)).fetch(forwarded);
  });

  // ---------------------------------------------------------------- images

  const TokenImageParams = CollectionParams.extend({ tokenId: TokenId });
  const ImageQuery = z.object({ size: z.enum(["thumb", "full"]).default("thumb") });
  const TokenImageQuery = ImageQuery.extend({ size: z.enum(["thumb", "full", "row"]).default("thumb") });

  /**
   * Images come from contracts anyone can deploy, so they are served as inert
   * as a browser allows: the type is the one we detected, never the one a
   * server claimed, and the policy stops an SVG running script even when it is
   * opened directly.
   */
  function serveImage(c: Context<AppEnv>, object: R2ObjectBody, pending = false, copied = fromOpenSea(object)) {
    const etag = object.httpEtag;
    // A picture stored from OpenSea's copy is kept no longer than OpenSea last confirmed it
    // (opensea-retention.ts), so no browser may hold it long or serve it stale; while the site keeps
    // OpenSea's data out of its public API, no other site's page may show it either (opensea-sharing.ts).
    c.header("ETag", etag);
    c.header("Cache-Control", pending ? "no-store" : copied ? `private, max-age=${OPENSEA_IMAGE_MAX_AGE_SECONDS}`
      : "public, max-age=86400, stale-while-revalidate=604800, stale-if-error=604800");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cross-Origin-Resource-Policy", copied && keepsOpenSeaPrivate(c.env) ? "same-origin" : "cross-origin");
    if (c.req.header("if-none-match") === etag) {
      void object.body.cancel().catch(() => undefined);
      return c.body(null, 304);
    }
    c.header("Content-Type", object.httpMetadata?.contentType ?? "application/octet-stream");
    return c.body(object.body);
  }

  function noImage(c: Context<AppEnv>, message: string) {
    // Short, so an image that turns up later is not hidden for long.
    c.header("Cache-Control", "public, max-age=60");
    return fail(c, 404, "not_found", message);
  }

  app.get(
    "/img/:chainId/:collection/:tokenId",
    validate("param", TokenImageParams),
    validate("query", TokenImageQuery),
    async (c) => {
      const { tokenId, ...ident } = c.req.valid("param");
      const record = await lookup(c.env, collectionKey(ident));
      if (record?.status !== "verified") return noImage(c, "Images are served only for collections this hub has reviewed.");
      const size = c.req.valid("query").size;
      if (size === "row") {
        if (!hasRowThumbnails(ident.chainId, ident.collection)) return fail(c, 400, "invalid_request", "Row thumbnails are available for Space Poggers.");
        c.header("Vary", "Accept", { append: true });
      }
      const keys =
        size === "full"
          ? [tokenImageKey(ident.chainId, ident.collection, tokenId, "orig")]
          : [tokenImageKey(ident.chainId, ident.collection, tokenId, "thumb"), tokenImageKey(ident.chainId, ident.collection, tokenId, "orig")];
      const read = async () => {
        if (size === "row") return readRowImage(c.env, ident, tokenId, c.req.header("accept"));
        if (size === "thumb" && c.env.operatorMarket) {
          const result = await readDisplayImage(c.env, ident, tokenId);
          return result && { ...result, prepare: null };
        }
        const object = await getFirst(c.env, keys);
        return object && { object, prepare: null, prepareDisplay: null };
      };
      let result = await read();
      // A resized copy made before copies kept their original's record says nothing itself: ask the original.
      const copiedFrom = async (object: R2ObjectBody) => {
        if (fromOpenSea(object)) return true;
        const meta = object.customMetadata ?? {};
        if (meta.origin !== undefined || meta.source !== undefined) return false;
        const original = await c.env.MEDIA.head(tokenImageKey(ident.chainId, ident.collection, tokenId, "orig"));
        return Boolean(original && fromOpenSea(original));
      };
      let copied = result?.object ? await copiedFrom(result.object) : false;
      // OpenSea's copy is not served to a reader for whom OpenSea is off (opensea-sharing.ts).
      if (result?.object && !venueEnabled(c.env, "opensea") && copied) {
        void result.object.body.cancel().catch(() => undefined);
        return noImage(c, "No image could be found for that token.");
      }
      // A reader for whom OpenSea is off never starts a fetch: the book could use OpenSea's copy, with the
      // operator's key, on that reader's behalf. Pictures the site's own pages have asked for are served.
      if (!result && c.env.operatorMarket?.openSeaWithheld) return noImage(c, "No image could be found for that token.");
      if (!result) {
        if (await overChainReadLimit(c)) return tooManyChainReads(c);
        const book = bookFor(c.env, ident);
        // The book may not have been told what it is yet, straight after a deploy.
        await book.configure(syncConfigOf(record));
        if ((await book.ensureImage(tokenId)) === "ok") result = await read();
        copied = result?.object ? await copiedFrom(result.object) : false;
      }
      if (!result) return noImage(c, "No image could be found for that token.");
      if (result.prepare) {
        c.executionCtx.waitUntil(bookFor(c.env, ident).prepareRowImages(ident, tokenId, result.prepare)
          .catch((err) => console.warn("row thumbnail scheduling:", publicMessage(err))));
      }
      if (result.prepareDisplay) {
        if (c.env.IMAGES) {
          c.executionCtx.waitUntil(bookFor(c.env, ident).prepareDisplayImage(ident, tokenId, result.prepareDisplay)
            .catch((err) => console.warn("display thumbnail scheduling:", publicMessage(err))));
        }
        // A transparent pixel lets the page's artwork background show until a copy is ready.
        const pixel = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), byte => byte.charCodeAt(0));
        return c.body(pixel, 200, { "Content-Type": "image/gif", "Cache-Control": "no-store" });
      }
      return result.object ? serveImage(c, result.object, !!result.prepare, copied)
        : fail(c, 406, "invalid_request", "No available image matches the requested formats.");
    },
  );

  app.get("/img/:chainId/:collection", validate("param", CollectionParams), validate("query", ImageQuery), async (c) => {
    const ident = c.req.valid("param");
    const record = await lookup(c.env, collectionKey(ident));
    if (record?.status !== "verified") return noImage(c, "Images are served only for collections this hub has reviewed.");
    const keys =
      c.req.valid("query").size === "full"
        ? [logoKey(ident.chainId, ident.collection, "orig")]
        : [logoKey(ident.chainId, ident.collection, "thumb"), logoKey(ident.chainId, ident.collection, "orig")];
    let object = await getFirst(c.env, keys);
    // A logo stored before pictures recorded their source, standing in with a token's picture, is OpenSea's
    // when that token's stored picture is.
    const standIn = object && object.customMetadata?.source === undefined ? /^token (\d+), standing in/.exec(object.customMetadata?.origin ?? "")?.[1] : undefined;
    const standInCopied = standIn !== undefined && await c.env.MEDIA.head(tokenImageKey(ident.chainId, ident.collection, standIn, "orig")).then(head => Boolean(head && fromOpenSea(head)));
    const logoCopied = object ? fromOpenSea(object) || logoFromOpenSea(record, object) || standInCopied : false;
    if (object && !venueEnabled(c.env, "opensea") && logoCopied) {
      void object.body.cancel().catch(() => undefined);
      return noImage(c, "This collection has no picture yet.");
    }
    if (!object && c.env.operatorMarket?.openSeaWithheld) return noImage(c, "This collection has no picture yet.");
    if (!object) {
      if (await overChainReadLimit(c)) return tooManyChainReads(c);
      const book = bookFor(c.env, ident);
      await book.configure(syncConfigOf(record));
      if ((await book.ensureLogo()) === "ok") object = await getFirst(c.env, keys);
    }
    return object ? serveImage(c, object, false, logoCopied || fromOpenSea(object) || logoFromOpenSea(record, object)) : noImage(c, "This collection has no picture yet.");
  });

  const requireOrderAdmission = options.orderAdmission ?? createMiddleware<AppEnv>((_, next) => next());

  const bulkLookup = (env: Env) => (collection: string) => lookup(env, collectionKey({ chainId: siteChainId(env), collection }));

  app.post("/v1/listings/bulk/build", pricedWallet, requireOrderAdmission, validate("json", BulkListingBuild), async (c) => {
    if (!listingWallet(c.env)) return fail(c, 503, "not_configured", "Listing from a wallet is switched off.");
    const body = c.req.valid("json");
    if (await overChainReadLimit(c, body.listings.length)) return tooManyChainReads(c);
    return c.json(await buildBulkListings(c.env, bulkLookup(c.env), body));
  });

  app.post("/v1/listings/bulk/submit", pricedWallet, requireOrderAdmission, validate("json", BulkListingSubmit), async (c) => {
    if (!listingWallet(c.env)) return fail(c, 503, "not_configured", "Listing from a wallet is switched off.");
    const body = c.req.valid("json");
    if (await overChainReadLimit(c, body.orders.length)) return tooManyChainReads(c);
    return c.json(await submitBulkListings(c.env, bulkLookup(c.env), body));
  });

  // ---------------------------------------------------------------- native listings

  // The PoC's listing routes, now one path with the current listing flow
  // (listings.ts), so no Hub listing reaches the book without the holder and
  // approval checks, the creator royalty read and the line-by-line check.
  //
  // POST …/listings/build is retired. Its shape cannot be kept without dropping
  // a check: it took the seller's Seaport counter from the client, offered a
  // direct Seaport approval instead of OpenSea's conduit, allowed listings
  // shorter than an hour, and always returned typed data, even to a wallet that
  // does not hold the NFT or has not approved the exchange.
  app.post("/v1/collections/:chainId/:collection/listings/build", (c) =>
    fail(c, 410, "not_found", "This route is retired. Use POST /v1/collections/:chainId/:collection/listings/prepare to get the typed data to sign (it reads the holder, the approval, the Seaport counter and the creator royalty), then POST …/listings/submit."));

  /**
   * The older submit URL, kept: the same request ({ order, signature }) goes
   * through submitListing, exactly as POST …/listings/submit with route
   * "seaport". The response is that route's, which includes the old id,
   * orderHash and seq.
   */
  app.post(
    "/v1/collections/:chainId/:collection/listings",
    pricedWallet,
    requireOrderAdmission,
    chainReads,
    validate("param", CollectionParams),
    validate("json", SignedListing),
    async (c) => {
      const record = await lookup(c.env, collectionKey(c.req.valid("param")));
      if (!record || !listingRoute(record)) return unavailableHere(c, `Listing is offered on ${reviewedCollectionsPhrase()}.`);
      if (!listingWallet(c.env)) return fail(c, 503, "not_configured", "Listing from a wallet is switched off.");
      const { order, signature } = c.req.valid("json");
      try {
        return c.json(await submitListing(c.env, record, { route: "seaport", order, signature }), 201);
      } catch (error) {
        if (error instanceof ListingError || error instanceof PurchaseUnavailable) throw error;
        return fail(c, 502, "upstream_error", "The chain could not be read to check this listing. Try again.");
      }
    },
  );

  /**
   * Listing from a wallet, step 1: what the seller would receive, and the
   * approval to send or the typed data to sign. Reads the chain; signs nothing.
   */
  app.post(
    "/v1/collections/:chainId/:collection/listings/prepare",
    pricedWallet,
    chainReads,
    validate("param", CollectionParams),
    validate("json", ListingInput),
    async (c) => {
      const record = await lookup(c.env, collectionKey(c.req.valid("param")));
      if (!record || !listingRoute(record)) return unavailableHere(c, `Listing is offered on ${reviewedCollectionsPhrase()}.`);
      try {
        return c.json(await prepareListing(c.env, record, c.req.valid("json")));
      } catch (error) {
        if (error instanceof ListingError || error instanceof PurchaseUnavailable) throw error;
        return fail(c, 502, "upstream_error", "The chain could not be read to prepare this listing. Try again.");
      }
    },
  );

  /** Listing from a wallet, step 2: the signed listing, checked against the chain, goes on the book. */
  app.post(
    "/v1/collections/:chainId/:collection/listings/submit",
    pricedWallet,
    requireOrderAdmission,
    chainReads,
    validate("param", CollectionParams),
    validate("json", ListingSubmission),
    async (c) => {
      const record = await lookup(c.env, collectionKey(c.req.valid("param")));
      if (!record || !listingRoute(record)) return unavailableHere(c, `Listing is offered on ${reviewedCollectionsPhrase()}.`);
      if (!listingWallet(c.env)) return fail(c, 503, "not_configured", "Listing from a wallet is switched off.");
      try {
        return c.json(await submitListing(c.env, record, c.req.valid("json")), 201);
      } catch (error) {
        if (error instanceof ListingError || error instanceof PurchaseUnavailable) throw error;
        return fail(c, 502, "upstream_error", "The chain could not be read to check this listing. Try again.");
      }
    },
  );

  // ---------------------------------------------------------------- Hub offers

  // An offer for any NFT in a collection (hub-offers.ts). The same exchanges as
  // Hub listings, and the same wallet switch. Reads the chain; signs nothing.
  const offersPath = "/v1/collections/:chainId/:collection/offers" as const;
  async function offerRecord(c: Context<AppEnv>) {
    const record = await lookup(c.env, collectionKey(CollectionParams.parse(c.req.param())));
    return record && offerRoute(record) ? record : null;
  }
  const noOffers = (c: Context<AppEnv>) => unavailableHere(c, `Offers are taken on ${reviewedCollectionsPhrase()}.`);
  const chainFailure = (c: Context<AppEnv>, error: unknown, what: string) => {
    if (error instanceof HubOfferError || error instanceof PurchaseUnavailable) throw error;
    return fail(c, 502, "upstream_error", `The chain could not be read to ${what}. Try again.`);
  };

  /**
   * Live Hub offers on the collection, best for the seller first. With
   * ?tokenId=, each says whether it can buy that NFT (`covers`): a trait offer
   * only can if the NFT is in its set.
   */
  app.get(offersPath, validate("param", CollectionParams), validate("query", z.object({ tokenId: z.string().regex(/^(0|[1-9]\d{0,77})$/).optional(), seller: Address.optional() })), async (c) => {
    const record = await offerRecord(c);
    if (!record) return noOffers(c);
    cacheFor(c, 2);
    const { tokenId, seller } = c.req.valid("query");
    return c.json({ data: await listOffers(c.env, record, tokenId, false, seller), walletEnabled: offerWalletEnabled(c.env) });
  });

  /**
   * The traits an offer can be made for, each with how many NFTs carry it.
   * `complete` is false until every NFT's traits have been read; trait offers
   * are refused until then. From the book alone, no chain read.
   */
  app.get(`${offersPath}/traits`, validate("param", CollectionParams), async (c) => {
    const record = await offerRecord(c);
    if (!record) return noOffers(c);
    cacheFor(c, 30);
    const ident = { chainId: record.chainId, collection: record.address.toLowerCase() };
    return c.json({ object: "offer_traits", ...(await bookFor(c.env, ident).offerTraits()) });
  });

  /** Making an offer, step 1: the amounts, and the wrap, approval or typed data to sign next. */
  app.post(`${offersPath}/prepare`, pricedWallet, chainReads, validate("param", CollectionParams), validate("json", OfferInput), async (c) => {
    const record = await offerRecord(c);
    if (!record) return noOffers(c);
    try {
      return c.json(await prepareHubOffer(c.env, record, c.req.valid("json")));
    } catch (error) {
      return chainFailure(c, error, "prepare this offer");
    }
  });

  /** Making an offer, step 2: the signed offer, checked against the chain, goes on the book. */
  app.post(`${offersPath}/submit`, pricedWallet, requireOrderAdmission, chainReads, validate("param", CollectionParams), validate("json", OfferSubmission), async (c) => {
    const record = await offerRecord(c);
    if (!record) return noOffers(c);
    if (!offerWalletEnabled(c.env)) return fail(c, 503, "not_configured", "Making offers from a wallet is switched off.");
    try {
      return c.json(await submitOffer(c.env, record, c.req.valid("json")), 201);
    } catch (error) {
      return chainFailure(c, error, "check this offer");
    }
  });

  /** Accepting an offer: the approval to send first, or the simulated acceptance transaction. */
  app.post(
    `${offersPath}/:hash/accept`,
    pricedWallet,
    chainReads,
    validate("param", CollectionParams.extend({ hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) })),
    validate("json", AcceptInput),
    async (c) => {
      const record = await offerRecord(c);
      if (!record) return noOffers(c);
      try {
        return c.json(await acceptHubOffer(c.env, record, c.req.valid("param").hash, c.req.valid("json")));
      } catch (error) {
        return chainFailure(c, error, "check this sale");
      }
    },
  );

  // ---------------------------------------------------------------- cancelling Hub orders

  // The maker's own Hub listings and offers, and the exchange's cancel for each
  // (cancel.ts). The Worker builds and simulates the cancel; the maker's wallet
  // sends it. Not behind the wallet switch: a maker must always be able to
  // cancel what they signed.
  const hubOrdersPath = "/v1/collections/:chainId/:collection/hub-orders" as const;
  const OrderHashParams = CollectionParams.extend({ hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });
  const cancelFailure = (c: Context<AppEnv>, error: unknown, what: string) => {
    if (error instanceof CancelError) throw error;
    return fail(c, 502, "upstream_error", `The chain could not be read to ${what}. Try again.`);
  };

  app.get(`${hubOrdersPath}/alerts`, validate("param", CollectionParams), validate("query", MakerQuery), async (c) => {
    if (!await offerRecord(c)) return noOffers(c);
    return c.json({ data: await bookFor(c.env, c.req.valid("param")).alertOrders(c.req.valid("query").maker) });
  });

  /** One maker's live Hub listings and offers on the collection. Reads the book only. */
  app.get(hubOrdersPath, validate("param", CollectionParams), validate("query", MakerOrdersQuery), async (c) => {
    const record = await offerRecord(c);
    if (!record) return noOffers(c);
    const { maker, tokenId } = c.req.valid("query");
    if (tokenId && await overChainReadLimit(c)) return tooManyChainReads(c);
    try {
      return c.json({ data: await makerOrders(c.env, record, maker, tokenId), ...(tokenId ? { tokenIds: tokenId } : {}) });
    } catch {
      return fail(c, 503, "upstream_error", "The book could not verify your current orders. Try again.");
    }
  });

  /** Cancelling, step 1: the exchange's cancel transaction, simulated from the maker's account, and the weaker alternative. */
  app.post(`${hubOrdersPath}/:hash/cancel`, chainReads, validate("param", OrderHashParams), validate("json", CancelInput), async (c) => {
    const record = await offerRecord(c);
    if (!record) return noOffers(c);
    try {
      return c.json(await prepareCancel(c.env, record, c.req.valid("param").hash, c.req.valid("json")));
    } catch (error) {
      return cancelFailure(c, error, "prepare this cancel");
    }
  });

  /** Cancelling, step 2: the Worker reads the exchange itself and takes the order off the book only if it is dead. */
  app.post(`${hubOrdersPath}/:hash/confirm-cancel`, chainReads, validate("param", OrderHashParams), async (c) => {
    const record = await offerRecord(c);
    if (!record) return noOffers(c);
    try {
      return c.json(await confirmCancel(c.env, record, c.req.valid("param").hash));
    } catch (error) {
      return cancelFailure(c, error, "confirm this cancel");
    }
  });

  // ---------------------------------------------------------------- selling now

  // A holder sells one NFT into the best offer for it across venues (sell.ts):
  // Hub offers, OpenSea collection and single-NFT offers, NFTX V2/V4 pools.
  // Seller-specific chain reads, so never cached and behind the chain-read limit.
  async function sellRecord(c: Context<AppEnv>) {
    const record = await lookup(c.env, collectionKey(CollectionParams.parse(c.req.param())));
    return record && sellSupported(record) ? record : null;
  }
  const noSelling = (c: Context<AppEnv>) => unavailableHere(c, `Selling is offered on ${reviewedCollectionsPhrase()}.`);
  const sellFailure = (c: Context<AppEnv>, error: unknown) => {
    if (error instanceof SellError || error instanceof HubOfferError || error instanceof PurchaseUnavailable || error instanceof SourceNotConfigured) throw error;
    return fail(c, 502, "upstream_error", "The chain or a venue could not be read to check this sale. Try again.");
  };

  /** Every offer this NFT could be sold into now, best for the seller first. Indicative until reviewed. */
  const sellPath = "/v1/collections/:chainId/:collection/sell/:tokenId" as const;
  app.post(`${sellPath}/options`, pricedWallet, chainReads, validate("param", CatalogueParams), validate("json", SellOptionsInput), async (c) => {
    const record = await sellRecord(c);
    if (!record) return noSelling(c);
    try {
      return c.json(await sellOptions(c.env, record, c.req.valid("param").tokenId, c.req.valid("json")));
    } catch (error) {
      return sellFailure(c, error);
    }
  });

  /** One option for this seller: a fresh quote, the approval to send first, or the simulated sale transaction. */
  app.post(`${sellPath}/review`, pricedWallet, chainReads, validate("param", CatalogueParams), validate("json", SellReviewInput), async (c) => {
    const record = await sellRecord(c);
    if (!record) return noSelling(c);
    try {
      const input = c.req.valid("json");
      if (!venueEnabled(c.env, input.venue === "hub" ? "native" : input.venue)) return venueOff(c);
      return c.json(await reviewSale(c.env, record, c.req.valid("param").tokenId, input));
    } catch (error) {
      return sellFailure(c, error);
    }
  });

  const swapPath = "/v1/collections/:chainId/:collection/swap/:tokenId" as const;
  const swapFailure = (c: Context<AppEnv>, error: unknown) => error instanceof SwapError
    ? fail(c, 422, "unprocessable", error.message)
    : fail(c, 502, "upstream_error", "The chain or pool inventory could not be read to check this swap. Try again.");

  app.get(`${swapPath}/options`, chainReads, validate("param", CatalogueParams), validate("query", SwapOptionsQuery), async (c) => {
    const { tokenId, ...ident } = c.req.valid("param");
    const record = await lookup(c.env, collectionKey(ident));
    if (!record || !swapSupported(record)) return fail(c, 404, "not_found", "NFTX swaps are offered on Ethereum Space Poggers.", "collection");
    try {
      return c.json(await swapOptions(c.env, tokenId, c.req.valid("query").offset));
    } catch (error) {
      return swapFailure(c, error);
    }
  });

  app.post(`${swapPath}/review`, pricedWallet, chainReads, validate("param", CatalogueParams), validate("json", SwapReviewInput), async (c) => {
    const { tokenId, ...ident } = c.req.valid("param");
    const record = await lookup(c.env, collectionKey(ident));
    if (!record || !swapSupported(record)) return fail(c, 404, "not_found", "NFTX swaps are offered on Ethereum Space Poggers.", "collection");
    try {
      return c.json(await reviewSwap(c.env, tokenId, c.req.valid("json")));
    } catch (error) {
      return swapFailure(c, error);
    }
  });

  // ---------------------------------------------------------------- fills

  const SeaportCartListing = z.object({
    maxValueWei: WeiString.optional(),
    source: z.enum(["opensea", "native"]),
    tokenId: z.string().regex(/^(0|[1-9]\d{0,77})$/),
    orderHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  });

  const PurchaseRequest = z.object({
    source: z.enum(["nftx", "opensea", "native", "seaport"]),
    poolId: z.string().regex(/^(v4|v2-(0|[1-9][0-9]{0,5}))$/).optional(),
    tokenIds: z.array(z.string().regex(/^(0|[1-9]\d{0,77})$/)).max(MAX_SEAPORT_CART_LISTINGS),
    /** NFTX V2 only: buy this many random NFTs from the vault; tokenIds is then empty. */
    random: z.number().int().min(1).max(10).optional(),
    orderHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
    listings: z.array(SeaportCartListing).min(1).max(MAX_SEAPORT_CART_LISTINGS).optional(),
    buyer: Address.refine((value) => value !== zeroAddress, "expected a nonzero wallet address"),
    slippageBps: z.number().int().min(0).max(500).default(100),
    maxValueWei: WeiString.optional(),
  });

  app.post(
    "/v1/collections/:chainId/:collection/purchases/quote",
    pricedWallet,
    validate("param", CollectionParams),
    validate("json", PurchaseRequest),
    async (c) => {
      const ident = c.req.valid("param");
      const body = c.req.valid("json");
      if (await overChainReadLimit(c, Math.max(1, body.listings?.length ?? 0, body.tokenIds.length, body.random ?? 0))) return tooManyChainReads(c);
      const record = await lookup(c.env, collectionKey(ident));
      if (!record || record.status !== "verified") return fail(c, 404, "not_found", "Purchases require a reviewed collection.", "collection");
      if ((body.source === "native" || body.source === "opensea") && !venueEnabled(c.env, body.source)) return venueOff(c);
      if (body.source === "nftx" && body.poolId && !venueEnabled(c.env, poolVenue(body.poolId))) return venueOff(c);
      if (body.source === "seaport" && body.listings?.some(listing => !venueEnabled(c.env, listing.source))) return venueOff(c);
      if (new Set(body.tokenIds).size !== body.tokenIds.length) return fail(c, 400, "invalid_request", "Choose each token once.", "tokenIds");
      if (body.random !== undefined) {
        if (body.source !== "nftx" || !body.poolId?.startsWith("v2-") || body.tokenIds.length) {
          return fail(c, 400, "invalid_request", "A random purchase is an NFTX V2 vault redeem with no token IDs.", "random");
        }
        return c.json(await quoteNftxPurchase(c.env, { ...ident, ...body, poolId: body.poolId }));
      }
      if (body.tokenIds.length === 0) return fail(c, 400, "invalid_request", "Choose at least one token.", "tokenIds");
      // Deliberately no caching: quotes and actual-wallet simulations are fresh.
      if (body.source === "seaport") {
        if (!body.listings?.length) return fail(c, 400, "invalid_request", "Choose at least one OpenSea or Hub listing.", "listings");
        const tokenKey = (id: string) => BigInt(id).toString();
        if (body.listings.length !== body.tokenIds.length
          || body.listings.some((item, i) => tokenKey(item.tokenId) !== tokenKey(body.tokenIds[i]!))) {
          return fail(c, 400, "invalid_request", "Listings must match the selected token IDs.", "listings");
        }
        return c.json(await quoteSeaportCart(c.env, record, { buyer: body.buyer, listings: body.listings, maxValueWei: body.maxValueWei }));
      }
      if (body.tokenIds.length > 10) return fail(c, 400, "invalid_request", "Choose at most 10 tokens per purchase.", "tokenIds");
      if (body.source === "nftx") {
        if (!body.poolId) return fail(c, 400, "invalid_request", "Choose the NFTX pool.", "poolId");
        return c.json(await quoteNftxPurchase(c.env, { ...ident, ...body, poolId: body.poolId }));
      }
      if (body.source === "native") return c.json(await quoteHubListing(c.env, record, { buyer: body.buyer, tokenIds: body.tokenIds, orderHash: body.orderHash, maxValueWei: body.maxValueWei }));
      if (!purchasable(record)) return fail(c, 400, "invalid_request", "OpenSea checkout covers reviewed Ethereum ERC-721 collections. CryptoPunks are not on Seaport.", "collection");
      return c.json(await quoteOpenSeaPurchase(c.env, { ...ident, ...body, name: record.name }));
    },
  );

  /**
   * The transaction that buys one of this hub's own listings. Withheld when the
   * collection's creator royalty for that NFT no longer matches the signed line
   * (listings.ts checkListingRoyalty), as for a purchase quote.
   */
  app.post(
    "/v1/collections/:chainId/:collection/fills/native",
    pricedWallet,
    chainReads,
    validate("param", CollectionParams),
    validate("json", FillRequest),
    async (c) => {
      const ident = c.req.valid("param");
      const body = c.req.valid("json");
      const record = await lookup(c.env, collectionKey(ident));
      if (!record) return fail(c, 404, "not_found", "No hub listing has that order hash.", "orderHash");
      const checked = await hubListingForFill(c.env, record, body.orderHash);
      const stored = SignedListing.safeParse(checked ? { order: checked.order, signature: checked.signature } : null);
      if (!stored.success) return fail(c, 404, "not_found", "No hub listing has that order hash.", "orderHash");
      const transaction = encodeFulfillment(
        buildNativeFill({ chainId: ident.chainId, ...stored.data, fulfiller: body.fulfiller }),
      );
      return c.json({ transaction });
    },
  );

  options.mountExtraRoutes?.(app, {
    chainReads, pricedWallet, CollectionParams, DepthQuery, collectionResource, lookup, originOf, unavailableHere, html,
  });
  return app;
}

export const app = createMarketplace();
