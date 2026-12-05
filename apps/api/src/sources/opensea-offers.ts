import { type HubEvent, parseJsonLossless, SEAPORT_ADDRESS } from "@hub/shared";
import { encodeAbiParameters, keccak256 } from "viem";
import { z } from "zod";
import type { Env } from "../env.ts";
import { openseaChain, SourceNotConfigured } from "./opensea.ts";

// OpenSea's OffersResponse/Offer/Criteria shapes, from its published OpenAPI
// spec (@opensea/api-types). Reading an active order is not a fill simulation.
const ZERO = "0x0000000000000000000000000000000000000000";
export const SIGNED_ZONE = "0x000056f7000000ece9003ca63978907a00ffd100";
const WRAPPED_ETH: Record<number, string> = {
  1: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  8453: "0x4200000000000000000000000000000000000006",
  42161: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  11155111: "0x7b79995e5f793a07bc00c21412e50ecae098e7f9",
};
const MAX_UINT256 = 2n ** 256n - 1n;
const MAX_PAGES = 3;
const PAGE_SIZE = 200;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_AGE_SECONDS = 90;
const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => v.toLowerCase() as `0x${string}`);
const Uint = z.union([z.string().regex(/^\d{1,78}$/), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)])
  .transform((v) => BigInt(v)).refine((v) => v <= MAX_UINT256);
const Hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v) => v.toLowerCase());
const Item = z.looseObject({
  itemType: z.number().int().min(0).max(5), token: Address,
  identifierOrCriteria: Uint, startAmount: Uint, endAmount: Uint,
});
const Price = z.looseObject({ currency: z.string(), decimals: z.number().int(), value: Uint });
const Offer = z.looseObject({
  order_hash: Hash, chain: z.string(), protocol_address: Address,
  status: z.enum(["ACTIVE", "INACTIVE", "FULFILLED", "EXPIRED", "CANCELLED"]), remaining_quantity: Uint,
  price: Price, price_per_item: Price.nullish(),
  asset: z.looseObject({ contract: Address, identifier: z.string().nullish() }).nullish(),
  criteria: z.looseObject({
    collection: z.looseObject({ slug: z.string() }),
    contract: z.looseObject({ address: Address }).nullish(),
    traits: z.array(z.unknown()).nullish(), numeric_traits: z.array(z.unknown()).nullish(),
    encoded_token_ids: z.string().nullish(),
  }).nullish(),
  is_private_listing: z.boolean().optional(), is_private: z.boolean().optional(),
  protocol_data: z.looseObject({ parameters: z.looseObject({
    offerer: Address, zone: Address, zoneHash: Hash,
    orderType: z.number().int().min(0).max(3), startTime: Uint, endTime: Uint,
    offer: z.array(Item).min(1).max(8),
    consideration: z.array(Item.extend({ recipient: Address })).min(1).max(32),
    totalOriginalConsiderationItems: z.number().int().min(1).max(32),
  }) }),
});
const OffersResponse = z.looseObject({ offers: z.array(z.unknown()).max(PAGE_SIZE), next: z.string().max(2048).nullish() });

export class OpenSeaOffersUnavailable extends Error { override name = "OpenSeaOffersUnavailable"; }

function privateTaker(value: unknown): boolean {
  if (value == null || value === ZERO) return false;
  if (typeof value === "object" && "address" in value && typeof value.address === "string") return value.address.toLowerCase() !== ZERO;
  return true;
}

// tokenId selects item offers. restrictedTokenId permits a restricted criteria
// candidate for subsequent fulfillment and simulation. Omitting both selects collection-wide orders.
function offerEvent(raw: unknown, slug: string, chain: string, collection: string, weth: string, now: number, tokenId?: string, restrictedTokenId?: string): HubEvent | null {
  // Inactive records need no price or consideration interpretation.
  if (raw && typeof raw === "object" && "status" in raw
    && ["INACTIVE", "FULFILLED", "EXPIRED", "CANCELLED"].includes(String(raw.status))) return null;
  const parsed = Offer.safeParse(raw);
  if (!parsed.success) {
    // One NFT's offers are listed, not ranked into a best offer, so a record
    // that cannot be read is left out and counted rather than failing the rest.
    if (tokenId !== undefined) return null;
    throw new OpenSeaOffersUnavailable("Some OpenSea collection offers could not be verified.");
  }
  const o = parsed.data;
  const p = o.protocol_data.parameters;
  // OpenSea sends no criteria for an offer on one NFT; it names the NFT by `asset`.
  if (!o.criteria && tokenId === undefined) throw new OpenSeaOffersUnavailable("Some OpenSea collection offers could not be verified.");
  const criteria = o.criteria ?? { collection: { slug }, contract: null, traits: null, numeric_traits: null, encoded_token_ids: null };
  // A zero on-chain root is NOT enough: OpenSea also uses it for traits that
  // its signed zone validates at fulfillment time. Check metadata as well.
  if (o.chain !== chain || o.protocol_address !== SEAPORT_ADDRESS.toLowerCase()
    || criteria.collection.slug !== slug || (criteria.contract && criteria.contract.address !== collection)
    || (restrictedTokenId === undefined && (hasTraits(criteria)
      || (tokenId === undefined && !unrestrictedIds(criteria.encoded_token_ids))))
    || (tokenId === undefined
      ? o.asset && (o.asset.contract !== collection || (o.asset.identifier != null && o.asset.identifier !== restrictedTokenId))
      : (o.asset ? o.asset.contract !== collection || o.asset.identifier !== tokenId : criteria.encoded_token_ids !== tokenId)
        // An item offer names the token in its metadata, by its asset or its token set; "*" beside an asset contradicts it.
        || (o.asset != null && criteria.encoded_token_ids != null && !["", "0x", tokenId].includes(criteria.encoded_token_ids)))
    || o.is_private_listing || o.is_private || privateTaker(o.taker)
    || privateTaker(p.taker) || p.offerer === ZERO
    || p.startTime > BigInt(now) || p.endTime <= BigInt(now) || p.endTime > BigInt(Number.MAX_SAFE_INTEGER)
    || o.remaining_quantity < 1n || o.remaining_quantity > 1_000_000_000n) return null;
  if (p.orderType >= 2 && p.zone !== SIGNED_ZONE) return null;

  // Only a single WETH payment is comparable to these ETH pools. An ERC20
  // merely named WETH, native-value constraints, bundles and dynamic amounts
  // are excluded, rather than displaying proceeds a general seller cannot get.
  if (o.price.currency.toUpperCase() !== "WETH" || o.price.decimals !== 18 || p.offer.length !== 1
    || p.totalOriginalConsiderationItems !== p.consideration.length) return null;
  const payment = p.offer[0]!;
  if (payment.itemType !== 1 || payment.token !== weth || payment.identifierOrCriteria !== 0n
    || payment.startAmount <= 0n || payment.startAmount !== payment.endAmount) return null;
  const nfts = p.consideration.filter((item) => item.itemType === 4);
  const nftsAny = p.consideration.filter((item) => item.itemType === 2);
  if (tokenId !== undefined) {
    // On chain, an item offer is the ERC-721 itself, a one-leaf criteria root
    // for it, or a zero root that OpenSea's signed zone limits to the token.
    const id = BigInt(tokenId);
    const all = [...nfts, ...nftsAny];
    if (all.length !== 1) return null;
    const item = all[0]!;
    const root = BigInt(keccak256(encodeAbiParameters([{ type: "uint256" }], [id])));
    const names = item.itemType === 2 ? item.identifierOrCriteria === id
      : item.identifierOrCriteria === root || (item.identifierOrCriteria === 0n && p.orderType >= 2);
    if (!names || item.token !== collection || item.recipient !== p.offerer || item.startAmount !== 1n || item.endAmount !== 1n
      || o.remaining_quantity !== 1n) return null;
    return priced(o, p, item, 1n, weth, now);
  }
  if (nftsAny.length || nfts.length !== 1) return null;
  const nft = nfts[0]!;
  const quantity = nft.startAmount;
  if (nft.token !== collection || (restrictedTokenId === undefined && nft.identifierOrCriteria !== 0n) || nft.recipient !== p.offerer
    || quantity < 1n || quantity > 1_000_000_000n || nft.endAmount !== quantity || o.remaining_quantity > quantity
    || (quantity > 1n && p.orderType !== 1 && p.orderType !== 3)) return null;
  return priced(o, p, nft, quantity, weth, now);
}

const unrestrictedIds = (ids: string | null | undefined) => ["", "0x", "*"].includes(ids ?? "");
function hasTraits(c: NonNullable<ParsedOffer["criteria"]>) {
  return Boolean(c.traits?.length || c.numeric_traits?.length || c.trait != null || c.numericTraits != null);
}

type ParsedOffer = z.infer<typeof Offer>;
type Params = ParsedOffer["protocol_data"]["parameters"];
function priced(o: ParsedOffer, p: Params, nft: Params["consideration"][number], quantity: bigint, weth: string, now: number): HubEvent | null {
  const payment = p.offer[0]!;
  let fees = 0n;
  for (const item of p.consideration) {
    if (item === nft) continue;
    if (item.itemType !== 1 || item.token !== weth || item.identifierOrCriteria !== 0n
      || item.startAmount !== item.endAmount || item.recipient === ZERO || item.startAmount % quantity !== 0n) return null;
    fees += item.startAmount;
  }
  const gross = payment.startAmount;
  // Seaport requires exact fractions for a one-NFT partial fill. Do not round
  // into a quote that would revert or divide an already per-item value twice.
  if (gross % quantity !== 0n || fees >= gross || o.price.value !== gross) return null;
  const grossPerItem = gross / quantity;
  if (o.price_per_item && (o.price_per_item.currency.toUpperCase() !== "WETH"
    || o.price_per_item.decimals !== 18 || o.price_per_item.value !== grossPerItem)) return null;
  const feePerItem = fees / quantity;
  return {
    type: "order.upsert",
    order: {
      id: `opensea:${o.order_hash}`, source: "opensea", side: "bid", tokenId: null,
      priceWei: (grossPerItem - feePerItem).toString(), currency: "WETH", maker: p.offerer,
      expiresAt: Math.min(Number(p.endTime), now + MAX_AGE_SECONDS), sourceTs: 0,
      payload: {
        priceKind: "offer", grossPriceWei: grossPerItem.toString(), venueFeeWei: feePerItem.toString(),
        quoteAsOf: now * 1000, orderExpiresAt: Number(p.endTime), remainingQuantity: o.remaining_quantity.toString(),
      },
    },
  };
}

async function readPage(response: Response): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new OpenSeaOffersUnavailable(`OpenSea collection offers are unavailable (${response.status}).`);
  }
  if (!response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    throw new OpenSeaOffersUnavailable("OpenSea returned an oversized or empty offers response.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new OpenSeaOffersUnavailable("OpenSea returned an oversized offers response.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return parseJsonLossless(new TextDecoder().decode(bytes));
}

/** Collection-wide ETH-equivalent bids, ranked by net proceeds for ONE NFT. */
export async function fetchCollectionOffers(env: Env, slug: string, chainId: number, collection: string): Promise<HubEvent[]> {
  const weth = WRAPPED_ETH[chainId];
  if (!weth) return [];
  if (!env.OPENSEA_API_KEY) throw new SourceNotConfigured("OPENSEA_API_KEY is not set");
  if (!slug || slug.length > 120 || !Address.safeParse(collection).success) throw new OpenSeaOffersUnavailable("Invalid collection identity for OpenSea offers.");
  const now = Math.floor(Date.now() / 1000);
  const signal = AbortSignal.timeout(12_000);
  const events = new Map<string, HubEvent>();
  let cursor: string | null = null;
  const seen = new Set<string>();
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`/api/v2/offers/collection/${encodeURIComponent(slug)}`, env.OPENSEA_API_BASE);
      url.searchParams.set("limit", String(PAGE_SIZE));
      if (cursor) url.searchParams.set("next", cursor);
      const response = await fetch(url, {
        headers: { accept: "application/json", "x-api-key": env.OPENSEA_API_KEY }, signal, redirect: "manual",
      });
      const body = OffersResponse.parse(await readPage(response));
      for (const raw of body.offers) {
        const event = offerEvent(raw, slug, openseaChain(chainId), collection.toLowerCase(), weth, now);
        if (event?.type === "order.upsert") events.set(event.order.id, event);
      }
      cursor = body.next || null;
      if (!cursor) return [...events.values()].sort((a, b) => {
        if (a.type !== "order.upsert" || b.type !== "order.upsert") return 0;
        return BigInt(a.order.priceWei) > BigInt(b.order.priceWei) ? -1 : BigInt(a.order.priceWei) < BigInt(b.order.priceWei) ? 1 : 0;
      });
      if (seen.has(cursor)) throw new OpenSeaOffersUnavailable("OpenSea repeated an offers page; the best offer could not be verified.");
      seen.add(cursor);
    }
    throw new OpenSeaOffersUnavailable("OpenSea's collection offers exceeded this read's page limit; the best offer could not be verified.");
  } catch (error) {
    if (error instanceof OpenSeaOffersUnavailable) throw error;
    // URLs can contain credentials and upstream bodies can contain secrets.
    throw new OpenSeaOffersUnavailable("OpenSea collection offers could not be read or verified.");
  }
}

/** One offer on one NFT, as the token page and the sheet show it. */
export type TokenOffer = { id: string; priceWei: string; grossPriceWei: string; venueFeeWei: string; currency: "WETH"; maker: string; expiresAt: number };

/** Current OpenSea offers made on one NFT (not collection or trait offers), best net first. */
export async function fetchTokenOffers(env: Env, slug: string, chainId: number, collection: string, tokenId: string): Promise<TokenOffer[]> {
  const weth = WRAPPED_ETH[chainId];
  if (!weth) return [];
  if (!env.OPENSEA_API_KEY) throw new SourceNotConfigured("OPENSEA_API_KEY is not set");
  if (!slug || slug.length > 120 || !Address.safeParse(collection).success || !/^(0|[1-9][0-9]{0,77})$/.test(tokenId))
    throw new OpenSeaOffersUnavailable("Invalid token identity for OpenSea offers.");
  const now = Math.floor(Date.now() / 1000);
  const offers = new Map<string, TokenOffer>();
  try {
    const url = new URL(`/api/v2/offers/collection/${encodeURIComponent(slug)}/nfts/${tokenId}`, env.OPENSEA_API_BASE);
    url.searchParams.set("limit", "50");
    const response = await fetch(url, {
      headers: { accept: "application/json", "x-api-key": env.OPENSEA_API_KEY }, signal: AbortSignal.timeout(8_000), redirect: "manual",
    });
    const body = OffersResponse.parse(await readPage(response));
    for (const raw of body.offers) {
      const event = offerEvent(raw, slug, openseaChain(chainId), collection.toLowerCase(), weth, now, tokenId);
      if (event?.type !== "order.upsert") continue;
      const { order } = event;
      const payload = order.payload as { grossPriceWei: string; venueFeeWei: string; orderExpiresAt: number };
      offers.set(order.id, {
        id: order.id, priceWei: order.priceWei, grossPriceWei: payload.grossPriceWei, venueFeeWei: payload.venueFeeWei,
        currency: "WETH", maker: order.maker!, expiresAt: payload.orderExpiresAt,
      });
    }
  } catch (error) {
    if (error instanceof OpenSeaOffersUnavailable) throw error;
    throw new OpenSeaOffersUnavailable("OpenSea offers on this NFT could not be read.");
  }
  return [...offers.values()].sort((a, b) => (BigInt(b.priceWei) > BigInt(a.priceWei) ? 1 : BigInt(b.priceWei) < BigInt(a.priceWei) ? -1 : 0));
}

/** OpenSea selects one order for this NFT. Restricted criteria still require seller-specific fulfillment and simulation. */
export async function fetchBestNftOffer(env: Env, slug: string, collection: string, tokenId: string) {
  if (!env.OPENSEA_API_KEY) throw new SourceNotConfigured("OPENSEA_API_KEY is not set");
  if (!slug || slug.length > 120 || !Address.safeParse(collection).success || !/^(0|[1-9][0-9]{0,77})$/.test(tokenId))
    throw new OpenSeaOffersUnavailable("Invalid token identity for OpenSea offers.");
  try {
    const url = new URL(`/api/v2/offers/collection/${encodeURIComponent(slug)}/nfts/${tokenId}/best`, env.OPENSEA_API_BASE);
    const response = await fetch(url, {
      headers: { accept: "application/json", "x-api-key": env.OPENSEA_API_KEY }, signal: AbortSignal.timeout(8_000), redirect: "manual",
    });
    const raw = await readPage(response);
    const parsed = Offer.parse(raw);
    const criteria = parsed.criteria;
    const trait = criteria != null && hasTraits(criteria);
    const restricted = criteria && (trait || !unrestrictedIds(criteria.encoded_token_ids)
      || parsed.protocol_data.parameters.consideration.some((i) => i.itemType === 4 && i.identifierOrCriteria !== 0n));
    if (parsed.asset?.identifier != null && parsed.asset.identifier !== tokenId) return null;
    const item = !trait && (parsed.asset?.identifier != null || criteria?.encoded_token_ids === tokenId);
    const scope = item ? "token" : restricted ? "trait" : "collection";
    const event = offerEvent(raw, slug, "ethereum", collection.toLowerCase(), WRAPPED_ETH[1]!, Math.floor(Date.now() / 1000),
      item ? tokenId : undefined, scope === "trait" ? tokenId : undefined);
    if (event?.type !== "order.upsert") return null;
    const { order } = event;
    const payload = order.payload as { grossPriceWei: string; venueFeeWei: string; orderExpiresAt: number };
    return { scope, remainingQuantity: Number(parsed.remaining_quantity), id: order.id.slice("opensea:".length), grossWei: payload.grossPriceWei, venueFeeWei: payload.venueFeeWei,
      sellerWei: order.priceWei, maker: order.maker!, expiresAt: payload.orderExpiresAt,
      label: item ? `OpenSea offer on #${tokenId}` : trait ? "OpenSea trait offer" : scope === "trait" ? "OpenSea token-set offer" : "OpenSea collection offer" } as const;
  } catch {
    throw new OpenSeaOffersUnavailable("OpenSea’s best offer for this NFT could not be read or verified.");
  }
}
