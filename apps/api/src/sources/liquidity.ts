import { parseJsonLossless } from "@hub/shared";
import { compromisedIn } from "../../../../packages/shared/src/compromised.ts";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { mainnet } from "viem/chains";
import { z } from "zod";
import { validNftxSlug } from "../../public/nftx-venue.js";
import { validTokenId } from "../catalogue.ts";
import { abortSignalOf, type Env, requestSignal, rpcFor, venueEnabled } from "../env.ts";
import { OnChainV4Unavailable, onChainClient, poolInventory, readPool, verifyDeployment, v4OnChain } from "../nftx-v4-onchain.ts";

/**
 * Inventory is separate from executable quotes. V2 holdings are read from
 * the existing vault contracts; V4 holdings come from NFTX's public API.
 * Neither a reserve ratio nor V4's floorPrice includes the cost of redeeming
 * a chosen NFT. No transaction is built or submitted by this module.
 */
export interface LiquidityPool {
  id: string;
  version: "v2" | "v4";
  inventoryCount: number;
  priceWei: string | null;
  priceKind: "indicative";
  status: "available" | "unavailable";
  message?: string;
  /** Last successful holdings observation retained after an operator V2 read failed. */
  priorInventoryAsOf?: number;
  /** More upstream inventory follows the stored operator-book prefix. */
  inventoryNextCursor?: string | null;
  /** NFTX's own collection slug for a V4 venue link. */
  nftxSlug?: string;
  /** Explicit listings reported by NFTX, separate from the aggregate vault count. */
  publicListingCount?: number;
}

export interface LiquidityResource {
  object: "liquidity";
  chainId: number;
  collection: string;
  asOf: number;
  pools: LiquidityPool[];
  errors: { version: "v2" | "v4"; poolId?: string; message: string }[];
}

export interface PoolTokenPage {
  object: "list";
  poolId: string;
  nftxSlug?: string;
  data: { tokenId: string }[];
  hasMore: boolean;
  nextCursor: string | null;
  asOf: number;
}

export class LiquidityNotFound extends Error {
  override name = "LiquidityNotFound";
}

export class LiquidityInvalidRequest extends Error {
  override name = "LiquidityInvalidRequest";
}

export class LiquidityUpstreamError extends Error {
  override name = "LiquidityUpstreamError";
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export const NFTX_V2_FACTORY = "0xbe86f647b167567525ccaafcd6f881f1ee558216";
export const SUSHI_V2_FACTORY = "0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac";
export const WETH_MAINNET = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_VAULTS = 16;
export const V2_CURVE_VAULTS = 8;
const MAX_HOLDINGS = 20_000;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 12_000;
const MAX_SNAPSHOT_BLOCKS = 256n;
const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const UintString = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const CountString = z.string().regex(/^(0|[1-9][0-9]{0,8})$/);

export const liquidityAbi = parseAbi([
  "function vaultsForAsset(address) view returns (address[])",
  "function vault(uint256) view returns (address)",
  "function vaultId() view returns (uint256)",
  "function assetAddress() view returns (address)",
  "function is1155() view returns (bool)",
  "function allHoldings() view returns (uint256[])",
  "function getPair(address,address) view returns (address)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112,uint112,uint32)",
]);

const V4Collection = z.looseObject({
  chainId: z.number().int().positive(),
  address: AddressSchema,
  generation: z.string(),
  slug: z.string().nullish(),
  itemCount: CountString.nullish(),
  vaultSize: CountString.nullish(),
  nftCount: CountString.nullish(),
  floorPrice: UintString.nullish(),
});

const V4Tokens = z.looseObject({
  data: z.array(z.looseObject({
    chainId: z.number().int().positive(),
    collection: AddressSchema,
    tokenId: z.string().refine(validTokenId),
    custody: z.string(),
    listed: z.literal(false).optional(),
  })).max(100),
  pageInfo: z.looseObject({
    limit: z.number().int().min(1).max(1000),
    cursor: z.string().nullable().optional(),
    nextCursor: z.string().min(1).max(2045).nullable(),
    hasNextPage: z.boolean(),
  }),
  partial: z.array(z.looseObject({ status: z.string() })).optional(),
});

function identity(chainId: number, collection: string): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !AddressSchema.safeParse(collection).success) {
    throw new LiquidityInvalidRequest("A valid chain and collection address are required.");
  }
  return collection.toLowerCase();
}

/** Read and cap the stream before JSON parsing, including chunked responses. */
async function boundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > MAX_BYTES || !response.body) {
    await response.body?.cancel();
    throw new LiquidityUpstreamError("NFTX returned an oversized or empty response.");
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
        throw new LiquidityUpstreamError("NFTX returned an oversized response.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  try {
    return parseJsonLossless(new TextDecoder().decode(bytes));
  } catch {
    throw new LiquidityUpstreamError("NFTX returned invalid JSON.");
  }
}

export async function readNftxApi(env: Pick<Env, "NFTX_API_BASE">, path: string, params?: URLSearchParams): Promise<unknown | null> {
  if (!env.NFTX_API_BASE) throw new LiquidityUpstreamError("NFTX's API is not configured.");
  try {
    const url = new URL(path, env.NFTX_API_BASE);
    if (params) url.search = params.toString();
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: requestSignal(env, TIMEOUT_MS),
      redirect: "manual",
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new LiquidityUpstreamError(`NFTX's API answered ${response.status}.`, response.status);
    }
    return await boundedJson(response);
  } catch (error) {
    if (error instanceof LiquidityUpstreamError) throw error;
    // Do not include configured URLs, which can contain credentials.
    throw new LiquidityUpstreamError("NFTX's API could not be read. Try again shortly.");
  }
}

export async function readV4Collection(env: Pick<Env, "NFTX_API_BASE">, chainId: number, collection: string) {
  const raw = await readNftxApi(env, `/v1/${chainId}/collections/${collection}`);
  if (raw === null) return null;
  const parsed = V4Collection.safeParse(raw);
  if (!parsed.success) throw new LiquidityUpstreamError("NFTX returned an invalid collection record.");
  const body = parsed.data;
  if (body.chainId !== chainId || body.address.toLowerCase() !== collection) {
    throw new LiquidityUpstreamError("NFTX returned a different chain or collection.");
  }
  if (body.generation !== "v4") return null;
  return body;
}

async function readV4(env: Env, chainId: number, collection: string): Promise<LiquidityPool[]> {
  if (v4OnChain(chainId)) return (await readOnChainV4(env, chainId, collection)).map(row => row.pool);
  const body = await readV4Collection(env, chainId, collection);
  if (!body) return [];
  const count = body.itemCount ?? body.vaultSize ?? body.nftCount;
  if (count === undefined || count === null) {
    throw new LiquidityUpstreamError("NFTX did not report the pool's inventory count.");
  }
  const publicCount = [body.publicListings, body.listedCount].find(value => CountString.safeParse(value).success);
  return [{
    id: "v4",
    version: "v4",
    ...(body.slug && validNftxSlug(body.slug) ? { nftxSlug: body.slug } : {}),
    ...(publicCount === undefined ? {} : { publicListingCount: Number(publicCount) }),
    inventoryCount: Number(count),
    priceWei: body.floorPrice && body.floorPrice !== "0" ? body.floorPrice : null,
    priceKind: "indicative",
    status: "available",
    message: "Pool spot price. Selected-token fees, price impact and gas are not included.",
  }];
}

export const PREVIEW_VAULTS_IN_FLIGHT = 4;
const PREVIEW_RPC_REQUESTS = 36;
export const PREVIEW_MAX_HOLDINGS = 4_096;

async function v2Client(env: Env, chainId: number, preview = false) {
  if (chainId !== 1) throw new LiquidityUpstreamError("NFTX V2 inventory currently supports Ethereum mainnet only.");
  const endpoint = rpcFor(env, chainId, "reads");
  if (!endpoint) throw new LiquidityUpstreamError("An Ethereum RPC is required for NFTX V2 inventory.");
  let requests = 0;
  const client = createPublicClient({
    // Reads issued together (a vault's four, a pair's three) go as one
    // Multicall3 request at the same block, not one request each.
    chain: mainnet,
    batch: { multicall: !preview },
    transport: http(endpoint.url, {
      ...(preview ? {
        batch: { batchSize: 2 * PREVIEW_VAULTS_IN_FLIGHT },
        fetchOptions: { signal: abortSignalOf(env), redirect: "manual" as const },
        onFetchRequest: () => {
          if (requests >= PREVIEW_RPC_REQUESTS) throw new LiquidityUpstreamError("NFTX V2 reached the lookup request limit.");
          requests++;
        },
      } : { fetchOptions: { signal: abortSignalOf(env) } }),
      retryCount: 0,
      timeout: TIMEOUT_MS,
      // Bound the whole batch before ABI decoding, including the batch that
      // exceeds the remaining holdings allowance. Each token is one ABI word.
      maxResponseBodySize: preview ? PREVIEW_MAX_HOLDINGS * 64 + 16_384 : MAX_BYTES,
    }),
  });
  if ((await client.getChainId()) !== 1) {
    throw new LiquidityUpstreamError("The configured RPC is not Ethereum mainnet.");
  }
  return client;
}

type V2Client = Awaited<ReturnType<typeof v2Client>>;

/**
 * Null when the vault has no WETH pair deep enough to price one NFT. A failed
 * read throws because missing data does not establish a missing price.
 */
async function v2Reserves(client: V2Client, vault: Address, blockNumber: bigint, preview: boolean) {
  const pair = await client.readContract({
    address: SUSHI_V2_FACTORY, abi: liquidityAbi, functionName: "getPair", args: [vault, WETH_MAINNET], blockNumber,
  });
  if (pair.toLowerCase() === ZERO) return null;
  if (preview && compromisedIn(pair).length) throw new LiquidityUpstreamError("NFTX V2 returned a blocked pair.");
  const [token0, token1, reserves] = await Promise.all([
    client.readContract({ address: pair, abi: liquidityAbi, functionName: "token0", blockNumber }),
    client.readContract({ address: pair, abi: liquidityAbi, functionName: "token1", blockNumber }),
    client.readContract({ address: pair, abi: liquidityAbi, functionName: "getReserves", blockNumber }),
  ]);
  const zeroIsVault = token0.toLowerCase() === vault.toLowerCase() && token1.toLowerCase() === WETH_MAINNET;
  const oneIsVault = token1.toLowerCase() === vault.toLowerCase() && token0.toLowerCase() === WETH_MAINNET;
  if (!zeroIsVault && !oneIsVault) return null;
  const vaultReserve = reserves[zeroIsVault ? 0 : 1];
  const ethReserve = reserves[zeroIsVault ? 1 : 0];
  // One NFT needs a whole vault token. A spot price printed from a smaller
  // reserve (CryptoPunks V2 holds ~0.14) cannot be bought, so it is not a price.
  if (vaultReserve < 10n ** 18n || ethReserve === 0n) return null;
  // NFTX V2 vault tokens and mainnet WETH both use 18 decimals.
  const price = (ethReserve * 10n ** 18n) / vaultReserve;
  return price > 0n ? { priceWei: price.toString(), pair, vaultIs0: zeroIsVault, reserveToken: vaultReserve, reserveEth: ethReserve } : null;
}

type PoolInventory = { pool: LiquidityPool; tokenIds: string[] };
type V2Reserves = NonNullable<Awaited<ReturnType<typeof v2Reserves>>>;
type PreviewVault = { address: Address; id: bigint; count: number; reserves: V2Reserves };

export async function readV2Inventory(env: Env, chainId: number, collection: string, inventoryOnly = false, preview = false) {
  const client = await v2Client(env, chainId, preview);
  const blockNumber = await client.getBlockNumber();
  const vaults = await client.readContract({
    address: NFTX_V2_FACTORY, abi: liquidityAbi, functionName: "vaultsForAsset", args: [collection as Address], blockNumber,
  });
  if (vaults.length > MAX_VAULTS || new Set(vaults.map((v) => v.toLowerCase())).size !== vaults.length) {
    throw new LiquidityUpstreamError("NFTX V2 returned an unsupported number of vaults.");
  }
  const pools: PoolInventory[] = [];
  const errors: LiquidityResource["errors"] = [];
  const readVault = async (address: Address) => {
    let verifiedId: bigint | undefined;
    try {
      if (preview && compromisedIn(address).length) throw new LiquidityUpstreamError("NFTX V2 returned a blocked vault.");
      // Only a factory-confirmed ID can identify the failed pool in a partial report.
      if (env.operatorMarket) {
        const id = await client.readContract({ address, abi: liquidityAbi, functionName: "vaultId", blockNumber });
        if (id >= 1_000_000n) throw new LiquidityUpstreamError("NFTX V2 returned an invalid vault ID.");
        const registered = await client.readContract({
          address: NFTX_V2_FACTORY, abi: liquidityAbi, functionName: "vault", args: [id], blockNumber,
        });
        if (registered.toLowerCase() !== address.toLowerCase()) throw new LiquidityUpstreamError("NFTX V2 returned inconsistent vault metadata.");
        verifiedId = id;
      }
      return await readV2Vault(client, collection, address, blockNumber, inventoryOnly, verifiedId, preview);
    } catch (error) {
      if (!env.operatorMarket) throw error;
      errors.push({ version: "v2", ...(verifiedId === undefined ? {} : { poolId: `v2-${verifiedId}` }), message: versionMessage("v2", error) });
      return null;
    }
  };
  // Keep the book's sequential reads. The interactive preview reads bounded
  // groups in parallel and keeps discovery order, which the curve reader uses.
  const groupSize = preview ? PREVIEW_VAULTS_IN_FLIGHT : 1;
  const pricedVaults: PreviewVault[] = [];
  let holdingsRead = 0;
  for (let at = 0; at < vaults.length; at += groupSize) {
    if (preview) abortSignalOf(env)?.throwIfAborted();
    const group = vaults.slice(at, at + groupSize);
    const rows = await Promise.all(group.map(readVault));
    if (preview) {
      // A failed batch has already made the venue unread. Do not fetch further
      // holdings on that path, even if the other vault reads succeeded.
      if (errors.length) break;
      holdingsRead += rows.reduce((sum, row) => sum + (row?.tokenIds.length ?? 0), 0);
      if (holdingsRead > PREVIEW_MAX_HOLDINGS) throw new LiquidityUpstreamError("NFTX V2 exceeded the lookup holdings limit.");
    }
    rows.forEach((row, i) => {
      if (!row) return;
      const { reserves, ...inventory } = row;
      pools.push(inventory);
      if (preview && reserves && row.tokenIds.length && at + i < V2_CURVE_VAULTS) pricedVaults.push({
        address: group[i]!, id: BigInt(row.pool.id.slice(3)), count: row.tokenIds.length, reserves,
      });
    });
  }
  return { pools, errors, vaultCount: vaults.length, preview: { client, blockNumber, vaults: pricedVaults } };
}

async function readV2Vault(client: V2Client, collection: string, address: Address, blockNumber: bigint, inventoryOnly: boolean, verifiedId: bigint | undefined, preview: boolean) {
  const [asset, id, holdings, is1155] = await Promise.all([
    client.readContract({ address, abi: liquidityAbi, functionName: "assetAddress", blockNumber }),
    verifiedId ?? client.readContract({ address, abi: liquidityAbi, functionName: "vaultId", blockNumber }),
    client.readContract({ address, abi: liquidityAbi, functionName: "allHoldings", blockNumber }),
    client.readContract({ address, abi: liquidityAbi, functionName: "is1155", blockNumber }),
  ]);
  if (is1155) throw new LiquidityUpstreamError("NFTX V2 inventory for ERC-1155 collections is not supported yet.");
  if (asset.toLowerCase() !== collection || id >= 1_000_000n || holdings.length > MAX_HOLDINGS || new Set(holdings.map(String)).size !== holdings.length) {
    throw new LiquidityUpstreamError("NFTX V2 returned invalid vault metadata or an inventory exceeding the read limit.");
  }
  const reserves = inventoryOnly ? null : await v2Reserves(client, address, blockNumber, preview);
  const priceWei = reserves?.priceWei ?? null;
  // No verified price means one NFT cannot be bought from this pool. Leave
  // it out of the grid so a spot quote cannot undercut a real listing.
  if (!inventoryOnly && !priceWei && !preview) return null;
  return {
    pool: {
      id: `v2-${id}`, version: "v2", inventoryCount: holdings.length, priceWei, priceKind: "indicative", status: "available",
      ...(priceWei ? { message: "Pool spot price. Redemption fees, swap fees, price impact and gas are not included." } : {}),
    },
    tokenIds: [...holdings].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(String),
    reserves,
  } satisfies PoolInventory & { reserves: V2Reserves | null };
}

export async function readLiquidity(
  env: Env, chainId: number, address: string, { inventoryOnly = false }: { inventoryOnly?: boolean } = {},
): Promise<LiquidityResource> {
  const collection = identity(chainId, address);
  const results = await Promise.allSettled([
    venueEnabled(env, "nftx-v2") ? readV2Inventory(env, chainId, collection, inventoryOnly).then(result => ({ pools: result.pools.map(row => row.pool), errors: result.errors })) : { pools: [], errors: [] },
    venueEnabled(env, "nftx-v4") ? readV4(env, chainId, collection).then(pools => ({ pools, errors: [] })) : { pools: [], errors: [] },
  ]);
  const pools: LiquidityPool[] = [];
  const errors: LiquidityResource["errors"] = [];
  results.forEach((result, i) => {
    const version = i === 0 ? "v2" : "v4";
    if (result.status === "fulfilled") {
      pools.push(...result.value.pools);
      errors.push(...result.value.errors);
    } else errors.push({
      version,
      message: versionMessage(version, result.reason),
    });
  });
  return { object: "liquidity", chainId, collection, asOf: Date.now(), pools, errors };
}

async function v4Tokens(env: Env, chainId: number, collection: string, limit: number, cursor?: string): Promise<PoolTokenPage> {
  if (cursor && (!cursor.startsWith("v4:") || cursor.length <= 3 || cursor.length > 2048)) {
    throw new LiquidityInvalidRequest("The NFTX V4 inventory cursor is invalid.");
  }
  if (v4OnChain(chainId)) return onChainTokenPage(env, chainId, collection, limit, cursor);
  const metadata = await readV4Collection(env, chainId, collection);
  if (!metadata) throw new LiquidityNotFound("This collection has no NFTX V4 pool.");
  const page = await v4TokenPage(env, chainId, collection, limit, cursor);
  if (metadata.slug && validNftxSlug(metadata.slug)) page.nftxSlug = metadata.slug;
  return page;
}

/** One page of V4 pool custody. The caller has already confirmed the V4 collection. */
async function v4TokenPage(env: Env, chainId: number, collection: string, limit: number, cursor?: string): Promise<PoolTokenPage> {
  const params = new URLSearchParams({ custody: "pool", limit: String(limit) });
  if (cursor) params.set("cursor", cursor.slice(3));
  const raw = await readNftxApi(env, `/v1/${chainId}/collections/${collection}/tokens`, params);
  if (raw === null) throw new LiquidityNotFound("NFTX V4 inventory was not found.");
  const parsed = V4Tokens.safeParse(raw);
  if (!parsed.success) throw new LiquidityUpstreamError("NFTX returned an invalid inventory page.");
  const { data, pageInfo, partial } = parsed.data;
  if (partial?.some((part) => part.status !== "ok")) {
    throw new LiquidityUpstreamError("NFTX reports an incomplete inventory read. Try again shortly.");
  }
  if (data.length > limit || data.some((token) => token.chainId !== chainId || token.collection.toLowerCase() !== collection || token.custody !== "pool")) {
    throw new LiquidityUpstreamError("NFTX returned tokens outside the requested pool.");
  }
  if (new Set(data.map((token) => token.tokenId)).size !== data.length) {
    throw new LiquidityUpstreamError("NFTX returned duplicate inventory items.");
  }
  const requestedCursor = cursor?.slice(3) ?? null;
  if ((pageInfo.cursor !== undefined && pageInfo.cursor !== requestedCursor) ||
      pageInfo.hasNextPage !== Boolean(pageInfo.nextCursor) ||
      (pageInfo.hasNextPage && (!data.length || pageInfo.nextCursor === requestedCursor))) {
    throw new LiquidityUpstreamError("NFTX returned an invalid continuation cursor.");
  }
  return {
    object: "list", poolId: "v4", data: data.map(({ tokenId }) => ({ tokenId })),
    hasMore: pageInfo.hasNextPage,
    nextCursor: pageInfo.hasNextPage ? `v4:${pageInfo.nextCursor}` : null,
    asOf: Date.now(),
  };
}

async function v2Tokens(env: Env, chainId: number, collection: string, poolId: string, limit: number, cursor?: string): Promise<PoolTokenPage> {
  const idMatch = /^v2-(0|[1-9][0-9]{0,5})$/.exec(poolId);
  if (!idMatch) throw new LiquidityNotFound("No such NFTX pool.");
  const match = cursor ? /^v2:([1-9][0-9]{0,11}):(0|[1-9][0-9]{0,5})$/.exec(cursor) : null;
  if (cursor && !match) throw new LiquidityInvalidRequest("The NFTX V2 inventory cursor is invalid.");
  const client = await v2Client(env, chainId);
  const latest = await client.getBlockNumber();
  const blockNumber = match ? BigInt(match[1]!) : latest;
  const offset = match ? Number(match[2]!) : 0;
  if (blockNumber > latest || latest - blockNumber > MAX_SNAPSHOT_BLOCKS) {
    throw new LiquidityInvalidRequest("The NFTX V2 inventory snapshot has expired. Reload the pool.");
  }
  if (offset > MAX_HOLDINGS) throw new LiquidityInvalidRequest("The NFTX V2 inventory cursor is invalid.");
  const vaultId = BigInt(idMatch[1]!);
  const address = await client.readContract({
    address: NFTX_V2_FACTORY, abi: liquidityAbi, functionName: "vault", args: [vaultId], blockNumber,
  });
  if (address.toLowerCase() === ZERO) throw new LiquidityNotFound("No such NFTX V2 vault.");
  const [asset, reportedId] = await Promise.all([
    client.readContract({ address, abi: liquidityAbi, functionName: "assetAddress", blockNumber }),
    env.operatorMarket ? client.readContract({ address, abi: liquidityAbi, functionName: "vaultId", blockNumber }) : vaultId,
  ]);
  if (reportedId !== vaultId) throw new LiquidityUpstreamError("NFTX V2 returned inconsistent vault metadata.");
  if (asset.toLowerCase() !== collection) throw new LiquidityNotFound("This NFTX V2 vault does not hold the requested collection.");
  if (await client.readContract({ address, abi: liquidityAbi, functionName: "is1155", blockNumber })) {
    throw new LiquidityUpstreamError("NFTX V2 inventory for ERC-1155 collections is not supported yet.");
  }
  const holdings = await client.readContract({ address, abi: liquidityAbi, functionName: "allHoldings", blockNumber });
  if (holdings.length > MAX_HOLDINGS || new Set(holdings.map(String)).size !== holdings.length) {
    throw new LiquidityUpstreamError("NFTX V2 returned a duplicate inventory or exceeded the read limit.");
  }
  const sorted = [...holdings].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (offset > sorted.length) throw new LiquidityInvalidRequest("The NFTX V2 inventory cursor is out of range.");
  const data = sorted.slice(offset, offset + limit).map((tokenId) => ({ tokenId: tokenId.toString() }));
  const hasMore = offset + data.length < sorted.length;
  return {
    object: "list", poolId, data, hasMore,
    nextCursor: hasMore ? `v2:${blockNumber}:${offset + data.length}` : null,
    asOf: Date.now(),
  };
}

export async function readPoolTokens(
  env: Env,
  chainId: number,
  address: string,
  poolId: string,
  options: { limit: number; cursor?: string },
): Promise<PoolTokenPage> {
  const collection = identity(chainId, address);
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) {
    throw new LiquidityInvalidRequest("Inventory page size must be between 1 and 100.");
  }
  try {
    return poolId === "v4"
      ? await v4Tokens(env, chainId, collection, options.limit, options.cursor)
      : await v2Tokens(env, chainId, collection, poolId, options.limit, options.cursor);
  } catch (error) {
    if (error instanceof LiquidityInvalidRequest || error instanceof LiquidityNotFound || error instanceof LiquidityUpstreamError) throw error;
    throw new LiquidityUpstreamError("NFTX inventory could not be read. Try again shortly.");
  }
}

// ---------------------------------------------------------------- snapshots

/**
 * What a collection's book keeps about its NFTX pools: the summary the
 * `/liquidity` API returns, plus every token each pool held when read.
 * Pages are drawn from this, so a visitor never waits on the chain or on
 * NFTX's API, and a collection with no pools shows no pool interface at all.
 */
export interface LiquiditySnapshot extends LiquidityResource {
  /** poolId → token IDs, ascending. */
  tokens: Record<string, string[]>;
  /** When each version was last read successfully, or null if never. */
  checkedAt: { v2: number | null; v4: number | null };
  /** When each version was last attempted. */
  triedAt: { v2: number | null; v4: number | null };
}

/** V4 custody is paged by NFTX 100 at a time. A larger pool is listed in part. */
const MAX_V4_PAGES = 20;

export async function readV4Inventory(env: Env, chainId: number, collection: string): Promise<PoolInventory[]> {
  if (v4OnChain(chainId)) return readOnChainV4(env, chainId, collection);
  const pools = await readV4(env, chainId, collection);
  if (pools.length === 0) return [];
  const tokenIds: string[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_V4_PAGES; page += 1) {
    const body = await v4TokenPage(env, chainId, collection, 100, cursor);
    for (const { tokenId } of body.data) tokenIds.push(tokenId);
    cursor = body.nextCursor ?? undefined;
    if (!cursor) break;
    if (cursors.has(cursor)) throw new LiquidityUpstreamError("NFTX repeated a V4 inventory page.");
    cursors.add(cursor);
  }
  const unique = [...new Set(tokenIds)].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  const pool = pools[0]!;
  return [{ pool: env.operatorMarket ? { ...pool, inventoryNextCursor: cursor ?? null } : pool, tokenIds: unique }];
}

// ------------------------------------------------------- V4 read from the chain

/**
 * A chain whose NFTX V4 pools are read from the chain (Sepolia, nftx-v4-onchain.ts): whether the
 * Locker has a pool for the collection, and the NFTs it can deliver, at one block, after checking
 * the deployment's code against its vetting record. NFTX's record of the pool's custody is asked
 * only for a collection that cannot list its own tokens, and every NFT it names is checked with
 * ownerOf. The pool's price is the spot price, as on Ethereum; the book's ask is the quoter's cost.
 */
async function readOnChainV4(env: Env, chainId: number, collection: string): Promise<PoolInventory[]> {
  const deployment = v4OnChain(chainId)!;
  try {
    const client = await onChainClient(env, chainId);
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    await verifyDeployment(client, deployment, blockNumber);
    const pool = await readPool(client, deployment, collection, blockNumber);
    if (!pool) return [];
    const ids = await poolInventory(client, deployment, collection, blockNumber, env.NFTX_API_BASE ? () => nftxCustody(env, chainId, collection) : undefined);
    return [{
      pool: {
        id: "v4", version: "v4", inventoryCount: ids.length, publicListingCount: 0,
        priceWei: pool.spotWei > 0n ? pool.spotWei.toString() : null, priceKind: "indicative", status: "available",
        message: "Pool spot price. Selected-token fees, price impact and gas are not included.",
        ...(env.operatorMarket ? { inventoryNextCursor: null } : {}),
      },
      tokenIds: ids.map(String),
    }];
  } catch (error) {
    if (error instanceof OnChainV4Unavailable) throw new LiquidityUpstreamError(error.message);
    if (error instanceof LiquidityUpstreamError) throw error;
    throw new LiquidityUpstreamError("NFTX V4 inventory could not be read from the chain. Try again shortly.");
  }
}

/** NFTX's record of a pool's custody, every page up to the read limit; each NFT is checked on chain by the caller. */
async function nftxCustody(env: Env, chainId: number, collection: string): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_V4_PAGES; page += 1) {
    const body = await v4TokenPage(env, chainId, collection, 100, cursor);
    ids.push(...body.data.map(({ tokenId }) => tokenId));
    cursor = body.nextCursor ?? undefined;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  return ids;
}

/** One page of a pool read from the chain, by position in its ascending list (`v4:@<offset>`). */
async function onChainTokenPage(env: Env, chainId: number, collection: string, limit: number, cursor?: string): Promise<PoolTokenPage> {
  const offset = cursor === undefined ? 0 : /^v4:@(0|[1-9][0-9]{0,4})$/.test(cursor) ? Number(cursor.slice(4)) : NaN;
  if (!Number.isSafeInteger(offset)) throw new LiquidityInvalidRequest("The NFTX V4 inventory cursor is invalid.");
  const [row] = await readOnChainV4(env, chainId, collection);
  if (!row) throw new LiquidityNotFound("This collection has no NFTX V4 pool.");
  const data = row.tokenIds.slice(offset, offset + limit).map(tokenId => ({ tokenId }));
  const hasMore = offset + data.length < row.tokenIds.length;
  return { object: "list", poolId: "v4", data, hasMore, nextCursor: hasMore ? `v4:@${offset + data.length}` : null, asOf: Date.now() };
}

const versionMessage = (version: "v2" | "v4", reason: unknown) => reason instanceof LiquidityUpstreamError
  ? reason.message
  : `NFTX ${version.toUpperCase()} inventory could not be read. Try again shortly.`;

/**
 * Reads the versions asked for and carries the rest over from `previous`.
 * A version that fails keeps its previous pools and tokens, with the error
 * recorded, so one slow answer from NFTX does not empty the page.
 */
export async function readLiquiditySnapshot(
  env: Env,
  chainId: number,
  address: string,
  options: { v2: boolean; v4: boolean; previous: LiquiditySnapshot | null },
): Promise<LiquiditySnapshot> {
  const collection = identity(chainId, address);
  const previous = options.previous;
  const now = Date.now();
  const next: LiquiditySnapshot = {
    object: "liquidity", chainId, collection, asOf: now, pools: [], errors: [], tokens: {},
    checkedAt: { v2: previous?.checkedAt.v2 ?? null, v4: previous?.checkedAt.v4 ?? null },
    triedAt: { v2: previous?.triedAt.v2 ?? null, v4: previous?.triedAt.v4 ?? null },
  };
  const copyPool = (pool: LiquidityPool, failed: boolean) => {
    if (!previous) return;
    if (failed && env.operatorMarket && pool.version === "v2") {
      // Older snapshots lack a per-pool marker. On a prior error their last
      // fully checked version is the safe timestamp for the retained rows.
      const priorFailed = previous.errors.some(error => error.version === "v2" && (!error.poolId || error.poolId === pool.id));
      const priorInventoryAsOf = pool.priorInventoryAsOf ?? (priorFailed ? previous.checkedAt.v2 : previous.triedAt.v2) ?? previous.asOf;
      next.pools.push({ ...pool, priorInventoryAsOf });
    } else next.pools.push(pool);
    next.tokens[pool.id] = previous.tokens[pool.id] ?? [];
  };
  const carry = (version: "v2" | "v4", failed = false) => {
    for (const pool of previous?.pools ?? []) if (pool.version === version) copyPool(pool, failed);
    for (const error of previous?.errors ?? []) if (error.version === version) next.errors.push(error);
  };
  for (const version of ["v2", "v4"] as const) {
    if (!options[version]) {
      carry(version);
      continue;
    }
    next.triedAt[version] = now;
    try {
      const read = version === "v2"
        ? await readV2Inventory(env, chainId, collection)
        : { pools: await readV4Inventory(env, chainId, collection), errors: [] };
      for (const { pool, tokenIds } of read.pools) {
        next.pools.push(pool);
        next.tokens[pool.id] = tokenIds;
      }
      if (!read.errors.length) next.checkedAt[version] = now;
      else {
        next.errors.push(...read.errors);
        for (const pool of previous?.pools ?? []) {
          if (pool.version !== version || pool.id in next.tokens) continue;
          if (read.errors.some(error => !error.poolId || error.poolId === pool.id)) {
            copyPool(pool, true);
          }
        }
      }
    } catch (error) {
      carry(version, true);
      next.errors = next.errors.filter((known) => known.version !== version);
      next.errors.push({ version, message: versionMessage(version, error) });
    }
  }
  return next;
}
