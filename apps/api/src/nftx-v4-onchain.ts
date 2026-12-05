// NFTX V4 on a chain where NFTX's quote service does not answer, priced from the chain itself.
//
// On Ethereum the engine prices NFTX V4 with NFTX's own quote service and checks each route
// against the rehearsal record (public/nftx-routes-data.js); none of that changes here. On the
// Sepolia test network NFTX's record service knows the pools but its quote service has no route
// (404 UNISWAP_NO_QUOTE, 4 December 2026), so a Sepolia site reads the pool from the chain:
// the Locker, NFTX's hook and Uniswap's StateView for the pool, and Uniswap's V4Quoter for every
// price, all at one block. Buying is NFTXZap.redeemFloorWithETH and selling NFTXZap.sellNFTForETH,
// the same calls as on Ethereum, simulated from the visitor's own account before they are offered.
//
// Only a chain in NFTX_V4_ON_CHAIN takes this path, and every read first checks that each contract
// still has the code recorded when it was vetted and is wired as it was
// (docs/contract-vetting-2026-12-05-sepolia-nftx.md, rule 6). Nothing here signs or sends.
//
// Measured on Sepolia at block 12,278,265 (5 December 2026): the V4Quoter's exact-output cost for
// one and two whole collection tokens (10,100,908,173,562,060 and 21,324,139,477,519,904 wei)
// equals NFTXZap.redeemFloorWithETH's simulated cost for one and two trees to the wei.
import { BaseError, ContractFunctionRevertedError, decodeAbiParameters, keccak256, parseAbi, type Address, type Hex } from "viem";
import { chainOf } from "../public/chains.js";
import { orderClient, wrongChainMessage } from "./chain.ts";
import type { Env } from "./env.ts";

export interface OnChainV4Deployment {
  chainId: number;
  locker: Address;
  zap: Address;
  hook: Address;
  flETH: Address;
  poolManager: Address;
  stateView: Address;
  quoter: Address;
  /** The implementation every collection token is a 44-byte clone of. */
  tokenImplementation: Address;
  /** keccak256 of each contract's runtime code when it was vetted. */
  codeHashes: Readonly<Record<string, Hex>>;
  /**
   * The gas a sale through the Zap is sent with, in basis points of the node's estimate. The Zap
   * pays a royalty with a call capped at 50,000 gas (RoyaltyLib.PAY_GAS_LIMIT); on a fork a sale
   * sent with exactly eth_estimateGas's figure ran out of gas inside that payment
   * (sepolia-round/pools/NOTES.md, Part 2), so the wallet is given a limit 30% above it.
   */
  saleGasBps: bigint;
  /** What a page says of this deployment beside its prices, in the site's own words. */
  notice: string;
}

const SEPOLIA_DEPLOYMENT: OnChainV4Deployment = Object.freeze({
  chainId: 11155111,
  locker: "0xb4c5b5235b98114e9dc227b54e088c11680b2385",
  zap: "0x000000144106c1bfc69fbbd04d56220e1a0a9a3c",
  hook: "0xaa49adadd33c5e953b645567afb10cbbba63afc4",
  flETH: "0xb8a21a638e2199d0f6f45273eb0cd286f14a9b73",
  poolManager: "0xe03a1074c86cfedd5c142c4f04f1a1536e203543",
  stateView: "0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c",
  quoter: "0x61b3f2011a92d183c7dbadbda940a7555ccf9227",
  tokenImplementation: "0x901124cb73e1e996280f9d763c7ec8bb3d764ba6",
  // Read on 4 December 2026 and again on 5 December 2026 at block 12,278,275, unchanged.
  codeHashes: Object.freeze({
    "0xb4c5b5235b98114e9dc227b54e088c11680b2385": "0x98b2db91428b5d26c35f24445486df5ad59c5c5a1f10eaa870df763e67932149",
    "0x000000144106c1bfc69fbbd04d56220e1a0a9a3c": "0x2ed818d747f53505520ae77b25ceb160f389468a668ebbd5b122670ebc0f5fe6",
    "0xaa49adadd33c5e953b645567afb10cbbba63afc4": "0xfd1a6498337feb2d89c6a5083f09729755d9172e4ec7db2b7b0f03b1eaf544fc",
    "0xb8a21a638e2199d0f6f45273eb0cd286f14a9b73": "0x986d0324180570b835e675f71601de561cd1468410bd46c97eeb0018e67d0129",
    "0xe03a1074c86cfedd5c142c4f04f1a1536e203543": "0x09930125a49f5b95caf8052991cc14d1240dca8b43f42b899115b86867e4bce1",
    "0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c": "0xaaed3db8eb8ebde8014ce4c8a3938496687f4c6374e17a7d735288f6c65ceb9e",
    "0x61b3f2011a92d183c7dbadbda940a7555ccf9227": "0xf481a751ac453d40c46d12360b85b05472028c1b113ab63749d69a5f8b0e47d1",
    "0x901124cb73e1e996280f9d763c7ec8bb3d764ba6": "0xf49b5ce7fdeadb9605ef383ec4e80e469e9959a14a03f85ade6fa2ed77aab497",
  } as Record<string, Hex>),
  saleGasBps: 13_000n,
  notice: "This pool is on NFTX's test deployment on the Sepolia test network. NFTX can change or pause it, and sales into it can fail if its test ether runs out.",
}) as OnChainV4Deployment;

/** The chains whose NFTX V4 pools are priced from the chain. Ethereum is not one of them. */
export const NFTX_V4_ON_CHAIN: Readonly<Record<number, OnChainV4Deployment>> = Object.freeze({ 11155111: SEPOLIA_DEPLOYMENT });

/** This chain's on-chain NFTX V4 deployment, or null (Ethereum, Ink and any other chain). */
export function v4OnChain(chainId: number | undefined): OnChainV4Deployment | null {
  if (typeof chainId !== "number" || !Object.hasOwn(NFTX_V4_ON_CHAIN, chainId)) return null;
  // The chain module says the same, so the browser (capabilities.js) and the server agree.
  if (chainOf(chainId)?.nftxV4OnChain !== true) return null;
  return NFTX_V4_ON_CHAIN[chainId] ?? null;
}

export class OnChainV4Unavailable extends Error { override name = "OnChainV4Unavailable"; }

export const onChainV4Abi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function paused() view returns (bool)",
  "function implementation() view returns (address)",
  "function tokenImplementation() view returns (address)",
  "function collectionToken(address) view returns (address)",
  "function collectionInitialized(address) view returns (bool)",
  "function collectionSunset(address) view returns (bool)",
  "function isListing(address,uint256) view returns (bool)",
  "function nativeToken() view returns (address)",
  "function poolManager() view returns (address)",
  "function locker() view returns (address)",
  "function flETH() view returns (address)",
  "function getCollectionPoolKey(address) view returns (bytes)",
  "function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)",
  "function getLiquidity(bytes32) view returns (uint128)",
  // Not view functions on chain (they revert internally to report a quote), but only ever read with eth_call here.
  "function quoteExactOutputSingle(QuoteParams params) view returns (uint256 amountIn, uint256 gasEstimate)",
  "function quoteExactInputSingle(QuoteParams params) view returns (uint256 amountOut, uint256 gasEstimate)",
  "function balanceOf(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function tokenOfOwnerByIndex(address,uint256) view returns (uint256)",
  "function supportsInterface(bytes4) view returns (bool)",
  "function royaltyInfo(uint256,uint256) view returns (address,uint256)",
]);

const BASE = 10n ** 18n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Multicall3, at the same address on every chain here. */
const MULTICALL3: Address = "0xca11bde05977b3631167028862be2a173976ca11";
/** The most NFTs one pool's inventory read lists. */
export const MAX_ON_CHAIN_INVENTORY = 2_000;
const INVENTORY_BATCH = 200;
/** A collection token's whole runtime code: Solady's LibClone minimal proxy of the implementation. */
const cloneCode = (implementation: Address) => `0x3d3d3d3d363d3d37363d73${implementation.slice(2).toLowerCase()}5af43d3d93803e602a57fd5bf3`;

export type OnChainClient = ReturnType<typeof orderClient>;

/** A client for this chain that refuses an RPC answering for another chain. */
export async function onChainClient(env: Pick<Env, "RPC_URL" | "READ_RPC_URL">, chainId: number): Promise<OnChainClient> {
  const client = orderClient(env, chainId);
  if (await client.getChainId() !== chainId) throw new OnChainV4Unavailable(wrongChainMessage(chainId));
  return client;
}

/**
 * Fails unless every contract has the code recorded when it was vetted, and the deployment is
 * wired as it was: the Locker not paused and pointing at the hook and token implementation, the
 * hook on this flETH and pool manager, the Zap on this Locker, flETH and pool manager.
 */
export async function verifyDeployment(client: OnChainClient, d: OnChainV4Deployment, blockNumber: bigint): Promise<void> {
  const at = { blockNumber };
  const read = (address: Address, functionName: "paused" | "implementation" | "tokenImplementation" | "nativeToken" | "poolManager" | "locker" | "flETH") =>
    client.readContract({ ...at, address, abi: onChainV4Abi, functionName }) as Promise<unknown>;
  const addresses = Object.keys(d.codeHashes) as Address[];
  const [codes, paused, implementation, tokenImplementation, native, hookManager, zapLocker, zapFlETH, zapManager] = await Promise.all([
    Promise.all(addresses.map(address => client.getCode({ ...at, address }))),
    read(d.locker, "paused"), read(d.locker, "implementation"), read(d.locker, "tokenImplementation"),
    read(d.hook, "nativeToken"), read(d.hook, "poolManager"),
    read(d.zap, "locker"), read(d.zap, "flETH"), read(d.zap, "poolManager"),
  ]);
  addresses.forEach((address, i) => {
    const code = codes[i];
    if (!code || code === "0x" || keccak256(code) !== d.codeHashes[address]) {
      throw new OnChainV4Unavailable("An NFTX contract's code changed since it was vetted, so its pool is not offered.");
    }
  });
  if (paused !== false) throw new OnChainV4Unavailable("NFTX's Locker is paused, so its pools cannot be traded now.");
  const wired = [[implementation, d.hook], [tokenImplementation, d.tokenImplementation], [native, d.flETH], [hookManager, d.poolManager],
    [zapLocker, d.locker], [zapFlETH, d.flETH], [zapManager, d.poolManager]] as const;
  if (wired.some(([value, expected]) => typeof value !== "string" || !same(value, expected))) {
    throw new OnChainV4Unavailable("NFTX's contracts are wired differently from when they were vetted, so the pool is not offered.");
  }
}

export interface OnChainPool {
  collection: Address;
  collectionToken: Address;
  poolKey: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
  poolId: Hex;
  /** True when the collection token is currency0, so buying it swaps currency1 (flETH) for currency0. */
  tokenIsCurrency0: boolean;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  /** One whole collection token at the pool's spot price, in flETH (1:1 with ether), before fees. */
  spotWei: bigint;
}

/**
 * The collection's pool, or null when the Locker has none initialized for it (or has sunset it).
 * The pool key comes from NFTX's own hook and must pair this collection's token with flETH under
 * that hook; its id is the keccak256 of the key, as the pool manager names it.
 */
export async function readPool(client: OnChainClient, d: OnChainV4Deployment, collection: string, blockNumber: bigint): Promise<OnChainPool | null> {
  const at = { blockNumber };
  const address = collection.toLowerCase() as Address;
  const [initialized, sunset, token] = await Promise.all([
    client.readContract({ ...at, address: d.locker, abi: onChainV4Abi, functionName: "collectionInitialized", args: [address] }),
    client.readContract({ ...at, address: d.locker, abi: onChainV4Abi, functionName: "collectionSunset", args: [address] }),
    client.readContract({ ...at, address: d.locker, abi: onChainV4Abi, functionName: "collectionToken", args: [address] }),
  ]);
  if (!initialized || sunset || /^0x0{40}$/i.test(token)) return null;
  const [keyBytes, tokenCode] = await Promise.all([
    client.readContract({ ...at, address: d.hook, abi: onChainV4Abi, functionName: "getCollectionPoolKey", args: [address] }),
    client.getCode({ ...at, address: token }),
  ]);
  if (tokenCode?.toLowerCase() !== cloneCode(d.tokenImplementation)) throw new OnChainV4Unavailable("The collection's NFTX token is not the Locker's own token contract.");
  let key: OnChainPool["poolKey"];
  try {
    const [currency0, currency1, fee, tickSpacing, hooks] = decodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], keyBytes);
    key = { currency0: currency0.toLowerCase() as Address, currency1: currency1.toLowerCase() as Address, fee, tickSpacing, hooks: hooks.toLowerCase() as Address };
  } catch { throw new OnChainV4Unavailable("NFTX's hook returned an unreadable pool key."); }
  const tokenIsCurrency0 = same(key.currency0, token) && same(key.currency1, d.flETH);
  if (!same(key.hooks, d.hook) || (!tokenIsCurrency0 && !(same(key.currency1, token) && same(key.currency0, d.flETH)))) {
    throw new OnChainV4Unavailable("NFTX's pool key does not pair this collection's token with flETH.");
  }
  const poolId = keccak256(keyBytes);
  const [slot0, liquidity] = await Promise.all([
    client.readContract({ ...at, address: d.stateView, abi: onChainV4Abi, functionName: "getSlot0", args: [poolId] }),
    client.readContract({ ...at, address: d.stateView, abi: onChainV4Abi, functionName: "getLiquidity", args: [poolId] }),
  ]);
  const sqrtPriceX96 = slot0[0];
  if (sqrtPriceX96 === 0n) return null;
  const q192 = 2n ** 192n;
  const spotWei = tokenIsCurrency0 ? (sqrtPriceX96 * sqrtPriceX96 * BASE) / q192 : (BASE * q192) / (sqrtPriceX96 * sqrtPriceX96);
  return { collection: address, collectionToken: token.toLowerCase() as Address, poolKey: key, poolId, tokenIsCurrency0, sqrtPriceX96, liquidity, spotWei };
}

/** Only the quoter's own revert means the pool cannot fill an amount; a transport fault stays a fault. */
function reverted(error: unknown): boolean {
  return error instanceof BaseError && error.walk(cause => cause instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError;
}

/**
 * The flETH (so ether, wrapped 1:1 by the Zap) that buying `count` whole collection tokens costs,
 * fees and price impact included, as NFTXZap.redeemFloorWithETH would pay it. Null when the pool
 * cannot supply that many.
 */
export async function quoteBuy(client: OnChainClient, d: OnChainV4Deployment, pool: OnChainPool, count: number, blockNumber: bigint): Promise<bigint | null> {
  try {
    const [amountIn] = await client.readContract({
      blockNumber, address: d.quoter, abi: onChainV4Abi, functionName: "quoteExactOutputSingle",
      args: [{ poolKey: pool.poolKey, zeroForOne: !pool.tokenIsCurrency0, exactAmount: BigInt(count) * BASE, hookData: "0x" }],
    });
    return amountIn > 0n ? amountIn : null;
  } catch (error) {
    if (reverted(error)) return null;
    throw error;
  }
}

/** The flETH one whole collection token sells for, before any royalty. Null when the pool cannot take it. */
export async function quoteSellGross(client: OnChainClient, d: OnChainV4Deployment, pool: OnChainPool, blockNumber: bigint): Promise<bigint | null> {
  try {
    const [amountOut] = await client.readContract({
      blockNumber, address: d.quoter, abi: onChainV4Abi, functionName: "quoteExactInputSingle",
      args: [{ poolKey: pool.poolKey, zeroForOne: pool.tokenIsCurrency0, exactAmount: BASE, hookData: "0x" }],
    });
    return amountOut > 0n ? amountOut : null;
  } catch (error) {
    if (reverted(error)) return null;
    throw error;
  }
}

/**
 * The royalty the Zap pays out of a one-NFT sale of `tokenId` for `gross`, as NFTX's RoyaltyLib
 * works it out: the collection's ERC-2981 answer, nothing when it cannot be read or names nobody,
 * and never more than the sale.
 */
export async function zapRoyalty(client: OnChainClient, collection: Address, tokenId: bigint, gross: bigint, blockNumber: bigint): Promise<{ amount: bigint; recipient: Address | null }> {
  try {
    const [recipient, amount] = await client.readContract({ blockNumber, address: collection, abi: onChainV4Abi, functionName: "royaltyInfo", args: [tokenId, gross] });
    if (/^0x0{40}$/i.test(recipient) || amount === 0n) return { amount: 0n, recipient: null };
    return { amount: amount > gross ? gross : amount, recipient: recipient.toLowerCase() as Address };
  } catch (error) {
    if (reverted(error)) return { amount: 0n, recipient: null };
    throw error;
  }
}

/**
 * The NFTs the pool can deliver: those the Locker holds that are not NFTX listings, ascending.
 * Read from the collection's own enumeration when it has one; otherwise `candidates` (NFTX's
 * record of the pool's custody) are each checked with ownerOf. Either way at one block.
 */
export async function poolInventory(client: OnChainClient, d: OnChainV4Deployment, collection: string, blockNumber: bigint, candidates?: () => Promise<string[]>): Promise<bigint[]> {
  const at = { blockNumber };
  const address = collection.toLowerCase() as Address;
  const multicall = <T>(contracts: readonly unknown[]) => client.multicall({ ...at, contracts: contracts as never, allowFailure: false, multicallAddress: MULTICALL3 }) as Promise<T[]>;
  const inBatches = async <T, R>(items: T[], call: (batch: T[]) => Promise<R[]>) => {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += INVENTORY_BATCH) out.push(...await call(items.slice(i, i + INVENTORY_BATCH)));
    return out;
  };
  const enumerable = await client.readContract({ ...at, address, abi: onChainV4Abi, functionName: "supportsInterface", args: ["0x780e9d63"] }).catch(() => false);
  let held: bigint[];
  if (enumerable === true) {
    const count = await client.readContract({ ...at, address, abi: onChainV4Abi, functionName: "balanceOf", args: [d.locker] });
    if (count > BigInt(MAX_ON_CHAIN_INVENTORY)) throw new OnChainV4Unavailable("The NFTX pool holds more NFTs than this site reads.");
    held = await inBatches(Array.from({ length: Number(count) }, (_, i) => BigInt(i)), batch => multicall<bigint>(batch.map(index => ({
      address, abi: onChainV4Abi, functionName: "tokenOfOwnerByIndex", args: [d.locker, index],
    }))));
  } else {
    if (!candidates) throw new OnChainV4Unavailable("This collection cannot list the pool's NFTs from the chain.");
    const ids = [...new Set((await candidates()).map(id => BigInt(id)))].slice(0, MAX_ON_CHAIN_INVENTORY);
    const owners = await inBatches(ids, batch => multicall<Address>(batch.map(id => ({ address, abi: onChainV4Abi, functionName: "ownerOf", args: [id] }))));
    held = ids.filter((_, i) => same(owners[i]!, d.locker));
  }
  const listed = await inBatches(held, batch => multicall<boolean>(batch.map(id => ({
    address: d.locker, abi: onChainV4Abi, functionName: "isListing", args: [address, id],
  }))));
  return held.filter((_, i) => listed[i] === false).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
