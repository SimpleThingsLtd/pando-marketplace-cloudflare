import { z } from "zod";
import { nftxV4VenueUrl } from "../../public/nftx-venue.js";
import type { Env } from "../env.ts";
import { LiquidityInvalidRequest, LiquidityUpstreamError, readNftxApi, readV4Collection } from "./liquidity.ts";

/** Venue display terms for an explicitly listed NFT. These do not authorize pool redemption. */
export interface NftxV4Listing {
  id: string;
  tokenId: string;
  href: string;
  format: "LIQUID" | "DUTCH";
  /** One hundred means one collection floor token. A Dutch starting multiple is not its current price. */
  floorMultiple: number | null;
  liveFloorMultiple: number | null;
  /** NFTX-reported integer amount and denomination address, without an assumed symbol or decimal scale. */
  price: { amount: string; currency: string } | null;
  /** Unix seconds. For a liquid listing, expiry can begin a Dutch decay period. */
  createdAt: number | null;
  expiresAt: number | null;
  decayStartsAt: number | null;
  decayEndsAt: number | null;
}

export interface NftxV4ListingsPage {
  data: NftxV4Listing[];
  nextCursor: string | null;
  /** When this response was read, in Unix milliseconds. */
  asOf: number;
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const maxUint = ((1n << 256n) - 1n).toString();
const uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/).refine(value => value.length < maxUint.length || value <= maxUint);
const multiple = z.number().int().min(100).max(65535).nullish();
const timestamp = z.iso.datetime({ offset: true }).nullish();
const opaqueCursor = z.string().regex(/^[A-Za-z0-9_=-]{1,1900}$/);
const listing = z.object({
  chainId: z.union([z.literal(1), z.literal(57073)]), collection: address, tokenId: uint,
  kind: z.literal("explicit"), format: z.enum(["LIQUID", "DUTCH"]),
  price: uint.nullable(), currency: address.nullable(),
  floorMultiple: multiple, liveFloorMultiple: multiple,
  created: timestamp, createdAt: timestamp, expiresAt: timestamp,
  decayStartsAt: timestamp, decayEndsAt: timestamp,
});
const page = z.object({
  data: z.array(listing).max(100), total: z.number().int().nonnegative().optional(),
  pageInfo: z.object({
    limit: z.number().int().min(1).max(100), cursor: opaqueCursor.nullable(),
    nextCursor: opaqueCursor.nullable(), hasNextPage: z.boolean(),
  }),
  partial: z.array(z.object({ status: z.enum(["ok", "degraded", "unavailable"]) })).optional(),
});

function seconds(value?: string | null): number | null {
  return value ? Math.floor(Date.parse(value) / 1000) : null;
}

/** The host supplies its configured collection on Ethereum or the reviewed THINKERS_ market on Ink. */
export async function readNftxV4Listings(
  env: Pick<Env, "NFTX_API_BASE">, chainId: number, collectionAddress: string, { limit, cursor }: { limit: number; cursor?: string },
): Promise<NftxV4ListingsPage> {
  if ((chainId !== 1 && chainId !== 57073) || !address.safeParse(collectionAddress).success || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new LiquidityInvalidRequest("NFTX listings require a supported chain, collection and page size from 1 to 100.");
  }
  const collection = collectionAddress.toLowerCase();
  const prefix = `v4-list:${chainId}:${collection}:`;
  let lastId = -1n, loaded = 0, previous: string | null = null;
  if (cursor !== undefined) {
    const [count, id, value, ...extra] = cursor.slice(prefix.length).split(":");
    if (cursor.length > 2048 || !cursor.startsWith(prefix) || !/^[1-9][0-9]{0,8}$/.test(count ?? "") ||
        extra.length || !uint.safeParse(id).success || !opaqueCursor.safeParse(value).success) {
      throw new LiquidityInvalidRequest("This NFTX listing cursor is invalid for the collection.");
    }
    lastId = BigInt(id!);
    loaded = Number(count);
    previous = value!;
  }

  const metadata = await readV4Collection(env, chainId, collection);
  if (!metadata) {
    if (previous) throw new LiquidityInvalidRequest("The NFTX listing snapshot is no longer available. Refresh the collection.");
    return { data: [], nextCursor: null, asOf: Date.now() };
  }
  // Sorting requests an upstream snapshot rather than paging a changing order book by offset.
  const params = new URLSearchParams({ format: "explicit", sort: "tokenId", dir: "asc", limit: String(limit) });
  if (previous) params.set("cursor", previous);
  let raw: unknown;
  try {
    raw = await readNftxApi(env, `/v1/${chainId}/collections/${collection}/listings`, params);
  } catch (error) {
    if (previous && error instanceof LiquidityUpstreamError && error.status === 410) {
      throw new LiquidityInvalidRequest("The NFTX listing snapshot expired. Refresh the collection.");
    }
    throw error;
  }
  const result = page.safeParse(raw);
  if (!result.success) throw new LiquidityUpstreamError("NFTX returned an invalid explicit listing page.");
  const { data, pageInfo, partial, total } = result.data;
  if (partial?.some(source => source.status !== "ok")) {
    throw new LiquidityUpstreamError("NFTX reports an incomplete listing read. Refresh the collection.");
  }
  loaded += data.length;
  const wrongTotal = total !== undefined && (pageInfo.hasNextPage ? loaded >= total : loaded !== total);
  if (data.length > pageInfo.limit || pageInfo.limit > limit || wrongTotal
      || pageInfo.cursor !== previous || pageInfo.hasNextPage !== Boolean(pageInfo.nextCursor)
      || (pageInfo.hasNextPage && (!data.length || pageInfo.nextCursor === previous))) {
    throw new LiquidityUpstreamError("NFTX returned inconsistent listing pagination.");
  }
  const rows = data.map(row => {
    const token = BigInt(row.tokenId);
    if (row.chainId !== chainId || row.collection.toLowerCase() !== collection || token <= lastId) {
      throw new LiquidityUpstreamError("NFTX returned an out-of-scope, repeated or unsorted listing.");
    }
    lastId = token;
    const createdAt = seconds(row.created ?? row.createdAt), expiresAt = seconds(row.expiresAt);
    const decayStartsAt = seconds(row.decayStartsAt), decayEndsAt = seconds(row.decayEndsAt);
    if ((createdAt !== null && expiresAt !== null && expiresAt < createdAt)
        || (decayStartsAt !== null && decayEndsAt !== null && decayEndsAt < decayStartsAt)) {
      throw new LiquidityUpstreamError("NFTX returned inconsistent listing dates.");
    }
    const price = row.price && row.price !== "0" && row.currency && !/^0x0{40}$/i.test(row.currency)
      ? { amount: row.price, currency: row.currency.toLowerCase() } : null;
    return {
      id: `nftx:v4:listing:${chainId}:${collection}:${row.tokenId}`, tokenId: row.tokenId,
      href: nftxV4VenueUrl(metadata.slug, row.tokenId, chainId), format: row.format,
      floorMultiple: row.floorMultiple ?? null, liveFloorMultiple: row.liveFloorMultiple ?? null,
      price, createdAt, expiresAt, decayStartsAt, decayEndsAt,
    };
  });
  return { data: rows, nextCursor: pageInfo.hasNextPage ? `${prefix}${loaded}:${lastId}:${pageInfo.nextCursor}` : null, asOf: Date.now() };
}
