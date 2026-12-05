import { V4_CURVE_RULES, V4_SIZES_MAX_AGE_MS } from "../../public/render.js";
export { V4_CURVE_RULES, V4_SIZES_MAX_AGE_MS, v4CurveNow } from "../../public/render.js";
import { parseJsonLossless } from "@hub/shared";
import { BaseError, ContractFunctionRevertedError, createPublicClient, http, type Address } from "viem";
import { z } from "zod";
import { floorInventoryCount } from "../../public/nftx-venue.js";
import { abortSignalOf, type Env, pause, requestSignal, rpcFor, withAbort } from "../env.ts";
import {
  NFTX_V2_FACTORY, NFTX_V4_FLETH, NFTX_V4_LOCKER, purchasesAbi, SUSHI_ROUTER, WETH,
} from "../purchases.ts";
import { liquidityAbi } from "./liquidity.ts";
import { OnChainV4Unavailable, onChainClient, onChainV4Abi, quoteBuy, readPool, verifyDeployment, v4OnChain, type OnChainPool } from "../nftx-v4-onchain.ts";
import { CURVE_MAX, type PoolCurve } from "./pool-curve.ts";

/** Anonymous, read-only estimates. No calldata, signer or executable quote. */
export interface PoolImpact {
  object: "pool_impact";
  /** Ethereum, or a chain whose NFTX V4 pools are priced from the chain (Sepolia). */
  chainId: number;
  collection: string;
  blockNumber: string;
  poolId: string;
  quantity: number;
  currentUnitPriceWei: string | null;
  basketPriceWei: string;
  nextUnitPriceWei: string | null;
  impactBps: number | null;
  asOf: number;
  /** Display cutoff for an operator's basket comparison, in Unix milliseconds. */
  validUntil?: number;
  addedFeeWei?: "0";
  availableCount: number;
  priceKind: "estimate";
  feeCoverage: "targeted-redemption-and-swap" | "collection-token-swap";
  basis: "v2-targeted-redemption" | "v4-floor-token-swap";
  nftRedemptionSimulated: false;
  note: string;
}

export class PoolImpactInputError extends Error { override name = "PoolImpactInputError"; }
export class PoolImpactUnavailableError extends Error { override name = "PoolImpactUnavailableError"; }
export class PoolComparisonChanged extends Error { override name = "PoolComparisonChanged"; }

/** NFTX answered with an HTTP error. On a quote, 404 means no route can fill that size. */
class NftxAnswered extends PoolImpactUnavailableError {
  status: number;
  constructor(status: number) {
    super(`NFTX's estimate service answered ${status}. Try again shortly.`);
    this.status = status;
  }
}

const ZERO = "0x0000000000000000000000000000000000000000";
const ETH_FLETH_POOL = "0xb748d39df6cb2fa7d10acd13c7db1b739c670782f1935f62da982fb877aee658";
// A public, nonzero address is needed by the quote API. No wallet is contacted.
const ESTIMATE_TAKER = "0x000000000000000000000000000000000000dead";
const BASE = 10n ** 18n;
const MAX_UINT256 = 2n ** 256n - 1n;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 12_000;
const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase() as Address);
const Uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/).refine((s) => BigInt(s) <= MAX_UINT256);
const Count = z.string().regex(/^(0|[1-9][0-9]{0,4})$/).refine((s) => Number(s) <= 20_000);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function quantities(quantity: number, count: number): number[] {
  if (quantity > count) throw new PoolImpactUnavailableError("This pool no longer has enough NFTs for the selection.");
  return [...new Set([1, quantity, quantity + 1])].filter((n) => n > 0 && n <= count);
}

/** C(n) includes venue fees and swap impact, but excludes gas and Hub fees. */
function result(collection: string, poolId: string, quantity: number, availableCount: number, costs: Map<number, bigint>, asOf: number, blockNumber: bigint, nextIlliquid = false): PoolImpact {
  const current = availableCount > 0 ? costs.get(1) : null;
  const basket = quantity === 0 ? 0n : costs.get(quantity);
  const nextTotal = quantity < availableCount ? costs.get(quantity + 1) ?? (nextIlliquid ? null : undefined) : null;
  if (current === undefined || basket === undefined || nextTotal === undefined) {
    throw new PoolImpactUnavailableError("The pool estimate is incomplete.");
  }
  const next = nextTotal === null ? null : nextTotal - basket;
  // Quotes from different routes/snapshots must never invent a discount or a
  // zero price. Exact-output costs for these paths have increasing marginals.
  if ((current !== null && current <= 0n) || (quantity > 0 && basket <= 0n) ||
      (next !== null && (next <= 0n || (current !== null && next < current))) ||
      (current !== null && basket < BigInt(quantity) * current)) {
    throw new PoolImpactUnavailableError("The pool estimates were inconsistent. Refresh and try again.");
  }
  const impact = next !== null && current !== null ? (next - current) * 10_000n / current : null;
  if (impact !== null && impact > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PoolImpactUnavailableError("The pool price impact exceeds the supported range.");
  }
  return {
    object: "pool_impact", chainId: 1, collection, blockNumber: blockNumber.toString(), poolId, quantity, availableCount, priceKind: "estimate", asOf,
    currentUnitPriceWei: current?.toString() ?? null,
    basketPriceWei: basket.toString(), nextUnitPriceWei: next?.toString() ?? null,
    impactBps: impact === null ? null : Number(impact),
    feeCoverage: poolId === "v4" ? "collection-token-swap" : "targeted-redemption-and-swap",
    basis: poolId === "v4" ? "v4-floor-token-swap" : "v2-targeted-redemption",
    nftRedemptionSimulated: false,
    note: poolId === "v4"
      ? "Floor-inventory token swap estimate; swap fees and price impact included. Selected NFT redemption has not been simulated; gas and Hub fees are extra."
      : `Targeted-redemption and swap fees included. Gas and Hub fees are extra.${nextIlliquid ? " The swap pool has insufficient liquidity to price another NFT after this basket." : ""}`,
  };
}

async function clientFor(env: Env) {
  const endpoint = rpcFor(env, 1, "reads");
  if (!endpoint) throw new PoolImpactUnavailableError("An Ethereum RPC is required to estimate this pool.");
  const client = createPublicClient({
    transport: http(endpoint.url, { retryCount: 0, timeout: TIMEOUT_MS, maxResponseBodySize: MAX_BYTES, fetchOptions: { signal: abortSignalOf(env) } }),
  });
  if (await client.getChainId() !== 1) throw new PoolImpactUnavailableError("The configured RPC is not Ethereum mainnet.");
  return client;
}

/** Only a decoded revert from the canonical router establishes illiquidity.
 * Transport failures, missing ABI data and other reverts remain failures. */
function insufficientV2Liquidity(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  return reverted instanceof ContractFunctionRevertedError && [
    "ds-math-sub-underflow", "UniswapV2Library: INSUFFICIENT_LIQUIDITY", "SushiSwapLibrary: INSUFFICIENT_LIQUIDITY",
  ].includes(reverted.reason ?? "");
}

async function readV2(env: Env, collection: string, vaultId: bigint, quantity: number): Promise<PoolImpact> {
  const client = await clientFor(env);
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const asOf = Date.now();
  const vault = await client.readContract({ address: NFTX_V2_FACTORY, abi: purchasesAbi, functionName: "vault", args: [vaultId], blockNumber });
  if (vault === ZERO) throw new PoolImpactUnavailableError("The V2 vault is unavailable for the supported redemption route.");
  const [asset, enabled, is1155, holdings, fees] = await Promise.all([
    client.readContract({ address: vault, abi: purchasesAbi, functionName: "assetAddress", blockNumber }),
    client.readContract({ address: vault, abi: purchasesAbi, functionName: "enableTargetRedeem", blockNumber }),
    client.readContract({ address: vault, abi: liquidityAbi, functionName: "is1155", blockNumber }),
    client.readContract({ address: vault, abi: purchasesAbi, functionName: "allHoldings", blockNumber }),
    client.readContract({ address: NFTX_V2_FACTORY, abi: purchasesAbi, functionName: "vaultFees", args: [vaultId], blockNumber }),
  ]);
  if (!same(asset, collection) || is1155 || !enabled ||
      holdings.length > 20_000 || new Set(holdings).size !== holdings.length) {
    throw new PoolImpactUnavailableError("The V2 vault is unavailable for the supported redemption route.");
  }
  const targetFee = fees[2];
  if (targetFee > BASE) throw new PoolImpactUnavailableError("The V2 redemption fee exceeds the supported range.");
  const costs = await Promise.all(quantities(quantity, holdings.length).map(async (n) => {
    const required = BigInt(n) * (BASE + targetFee);
    const amounts = await client.readContract({
      address: SUSHI_ROUTER, abi: purchasesAbi, functionName: "getAmountsIn", args: [required, [WETH, vault]], blockNumber,
    }).catch((error: unknown) => {
      if (!insufficientV2Liquidity(error)) throw error;
      // C(1) and C(n) are required. C(n+1) may be unavailable even when
      // vault inventory remains: the swap pool can run out of vault tokens.
      if (quantity > 0 && n === quantity + 1) return null;
      throw new PoolImpactUnavailableError(`The NFTX V2 swap pool has insufficient liquidity for a basket of ${n} ${n === 1 ? "NFT" : "NFTs"}. Select fewer NFTs or choose another pool.`);
    });
    if (amounts === null) return [n, null] as const;
    if (amounts.length !== 2 || amounts[1] !== required || amounts[0]! <= 0n) {
      throw new PoolImpactUnavailableError("The V2 swap estimate did not match the required redemption tokens.");
    }
    return [n, amounts[0]!] as const;
  }));
  const priced = new Map(costs.flatMap(([n, cost]) => cost === null ? [] : [[n, cost] as const]));
  return result(collection, `v2-${vaultId}`, quantity, holdings.length, priced, asOf, blockNumber, costs.some(([, cost]) => cost === null));
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_BYTES || !response.body) {
    await response.body?.cancel();
    throw new PoolImpactUnavailableError("NFTX returned an oversized or empty response.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new PoolImpactUnavailableError("NFTX returned an oversized response.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return parseJsonLossless(new TextDecoder().decode(bytes));
}

async function apiRead(env: Env, path: string, body?: unknown): Promise<unknown> {
  if (!env.NFTX_API_BASE) throw new PoolImpactUnavailableError("NFTX's quote API is not configured.");
  const response = await fetch(new URL(path, env.NFTX_API_BASE), {
    method: body === undefined ? "GET" : "POST", redirect: "manual", signal: requestSignal(env, TIMEOUT_MS),
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new NftxAnswered(response.status);
  }
  return boundedJson(response);
}

const V4Collection = z.looseObject({
  chainId: z.literal(1), address: AddressSchema, generation: z.literal("v4"),
  collectionToken: AddressSchema, poolId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase()),
  itemCount: Count.nullish(), vaultSize: Count.nullish(), nftCount: Count.nullish(),
  isInitialized: z.boolean().optional(),
});
const V4Quote = z.looseObject({
  chainId: z.literal(1), type: z.literal("EXACT_OUTPUT"),
  tokenIn: AddressSchema, tokenOut: AddressSchema, amount: Uint, taker: AddressSchema,
  recipient: AddressSchema.nullish(),
  input: z.looseObject({ token: AddressSchema, amount: Uint }),
  output: z.looseObject({ token: AddressSchema, amount: Uint, recipient: AddressSchema.nullish() }),
  quote: z.looseObject({
    blockNumber: Uint,
    route: z.array(z.array(z.looseObject({
      type: z.literal("v4-pool"), address: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase()), fee: Uint,
      tokenIn: z.looseObject({ address: AddressSchema }), tokenOut: z.looseObject({ address: AddressSchema }),
    })).length(2)).length(1),
  }),
  expiresAt: z.string(),
});

async function quoteV4(env: Env, quantity: number, poolId: string, collectionToken: Address) {
  const amount = (BigInt(quantity) * BASE).toString();
  const parsed = V4Quote.safeParse(await apiRead(env, "/v1/1/swaps/quote", {
    type: "EXACT_OUTPUT", amount, tokenIn: ZERO, tokenOut: collectionToken,
    taker: ESTIMATE_TAKER, recipient: ESTIMATE_TAKER, slippageBps: 100,
  }));
  if (!parsed.success) throw new PoolImpactUnavailableError("NFTX returned an invalid pool estimate.");
  const q = parsed.data;
  const expiresAt = Date.parse(q.expiresAt);
  const [ethRoute, poolRoute] = q.quote.route[0]!;
  if (q.tokenIn !== ZERO || q.input.token !== ZERO || q.tokenOut !== collectionToken || q.output.token !== collectionToken ||
      q.amount !== amount || q.output.amount !== amount || q.taker !== ESTIMATE_TAKER ||
      (q.recipient != null && q.recipient !== ESTIMATE_TAKER) || (q.output.recipient != null && q.output.recipient !== ESTIMATE_TAKER) ||
      ethRoute!.tokenIn.address !== ZERO || ethRoute!.tokenOut.address !== NFTX_V4_FLETH ||
      ethRoute!.address !== ETH_FLETH_POOL || ethRoute!.fee !== "0" ||
      poolRoute!.tokenIn.address !== NFTX_V4_FLETH || poolRoute!.tokenOut.address !== collectionToken || poolRoute!.address !== poolId ||
      (BigInt(poolRoute!.fee) > 1_000_000n && poolRoute!.fee !== "8388608") ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now() || BigInt(q.input.amount) <= 0n) {
    throw new PoolImpactUnavailableError("NFTX's estimate does not match this pool or has expired.");
  }
  return { quantity, cost: BigInt(q.input.amount), blockNumber: q.quote.blockNumber, expiresAt };
}

/** NFTX's record of a collection's V4 pool, checked against the collection asked about. */
async function v4Metadata(env: Env, collection: string) {
  const parsed = V4Collection.safeParse(await apiRead(env, `/v1/1/collections/${collection}`));
  if (!parsed.success || parsed.data.address !== collection || parsed.data.collectionToken === ZERO
    || parsed.data.collectionToken === NFTX_V4_FLETH || parsed.data.collectionToken === collection
    || parsed.data.poolId === `0x${"0".repeat(64)}` || parsed.data.poolId === ETH_FLETH_POOL || parsed.data.isInitialized === false) {
    throw new PoolImpactUnavailableError("NFTX returned a different or invalid collection.");
  }
  const count = parsed.data.itemCount ?? parsed.data.vaultSize ?? parsed.data.nftCount;
  if (count == null) throw new PoolImpactUnavailableError("NFTX did not report the pool's inventory count.");
  let floorCount = Number(count);
  if (env.operatorMarket) {
    // The aggregate vault size includes explicitly listed NFTs, which the floor
    // redemption route cannot deliver. Earlier venue responses omit this count.
    const listed = parsed.data.listedCount ?? parsed.data.publicListings;
    if (listed != null) {
      const available = floorInventoryCount({ version: "v4", inventoryCount: floorCount, publicListingCount: Number(listed) });
      if (!Count.safeParse(listed).success || available === null) throw new PoolImpactUnavailableError("NFTX returned inconsistent custody and listing counts.");
      floorCount = available;
    }
  }
  return { ...parsed.data, count: floorCount };
}

async function readV4(env: Env, collection: string, quantity: number): Promise<PoolImpact> {
  const [client, metadata] = await Promise.all([clientFor(env), v4Metadata(env, collection)]);
  const count = metadata.count;
  const needed = quantities(quantity, count);
  // NFTX supplies each quote's block, but has no documented block-pinning
  // request field. Retry once across a block boundary; never combine blocks.
  for (let attempt = 0; attempt < 2; attempt++) {
    const asOf = Date.now();
    const quotes = await Promise.all(needed.map((n) => quoteV4(env, n, metadata.poolId, metadata.collectionToken)));
    if (new Set(quotes.map((q) => q.blockNumber)).size <= 1 && quotes.every((q) => q.expiresAt > Date.now())) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      const blockNumber = quotes.length ? BigInt(quotes[0]!.blockNumber) : head;
      // Our RPC can be a block behind NFTX's node: try once more before failing.
      if (blockNumber > head && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (blockNumber > head || head - blockNumber > 5n) {
        throw new PoolImpactUnavailableError("NFTX's pool estimate uses an outdated or future block. Refresh and try again.");
      }
      // The API chooses the token and route, but the canonical locker must
      // associate that token with this collection at the quote's own block.
      const token = await client.readContract({
        address: NFTX_V4_LOCKER, abi: purchasesAbi, functionName: "collectionToken", args: [collection as Address], blockNumber,
      });
      if (!same(token, metadata.collectionToken)) throw new PoolImpactUnavailableError("NFTX's estimate does not match the collection's on-chain token.");
      if (!quotes.every((q) => q.expiresAt > Date.now())) continue;
      const impact = result(collection, "v4", quantity, count, new Map(quotes.map((q) => [q.quantity, q.cost])), asOf, blockNumber);
      if (env.operatorMarket && quotes.length) impact.validUntil = Math.min(...quotes.map(q => q.expiresAt));
      return impact;
    }
  }
  throw new PoolImpactUnavailableError("NFTX's estimates changed while loading. Refresh and try again.");
}

// ------------------------------------------------------------ V4 buy curve

/** Quotes asked of NFTX at once while a curve is read. */
const CURVE_CONCURRENCY = 4;
/** NFTX answers 429 to bursts. A refused quote is asked again after 1, 2 and 4 seconds. */
const BUSY_RETRIES = 3;
/** The most blocks one curve's quotes may span. The pool must not move across them. */
const CURVE_BLOCK_SPAN = 10n;
/**
 * The rules a V4 curve's sizes are accepted under, stored with the curve.
 * 2 (23 November 2026): every size is vouched for by a one-NFT quote either
 * side of it (`vouchedFor`). A curve stored under earlier rules, by a Worker
 * that kept sizes without that check, counts as its head alone
 * (`v4CurveNow`) and is begun again at the next head read.
 */
/**
 * How long a V4 curve's sizes are carried on before they are read again, and
 * how long they may be used at all, both counted from when the curve was
 * begun (`asOf`).
 *
 * The head's state (NFTX's pool record and the one-NFT cost) cannot vouch for
 * the sizes for long: the record says nothing of liquidity outside the
 * current price range, and any of its state fields may be absent, so
 * liquidity can change further along the curve with the head unchanged. No
 * check of a few sizes settles it either: liquidity added in one range and
 * taken from another can leave the first and last totals as they were and
 * move one between. So the sizes are simply read again.
 *
 * A complete curve's head is read after each five-minute inventory read, so
 * "more than 8 minutes" is the second read after the curve was begun: every
 * ten minutes or so. The new curve replaces the old one's sizes in the same
 * commit when NFTX answers; when not all its sizes can be read, it is
 * published with the batches read so far, the head alone at the least, until
 * they can. The 15-minute limit is for when no head is read (the read fails,
 * or no inventory read prompts one): the sizes then stay until the limit and
 * go. It is also the age a V4 quote may reach (`POOL_QUOTE_MAX_AGE_MS`).
 */
export const V4_SIZES_REFRESH_MS = 8 * 60_000;

/**
 * Whether a curve begun at `asOf` is at most `limit` old at `now`. A time
 * ahead of the clock, or none at all, dates nothing: such a curve counts as
 * too old, never as new.
 */
const begunWithin = (asOf: number, now: number, limit: number) => now - asOf >= 0 && now - asOf <= limit;

/**
 * Whether a head read at `now` carries a stored V4 curve's sizes on: they
 * were accepted under today's rules, and the curve was begun no more than
 * V4_SIZES_REFRESH_MS ago. Otherwise a new curve is begun from that head.
 */
export function v4SizesCarried(curve: PoolCurve, now: number): boolean {
  return curve.rules === V4_CURVE_RULES && begunWithin(curve.asOf, now, V4_SIZES_REFRESH_MS);
}

/**
 * When a V4 curve's sizes stop counting (Unix ms), as `v4CurveNow` applies
 * it. Null for a curve with no size beyond the first. A response that carries
 * the curve must not be cached past this moment. Meant for a curve that has
 * just been through `v4CurveNow`, so one with sizes was begun in the past.
 */
export function v4SizesUntil(curve: PoolCurve): number | null {
  return curve.version === "v4" && curve.totalsWei.length > 1 ? curve.asOf + V4_SIZES_MAX_AGE_MS : null;
}
/** Fields of NFTX's pool record that change when the pool is traded, funded or re-priced. */
const POOL_STATE_FIELDS = ["sqrtPriceX96", "tick", "liquidity", "poolTvlEth", "poolTvlToken", "swapFee", "poolFee", "protocolFee"] as const;
const statePart = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value).slice(0, 100) : "");

type V4Quote = Awaited<ReturnType<typeof quoteV4>>;

/** One quote, asked again after a pause when NFTX says it is too busy. */
async function patientQuote(env: Env, quantity: number, poolId: string, token: Address): Promise<V4Quote> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await quoteV4(env, quantity, poolId, token);
    } catch (error) {
      if (!(error instanceof NftxAnswered) || error.status !== 429 || attempt >= BUSY_RETRIES) throw error;
      // Stops at once when a refresh's deadline fires, rather than sleeping into another request.
      await pause(env, 1000 * 2 ** attempt + Math.floor(Math.random() * 500));
    }
  }
}

/** One quote, or null when NFTX finds no route that can fill it. */
async function quoteOrNoRoute(env: Env, quantity: number, poolId: string, token: Address): Promise<V4Quote | null> {
  try {
    return await patientQuote(env, quantity, poolId, token);
  } catch (error) {
    if (error instanceof NftxAnswered && error.status === 404) return null;
    throw error;
  }
}

/** C(from)..C(max), in order, stopping at the first size no route can fill. */
async function quoteSizes(env: Env, from: number, max: number, poolId: string, token: Address): Promise<V4Quote[]> {
  const quotes: V4Quote[] = [];
  for (let start = from; start <= max; start += CURVE_CONCURRENCY) {
    const sizes = Array.from({ length: Math.min(CURVE_CONCURRENCY, max - start + 1) }, (_, i) => start + i);
    const batch = await Promise.all(sizes.map((n) => quoteOrNoRoute(env, n, poolId, token)));
    for (const quote of batch) {
      if (quote === null) return quotes;
      quotes.push(quote);
    }
  }
  return quotes;
}

/**
 * The V4 vault's buy curve: the cost of buying 1, 2, 3, … NFTs together, each
 * from NFTX's own exact-output quote for that many collection tokens, ending
 * at the first size no route can fill. Every NFT in the vault costs one token,
 * so this prices chosen NFTs. V4 pools hold liquidity in price ranges, so
 * unlike V2 the curve cannot be worked out from one read of the pool.
 *
 * Checking costs one read of NFTX's pool record and one quote for a single
 * NFT. Those two are the fingerprint: while neither has changed, nothing has
 * happened on the token, and the previous curve is returned without quoting
 * the rest. Fees and price impact are included; gas and any Hub fee are not.
 */
export async function buildV4Curve(env: Env, collection: string, previous: PoolCurve | null = null): Promise<PoolCurve | null> {
  const address = collection.toLowerCase();
  const [client, metadata] = await Promise.all([clientFor(env), v4Metadata(env, address)]);
  const record = metadata as Record<string, unknown>;
  const max = Math.min(metadata.count, CURVE_MAX);
  if (max <= 0) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const asOf = Date.now();
    const first = await quoteOrNoRoute(env, 1, metadata.poolId, metadata.collectionToken);
    // No route for even one NFT: there is nothing to buy through the pool.
    if (first === null) return null;
    const fingerprint = [metadata.poolId, metadata.collectionToken, metadata.count, ...POOL_STATE_FIELDS.map((key) => statePart(record[key])), first.cost].join(":");
    if (previous?.poolId === "v4" && previous.fingerprint === fingerprint && previous.baseWei !== undefined) return previous;
    const quotes = [first, ...await quoteSizes(env, 2, max, metadata.poolId, metadata.collectionToken)];
    // NFTX cannot pin a block. Ask for one NFT again at the end: if the price
    // is unchanged, nothing traded while the curve was read.
    const last = await patientQuote(env, 1, metadata.poolId, metadata.collectionToken);
    const blocks = [...quotes, last].map((quote) => BigInt(quote.blockNumber));
    const low = blocks.reduce((a, b) => (b < a ? b : a));
    const high = blocks.reduce((a, b) => (b > a ? b : a));
    if (last.cost !== first.cost || high - low > CURVE_BLOCK_SPAN) continue;
    const head = await client.getBlockNumber({ cacheTime: 0 });
    if (high <= head && head - high > 5n) continue;
    // The API chooses the token and route, but the canonical locker must
    // associate that token with this collection.
    const token = await client.readContract({
      address: NFTX_V4_LOCKER, abi: purchasesAbi, functionName: "collectionToken", args: [address as Address], blockNumber: high <= head ? high : head,
    });
    if (!same(token, metadata.collectionToken)) throw new PoolImpactUnavailableError("NFTX's estimate does not match the collection's on-chain token.");
    if (quotes.some((quote, i) => quote.cost <= (i === 0 ? 0n : quotes[i - 1]!.cost))) {
      throw new PoolImpactUnavailableError("NFTX's quotes do not rise with quantity.");
    }
    return {
      poolId: "v4", version: "v4", kind: "specific",
      totalsWei: quotes.map((quote) => quote.cost.toString()),
      // The block of the one-NFT amount this curve starts with, and the pool
      // record's spot price as its baseline (NFTX gives no block for that).
      fingerprint, asOf, block: Number(first.blockNumber),
      ...(typeof record.floorPrice === "string" && /^\d{1,78}$/.test(record.floorPrice) ? { baseWei: record.floorPrice } : {}),
      note: "Chosen NFTs from the V4 vault, from NFTX's quote for buying that many together. Swap fees and price impact are included. Gas is extra.",
    };
  }
  throw new PoolImpactUnavailableError("NFTX's quotes changed while the V4 curve was read.");
}

/**
 * A V4 pool's price for one NFT now, and the pool state it was read in. The
 * pool's ask, and so the floor, depends on this alone: one read of NFTX's pool
 * record and one quote for a single NFT.
 */
export interface V4Head {
  poolId: string;
  collectionToken: Address;
  count: number;
  /** One NFT, from NFTX's exact-output quote. */
  oneWei: string;
  /** NFTX's expiry for that swap quote, separate from the age limit on displaying its observed price. */
  swapQuoteExpiresAt?: number;
  /** The block NFTX quoted it at. */
  block: number;
  asOf: number;
  /** The pool record's spot price, the baseline for the thin check. */
  baseWei?: string;
  /**
   * The pool record's state fields and the one-NFT cost. While both read the
   * same, nothing has traded, so sizes quoted at different blocks price the
   * same pool and may be combined into one curve.
   */
  state: string;
}

export function v4HeadCurve(head: V4Head, baseWei = head.baseWei): PoolCurve {
  return {
    poolId: "v4", version: "v4", kind: "specific", totalsWei: [head.oneWei], fingerprint: head.state,
    asOf: head.asOf, block: head.block, ...(baseWei === undefined ? {} : { baseWei }),
    complete: Math.min(head.count, CURVE_MAX) <= 1, rules: V4_CURVE_RULES,
    note: "Chosen NFTs from the V4 vault, from NFTX's quote for buying that many together. Swap fees and price impact are included. Gas is extra.",
  };
}

/**
 * Reads the head: NFTX's pool record, one quote for one NFT, the quote's block
 * against the chain head, and the canonical Locker's token for the collection.
 * Null when no route can fill even one NFT.
 */
export async function readV4Head(env: Env, collection: string): Promise<V4Head | null> {
  const address = collection.toLowerCase();
  const [client, metadata] = await Promise.all([clientFor(env), v4Metadata(env, address)]);
  const record = metadata as Record<string, unknown>;
  if (metadata.count <= 0) return null;
  const asOf = Date.now();
  const first = await quoteOrNoRoute(env, 1, metadata.poolId, metadata.collectionToken);
  if (first === null) return null;
  const block = BigInt(first.blockNumber);
  const head = await client.getBlockNumber({ cacheTime: 0 });
  // Our RPC may be a block behind NFTX's node; a quote far behind the chain is stale.
  if (block > head + 1n || head - block > 5n) throw new PoolImpactUnavailableError("NFTX's one-NFT quote uses an outdated or future block.");
  const token = await client.readContract({
    address: NFTX_V4_LOCKER, abi: purchasesAbi, functionName: "collectionToken", args: [address as Address], blockNumber: block <= head ? block : head,
  });
  if (!same(token, metadata.collectionToken)) throw new PoolImpactUnavailableError("NFTX's estimate does not match the collection's on-chain token.");
  if (first.expiresAt <= Date.now()) throw new PoolImpactUnavailableError("NFTX's one-NFT quote expired during validation.");
  return {
    poolId: metadata.poolId, collectionToken: metadata.collectionToken, count: metadata.count,
    oneWei: first.cost.toString(), swapQuoteExpiresAt: first.expiresAt, block: Number(block), asOf,
    ...(typeof record.floorPrice === "string" && /^\d{1,78}$/.test(record.floorPrice) ? { baseWei: record.floorPrice } : {}),
    state: [metadata.poolId, metadata.collectionToken, metadata.count, ...POOL_STATE_FIELDS.map((key) => statePart(record[key])), first.cost].join(":"),
  };
}

/** A quote for `n` NFTs (its cost and block), or null when no route fills it. */
export type SizeQuote = (n: number) => Promise<{ cost: bigint; blockNumber: string } | null>;

/**
 * Throws unless `closing` vouches for `answers`. `closing` is a quote for one
 * NFT asked after them. It must cost what the head did, at a block no more
 * than CURVE_BLOCK_SPAN after the head's, and every answer must have been
 * quoted at a block from the head's to the closing quote's, both included.
 * The pool then priced one NFT alike at both ends, and each answer was read
 * between them.
 *
 * Otherwise NFTX answered from another block (a node behind the head could
 * price a size on the pool as it was before a trade the head has seen), or
 * the pool traded meanwhile, and nothing can be said of the answers.
 *
 * Measured against NFTX on 23 November 2026, over eighteen curves on the
 * four V4 pools (some 500 quotes): every size came from the head's block or
 * the one after, never from an earlier one, and no closing quote came from a
 * block before its sizes.
 */
function vouchedFor(head: V4Head, answers: { blockNumber: string }[], closing: { cost: bigint; blockNumber: string } | null): void {
  const from = BigInt(head.block);
  const to = closing === null ? null : BigInt(closing.blockNumber);
  const between = to !== null && to >= from && to - from <= CURVE_BLOCK_SPAN
    && answers.every((answer) => BigInt(answer.blockNumber) >= from && BigInt(answer.blockNumber) <= to);
  if (closing === null || closing.cost !== BigInt(head.oneWei) || !between) {
    throw new PoolImpactUnavailableError("NFTX's quotes changed while the V4 curve was read.");
  }
}

/**
 * Carries a V4 curve on from what is already held: `have` is C(1)..C(k) for
 * the head's state, and this asks for C(k+1).. up to `max`, a batch at a time.
 * After each batch it hands the longer list to `keep`, which stores it and
 * returns false once the refresh is over; then it stops, and the next pass
 * resumes from what was kept. The curve is complete at `max`, or at the first
 * size no route fills. A cost that does not rise with quantity throws.
 *
 * A batch is kept only when it prices the head's pool: after it, one more
 * quote is asked for a single NFT, and that closing quote must vouch for the
 * batch (`vouchedFor`). Otherwise nothing of the batch is kept, and this
 * throws. `buildV4Curve` makes a looser form of these checks over a whole
 * curve; here they are made per batch, because each batch is stored as it
 * arrives. A batch that adds nothing (no route for its first size) asks for
 * no closing quote.
 */
export async function extendV4Curve(
  env: Env,
  head: V4Head,
  have: string[],
  max: number,
  keep: (totals: string[], complete: boolean) => boolean,
  quote: SizeQuote = (n) => quoteOrNoRoute(env, n, head.poolId, head.collectionToken),
): Promise<void> {
  const totals = [...have];
  if (totals.length === 0 || totals[0] !== head.oneWei) throw new PoolImpactUnavailableError("A V4 curve must start from its head's one-NFT price.");
  const limit = Math.min(max, CURVE_MAX);
  if (totals.length >= limit) {
    keep(totals.slice(0, limit), true);
    return;
  }
  for (let start = totals.length + 1; start <= limit; start += CURVE_CONCURRENCY) {
    const sizes = Array.from({ length: Math.min(CURVE_CONCURRENCY, limit - start + 1) }, (_, i) => start + i);
    const batch = await Promise.all(sizes.map((n) => quote(n)));
    let complete = false;
    const added: { cost: bigint; blockNumber: string }[] = [];
    for (const answer of batch) {
      if (answer === null) { complete = true; break; }
      if (answer.cost <= (added.at(-1)?.cost ?? BigInt(totals.at(-1)!))) throw new PoolImpactUnavailableError("NFTX's quotes do not rise with quantity.");
      added.push(answer);
    }
    if (added.length > 0) {
      vouchedFor(head, added, await quote(1));
      totals.push(...added.map((answer) => answer.cost.toString()));
    }
    if (totals.length >= limit) complete = true;
    if (!keep([...totals], complete) || complete) return;
  }
}

/**
 * C(1), C(n), C(n+1) use real exact-output routes. The next marginal cost is
 * C(n+1)-C(n), not the spot price multiplied by quantity. V4 is a token-swap
 * estimate for the canonical redemption route; checkout still needs the
 * existing fresh NFT-redemption simulation for the actual buyer.
 */
const V2_POOL = /^v2-(0|[1-9][0-9]{0,5})$/;

export async function readPoolImpact(env: Env, chainId: number, collection: string, poolId: string, quantity: number): Promise<PoolImpact> {
  const v2 = V2_POOL.exec(poolId);
  if (v4OnChain(chainId) && poolId === "v4") return readOnChainPoolImpact(env, chainId, collection, quantity);
  if (chainId !== 1 || !AddressSchema.safeParse(collection).success || same(collection, ZERO) || (!v2 && poolId !== "v4")
      || !Number.isInteger(quantity) || quantity < 0 || quantity > 100) {
    throw new PoolImpactInputError("Pool estimates support Ethereum NFTX V2/V4 pools and quantities from 0 to 100.");
  }
  try {
    const impact = await (v2 ? readV2(env, collection.toLowerCase(), BigInt(v2[1]!), quantity) : readV4(env, collection.toLowerCase(), quantity));
    if (env.operatorMarket) {
      impact.addedFeeWei = "0";
      impact.validUntil = Math.min(impact.asOf + 60_000, impact.validUntil ?? Infinity);
      const coverage = v2 ? "Includes the targeted redemption and swap."
        : "Includes the collection-token swap. Selected NFTs may have a redemption premium.";
      const nextUnavailable = impact.nextUnitPriceWei === null && impact.availableCount > quantity
        ? " The pool has no verified estimate for an additional NFT." : "";
      impact.note = coverage + nextUnavailable + " Gas is extra. Marketplace fee is zero.";
    }
    return impact;
  } catch (error) {
    if (error instanceof PoolImpactInputError || error instanceof PoolImpactUnavailableError) throw error;
    // RPC errors can include private endpoint URLs. Never expose upstream text.
    throw new PoolImpactUnavailableError("The pool estimate could not be verified. Refresh and try again.");
  }
}

/** Bind the marginal estimate to the same usable one-NFT comparison the operator shows. */
export async function readComparedPoolImpact(env: Env, collection: string, poolId: string, quantity: number,
  comparison: { priceWei: string | null; validUntil: number | null } | undefined, chainId = 1) {
  if (!comparison?.priceWei || !comparison.validUntil || comparison.validUntil <= Date.now()) {
    throw new PoolComparisonChanged("A current one-NFT estimate is unavailable for this pool. Refresh pool prices.");
  }
  const impact = await readPoolImpact(withAbort(env, requestSignal(env, 18_000)), chainId, collection, poolId, quantity);
  const validUntil = Math.min(impact.validUntil ?? 0, comparison.validUntil);
  if (impact.currentUnitPriceWei !== comparison.priceWei || validUntil <= Date.now()) {
    throw new PoolComparisonChanged("The pool price changed or expired during the basket comparison. Refresh pool prices.");
  }
  return { ...impact, validUntil };
}

// ------------------------------------------------ V4 priced from the chain (Sepolia)

/** One read of a pool priced from the chain, at one block, after the deployment's code is checked. */
async function onChainPoolAt(env: Env, chainId: number, collection: string) {
  const deployment = v4OnChain(chainId);
  if (!deployment) throw new PoolImpactInputError("This chain's NFTX V4 pools are not priced from the chain.");
  const client = await onChainClient(env, chainId);
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  await verifyDeployment(client, deployment, blockNumber);
  const pool = await readPool(client, deployment, collection, blockNumber);
  // An upper bound on the NFTs the pool can deliver (it counts any NFTX listings): the curve stops
  // at the first size the pool cannot supply anyway.
  const held = pool ? await client.readContract({ blockNumber, address: collection.toLowerCase() as Address, abi: onChainV4Abi, functionName: "balanceOf", args: [deployment.locker] }).catch(() => null) : null;
  return { deployment, client, blockNumber, pool, held: typeof held === "bigint" ? held : null };
}

const onChainFailure = (error: unknown): never => {
  if (error instanceof PoolImpactInputError || error instanceof PoolImpactUnavailableError) throw error;
  if (error instanceof OnChainV4Unavailable) throw new PoolImpactUnavailableError(error.message);
  throw new PoolImpactUnavailableError("The pool's price could not be read from the chain. Try again shortly.");
};

/**
 * The head of a V4 pool priced from the chain: one NFT's cost from Uniswap's V4Quoter at one
 * block, the pool's spot price as its baseline, and the pool's state as its fingerprint. Null when
 * the collection has no pool, or the pool cannot supply one NFT.
 */
export async function readOnChainV4Head(env: Env, chainId: number, collection: string): Promise<V4Head | null> {
  try {
    const { deployment, client, blockNumber, pool, held } = await onChainPoolAt(env, chainId, collection.toLowerCase());
    if (!pool || held === null || held <= 0n) return null;
    const asOf = Date.now();
    const one = await quoteBuy(client, deployment, pool, 1, blockNumber);
    if (one === null) return null;
    const count = Number(held > BigInt(CURVE_MAX) ? BigInt(CURVE_MAX) : held);
    return {
      poolId: pool.poolId, collectionToken: pool.collectionToken, count, oneWei: one.toString(), block: Number(blockNumber), asOf,
      baseWei: pool.spotWei.toString(),
      state: [pool.poolId, pool.collectionToken, count, pool.sqrtPriceX96, pool.liquidity, one].join(":"),
    };
  } catch (error) { return onChainFailure(error); }
}

/**
 * Quotes for a V4 curve priced from the chain, every one at the head's own block, so the pool is
 * the same for each (extendV4Curve's closing quote for one NFT is then the head's to the wei).
 */
export function onChainSizeQuote(env: Env, chainId: number, collection: string, head: V4Head): SizeQuote {
  let pool: Promise<{ client: Awaited<ReturnType<typeof onChainClient>>; pool: OnChainPool }> | null = null;
  const blockNumber = BigInt(head.block);
  return async (n) => {
    pool ??= (async () => {
      const deployment = v4OnChain(chainId)!;
      const client = await onChainClient(env, chainId);
      const read = await readPool(client, deployment, collection.toLowerCase(), blockNumber);
      if (!read || read.poolId !== head.poolId) throw new PoolImpactUnavailableError("The NFTX pool changed while its curve was read.");
      return { client, pool: read };
    })();
    try {
      const { client, pool: read } = await pool;
      const cost = await quoteBuy(client, v4OnChain(chainId)!, read, n, blockNumber);
      return cost === null ? null : { cost, blockNumber: head.block.toString() };
    } catch (error) { return onChainFailure(error); }
  };
}

/** C(1), C(n) and C(n+1) for a pool priced from the chain, all at one block. */
async function readOnChainPoolImpact(env: Env, chainId: number, collection: string, quantity: number): Promise<PoolImpact> {
  if (!AddressSchema.safeParse(collection).success || same(collection, ZERO) || !Number.isInteger(quantity) || quantity < 0 || quantity > 100) {
    throw new PoolImpactInputError("Pool estimates support NFTX V4 pools and quantities from 0 to 100.");
  }
  const address = collection.toLowerCase();
  try {
    const { deployment, client, blockNumber, pool, held } = await onChainPoolAt(env, chainId, address);
    if (!pool || held === null) throw new PoolImpactUnavailableError("This collection has no NFTX V4 pool.");
    const asOf = Date.now();
    const count = Number(held > 20_000n ? 20_000n : held);
    const needed = quantities(quantity, count);
    const costs = await Promise.all(needed.map(async (n) => [n, await quoteBuy(client, deployment, pool, n, blockNumber)] as const));
    if (costs.some(([n, cost]) => cost === null && n !== quantity + 1)) {
      throw new PoolImpactUnavailableError("The NFTX pool cannot supply that many NFTs. Select fewer.");
    }
    const priced = new Map(costs.flatMap(([n, cost]) => cost === null ? [] : [[n, cost] as const]));
    const impact = result(address, "v4", quantity, count, priced, asOf, blockNumber, costs.some(([, cost]) => cost === null));
    impact.chainId = chainId;
    impact.note = `Swap fee and price impact included, priced from the chain. Gas is extra. ${deployment.notice}`;
    if (env.operatorMarket) {
      impact.addedFeeWei = "0";
      impact.validUntil = asOf + 60_000;
      impact.note += " Marketplace fee is zero.";
    }
    return impact;
  } catch (error) { return onChainFailure(error); }
}
