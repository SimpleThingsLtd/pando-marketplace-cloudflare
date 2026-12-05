import { parseJsonLossless, type HubEvent } from "@hub/shared";
import { createPublicClient, http, keccak256, parseAbi, type Address } from "viem";
import { nftxRoutesFor } from "../../public/nftx-routes.js";
import { z } from "zod";
import { nftxVaultImplementation } from "../nftx-route-runtime.ts";
import { onChainClient, quoteSellGross, readPool, verifyDeployment, v4OnChain, zapRoyalty } from "../nftx-v4-onchain.ts";
import { type Env, rpcFor } from "../env.ts";
import {
  NFTX_V2_FACTORY, NFTX_V4_FLETH, NFTX_V4_LOCKER, NFTX_V4_ZAP,
  SUSHI_ROUTER, UNISWAP_V4_MANAGER, WETH,
} from "../purchases.ts";

/** One collection-wide V2 sell. The vault id that produced it is in the payload. */
export const NFTX_V2_SELL_ID = "nftx:v2:bid";
/** Previous Space Poggers id, removed on the next successful read. */
export const NFTX_V2_SELL_ID_LEGACY = "nftx:v2-174:bid";
export const NFTX_V4_SELL_ID = "nftx:v4:bid";
const ZERO = "0x0000000000000000000000000000000000000000";
const TAKER = "0x000000000000000000000000000000000000dead";
// Canonical pool IDs observed in NFTX's collection/quote routes. The flETH
// wrapper hop must be its zero-fee canonical pool to match Zap's 1:1 withdraw.
const ETH_FLETH_POOL = "0xb748d39df6cb2fa7d10acd13c7db1b739c670782f1935f62da982fb877aee658";
const BASE = 10n ** 18n;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT = 12_000;

// The 2017 CryptoPunksMarket runtime (6,969 bytes; the same hash from two
// public RPCs, 17 Nov 2026). It has no royaltyInfo selector, no fallback and no
// proxy: royaltyInfo reverts. RoyaltyLib treats a failed or short answer as no
// royalty. NFTXZap.sellNFTForETH takes a punk through a zero-price offer to the
// Zap, and Locker.deposit mints exactly one collection token per NFT.
const PUNKS_CODE_HASH = "0xe2e7a7524a98ce629ee406c15c51a683e4167f0b74ea230566ddece7ae9d6f0b";
const CRYPTOPUNKS = "0xb47e3cd837ddf8e4c57f05d70ab865de6e193bbb";

/**
 * Collections whose code has been checked for the V4 sell route's royalty
 * behavior. A swap output alone is not a net sell price: everything else waits
 * until its royalties and eligibility are established.
 */
const ROYALTY_FREE: Record<string, { codeHash: string; note: string }> = {
  [CRYPTOPUNKS]: {
    codeHash: PUNKS_CODE_HASH,
    // The punk contract has no approve. The seller lets the Zap take the punk
    // with offerPunkForSaleToAddress(index, 0, Zap); the Zap accepts that
    // offer only from the punk's owner, and pays the owner the sale price.
    note: "One punk; swap fees included, no deposit fee, and the 2017 punk contract pays no royalty. The seller first authorises NFTX's Zap to take the punk (a zero-price offer only the Zap can use, for that seller's own sale). Gas excluded: NFTX's royalty check against the 2017 contract burns about 16M gas. Seller ownership is not simulated.",
  },
};

/**
 * The NFTX versions whose one-NFT sell estimate the book reads automatically.
 * CryptoPunks reads V4 only. Its V2 vault (vault 0) holds raw punks, but the
 * owner chose on 17 Nov 2026 to leave V2 out because its pool is thin.
 */
export function nftxSellVersions(chainId: number, collection: string): ("v2" | "v4")[] {
  // Sepolia: NFTX V4 priced from the chain for any collection with a pool (fetchNftxV4Sell).
  if (v4OnChain(chainId)) return /^0x[0-9a-fA-F]{40}$/.test(collection) ? ["v4"] : [];
  if (chainId !== 1) return [];
  const address = collection.toLowerCase();
  return address === CRYPTOPUNKS ? ["v4"] : nftxRoutesFor(chainId, address, "sell").map((route) => route.version as "v2" | "v4");
}

export const nftxSellAbi = parseAbi([
  "function vault(uint256) view returns (address)",
  "function vaultsForAsset(address) view returns (address[])",
  "function vaultId() view returns (uint256)",
  "function isLocked(uint256) view returns (bool)",
  "function assetAddress() view returns (address)",
  "function enableMint() view returns (bool)",
  "function allowAllItems() view returns (bool)",
  "function is1155() view returns (bool)",
  "function mintFee() view returns (uint256)",
  "function getAmountsOut(uint256,address[]) view returns (uint256[])",
  "function paused() view returns (bool)",
  "function collectionSunset(address) view returns (bool)",
  "function collectionToken(address) view returns (address)",
  "function locker() view returns (address)",
  "function flETH() view returns (address)",
  "function poolManager() view returns (address)",
]);

export class NftxSellUnavailable extends Error { override name = "NftxSellUnavailable"; }
const mainnet = (chainId: number, collection: string) => chainId === 1 && /^0x[0-9a-fA-F]{40}$/.test(collection);
const remove = (...ids: string[]): HubEvent[] => ids.map((id) => ({ type: "order.remove", id, reason: "invalid" as const, sourceTs: 0 }));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function clientFor(env: Env) {
  const rpc = rpcFor(env, 1);
  if (!rpc) throw new NftxSellUnavailable("An Ethereum RPC is required to read NFTX sell prices.");
  const client = createPublicClient({ transport: http(rpc.url, { retryCount: 0, timeout: TIMEOUT, maxResponseBodySize: MAX_BYTES }) });
  if (await client.getChainId() !== 1) throw new NftxSellUnavailable("The sell-price RPC is not Ethereum mainnet.");
  return client;
}

function event(id: string, version: "v2" | "v4", price: bigint, started: number, expires: number, payload: Record<string, unknown>): HubEvent[] {
  const expiresAt = Math.floor(expires / 1000);
  if (price <= 0n || price >= 2n ** 256n || expiresAt <= Math.floor(Date.now() / 1000)) {
    throw new NftxSellUnavailable("NFTX returned an expired or invalid sell estimate.");
  }
  return [{ type: "order.upsert", order: {
    id, source: "nftx", side: "bid", tokenId: null, priceWei: price.toString(), currency: "ETH",
    maker: null, expiresAt, sourceTs: 0,
    payload: { priceKind: "estimate", version, quoteAsOf: started, eligibility: "collection", ...payload },
  } }];
}

/** One NFT -> mint fee deducted in vault tokens -> Sushi exact-input -> ETH. */
export async function fetchNftxV2Sell(env: Env, chainId: number, collection: string): Promise<HubEvent[]> {
  if (!mainnet(chainId, collection)) return [];
  const routes = nftxRoutesFor(chainId, collection, "sell").filter((route) => route.version === "v2");
  if (!routes.length) return remove(NFTX_V2_SELL_ID, NFTX_V2_SELL_ID_LEGACY);
  const started = Date.now();
  try {
    const client = await clientFor(env);
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const found = await client.readContract({
      address: NFTX_V2_FACTORY, abi: nftxSellAbi, functionName: "vaultsForAsset", args: [collection as Address], blockNumber,
    });
    if (found.length === 0 || found.length > 8) return remove(NFTX_V2_SELL_ID, NFTX_V2_SELL_ID_LEGACY);
    let best: { vaultId: bigint; vault: Address; mintFee: bigint; output: bigint } | null = null;
    for (const route of routes) {
      const candidate = route.poolToken as Address;
      if (!found.some((address) => same(address, candidate))) continue;
      if (!route.legacy) {
        const [collectionCode, vaultCode, implementation] = await Promise.all([
          client.getCode({ address: collection as Address, blockNumber }),
          client.getCode({ address: candidate, blockNumber }),
          nftxVaultImplementation(client, candidate, blockNumber),
        ]);
        if (!collectionCode || keccak256(collectionCode) !== route.collectionCodeHash
          || !vaultCode || keccak256(vaultCode) !== route.poolCodeHash
          || !route.implementation || !("beacon" in route.implementation)
          || implementation.beacon !== route.implementation.beacon || implementation.address !== route.implementation.address
          || implementation.codeHash !== route.implementation.codeHash) {
          throw new NftxSellUnavailable("NFTX V2 contract code changed since the sell rehearsal.");
        }
      }
      const [asset, vaultId, enabled, allItems, is1155, mintFee, locked] = await Promise.all([
        client.readContract({ address: candidate, abi: nftxSellAbi, functionName: "assetAddress", blockNumber }),
        client.readContract({ address: candidate, abi: nftxSellAbi, functionName: "vaultId", blockNumber }),
        client.readContract({ address: candidate, abi: nftxSellAbi, functionName: "enableMint", blockNumber }),
        client.readContract({ address: candidate, abi: nftxSellAbi, functionName: "allowAllItems", blockNumber }),
        client.readContract({ address: candidate, abi: nftxSellAbi, functionName: "is1155", blockNumber }),
        client.readContract({ address: candidate, abi: nftxSellAbi, functionName: "mintFee", blockNumber }),
        client.readContract({ address: NFTX_V2_FACTORY, abi: nftxSellAbi, functionName: "isLocked", args: [1n], blockNumber }),
      ]);
      const registered = await client.readContract({
        address: NFTX_V2_FACTORY, abi: nftxSellAbi, functionName: "vault", args: [vaultId], blockNumber,
      });
      if (route.poolId !== `v2-${vaultId}` || !same(registered, candidate) || !same(asset, collection) || is1155 || mintFee > BASE) {
        throw new NftxSellUnavailable("The V2 vault or mint fee no longer matches the supported sell route.");
      }
      // A restricted vault is not a collection-wide offer.
      if (!enabled || !allItems || locked || mintFee === BASE) continue;
      const input = BASE - mintFee;
      const amounts = await client.readContract({
        address: SUSHI_ROUTER, abi: nftxSellAbi, functionName: "getAmountsOut", args: [input, [candidate, WETH]], blockNumber,
      });
      if (amounts.length !== 2 || amounts[0] !== input) throw new NftxSellUnavailable("The V2 sell quote did not match the mint proceeds.");
      if (amounts[1] === 0n) continue;
      if (!best || amounts[1]! > best.output) best = { vaultId, vault: candidate, mintFee, output: amounts[1]! };
    }
    if (!best) return remove(NFTX_V2_SELL_ID, NFTX_V2_SELL_ID_LEGACY);
    const quoted = event(NFTX_V2_SELL_ID, "v2", best.output, started, started + 90_000, {
      blockNumber: blockNumber.toString(), vaultId: best.vaultId.toString(), mintFeeTokenWei: best.mintFee.toString(),
      swapInputTokenWei: (BASE - best.mintFee).toString(),
      note: "One NFT; mint and swap fees included. Gas excluded. Ownership and approval still require a seller-specific check.",
    });
    return [...quoted, ...remove(NFTX_V2_SELL_ID_LEGACY)];
  } catch (error) {
    if (error instanceof NftxSellUnavailable) throw error;
    throw new NftxSellUnavailable("The NFTX V2 sell estimate could not be verified.");
  }
}

const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase() as Address);
const Uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/).refine((n) => BigInt(n) < 2n ** 256n);
const PoolId = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase());
const Collection = z.looseObject({ chainId: z.literal(1), address: AddressSchema, generation: z.literal("v4"), collectionToken: AddressSchema, poolId: PoolId, isInitialized: z.boolean() });
const Quote = z.looseObject({
  chainId: z.literal(1), type: z.literal("EXACT_INPUT"), tokenIn: AddressSchema, tokenOut: AddressSchema,
  amount: Uint, taker: AddressSchema, recipient: AddressSchema,
  input: z.looseObject({ token: AddressSchema, amount: Uint }),
  output: z.looseObject({ token: AddressSchema, amount: Uint, recipient: AddressSchema }),
  quote: z.looseObject({ blockNumber: Uint, route: z.array(z.array(z.looseObject({
    type: z.literal("v4-pool"), address: PoolId, fee: Uint,
    tokenIn: z.looseObject({ address: AddressSchema }), tokenOut: z.looseObject({ address: AddressSchema }),
  })).length(2)).length(1) }),
  expiresAt: z.string(),
});

async function readApi(env: Env, path: string, body?: unknown): Promise<unknown> {
  if (!env.NFTX_API_BASE) throw new NftxSellUnavailable("NFTX's quote API is not configured.");
  const response = await fetch(new URL(path, env.NFTX_API_BASE), {
    method: body === undefined ? "GET" : "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT),
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok || Number(response.headers.get("content-length")) > MAX_BYTES || !response.body) {
    await response.body?.cancel();
    throw new NftxSellUnavailable(`NFTX's sell estimate service answered ${response.status} or an invalid response.`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); throw new NftxSellUnavailable("NFTX's sell estimate response was oversized."); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return parseJsonLossless(new TextDecoder().decode(data));
}

/**
 * On a chain priced from the chain (Sepolia): one NFT deposited for one collection token, that
 * token sold to the pool for flETH (the V4Quoter's exact-input amount), unwrapped 1:1 by the Zap,
 * less the royalty the Zap pays out of it (the collection's ERC-2981 answer, as RoyaltyLib reads
 * it). `tokenId` prices that NFT's royalty; without one the estimate takes the larger answer for
 * tokens 0 and 1, so a collection-wide figure never overstates what a seller receives there.
 */
export async function fetchOnChainV4Sell(env: Env, chainId: number, collection: string, tokenId?: bigint): Promise<HubEvent[]> {
  const deployment = v4OnChain(chainId);
  if (!deployment || !/^0x[0-9a-fA-F]{40}$/.test(collection)) return [];
  const address = collection.toLowerCase() as Address;
  const started = Date.now();
  try {
    const client = await onChainClient(env, chainId);
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    await verifyDeployment(client, deployment, blockNumber);
    const pool = await readPool(client, deployment, address, blockNumber);
    if (!pool) return remove(NFTX_V4_SELL_ID);
    const gross = await quoteSellGross(client, deployment, pool, blockNumber);
    if (gross === null) return remove(NFTX_V4_SELL_ID);
    const royalties = await Promise.all((tokenId === undefined ? [0n, 1n] : [tokenId]).map(id => zapRoyalty(client, address, id, gross, blockNumber)));
    const royalty = royalties.reduce((a, b) => (b.amount > a.amount ? b : a));
    const net = gross - royalty.amount;
    if (net <= 0n) return remove(NFTX_V4_SELL_ID);
    return event(NFTX_V4_SELL_ID, "v4", net, started, started + 90_000, {
      blockNumber: blockNumber.toString(), depositFeeTokenWei: "0", swapInputTokenWei: BASE.toString(),
      grossWei: gross.toString(), royaltyFeeWei: royalty.amount.toString(), royaltyRecipient: royalty.recipient,
      ...(tokenId === undefined ? {} : { tokenId: tokenId.toString() }),
      poolId: pool.poolId, onChain: true,
      note: `One NFT; the pool's swap fee and the collection's royalty included. Gas excluded. Priced from the chain. ${deployment.notice}`,
    });
  } catch (error) {
    if (error instanceof NftxSellUnavailable) throw error;
    throw new NftxSellUnavailable("The NFTX V4 sell estimate could not be verified.");
  }
}

/** Feeless one-NFT deposit -> exact-input canonical swap -> ETH; no wallet. */
export async function fetchNftxV4Sell(env: Env, chainId: number, collection: string): Promise<HubEvent[]> {
  if (v4OnChain(chainId)) return fetchOnChainV4Sell(env, chainId, collection);
  if (!mainnet(chainId, collection)) return [];
  const started = Date.now();
  const collectionAddress = collection.toLowerCase() as Address;
  const route = nftxRoutesFor(chainId, collectionAddress, "sell").find((route) => route.version === "v4");
  const known = route ? {
    codeHash: route.collectionCodeHash,
    note: "One NFT; swap fees included, no deposit fee or ERC-2981 royalty for this verified collection. Gas excluded. Seller ownership and approval are not simulated.",
  } : ROYALTY_FREE[collectionAddress];
  if (!known) return remove(NFTX_V4_SELL_ID);
  try {
    const [client, raw] = await Promise.all([
      clientFor(env), readApi(env, `/v1/1/collections/${collectionAddress}`).catch((error: unknown) => {
        if (error instanceof NftxSellUnavailable && /answered 404/.test(error.message)) return null;
        throw error;
      }),
    ]);
    if (raw === null) return remove(NFTX_V4_SELL_ID);
    const parsed = Collection.parse(raw);
    if (parsed.address !== collectionAddress) throw new NftxSellUnavailable("NFTX returned a different collection for the sell estimate.");
    if (!parsed.isInitialized) return remove(NFTX_V4_SELL_ID);
    const tokenIn = parsed.collectionToken;
    if (route && tokenIn !== route.poolToken) throw new NftxSellUnavailable("NFTX returned a different collection token for the sell estimate.");
    const q = Quote.parse(await readApi(env, "/v1/1/swaps/quote", {
      type: "EXACT_INPUT", amount: BASE.toString(), tokenIn, tokenOut: ZERO,
      taker: TAKER, recipient: TAKER, slippageBps: 100,
    }));
    const [poolRoute, ethRoute] = q.quote.route[0]!;
    const expires = Date.parse(q.expiresAt);
    if (q.tokenIn !== tokenIn || q.input.token !== tokenIn || q.amount !== BASE.toString() || q.input.amount !== q.amount
      || q.tokenOut !== ZERO || q.output.token !== ZERO || q.taker !== TAKER || q.recipient !== TAKER || q.output.recipient !== TAKER
      || poolRoute!.address !== parsed.poolId || poolRoute!.tokenIn.address !== tokenIn || poolRoute!.tokenOut.address !== NFTX_V4_FLETH
      || ethRoute!.tokenIn.address !== NFTX_V4_FLETH || ethRoute!.tokenOut.address !== ZERO || ethRoute!.address !== ETH_FLETH_POOL || ethRoute!.fee !== "0"
      || !Number.isFinite(expires) || expires <= Date.now()) {
      throw new NftxSellUnavailable("NFTX's sell quote did not match the canonical route or has expired.");
    }
    const blockNumber = BigInt(q.quote.blockNumber);
    const implementationAddress = route?.implementation?.address as Address | undefined;
    const verifyPoolCode = route && !route.legacy;
    const [head, code, paused, token, locker, flETH, manager, poolCode, implementationCode, sunset] = await Promise.all([
      client.getBlockNumber({ cacheTime: 0 }), client.getCode({ address: collectionAddress, blockNumber }),
      client.readContract({ address: NFTX_V4_LOCKER, abi: nftxSellAbi, functionName: "paused", blockNumber }),
      client.readContract({ address: NFTX_V4_LOCKER, abi: nftxSellAbi, functionName: "collectionToken", args: [collectionAddress], blockNumber }),
      client.readContract({ address: NFTX_V4_ZAP, abi: nftxSellAbi, functionName: "locker", blockNumber }),
      client.readContract({ address: NFTX_V4_ZAP, abi: nftxSellAbi, functionName: "flETH", blockNumber }),
      client.readContract({ address: NFTX_V4_ZAP, abi: nftxSellAbi, functionName: "poolManager", blockNumber }),
      verifyPoolCode ? client.getCode({ address: tokenIn, blockNumber }) : undefined,
      verifyPoolCode && implementationAddress ? client.getCode({ address: implementationAddress, blockNumber }) : undefined,
      verifyPoolCode ? client.readContract({ address: NFTX_V4_LOCKER, abi: nftxSellAbi, functionName: "collectionSunset", args: [collectionAddress], blockNumber }) : false,
    ]);
    if (blockNumber > head || head - blockNumber > 5n || !code || keccak256(code) !== known.codeHash
      || (verifyPoolCode && (!poolCode || keccak256(poolCode) !== route.poolCodeHash
        || !implementationCode || keccak256(implementationCode) !== route.implementation?.codeHash))
      || !same(token, tokenIn) || !same(locker, NFTX_V4_LOCKER) || !same(flETH, NFTX_V4_FLETH) || !same(manager, UNISWAP_V4_MANAGER)) {
      throw new NftxSellUnavailable("NFTX's sell route, snapshot or collection royalty behavior could not be verified.");
    }
    if (paused || sunset || q.output.amount === "0") return remove(NFTX_V4_SELL_ID);
    // This is a display snapshot refreshed every minute, not the upstream
    // executable quote. Its expiry was checked on receipt; no quote ID or
    // calldata is reused, and selling still needs a fresh seller-specific quote.
    return event(NFTX_V4_SELL_ID, "v4", BigInt(q.output.amount), started, started + 90_000, {
      blockNumber: blockNumber.toString(), depositFeeTokenWei: "0",
      royaltyFeeWei: "0",
      swapInputTokenWei: BASE.toString(),
      note: known.note,
    });
  } catch (error) {
    if (error instanceof NftxSellUnavailable) throw error;
    throw new NftxSellUnavailable("The NFTX V4 sell estimate could not be verified.");
  }
}
