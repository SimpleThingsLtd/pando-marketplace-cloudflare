import { z } from "zod";
import { formatEther, zeroAddress } from "viem";
import { parseJsonLossless } from "@hub/shared";
import { thinkers } from "./config.ts";
import { withAbort } from "../../apps/api/src/env.ts";
import { LiquidityInvalidRequest, readNftxApi } from "../../apps/api/src/sources/liquidity.ts";
import { readNftxV4Listings, type NftxV4Listing } from "../../apps/api/src/sources/nftx-listings.ts";
import { nftxListingTerms, nftxV4VenueUrl } from "../../apps/api/public/nftx-venue.js";

const nftxMarket = nftxV4VenueUrl("thinkers", undefined, thinkers.chainId);
export const venues = {
  opensea: { name: "OpenSea", href: "https://opensea.io/collection/thinkers_" },
  nftx: { name: "NFTX V4 pool", href: nftxMarket },
  "nftx-listings": { name: "NFTX V4 listings", href: nftxMarket },
} as const;

export type Venue = keyof typeof venues;

type Currency = "ETH" | "WETH";
type Row = { tokenId: string; priceWei: string | null; href: string; orderHash?: string;
  price?: { currency: Currency; amount: string }; fixedPrice?: boolean; expires?: string;
  venueListing?: Omit<NftxV4Listing, "tokenId" | "href">; venueTerms?: string };
type Page = { rows: Row[]; next: string | null };
export type Source = Page & {
  venue: Venue;
  status: "available" | "unavailable" | "unconfigured";
  readAt: string | null;
  freshUntil: number | null;
  problem?: string;
};

const uintLimit = 2n ** 256n;
const uint = (value: unknown): value is string => typeof value === "string" &&
  /^(?:0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) < uintLimit;

const openSeaEnvelope = z.object({ listings: z.array(z.unknown()).max(24), next: z.string().nullish() });
const inkWeth = "0x4200000000000000000000000000000000000006";
const openSeaListing = z.object({
  chain: z.literal("ink"),
  status: z.literal("ACTIVE"),
  order_hash: z.string().regex(/^0x[\da-f]{64}$/i),
  price: z.object({ current: z.object({ currency: z.enum(["ETH", "WETH"]), decimals: z.literal(18), value: z.string().refine(uint) }) }),
  protocol_data: z.object({ parameters: z.object({
    startTime: z.string().refine(uint), endTime: z.string().refine(uint),
    totalOriginalConsiderationItems: z.union([z.number().int().positive(), z.string().refine(uint)]).optional(),
    offer: z.tuple([z.object({
      itemType: z.literal(2), token: z.string(), identifierOrCriteria: z.string().refine(uint),
      startAmount: z.literal("1"), endAmount: z.literal("1"),
    })]),
    consideration: z.array(z.object({ itemType: z.union([z.literal(0), z.literal(1)]), token: z.string(),
      identifierOrCriteria: z.literal("0"), startAmount: z.string().refine(uint), endAmount: z.string().refine(uint) })).min(1),
  }) }),
});

type OpenSeaParameters = z.infer<typeof openSeaListing>["protocol_data"]["parameters"];

function amountKind(parameters: OpenSeaParameters, currency: Currency, value: bigint): "fixed" | "changing" | null {
  const { consideration, totalOriginalConsiderationItems } = parameters;
  const native = currency === "ETH";
  const signedCount = Number(totalOriginalConsiderationItems ?? consideration.length);
  if (signedCount < 1 || signedCount > consideration.length) return null;
  let start = 0n, end = 0n, ceiling = 0n, moving = 0;
  for (const line of consideration) {
    if (line.itemType !== (native ? 0 : 1) || line.token.toLowerCase() !== (native ? zeroAddress : inkWeth)) return null;
    const first = BigInt(line.startAmount), last = BigInt(line.endAmount);
    start += first;
    end += last;
    ceiling += first > last ? first : last;
    if (first !== last) moving++;
  }
  if (start >= uintLimit || end >= uintLimit) return null;
  if (!moving) return value === start ? "fixed" : null;
  if (signedCount !== consideration.length) return null;
  // At an intermediate time the unrounded total lies between its endpoint totals.
  // Seaport rounds each consideration line up, at most moving - 1 wei in aggregate
  // above the larger endpoint, and never above the sum of each line's maximum.
  const low = start < end ? start : end;
  const high = (start > end ? start : end) + BigInt(moving - 1);
  return value >= low && value <= high && value <= ceiling ? "changing" : null;
}
const nftxEnvelope = z.object({
  data: z.array(z.object({
    chainId: z.literal(57073), collection: z.string(), custody: z.literal("pool"), listed: z.literal(false),
    tokenId: z.string().refine(uint),
  })).max(24),
  pageInfo: z.object({ hasNextPage: z.boolean(), nextCursor: z.string().nullish() }),
  partial: z.array(z.object({ status: z.literal("ok") })).optional(),
});

function continuation(value: unknown, previous: string | null) {
  if (value == null) return null;
  if (typeof value !== "string" || !value || value.length > 2048 || value === previous) {
    throw new Error("Invalid venue continuation.");
  }
  return value;
}

function sourceSignal(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(8_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function read(url: URL, headers?: HeadersInit, signal?: AbortSignal) {
  const response = await fetch(url, { headers, redirect: "manual", signal: sourceSignal(signal) });
  if (!response.ok) throw new Error("Venue read failed.");
  return parseJsonLossless(await response.text());
}

async function openSea(cursor: string | null, key: string, signal?: AbortSignal): Promise<Page> {
  const url = new URL("https://api.opensea.io/api/v2/listings/collection/thinkers_/best?limit=24");
  if (cursor) url.searchParams.set("next", cursor);
  const body = openSeaEnvelope.parse(await read(url, { "X-API-KEY": key }, signal));
  const rows = new Map<string, Row>();
  const now = BigInt(Math.floor(Date.now() / 1000));
  for (const raw of body.listings) {
    const checked = openSeaListing.safeParse(raw);
    if (!checked.success) continue;
    const listing = checked.data;
    const parameters = listing.protocol_data.parameters;
    const { offer: [item], startTime, endTime } = parameters;
    const tokenId = item.identifierOrCriteria;
    const price = listing.price.current;
    if (item.token.toLowerCase() !== thinkers.address || BigInt(startTime) > now ||
        BigInt(endTime) <= now || price.value === "0") continue;
    const kind = amountKind(parameters, price.currency, BigInt(price.value));
    if (!kind) continue;
    const fixedPrice = kind === "fixed";
    const orderHash = listing.order_hash.toLowerCase();
    if (!rows.has(orderHash)) {
      rows.set(orderHash, { tokenId, priceWei: fixedPrice && price.currency === "ETH" ? price.value : null,
        price: { currency: price.currency, amount: price.value }, fixedPrice, expires: endTime, orderHash,
        href: `https://opensea.io/item/ink/${thinkers.address}/${tokenId}` });
    }
  }
  return {
    rows: [...rows.values()].sort((a, b) => {
      if (a.fixedPrice !== b.fixedPrice) return Number(b.fixedPrice) - Number(a.fixedPrice);
      if (!a.fixedPrice) return 0;
      const currency = Number(a.price!.currency === "WETH") - Number(b.price!.currency === "WETH");
      if (currency) return currency;
      const difference = BigInt(a.price!.amount) - BigInt(b.price!.amount);
      return difference < 0n ? -1 : difference > 0n ? 1 : 0;
    }),
    next: continuation(body.next, cursor),
  };
}

async function nftx(cursor: string | null, signal?: AbortSignal): Promise<Page> {
  const params = new URLSearchParams({ custody: "pool", limit: "24" });
  if (cursor) params.set("cursor", cursor);
  const body = nftxEnvelope.parse(await readNftxApi(nftxEnv(signal), `/v1/ink/collections/${thinkers.address}/tokens`, params));
  const tokens = new Set<string>();
  for (const item of body.data) {
    if (item.collection.toLowerCase() !== thinkers.address || tokens.has(item.tokenId)) throw new Error("Invalid NFTX inventory page.");
    tokens.add(item.tokenId);
  }
  const next = continuation(body.pageInfo.nextCursor, cursor);
  if (body.pageInfo.hasNextPage !== Boolean(next)) throw new Error("Invalid NFTX page continuation.");
  return { rows: [...tokens].map(tokenId => ({ tokenId, priceWei: null, href: nftxV4VenueUrl("thinkers", tokenId, thinkers.chainId) })), next };
}

function nftxEnv(signal?: AbortSignal) {
  return withAbort({ NFTX_API_BASE: "https://api.nftx.io" }, sourceSignal(signal));
}

async function nftxListings(cursor: string | null, signal?: AbortSignal): Promise<Page> {
  const page = await readNftxV4Listings(nftxEnv(signal), thinkers.chainId, thinkers.address, { limit: 24, cursor: cursor ?? undefined });
  return {
    rows: page.data.map(({ tokenId, href, ...venueListing }) => ({
      tokenId, href, priceWei: null, venueListing, venueTerms: nftxListingTerms(venueListing),
    })),
    next: page.nextCursor,
  };
}

export async function readSource(venue: Venue, cursor: string | null, key?: string, signal?: AbortSignal): Promise<Source> {
  if (venue === "opensea" && !key) {
    return { venue, status: "unconfigured", rows: [], next: null, readAt: null, freshUntil: null };
  }
  try {
    const page = venue === "opensea" ? await openSea(cursor, key!, signal) : venue === "nftx" ? await nftx(cursor, signal) : await nftxListings(cursor, signal);
    return { ...page, venue, status: "available", ...inventoryObservation(Date.now()) };
  } catch (error) {
    return { venue, status: "unavailable", rows: [], next: null, readAt: null, freshUntil: null,
      ...(error instanceof LiquidityInvalidRequest && { problem: error.message }) };
  }
}

export function inventoryObservation(readAt: number, blockTime = readAt) {
  return { readAt: new Date(readAt).toISOString(), freshUntil: Math.min(readAt, blockTime) + 180_000 };
}

export const inkPrice = (amount: string, currency: Currency = "ETH") => `${formatEther(BigInt(amount))} ${currency}`;
