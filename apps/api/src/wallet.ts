import { attemptKey } from "./attempt-key.ts";
import { usesOrderBooks } from "../public/chains.js";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { makerOrders } from "./cancel.ts";
import type { CollectionRecord, PricePoint } from "./collections.ts";
import { bookFor, type Env, registryFor, venueEnabled } from "./env.ts";
import { type AppEnv, fail, validate } from "./http.ts";
import { listingRoute } from "./listings.ts";
import { renderWallet } from "./ui/wallet.ts";
import { singleCollectionSlug } from "./ui/layout.ts";
import { collectionPaths } from "../public/render.js";
import type { WalletBookRead, WalletHolding } from "./wallet-store.ts";

/**
 * A wallet's NFTs across every catalogued collection: `GET /v1/wallets/:address`
 * and the page `/w/:address`.
 *
 * It reads books only. Each book answers from its own owner index, orders and
 * activity log (wallet-store.ts); nothing here reads the chain or calls
 * OpenSea. The address is public data, so there is no sign-in.
 *
 * Limits, chosen deliberately:
 * - At most BOOK_CONCURRENCY books are asked at once, and each has
 *   BOOK_TIMEOUT_MS to answer. One that fails or is slow is reported as
 *   unavailable, with its holdings unknown, never as holding nothing.
 * - Each request (API or page) counts once against its own per-visitor
 *   limiter, WALLET_READS (wrangler.jsonc: 30 a minute per IP), separate
 *   from the chain-read limiter Sell now uses. A wallet read fans out to
 *   every book, and a varied address misses the cache.
 * - Only a complete snapshot (every book answered, every catalogue
 *   finished and every offer feed read) is cacheable: CACHE_SECONDS at the edge, stale for at most
 *   STALE_SECONDS while a fresh copy is fetched, never served stale after
 *   an error. Anything else is no-store, so it is retried.
 * - No answer shows a price past its expiry. A book that answered early can
 *   hold a price that expires while slower books are still answering (a
 *   pool's ask ends at its quote's validUntil). Such a book is asked once
 *   more, and if it still shows one, or does not answer, it is reported as
 *   unavailable. That second read can add up to BOOK_TIMEOUT_MS.
 */

export const BOOK_CONCURRENCY = 6;
export const BOOK_TIMEOUT_MS = 5_000;
export const CACHE_SECONDS = 15;
export const STALE_SECONDS = 30;
const CACHE_CONTROL = `public, max-age=${CACHE_SECONDS}, stale-while-revalidate=${STALE_SECONDS}`;
/** What the API says about listings it does not know of: the book reads every Hub listing, but only the cheapest OpenSea listing per NFT. */
export const LISTING_COVERAGE = {
  hub: "Every live Hub listing.",
  opensea: "Only the cheapest live OpenSea listing per NFT, as the book reads OpenSea's best listings. A null openseaListing means none known here, not that the NFT is unlisted on OpenSea.",
} as const;
export const DEFAULT_PER_COLLECTION = 24;

const Address = z
  .string()
  .regex(/^0x[\da-fA-F]{40}$/, "Expected a 0x-prefixed 20-byte address.")
  .transform((s) => s.toLowerCase())
  .refine((s) => s !== "0x0000000000000000000000000000000000000000", "The zero address holds nothing anyone can sell.");

export const WalletParams = z.object({ address: Address });
export const WalletQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(DEFAULT_PER_COLLECTION),
    collection: Address.optional(),
    cursor: z.string().regex(/^(0|[1-9]\d{0,77})$/, "Expected a token ID cursor from a previous page.").optional(),
  })
  .refine((q) => !q.cursor || q.collection, { message: "A cursor pages one collection: name it with `collection`.", path: ["cursor"] });
export type WalletQuery = z.infer<typeof WalletQuery>;

/** A collection the wallet route covers: one with a public catalogue (an owner index). */
export const catalogued = (r: CollectionRecord) => r.status === "verified" && usesOrderBooks(r.chainId);

/**
 * A floor or best offer as the book holds it. `expiresAt` (Unix seconds, or null) is when it stops being
 * shown: a pool's ask and sell estimate end at their stored quote's validUntil (true prices).
 */
type Price = { takerWei: string; priceWei: string; currency: string; source: string; tokenId: string | null; venueVersion?: string; priceKind?: string; expiresAt: number | null };

function price(p: PricePoint | null): Price | null {
  if (!p) return null;
  return {
    takerWei: p.takerWei, priceWei: p.priceWei, currency: p.currency ?? "ETH", source: p.source, tokenId: p.tokenId,
    expiresAt: typeof p.expiresAt === "number" ? p.expiresAt : null,
    ...(p.venueVersion ? { venueVersion: p.venueVersion } : {}),
    ...(p.priceKind ? { priceKind: p.priceKind } : {}),
  };
}

const ethLike = (p: Price | null) => (p && ["ETH", "WETH"].includes(p.currency) ? p : null);

export interface WalletCollection {
  object: "wallet_collection";
  chainId: number;
  address: string;
  slug: string;
  name: string;
  /** `ok`: the book answered. `unavailable`: it did not, and what the wallet holds here is unknown. */
  status: "ok" | "unavailable";
  error: string | null;
  held: number | null;
  floor: Price | null;
  /** The best collection-wide offer, net of every fee, as the book last read it. Indicative: not a fresh quote, and it may fill only one NFT. */
  bestOffer: (Price & { indicative: true; basis: "collection" }) | null;
  /** The venues whose offers the book could not read at its last sync. With any named, bestOffer is unknown, not none: it may be missing or too low. */
  offersUnread: string[];
  holdings: (WalletHolding & { image: string | null; page: string; floor: Price | null; bestOffer: WalletCollection["bestOffer"] })[];
  hasMore: boolean;
  nextCursor: string | null;
  next: string | null;
  mirrorEligible: boolean;
  openseaOffers: WalletBookRead["openseaOffers"];
  hubOffers: WalletBookRead["hubOffers"];
  /** Signed orders shown for cancellation while the marketplace has stopped taking orders. */
  makerOrders?: Awaited<ReturnType<typeof makerOrders>>;
  /** The block the collection's owner index had read through: the holdings are as of this block. */
  holdingsAtBlock: number | null;
  index: WalletBookRead["index"] | null;
  totals: { atFloorWei: string | null; atBestOfferWei: string | null };
  links: { page: string; items: string };
}

export interface WalletResource {
  object: "wallet";
  address: string;
  /** Unix milliseconds: when this response was built. Each collection's holdingsAtBlock says when its holdings were read. */
  asOf: number;
  listingCoverage: typeof LISTING_COVERAGE;
  collections: WalletCollection[];
  totals: {
    held: number;
    /** Each NFT valued at its collection's floor, summed. ETH and WETH counted alike. */
    atFloorWei: string;
    /** Each NFT valued at its collection's best collection-wide offer, net. Several NFTs cannot all sell into one offer. */
    atBestOfferWei: string;
    currency: "ETH";
    basis: "indicative";
    /** False when a book did not answer or a catalogue is still indexing: then there may be more than these totals count. */
    complete: boolean;
    unavailable: number;
    indexing: number;
    /** How many collections had an offer feed the book could not read. Their best offer is unknown, so atBestOfferWei may be too low. */
    offersUnread: number;
  };
  limits: { perCollection: number; concurrency: number; timeoutMs: number };
}

/** When the first price a wallet answer shows stops being valid (Unix ms): a floor, a best offer, a listing or one of the wallet's own Hub offers. */
export function walletUntil(wallet: WalletResource): number | null {
  const ends: number[] = [];
  const add = (seconds: number | null | undefined) => { if (typeof seconds === "number" && Number.isFinite(seconds)) ends.push(seconds * 1000); };
  for (const c of wallet.collections) {
    add(c.floor?.expiresAt);
    add(c.bestOffer?.expiresAt);
    for (const o of [...c.hubOffers, ...c.openseaOffers]) add(o.expiresAt);
    for (const o of c.makerOrders ?? []) add(o.expiresAt);
    for (const h of c.holdings) { add(h.hubListing?.expiresAt); add(h.openseaListing?.expiresAt); }
  }
  return ends.length ? Math.min(...ends) : null;
}

/** Whether a shown price is past its expiry at `now` (Unix ms), by the book's own rule: live only while now is before it. */
const expired = (p: { expiresAt?: number | null } | null | undefined, now: number) => typeof p?.expiresAt === "number" && p.expiresAt * 1000 <= now;

/** Whether a collection's answer shows any price past its expiry at `now`: its floor, its best offer, one of the wallet's own Hub offers or a listing on one of its holdings. */
export function showsExpired(c: WalletCollection, now: number): boolean {
  return c.status === "ok" && (expired(c.floor, now) || expired(c.bestOffer, now) || [...c.hubOffers, ...c.openseaOffers].some((o) => expired(o, now))
    || c.makerOrders?.some((o) => expired(o, now))
    || c.holdings.some((h) => expired(h.hubListing, now) || expired(h.openseaListing, now)));
}

/** Runs `work` over `items`, at most `limit` at once, keeping order. */
async function bounded<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function shape(record: CollectionRecord, read: WalletBookRead | null, query: WalletQuery, address: string, origin: string, error: string | null, one = false): WalletCollection {
  const base = collectionPaths(record.slug, one).items;
  const links = { page: `${origin}${base}`, items: `${origin}${base}?owner=${address}` };
  if (!read)
    return {
      object: "wallet_collection", chainId: record.chainId, address: record.address, slug: record.slug, name: record.name,
      status: "unavailable", error, held: null, floor: null, bestOffer: null, offersUnread: [], holdings: [], hasMore: false, nextCursor: null, next: null,
      mirrorEligible: false, openseaOffers: [], hubOffers: [], holdingsAtBlock: null, index: null, totals: { atFloorWei: null, atBestOfferWei: null }, links,
    };
  const floor = ethLike(price(read.floor));
  const offer = ethLike(price(read.bestOffer));
  const bestOffer = offer ? { ...offer, indicative: true as const, basis: "collection" as const } : null;
  const media = record.status === "verified";
  const next = read.nextCursor
    ? `${origin}/v1/wallets/${address}?collection=${record.address}&cursor=${read.nextCursor}&limit=${query.limit}`
    : null;
  return {
    object: "wallet_collection", chainId: record.chainId, address: record.address, slug: record.slug, name: record.name,
    status: "ok", error: null, held: read.held, floor, bestOffer,
    offersUnread: read.sellSources.filter((s) => s.status !== "ok").map((s) => s.venue),
    holdings: read.holdings.map((h) => ({
      ...h,
      image: media ? `${origin}/img/${record.chainId}/${record.address}/${h.tokenId}` : null,
      page: `${origin}${base}/tokens/${h.tokenId}`,
      floor,
      bestOffer,
    })),
    hasMore: read.nextCursor !== null, nextCursor: read.nextCursor, next,
    mirrorEligible: listingRoute(record) !== null, openseaOffers: read.openseaOffers ?? [], hubOffers: read.hubOffers, holdingsAtBlock: read.holdingsAtBlock, index: read.index,
    totals: {
      atFloorWei: floor ? (BigInt(floor.takerWei) * BigInt(read.held)).toString() : null,
      atBestOfferWei: bestOffer ? (BigInt(bestOffer.takerWei) * BigInt(read.held)).toString() : null,
    },
    links,
  };
}

/** Every catalogued collection's part of one wallet, read from the books in parallel. */
export async function readWallet(env: Env, address: string, query: WalletQuery, origin: string): Promise<WalletResource> {
  const { data } = await registryFor(env).list({ limit: 100 });
  const records = data.filter(catalogued).filter((r) => !query.collection || r.address === query.collection);
  const native = venueEnabled(env, "native");
  // A site with one collection links to its pages at the root (collectionPaths).
  const single = singleCollectionSlug(env.operatorMarket);
  const readBook = async (record: CollectionRecord): Promise<WalletCollection> => {
    try {
      const readHoldings = bookFor(env, { chainId: record.chainId, collection: record.address }).walletHoldings(address, { limit: query.limit, cursor: query.cursor ?? null });
      const [read, orders] = await withTimeout(Promise.all([
        readHoldings,
        !native && listingRoute(record) ? makerOrders(env, record, address as `0x${string}`) : undefined,
      ]), BOOK_TIMEOUT_MS);
      const shaped = shape(record, read, query, address, origin, null, record.slug === single);
      if (!native) shaped.mirrorEligible = false;
      if (orders?.length) shaped.makerOrders = orders;
      return shaped;
    } catch (error) {
      console.error("wallet read: a book did not answer", record.key, error instanceof Error ? error.message : String(error));
      return shape(record, null, query, address, origin, "This collection's book did not answer. What this wallet holds here is unknown, not zero.", record.slug === single);
    }
  };
  const collections = await bounded(records, BOOK_CONCURRENCY, readBook);
  // A book that answered early can hold a price that has expired by the time the slowest has answered.
  // Each such book is asked once more, for what it holds now.
  const lapsed = collections.flatMap((c, i) => (showsExpired(c, Date.now()) ? [i] : []));
  const again = await bounded(lapsed, BOOK_CONCURRENCY, (i) => readBook(records[i]!));
  lapsed.forEach((i, k) => { collections[i] = again[k]!; });
  const readTwice = new Set(lapsed);
  // The answer is as of now. A book that still shows an expired price is unknown here: never a price
  // nobody can take, and never "none".
  const asOf = Date.now();
  collections.forEach((c, i) => {
    if (!showsExpired(c, asOf)) return;
    console.warn("wallet read: a price expired while the answer was being built", records[i]!.key);
    collections[i] = shape(records[i]!, null, query, address, origin, readTwice.has(i)
      ? "This collection's prices expired while this answer was being put together, and again when it was read a second time, so it is left out. What this wallet holds here is unknown, not zero."
      : "This collection's prices expired while other collections were being read a second time, so it is left out. What this wallet holds here is unknown, not zero.", records[i]!.slug === single);
  });
  const ok = collections.filter((c) => c.status === "ok");
  const sum = (pick: (c: WalletCollection) => string | null) => ok.reduce((n, c) => n + BigInt(pick(c) ?? "0"), 0n).toString();
  const unavailable = collections.length - ok.length;
  const indexing = ok.filter((c) => !c.index?.complete || c.index.issue).length;
  return {
    object: "wallet",
    address,
    asOf,
    listingCoverage: LISTING_COVERAGE,
    collections,
    totals: {
      held: ok.reduce((n, c) => n + (c.held ?? 0), 0),
      atFloorWei: sum((c) => c.totals.atFloorWei),
      atBestOfferWei: sum((c) => c.totals.atBestOfferWei),
      currency: "ETH",
      basis: "indicative",
      complete: unavailable === 0 && indexing === 0,
      unavailable,
      indexing,
      offersUnread: ok.filter((c) => c.offersUnread.length > 0).length,
    },
    limits: { perCollection: query.limit, concurrency: BOOK_CONCURRENCY, timeoutMs: BOOK_TIMEOUT_MS },
  };
}

/**
 * The 429 for a visitor over the wallet limit, else null. No limiter bound
 * (a local run without one) means no limit.
 */
async function overWalletLimit(c: Context<AppEnv>): Promise<Response | null> {
  const limiter = c.env.WALLET_READS;
  if (!limiter) return null;
  const { success } = await limiter.limit({ key: attemptKey(c.req.header("cf-connecting-ip")) });
  if (success) return null;
  c.header("Retry-After", "60");
  return fail(c, 429, "rate_limited", "Too many wallet reads from this address this minute. Each one reads every collection's book. Try again in a minute.");
}

type Html = (c: Context<AppEnv>, title: string, description: string, body: string, status?: 200 | 404, walletCollections?: string[]) => Response;

/**
 * Registers the wallet routes. `limited` answers the 429 when this visitor is
 * over the per-visitor limit, else null; `html` renders a page in the site's shell.
 */
export function mountWalletRoutes(app: Hono<AppEnv>, deps: { html: Html; notFound: (message: string) => string }) {
  const origin = (c: Context) => new URL(c.req.url).origin;
  const limited = (c: Context<AppEnv>) => overWalletLimit(c);
  const cache = (c: Context<AppEnv>, wallet: WalletResource) => {
    if (!wallet.totals.complete || wallet.totals.offersUnread !== 0) return;
    // No cached copy outlives the earliest price it shows (true prices): max-age and
    // stale-while-revalidate together stay inside it, and nothing left means no-store.
    const until = walletUntil(wallet);
    const budget = until === null ? Infinity : Math.floor((until - Date.now()) / 1000);
    if (budget <= 0) return;
    if (budget >= CACHE_SECONDS + STALE_SECONDS) { c.header("Cache-Control", CACHE_CONTROL); return; }
    const maxAge = Math.min(CACHE_SECONDS, budget);
    c.header("Cache-Control", `public, max-age=${maxAge}, stale-while-revalidate=${Math.min(STALE_SECONDS, budget - maxAge)}`);
  };

  app.get("/v1/wallets/:address", validate("param", WalletParams), validate("query", WalletQuery), async (c) => {
    const over = await limited(c);
    if (over) return over;
    const query = c.req.valid("query");
    const wallet = await readWallet(c.env, c.req.valid("param").address, query, origin(c));
    if (query.collection && wallet.collections.length === 0)
      return fail(c, 404, "not_found", "That contract is not a catalogued collection on this hub.", "collection");
    // Partial or still-indexing answers are retried, never cached.
    cache(c, wallet);
    return c.json(wallet);
  });

  app.get("/w/:address", async (c) => {
    const parsed = WalletParams.safeParse(c.req.param());
    if (!parsed.success) return deps.html(c, "Not found", "No such wallet.", deps.notFound("That is not an Ethereum address."), 404);
    const over = await limited(c);
    if (over) return over;
    // ?collection=&cursor= pages one collection, as the API does. Anything malformed shows the first page of all.
    const query = WalletQuery.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
    const wallet = await readWallet(c.env, parsed.data.address, query.success ? query.data : { limit: DEFAULT_PER_COLLECTION }, "");
    // As the API answers: a contract the hub does not catalogue is not an empty wallet, and is not cached as one.
    if (query.success && query.data.collection && wallet.collections.length === 0)
      return deps.html(c, "Not found", "No such collection.", deps.notFound(c.env.operatorMarket ? "That contract is not a collection on this marketplace." : "That contract is not a catalogued collection on Pando Exchange."), 404);
    cache(c, wallet);
    return deps.html(c, `Wallet ${parsed.data.address.slice(0, 6)}…${parsed.data.address.slice(-4)} · Pando Exchange`, "The NFTs this address holds in collections on Pando Exchange, with their listings, floor, best offer and last sale.", renderWallet(wallet, c.env.mirrorPrefill === true, c.env.LISTING_WALLET_ENABLED === "true" && venueEnabled(c.env, "native"), c.env.operatorMarket), 200, wallet.collections.map(collection => collection.address));
  });
}
