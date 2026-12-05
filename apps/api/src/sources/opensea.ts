import { type FulfillmentTransaction, type HubEvent, parseJsonLossless, WETH_ADDRESS } from "@hub/shared";
import { zeroAddress } from "viem";
import { z } from "zod";
import { validTokenId } from "../catalogue.ts";
import { requestSignal, type Env } from "../env.ts";
import { OpenSeaGone } from "../opensea-retention.ts";

/**
 * OpenSea adapter.
 *
 * STATUS: written against OpenSea's published OpenAPI spec (@opensea/api-types
 * 0.20). The listings read and the fulfilment read have run live from the
 * deployed Worker. The collection, contract and statistics reads below were
 * added after that and are parsed loosely for the same reason: the spec, not
 * a captured response, is what they were written from.
 *
 * TERMS: OpenSea's API terms bar commercial use without its written
 * permission. Do not charge a fee on OpenSea-sourced fills on mainnet until
 * that is settled.
 */

/** The book compares raw wei, so it only takes orders priced in ETH or WETH. */
const ETH_LIKE = new Set(["ETH", "WETH"]);

const CHAIN_SLUGS: Record<number, string> = {
  1: "ethereum",
  8453: "base",
  42161: "arbitrum",
  11155111: "sepolia",
};

export function openseaChain(chainId: number): string {
  const slug = CHAIN_SLUGS[chainId];
  if (!slug) throw new Error(`no OpenSea chain name known for chain ${chainId}`);
  return slug;
}

const IntLike = z.union([z.string(), z.number()]).transform((v) => String(v));

const Listing = z.looseObject({
  order_hash: z.string().optional(),
  chain: z.string(),
  protocol_address: z.string().optional(),
  price: z.object({
    current: z.looseObject({ currency: z.string(), value: IntLike }),
  }),
  protocol_data: z
    .looseObject({
      parameters: z.looseObject({
        offerer: z.string(),
        endTime: IntLike,
        offer: z.array(z.looseObject({ token: z.string(), identifierOrCriteria: IntLike })),
      }),
    })
    .optional(),
});

const DisplayPaymentLines = z.array(z.object({
  itemType: IntLike.optional(),
  token: z.string().optional(),
  identifierOrCriteria: IntLike.optional(),
  startAmount: IntLike.optional(),
  endAmount: IntLike.optional(),
})).min(1);

// Older OpenSea summaries omit some Seaport terms. When supplied, the start
// time and each payment asset must agree with an active ETH or WETH ask.
function currentEthereumAskTerms(
  parameters: NonNullable<z.infer<typeof Listing>["protocol_data"]>["parameters"], currency: string, price: string, now: number,
): "listed" | "variable" | null {
  if (parameters.startTime !== undefined) {
    const start = IntLike.safeParse(parameters.startTime);
    if (!start.success || !validTokenId(start.data) || BigInt(start.data) > BigInt(now)) return null;
  }
  if (parameters.consideration === undefined) return "listed";
  const lines = DisplayPaymentLines.safeParse(parameters.consideration);
  const native = currency === "ETH";
  const token = native ? zeroAddress : WETH_ADDRESS[1];
  if (!lines.success) return null;
  const original = IntLike.safeParse(parameters.totalOriginalConsiderationItems ?? lines.data.length);
  if (!original.success || !validTokenId(original.data)) return null;
  const count = Number(original.data);
  if (count < 1 || count > lines.data.length) return null;
  let minimum = 0n, maximum: bigint | null = 0n;
  let signedMinimum = 0n, signedMaximum: bigint | null = null;
  let kind: "listed" | "variable" = "listed";
  for (const [index, line] of lines.data.entries()) {
    if ((line.itemType === undefined && line.token === undefined) ||
        (line.itemType !== undefined && line.itemType !== (native ? "0" : "1")) ||
        (line.token !== undefined && line.token.toLowerCase() !== token) ||
        (line.identifierOrCriteria !== undefined && line.identifierOrCriteria !== "0") ||
        (line.startAmount !== undefined && !validTokenId(line.startAmount)) ||
        (line.endAmount !== undefined && !validTokenId(line.endAmount))) return null;
    if (line.startAmount === undefined || line.endAmount === undefined) maximum = null;
    else {
      const start = BigInt(line.startAmount), end = BigInt(line.endAmount);
      if (start !== end) kind = "variable";
      minimum += start < end ? start : end;
      if (maximum !== null) maximum += start > end ? start : end;
    }
    if (index + 1 === count) {
      signedMinimum = minimum;
      signedMaximum = maximum;
    }
  }
  // The venue headline can cover the signed lines alone or include appended
  // tips. A sparse payment summary leaves its upper bound unknown.
  const headline = BigInt(price);
  const within = (min: bigint, max: bigint | null) => headline >= min && (max === null || headline <= max);
  return within(signedMinimum, signedMaximum) || within(minimum, maximum) ? kind : null;
}

export function variableOpenSeaPrice(payload: unknown): boolean {
  return Boolean(payload && typeof payload === "object" && "variablePrice" in payload && payload.variablePrice === true);
}

// Only fixed, single-NFT listings with a complete payment split can supply a seller net.
const PaymentLines = z.array(z.object({
  itemType: z.coerce.number(), token: z.string(), recipient: z.string(),
  startAmount: IntLike.pipe(z.string().regex(/^\d{1,78}$/)), endAmount: IntLike,
}));
export function fixedSellerNet(listing: z.infer<typeof Listing>): string | null {
  const p = listing.protocol_data?.parameters;
  const nft = p?.offer[0];
  if (!p || p.offer.length !== 1 || Number(nft?.itemType) !== 2 || String(nft?.startAmount) !== "1" || String(nft?.endAmount) !== "1") return null;
  const lines = PaymentLines.safeParse(p.consideration);
  if (!lines.success || !lines.data.length || (p.totalOriginalConsiderationItems != null && Number(p.totalOriginalConsiderationItems) !== lines.data.length)) return null;
  const currency = listing.price.current.currency.toUpperCase();
  const native = currency === "ETH";
  if (!native && currency !== "WETH") return null;
  const token = native ? zeroAddress : WETH_ADDRESS[1];
  let gross = 0n, net = 0n;
  for (const line of lines.data) {
    if (line.itemType !== (native ? 0 : 1) || line.token.toLowerCase() !== token || line.startAmount !== line.endAmount) return null;
    gross += BigInt(line.startAmount);
    if (line.recipient.toLowerCase() === p.offerer.toLowerCase()) net += BigInt(line.startAmount);
  }
  return gross.toString() === listing.price.current.value && net > 0n ? net.toString() : null;
}

const ListingsResponse = z.looseObject({ listings: z.array(Listing), next: z.string().nullish() });

export class SourceNotConfigured extends Error {
  override name = "SourceNotConfigured";
}

function headers(env: Env): HeadersInit {
  if (!env.OPENSEA_API_KEY) throw new SourceNotConfigured("OPENSEA_API_KEY is not set");
  return { accept: "application/json", "content-type": "application/json", "x-api-key": env.OPENSEA_API_KEY };
}

async function readJson(response: Response, what: string, goneIsGone = false): Promise<unknown> {
  const text = await response.text();
  // A collection or item read that OpenSea answers "does not exist" is acted on at once (opensea-retention.ts).
  // Other reads (a listing's fulfilment data, say) can answer 404 for reasons of their own.
  if (goneIsGone && (response.status === 404 || response.status === 410)) throw new OpenSeaGone(response.status, `${what} failed`);
  if (!response.ok) throw new Error(`OpenSea ${what} failed: ${response.status} ${text.slice(0, 200)}`);
  // Amounts and salts arrive as bare integers too large for a JS number.
  return parseJsonLossless(text);
}

/** How many different tokens a read tries to find before it stops asking for more pages. */
const ENOUGH_TOKENS = 200;
const MAX_PAGES = 5;

/**
 * The cheapest listings for a collection, as events the book can apply.
 *
 * With `contract`, listings for any other contract are dropped, so a slug
 * that spans several contracts cannot fill the wrong book.
 *
 * OpenSea returns every standing listing, and a seller who relists lower
 * leaves the old ones standing. A page of fifty can be two tokens listed
 * twenty-five times each, so this reads on, up to five pages, until it has
 * seen enough different tokens.
 */
export async function fetchBestListings(env: Env, slug: string, limit = 50, contract?: string): Promise<HubEvent[]> {
  return (await fetchListingWindow(env, slug, limit, contract)).events;
}

/** The local book polls a bounded prefix. A non-null cursor continues that same feed. */
export async function fetchListingWindow(env: Env, slug: string, limit: number, contract?: string, expectedChainId?: number) {
  const events: Extract<HubEvent, { type: "order.upsert" }>[] = [];
  const tokens = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { events: pageEvents, nextCursor } = await fetchBestListingsPage(env, slug, limit, contract, cursor, expectedChainId);
    for (const event of pageEvents) {
      if (event.order.tokenId !== null) tokens.add(event.order.tokenId);
      events.push(event);
    }
    if (nextCursor && (seen.has(nextCursor) || nextCursor.length > 2048)) throw new Error("OpenSea returned an invalid listing cursor");
    if (nextCursor) seen.add(nextCursor);
    cursor = nextCursor;
    if (!cursor || tokens.size >= ENOUGH_TOKENS) break;
  }
  return { events, nextCursor: cursor };
}

/** Read one upstream listing page and preserve the opaque continuation cursor. */
export async function fetchBestListingsPage(
  env: Env, slug: string, limit = 50, contract?: string, cursor?: string | null, expectedChainId?: number,
): Promise<{ events: Extract<HubEvent, { type: "order.upsert" }>[]; nextCursor: string | null }> {
  const url = new URL(`/api/v2/listings/collection/${encodeURIComponent(slug)}/best`, env.OPENSEA_API_BASE);
  url.searchParams.set("limit", String(Math.min(Math.max(limit, 1), 100)));
  if (cursor) url.searchParams.set("next", cursor);
  const body = ListingsResponse.parse(await readJson(await fetch(url, {
    headers: headers(env), signal: requestSignal(env, 12_000), redirect: "manual",
  }), "best listings"));
  const events: Extract<HubEvent, { type: "order.upsert" }>[] = [];
  const expectedChain = expectedChainId === undefined ? undefined : openseaChain(expectedChainId);
  if (expectedChain && body.next != null && (!body.next || body.next === cursor || body.next.length > 2048)) throw new Error("OpenSea returned an invalid listing cursor");
  const now = Math.floor(Date.now() / 1000);
  for (const listing of body.listings) {
    const parameters = listing.protocol_data?.parameters;
    const item = parameters?.offer[0];
    if (!listing.order_hash || !parameters || !item) continue;
    if (contract && item.token.toLowerCase() !== contract.toLowerCase()) continue;
    const currency = listing.price.current.currency.toUpperCase();
    if (!ETH_LIKE.has(currency)) continue;
    if (!/^\d+$/.test(listing.price.current.value) || !/^\d+$/.test(item.identifierOrCriteria)) continue;
    const expiresAt = Number(parameters.endTime);
    // Operator marketplaces display the price for one particular ERC-721.
    // Bundles, criteria and listings on a different chain cannot price that NFT.
    if (expectedChain && (listing.chain !== expectedChain || parameters.offer.length !== 1 ||
        Number(item.itemType) !== 2 || String(item.startAmount) !== "1" || String(item.endAmount) !== "1" ||
        !/^0x[\da-f]{64}$/i.test(listing.order_hash) || !/^0x[\da-f]{40}$/i.test(parameters.offerer) ||
        !validTokenId(item.identifierOrCriteria) || !validTokenId(listing.price.current.value) || listing.price.current.value === "0" ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now ||
        (listing.price.current.decimals != null && Number(listing.price.current.decimals) !== 18) ||
        (listing.status != null && listing.status !== "ACTIVE"))) continue;
    const terms = expectedChainId === 1 ? currentEthereumAskTerms(parameters, currency, listing.price.current.value, now) : "listed";
    if (!terms) continue;
    const sellerWei = fixedSellerNet(listing);
    const variablePrice = terms === "variable";
    events.push({
      type: "order.upsert",
      order: {
        id: `opensea:${listing.order_hash.toLowerCase()}`,
        source: "opensea",
        side: "ask",
        tokenId: item.identifierOrCriteria,
        priceWei: listing.price.current.value,
        currency,
        maker: parameters.offerer.toLowerCase() as `0x${string}`,
        expiresAt: Number.isSafeInteger(expiresAt) && expiresAt > 0 ? expiresAt : null,
        // Backfilled, so there is no event time. Zero keeps it out of latency stats.
        sourceTs: 0,
        ...(variablePrice ? { payload: { variablePrice: true } } :
          sellerWei ? { payload: { sellerWei, ...(env.mirrorPrefill === true ? { mirrorSellerWei: sellerWei } : {}) } } : {}),
      },
    });
  }
  return { events, nextCursor: body.next ?? null };
}

const FulfillmentResponse = z.looseObject({
  fulfillment_data: z.looseObject({
    transaction: z.looseObject({
      function: z.string(),
      chain: z.union([z.string(), z.number()]),
      to: z.string(),
      value: z.union([z.string(), z.number()]),
      input_data: z.record(z.string(), z.unknown()),
      calldata_suffix: z.string().nullish(),
    }),
  }),
});

/**
 * Everything needed to fill one OpenSea listing on-chain, including the
 * signature OpenSea's zone requires. This endpoint is the only sanctioned
 * route to that data, and OpenSea rate-limits it by how often callers
 * actually fill.
 */
export async function fetchListingFulfillment(
  env: Env,
  input: { chainId: number; orderHash: string; fulfiller: string; protocolAddress: string },
): Promise<FulfillmentTransaction> {
  const url = new URL("/api/v2/listings/fulfillment_data", env.OPENSEA_API_BASE);
  const response = await fetch(url, {
    method: "POST",
    headers: headers(env),
    signal: AbortSignal.timeout(12_000),
    redirect: "manual",
    body: JSON.stringify({
      listing: { hash: input.orderHash, chain: openseaChain(input.chainId), protocol_address: input.protocolAddress },
      fulfiller: { address: input.fulfiller },
    }),
  });
  const body = FulfillmentResponse.parse(await readJson(response, "fulfillment data"));
  return body.fulfillment_data.transaction;
}

/**
 * What a holder sends to accept one OpenSea offer (a collection offer or an
 * offer on one NFT) with the NFT they hold. OpenSea's published
 * FullfillmentDataRequest: the seller is the fulfiller and names the NFT.
 * The answer is a Seaport call (often with OpenSea's signed-zone extraData);
 * sell.ts checks and simulates it before anyone sees a button.
 */
export async function fetchOfferFulfillment(
  env: Env,
  input: { chainId: number; orderHash: string; fulfiller: string; protocolAddress: string; collection: string; tokenId: string },
): Promise<FulfillmentTransaction> {
  const url = new URL("/api/v2/offers/fulfillment_data", env.OPENSEA_API_BASE);
  const response = await fetch(url, {
    method: "POST",
    headers: headers(env),
    signal: AbortSignal.timeout(12_000),
    redirect: "manual",
    body: JSON.stringify({
      offer: { hash: input.orderHash, chain: openseaChain(input.chainId), protocol_address: input.protocolAddress },
      fulfiller: { address: input.fulfiller },
      consideration: { asset_contract_address: input.collection, token_id: input.tokenId },
      units_to_fill: 1,
    }),
  });
  const body = FulfillmentResponse.parse(await readJson(response, "offer fulfillment data"));
  return body.fulfillment_data.transaction;
}

// ---------------------------------------------------------------- collections

const Numberish = z.union([z.number(), z.string()]).transform((v) => Number(v));
const OptionalNumber = Numberish.nullish().transform((v) => (v === null || v === undefined || !Number.isFinite(v) ? null : v));
const OptionalText = z
  .string()
  .nullish()
  .transform((v) => (v && v.trim() ? v.trim() : null));

const CollectionShape = z.looseObject({
  collection: z.string().min(1),
  name: OptionalText,
  description: OptionalText,
  image_url: OptionalText,
  total_supply: OptionalNumber,
  safelist_status: OptionalText,
  is_disabled: z.boolean().nullish(),
  is_nsfw: z.boolean().nullish(),
  contracts: z
    .array(z.looseObject({ address: z.string(), chain: z.string() }))
    .nullish()
    .transform((v) => v ?? []),
});

export interface OpenSeaCollection {
  slug: string;
  name: string | null;
  description: string | null;
  imageUrl: string | null;
  totalSupply: number | null;
  safelist: string | null;
  disabled: boolean;
  nsfw: boolean;
  contracts: { address: string; chain: string }[];
}

function toCollection(raw: z.infer<typeof CollectionShape>): OpenSeaCollection {
  return {
    slug: raw.collection,
    name: raw.name,
    description: raw.description,
    imageUrl: raw.image_url,
    totalSupply: raw.total_supply,
    safelist: raw.safelist_status,
    disabled: raw.is_disabled === true,
    nsfw: raw.is_nsfw === true,
    contracts: raw.contracts.map((c) => ({ address: c.address.toLowerCase(), chain: c.chain })),
  };
}

async function get(env: Env, path: string, what: string, query?: Record<string, string>): Promise<unknown> {
  const url = new URL(path, env.OPENSEA_API_BASE);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
  return readJson(await fetch(url, { headers: headers(env), signal: requestSignal(env, 12_000), redirect: "manual" }), what, true);
}

/** Which collection a contract belongs to, or null when OpenSea does not know it. */
export async function fetchContractCollection(
  env: Env,
  chainId: number,
  address: string,
): Promise<{ slug: string; standard: string | null; name: string | null } | null> {
  const url = new URL(`/api/v2/chain/${openseaChain(chainId)}/contract/${address.toLowerCase()}`, env.OPENSEA_API_BASE);
  const response = await fetch(url, { headers: headers(env), signal: requestSignal(env, 12_000), redirect: "manual" });
  if (response.status === 404 || response.status === 400) return null;
  const body = z
    .looseObject({ collection: OptionalText, contract_standard: OptionalText, name: OptionalText })
    .parse(await readJson(response, "contract"));
  return body.collection ? { slug: body.collection, standard: body.contract_standard, name: body.name } : null;
}

export async function fetchCollection(env: Env, slug: string): Promise<OpenSeaCollection> {
  return toCollection(CollectionShape.parse(await get(env, `/api/v2/collections/${encodeURIComponent(slug)}`, "collection")));
}

/** Collections on one chain, highest 7-day volume first. */
export async function fetchTopCollections(env: Env, chainId: number, limit = 50): Promise<OpenSeaCollection[]> {
  const body = z
    .looseObject({ collections: z.array(z.unknown()) })
    .parse(
      await get(env, "/api/v2/collections", "collections by volume", {
        chain: openseaChain(chainId),
        order_by: "seven_day_volume",
        limit: String(Math.min(Math.max(limit, 1), 100)),
      }),
    );
  // One odd entry should not lose the whole ranking.
  const parsed: OpenSeaCollection[] = [];
  for (const entry of body.collections) {
    const result = CollectionShape.safeParse(entry);
    if (result.success) parsed.push(toCollection(result.data));
  }
  return parsed;
}

export interface OpenSeaStats {
  /** ETH, as OpenSea reports it. */
  volume7d: number | null;
  volumeAll: number | null;
  owners: number | null;
}

export async function fetchCollectionStats(env: Env, slug: string): Promise<OpenSeaStats> {
  const body = z
    .looseObject({
      total: z.looseObject({ volume: OptionalNumber, num_owners: OptionalNumber }).nullish(),
      intervals: z
        .array(z.looseObject({ interval: z.string(), volume: OptionalNumber }))
        .nullish()
        .transform((v) => v ?? []),
    })
    .parse(await get(env, `/api/v2/collections/${encodeURIComponent(slug)}/stats`, "collection statistics"));
  return {
    volume7d: body.intervals.find((i) => i.interval === "seven_day")?.volume ?? null,
    volumeAll: body.total?.volume ?? null,
    owners: body.total?.num_owners ?? null,
  };
}

/**
 * OpenSea's record of one token: its name, where OpenSea serves its image,
 * and its traits as OpenSea holds them (unchecked; the caller normalises).
 */
export async function fetchNft(
  env: Env,
  chainId: number,
  address: string,
  tokenId: string,
): Promise<{ name: string | null; imageUrl: string | null; traits: unknown }> {
  const path = `/api/v2/chain/${openseaChain(chainId)}/contract/${address.toLowerCase()}/nfts/${tokenId}`;
  const body = z
    .looseObject({ nft: z.looseObject({ name: OptionalText, image_url: OptionalText, display_image_url: OptionalText, traits: z.unknown().optional() }) })
    .parse(await get(env, path, "token"));
  return { name: body.nft.name, imageUrl: body.nft.image_url ?? body.nft.display_image_url, traits: body.nft.traits ?? null };
}


/** One item as OpenSea's list of a collection's NFTs gives it: enough to confirm a stored copy. */
export interface OpenSeaItem {
  tokenId: string;
  contract: string;
  name: string | null;
  imageUrl: string | null;
  traits: unknown;
  disabled: boolean;
}

/**
 * One page of OpenSea's list of a collection's NFTs (GET /api/v2/collection/{slug}/nfts, up to 200 a
 * page, with name, image, traits and is_disabled for each). The cheapest read that confirms many
 * stored copies at once (opensea-retention.ts).
 */
export async function fetchCollectionNftsPage(env: Env, slug: string, next: string | null, limit = 200): Promise<{ items: OpenSeaItem[]; next: string | null }> {
  const body = z.looseObject({
    nfts: z.array(z.looseObject({
      identifier: z.string().regex(/^\d{1,78}$/), contract: z.string(), name: OptionalText, image_url: OptionalText,
      display_image_url: OptionalText, traits: z.unknown().optional(), is_disabled: z.boolean().nullish(),
    })),
    next: z.string().nullish(),
  }).parse(await get(env, `/api/v2/collection/${encodeURIComponent(slug)}/nfts`, "collection items", {
    limit: String(Math.min(Math.max(limit, 1), 200)), ...(next ? { next } : {}),
  }));
  if (body.next && (body.next === next || body.next.length > 2048)) throw new Error("OpenSea returned an invalid item cursor");
  return {
    items: body.nfts.map(nft => ({
      tokenId: nft.identifier, contract: nft.contract.toLowerCase(), name: nft.name, imageUrl: nft.image_url ?? nft.display_image_url,
      traits: nft.traits ?? null, disabled: nft.is_disabled === true,
    })),
    next: body.next ?? null,
  };
}
