import { chainOf } from "../public/chains.js";
import { shownCurrency } from "../public/chains.js";
import { readRetryFetch, wrongChainMessage } from "./chain.ts";
import { parseJsonLossless } from "@hub/shared";
import { createPublicClient, decodeFunctionResult, encodeFunctionData, http, keccak256, parseAbi, type Address, type Hex } from "viem";
import { z } from "zod";
import { nftxRoutesFor } from "../public/nftx-routes.js";
import { type Env, rpcFor } from "./env.ts";
import { OnChainV4Unavailable, onChainV4Abi, quoteBuy, readPool, verifyDeployment, v4OnChain } from "./nftx-v4-onchain.ts";

/**
 * Rehearsed Ethereum purchase routes, using the already
 * deployed NFTX zaps. No signer, approvals, balance overrides or broadcasting.
 *
 * V2: official nftxjs v2 address book and NFTXMarketplaceZap.buyAndRedeem.
 * V4: docs.nftx.io/contracts/{addresses,zap}.md and the verified NFTXZap
 * source at eth.blockscout.com/address/0x000000144106c1bfc69fbbd04d56220e1a0a9a3c.
 * The V4 API's generic ERC20 quote is only a starting estimate. The returned
 * transaction redeems the selected NFTs, and its actual-buyer eth_call must
 * succeed before a caller receives it.
 */
export const SPACE_POGGERS = "0x4a8b01e437c65fa8612e8b699266c0e0a98ff65c";
export const POGGERS_V2_VAULT = "0x9a09eec78998924c24b287f0576253ffa9e87c21";
export const POGGERS_V4_TOKEN = "0x107c7f4c06ed0e88c0b958ed51701094ad012681";
export const NFTX_V2_ZAP = "0x0fc584529a2aefa997697fafacba5831fac0c22d";
export const NFTX_V4_ZAP = "0x000000144106c1bfc69fbbd04d56220e1a0a9a3c";
export const NFTX_V4_LOCKER = "0xb4c5b5235b98114e9dc227b54e088c11680b2385";
export const NFTX_V4_FLETH = "0x000000000bb1f9944965c64066d10038a84f9af2";
export const UNISWAP_V4_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
export const NFTX_V2_FACTORY = "0xbe86f647b167567525ccaafcd6f881f1ee558216";
export const SUSHI_ROUTER = "0xd9e1ce17f2641f24ae83637ab66a2cca9c378b9f";
export const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO = "0x0000000000000000000000000000000000000000";
const BASE = 10n ** 18n;
const MAX_UINT256 = 2n ** 256n - 1n;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 12_000;
const QUOTE_LIFETIME_MS = 30_000;

export const purchasesAbi = parseAbi([
  "function vault(uint256) view returns (address)",
  "function vaultFees(uint256) view returns (uint256,uint256,uint256,uint256,uint256)",
  "function assetAddress() view returns (address)",
  "function enableTargetRedeem() view returns (bool)",
  "function enableRandomRedeem() view returns (bool)",
  "function allHoldings() view returns (uint256[])",
  "function nftxFactory() view returns (address)",
  "function sushiRouter() view returns (address)",
  "function WETH() view returns (address)",
  "function getAmountsIn(uint256,address[]) view returns (uint256[])",
  "function buyAndRedeem(uint256,uint256,uint256[],address[],address) payable",
  "function ownerOf(uint256) view returns (address)",
  "function paused() view returns (bool)",
  "function collectionSunset(address) view returns (bool)",
  "function locker() view returns (address)",
  "function flETH() view returns (address)",
  "function poolManager() view returns (address)",
  "function collectionToken(address) view returns (address)",
  "function isListing(address,uint256) view returns (bool)",
  "function redeemFloorWithETH(address,uint256[],uint256) payable returns (uint256)",
]);

export class PurchaseInvalidRequest extends Error { override name = "PurchaseInvalidRequest"; }
export class PurchaseUnavailable extends Error { override name = "PurchaseUnavailable"; }
export class PurchaseSelectionUnavailable extends PurchaseUnavailable { override name = "PurchaseSelectionUnavailable"; }
export class PurchaseSimulationFailed extends Error { override name = "PurchaseSimulationFailed"; }

/** A simulated Seaport quote stops at the first included signed order's end time. */
export function seaportQuoteExpiry(started: number, signedEndTimes: (string | bigint)[]): number {
  let expiresAt = BigInt(started + QUOTE_LIFETIME_MS);
  for (const seconds of signedEndTimes) {
    const endMs = BigInt(seconds) * 1000n;
    if (endMs < expiresAt) expiresAt = endMs;
  }
  if (BigInt(Date.now()) >= expiresAt) {
    throw new PurchaseUnavailable("The purchase quote expired while it was checked. Request a new quote.");
  }
  return Number(expiresAt);
}

const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase() as Address);
const Uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/).pipe(z.string().refine((s) => BigInt(s) <= MAX_UINT256));
const Buyer = AddressSchema.refine((s) => s !== ZERO, "The buyer cannot be the zero address.");
const Input = z.object({
  // Ethereum, or a chain whose NFTX V4 pools are priced from the chain (Sepolia, nftx-v4-onchain.ts).
  chainId: z.union([z.literal(1), z.number().int().refine((id) => v4OnChain(id) !== null)]),
  collection: AddressSchema,
  poolId: z.string().regex(/^(v4|v2-(0|[1-9][0-9]{0,5}))$/),
  tokenIds: z.array(Uint).max(10).refine((ids) => new Set(ids).size === ids.length),
  /** A V2 random redeem: this many NFTs, chosen by the vault, with no token IDs named. */
  random: z.number().int().min(1).max(10).optional(),
  buyer: Buyer,
  slippageBps: z.number().int().min(0).max(500),
  maxValueWei: Uint.pipe(z.string().refine((s) => BigInt(s) > 0n)).optional(),
}).refine((input) => input.random === undefined ? input.tokenIds.length > 0 : input.tokenIds.length === 0 && input.poolId !== "v4");

export interface PurchaseTransaction {
  chainId: number;
  to: Hex;
  data: Hex;
  value: string;
}

export interface NftxPurchaseInput {
  chainId: number;
  collection: string;
  poolId: string;
  tokenIds: string[];
  /** V2 only: buy this many random NFTs from the vault instead of named ones. */
  random?: number;
  buyer: string;
  slippageBps: number;
  maxValueWei?: string;
}

export interface PurchaseQuote {
  transaction: PurchaseTransaction;
  quotedValueWei: string;
  maximumValueWei: string;
  /** Unix milliseconds. This is an application expiry, not an on-chain deadline. */
  expiresAt: number;
  simulation: { blockNumber: string; ok: true };
  /** The deployed zaps expose no verified hub-fee parameter. */
  feeWei: "0";
  label: string;
}

export async function rpcClient(env: Env, chainId = 1) {
  const endpoint = rpcFor(env, chainId);
  if (!endpoint) throw new PurchaseUnavailable(chainId === 1 ? "An Ethereum RPC is required to prepare a purchase." : `An RPC for the ${chainOf(chainId)?.name ?? `chain ${chainId}`} is required to prepare a purchase.`);
  const client = createPublicClient({
    transport: http(endpoint.url, { retryCount: 0, timeout: TIMEOUT_MS, maxResponseBodySize: MAX_BYTES, ...(readRetryFetch(chainId) ? { fetchFn: readRetryFetch(chainId) } : {}) }),
  });
  if (await client.getChainId() !== chainId) {
    throw new PurchaseUnavailable(chainId === 1 ? "The configured RPC is not Ethereum mainnet." : wrongChainMessage(chainId));
  }
  return client;
}
type Client = Awaited<ReturnType<typeof rpcClient>>;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function knownError(error: unknown): error is PurchaseInvalidRequest | PurchaseUnavailable | PurchaseSimulationFailed {
  return error instanceof PurchaseInvalidRequest || error instanceof PurchaseUnavailable || error instanceof PurchaseSimulationFailed;
}

/** Preserve structured errors, never return upstream URLs or credentials. */
function upstreamFailure(error: unknown): never {
  if (knownError(error)) throw error;
  throw new PurchaseUnavailable("Purchase data could not be verified. Refresh the selection and try again.");
}

// A purchase on an order-book chain (public/chains.js): Ethereum, or the Sepolia test network for the site's own listings.
const TransactionSchema = z.object({
  chainId: z.union([z.literal(1), z.literal(11155111)]),
  to: AddressSchema.refine((s) => s !== ZERO),
  data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).max(200_002).transform((s) => s as Hex),
  value: Uint,
});

async function simulateAt(client: Client, buyer: Address, transaction: PurchaseTransaction, blockNumber: bigint, observation = false): Promise<Hex> {
  const value = BigInt(transaction.value);
  const call = { account: buyer, to: transaction.to, data: transaction.data, value, blockNumber };
  // A public opportunity quote is followed by an atomic simulation with a
  // simulation-only sender. Actual wallet quotes still check real funding.
  if (observation) {
    const result = await client.call({ ...call, stateOverride: [{ address: buyer, balance: value }] });
    return result.data ?? "0x";
  }
  const balance = await client.getBalance({ address: buyer, blockNumber });
  if (balance < value) throw new PurchaseSimulationFailed(`The wallet does not have enough ${shownCurrency("ETH")} for the purchase maximum.`);
  try {
    // Every production simulation uses the real buyer's state and balance.
    const [result, gas, gasPrice] = await Promise.all([
      client.call(call),
      client.estimateGas(call),
      client.getGasPrice(),
    ]);
    if (gas <= 0n || gasPrice <= 0n) throw new PurchaseSimulationFailed("A gas estimate could not be verified.");
    // Reserve 20% extra gas units at twice the current gas price. The wallet
    // still chooses fees; this check is not a guarantee against fee changes.
    const reserve = ((gas * 120n + 99n) / 100n) * gasPrice * 2n;
    if (balance < value + reserve) throw new PurchaseSimulationFailed(`The wallet needs more ${shownCurrency("ETH")} to cover the purchase maximum and gas.`);
    return result.data ?? "0x";
  } catch (error) {
    if (error instanceof PurchaseSimulationFailed) throw error;
    throw new PurchaseSimulationFailed("This purchase did not simulate successfully for the connected wallet. The NFT or price may have changed.");
  }
}

/** Shared actual-buyer check for already-validated NFTX or Seaport calldata. */
export async function simulatePurchase(env: Env, buyerAddress: string, transaction: PurchaseTransaction,
  checkAtBlock?: (client: Client, blockNumber: bigint) => Promise<void>): Promise<{ blockNumber: string; ok: true }> {
  const buyer = Buyer.safeParse(buyerAddress);
  const parsed = TransactionSchema.safeParse(transaction);
  if (!buyer.success || !parsed.success) throw new PurchaseInvalidRequest("A valid Ethereum buyer and transaction are required.");
  try {
    const client = await rpcClient(env, parsed.data.chainId);
    const blockNumber = await client.getBlockNumber();
    if (checkAtBlock) await checkAtBlock(client, blockNumber);
    await simulateAt(client, buyer.data, parsed.data, blockNumber);
    return { blockNumber: blockNumber.toString(), ok: true };
  } catch (error) { return upstreamFailure(error); }
}

function maximum(quoted: bigint, input: z.infer<typeof Input>): bigint {
  if (quoted <= 0n || quoted > MAX_UINT256) throw new PurchaseUnavailable("The venue did not provide a valid purchase price.");
  const value = (quoted * (10_000n + BigInt(input.slippageBps)) + 9_999n) / 10_000n;
  if (value > MAX_UINT256) throw new PurchaseUnavailable("The purchase price exceeds the supported amount.");
  if (input.maxValueWei !== undefined && value > BigInt(input.maxValueWei)) {
    throw new PurchaseSelectionUnavailable("The new purchase maximum exceeds the amount you accepted. Review a fresh quote.");
  }
  return value;
}

async function checkOwners(client: Client, collection: Address, ids: bigint[], owner: Address, blockNumber: bigint): Promise<void> {
  const owners = await Promise.all(ids.map((id) => client.readContract({
    address: collection, abi: purchasesAbi, functionName: "ownerOf", args: [id], blockNumber,
  })));
  if (owners.some((address) => !same(address, owner))) throw new PurchaseSelectionUnavailable("A selected NFT is no longer in this pool. Refresh the collection.");
}

export async function quoteV2(client: Client, input: z.infer<typeof Input>, blockNumber: bigint, observation = false) {
  const route = nftxRoutesFor(input.chainId, input.collection, "buy").find((route) => route.poolId === input.poolId && route.version === "v2");
  if (!route) throw new PurchaseInvalidRequest("This NFTX V2 purchase route is unavailable.");
  // V2 vaults are upgradeable. A V2 buy is checked against its recorded code
  // only on the sell side so far, so only the reviewed legacy route (Space
  // Poggers) may buy until the same pins are added here (review of PR #31).
  if (!route.legacy) throw new PurchaseInvalidRequest("This NFTX V2 purchase route is unavailable.");
  const vaultId = BigInt(route.poolId.slice(3));
  const poolToken = route.poolToken as Address;
  const ids = input.tokenIds.map(BigInt);
  // A random redeem names no NFTs: the vault picks them. The same zap call
  // (buyAndRedeem) with an empty ID list, paying the random redeem fee.
  const random = input.random !== undefined;
  const count = random ? BigInt(input.random!) : BigInt(ids.length);
  const [vault, asset, enabled, holdings, factory, router, weth, fees] = await Promise.all([
    client.readContract({ address: NFTX_V2_FACTORY, abi: purchasesAbi, functionName: "vault", args: [vaultId], blockNumber }),
    client.readContract({ address: poolToken, abi: purchasesAbi, functionName: "assetAddress", blockNumber }),
    client.readContract({ address: poolToken, abi: purchasesAbi, functionName: random ? "enableRandomRedeem" : "enableTargetRedeem", blockNumber }),
    client.readContract({ address: poolToken, abi: purchasesAbi, functionName: "allHoldings", blockNumber }),
    client.readContract({ address: NFTX_V2_ZAP, abi: purchasesAbi, functionName: "nftxFactory", blockNumber }),
    client.readContract({ address: NFTX_V2_ZAP, abi: purchasesAbi, functionName: "sushiRouter", blockNumber }),
    client.readContract({ address: NFTX_V2_ZAP, abi: purchasesAbi, functionName: "WETH", blockNumber }),
    client.readContract({ address: NFTX_V2_FACTORY, abi: purchasesAbi, functionName: "vaultFees", args: [vaultId], blockNumber }),
  ]);
  if (!same(vault, poolToken) || !same(asset, input.collection) || !same(factory, NFTX_V2_FACTORY) || !same(router, SUSHI_ROUTER) || !same(weth, WETH)) {
    throw new PurchaseUnavailable("The NFTX V2 contract configuration did not match the verified purchase route.");
  }
  if (random) {
    if (!enabled || holdings.length > 20_000 || BigInt(holdings.length) < count) {
      throw new PurchaseUnavailable(`This V2 vault cannot redeem ${count} random NFTs right now. Refresh the collection.`);
    }
  } else {
    if (!enabled || holdings.length > 20_000 || ids.some((id) => !holdings.includes(id))) {
      throw new PurchaseSelectionUnavailable("A selected NFT is unavailable for targeted redemption from this V2 vault.");
    }
    await checkOwners(client, input.collection, ids, poolToken, blockNumber);
  }
  // vaultFees: mint, random redeem, target redeem, random swap, target swap.
  const redeemFee = random ? fees[1] : fees[2];
  if (redeemFee > BASE) throw new PurchaseUnavailable("The V2 redemption fee exceeds the supported range.");
  const needed = count * (BASE + redeemFee);
  const amounts = await client.readContract({
    address: SUSHI_ROUTER, abi: purchasesAbi, functionName: "getAmountsIn", args: [needed, [WETH, poolToken]], blockNumber,
  });
  if (amounts.length !== 2 || amounts[1] !== needed) throw new PurchaseUnavailable("The V2 swap quote did not match the required redemption tokens.");
  const quoted = amounts[0]!;
  const max = maximum(quoted, input);
  const transaction: PurchaseTransaction = {
    chainId: 1, to: NFTX_V2_ZAP, value: max.toString(),
    data: encodeFunctionData({
      abi: purchasesAbi, functionName: "buyAndRedeem", args: [vaultId, count, ids, [WETH, poolToken], input.buyer],
    }),
  };
  await simulateAt(client, input.buyer, transaction, blockNumber, observation);
  return { transaction, quotedValueWei: quoted.toString(), maximumValueWei: max.toString() };
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_BYTES || !response.body) {
    await response.body?.cancel();
    throw new PurchaseUnavailable("The quote service returned an invalid response.");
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
        throw new PurchaseUnavailable("The quote service returned an oversized response.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return parseJsonLossless(new TextDecoder().decode(bytes));
}

const V4Estimate = z.looseObject({
  chainId: z.literal(1), type: z.literal("EXACT_OUTPUT"),
  tokenIn: AddressSchema, tokenOut: AddressSchema, amount: Uint, taker: AddressSchema,
  recipient: AddressSchema.nullish(),
  input: z.looseObject({ token: AddressSchema, amount: Uint }),
  output: z.looseObject({ token: AddressSchema, amount: Uint, recipient: AddressSchema.nullish() }),
  expiresAt: z.string(),
});

async function estimateV4(env: Env, input: z.infer<typeof Input>, poolToken: Address): Promise<{ quoted: bigint; expiresAt: number }> {
  if (!env.NFTX_API_BASE) throw new PurchaseUnavailable("NFTX's quote API is not configured.");
  const needed = (BigInt(input.tokenIds.length) * BASE).toString();
  const response = await fetch(new URL("/v1/1/swaps/quote", env.NFTX_API_BASE), {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      type: "EXACT_OUTPUT", amount: needed, tokenIn: ZERO, tokenOut: poolToken,
      taker: input.buyer, recipient: input.buyer, slippageBps: input.slippageBps,
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new PurchaseUnavailable(`NFTX's quote service answered ${response.status}. Try again shortly.`);
  }
  const parsed = V4Estimate.safeParse(await boundedJson(response));
  if (!parsed.success) throw new PurchaseUnavailable("NFTX returned an invalid swap estimate.");
  const q = parsed.data;
  const expiresAt = Date.parse(q.expiresAt);
  if (q.tokenIn !== ZERO || q.input.token !== ZERO || q.tokenOut !== poolToken || q.output.token !== poolToken ||
      q.amount !== needed || q.output.amount !== needed || q.taker !== input.buyer ||
      (q.recipient != null && q.recipient !== input.buyer) || (q.output.recipient != null && q.output.recipient !== input.buyer) ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new PurchaseUnavailable("NFTX's swap estimate does not match this purchase or has expired.");
  }
  return { quoted: BigInt(q.input.amount), expiresAt };
}

/**
 * A V4 purchase on a chain priced from the chain (Sepolia): the deployment's code and wiring as
 * vetted, the collection's pool from NFTX's Locker and hook, each chosen NFT held by the Locker
 * and not an NFTX listing, the cost from Uniswap's V4Quoter, and then NFTXZap.redeemFloorWithETH
 * simulated from the buyer at the same block. The Zap's own figure must be the quoter's to the
 * wei, and a second simulation of the same call must leave every chosen NFT with the buyer.
 */
async function quoteOnChainV4(client: Client, input: z.infer<typeof Input>, blockNumber: bigint, observation: boolean) {
  const deployment = v4OnChain(input.chainId);
  if (!deployment) throw new PurchaseInvalidRequest("This NFTX purchase route is unavailable.");
  const ids = input.tokenIds.map(BigInt);
  try {
    await verifyDeployment(client, deployment, blockNumber);
  } catch (error) {
    if (error instanceof OnChainV4Unavailable) throw new PurchaseUnavailable(error.message);
    throw error;
  }
  const pool = await readPool(client, deployment, input.collection, blockNumber).catch((error: unknown) => {
    if (error instanceof OnChainV4Unavailable) throw new PurchaseUnavailable(error.message);
    throw error;
  });
  if (!pool) throw new PurchaseUnavailable("This collection has no NFTX V4 pool on this network.");
  const listed = await Promise.all(ids.map((id) => client.readContract({ address: deployment.locker, abi: purchasesAbi, functionName: "isListing", args: [input.collection, id], blockNumber })));
  if (listed.some(Boolean)) throw new PurchaseSelectionUnavailable("A selected NFT is an active listing and cannot be redeemed as pool inventory.");
  await checkOwners(client, input.collection, ids, deployment.locker, blockNumber);
  const quoted = await quoteBuy(client, deployment, pool, ids.length, blockNumber);
  if (quoted === null) throw new PurchaseUnavailable(`The NFTX pool cannot supply ${ids.length === 1 ? "this NFT" : "that many NFTs"} now. Refresh the collection.`);
  const max = maximum(quoted, input);
  const transaction: PurchaseTransaction = {
    chainId: input.chainId, to: deployment.zap, value: max.toString(),
    data: encodeFunctionData({ abi: purchasesAbi, functionName: "redeemFloorWithETH", args: [input.collection, ids, max] }),
  };
  const data = await simulateAt(client, input.buyer, transaction, blockNumber, observation);
  const actual = decodeFunctionResult({ abi: purchasesAbi, functionName: "redeemFloorWithETH", data });
  if (actual !== quoted) throw new PurchaseSimulationFailed("The simulated NFTX purchase cost did not match the pool's quote. Refresh and try again.");
  await simulateDelivery(client, input.buyer, input.collection, ids, transaction, blockNumber);
  return { transaction, quotedValueWei: quoted.toString(), maximumValueWei: max.toString() };
}

/** The purchase and then ownerOf for each NFT, from the buyer, in one simulated block: each must be the buyer's. */
async function simulateDelivery(client: Client, buyer: Address, collection: Address, ids: bigint[], transaction: PurchaseTransaction, blockNumber: bigint) {
  const owners = ids.map((id) => ({ from: buyer, to: collection, data: encodeFunctionData({ abi: onChainV4Abi, functionName: "ownerOf", args: [id] }) }));
  const zeroGas = { maxFeePerGas: "0x0", maxPriorityFeePerGas: "0x0" };
  const result = await client.request({
    method: "eth_simulateV1",
    params: [{
      blockStateCalls: [{
        blockOverrides: { baseFeePerGas: "0x0" },
        // The buyer's real balance was checked against the maximum and gas (simulateAt); this run only reads where the NFTs go.
        stateOverrides: { [buyer]: { balance: `0x${BigInt(transaction.value).toString(16)}` } },
        calls: [{ from: buyer, to: transaction.to, data: transaction.data, value: `0x${BigInt(transaction.value).toString(16)}` }, ...owners].map((call) => ({ ...call, ...zeroGas })),
      }],
      validation: false,
    }, `0x${blockNumber.toString(16)}`],
  } as never).catch(() => { throw new PurchaseSimulationFailed("The purchase could not be simulated just now. Try again."); }) as { calls: { status: string; returnData?: Hex }[] }[];
  const calls = result?.[0]?.calls ?? [];
  if (calls.length !== ids.length + 1 || calls[0]!.status !== "0x1") throw new PurchaseSimulationFailed("This purchase did not simulate successfully for the connected wallet. The NFT or price may have changed.");
  const delivered = calls.slice(1).every((call) => call.status === "0x1" && typeof call.returnData === "string" && call.returnData.length === 66
    && same(`0x${call.returnData.slice(26)}`, buyer));
  if (!delivered) throw new PurchaseSimulationFailed("The simulated purchase did not deliver every selected NFT to your wallet. Nothing was sent.");
}

async function quoteV4(env: Env, client: Client, input: z.infer<typeof Input>, blockNumber: bigint, route: ReturnType<typeof nftxRoutesFor>[number], observation: boolean) {
  const poolToken = route.poolToken as Address;
  if (!route.legacy) {
    const implementation = route.implementation;
    if (!implementation) throw new PurchaseUnavailable("The NFTX V4 implementation was not recorded.");
    const [collectionCode, poolCode, implementationCode, paused, sunset] = await Promise.all([
      client.getCode({ address: input.collection, blockNumber }),
      client.getCode({ address: poolToken, blockNumber }),
      client.getCode({ address: implementation.address as Address, blockNumber }),
      client.readContract({ address: NFTX_V4_LOCKER, abi: purchasesAbi, functionName: "paused", blockNumber }),
      client.readContract({ address: NFTX_V4_LOCKER, abi: purchasesAbi, functionName: "collectionSunset", args: [input.collection], blockNumber }),
    ]);
    if (paused || sunset) throw new PurchaseUnavailable("The NFTX V4 collection is unavailable in the Locker.");
    if (!collectionCode || keccak256(collectionCode) !== route.collectionCodeHash
      || !poolCode || keccak256(poolCode) !== route.poolCodeHash
      || !implementationCode || keccak256(implementationCode) !== implementation.codeHash) {
      throw new PurchaseUnavailable("The NFTX V4 contract code changed since the purchase rehearsal.");
    }
  }
  const ids = input.tokenIds.map(BigInt);
  const [locker, flETH, manager, token, listed, estimate] = await Promise.all([
    client.readContract({ address: NFTX_V4_ZAP, abi: purchasesAbi, functionName: "locker", blockNumber }),
    client.readContract({ address: NFTX_V4_ZAP, abi: purchasesAbi, functionName: "flETH", blockNumber }),
    client.readContract({ address: NFTX_V4_ZAP, abi: purchasesAbi, functionName: "poolManager", blockNumber }),
    client.readContract({ address: NFTX_V4_LOCKER, abi: purchasesAbi, functionName: "collectionToken", args: [input.collection], blockNumber }),
    Promise.all(ids.map((id) => client.readContract({ address: NFTX_V4_LOCKER, abi: purchasesAbi, functionName: "isListing", args: [input.collection, id], blockNumber }))),
    estimateV4(env, input, poolToken),
  ]);
  if (!same(locker, NFTX_V4_LOCKER) || !same(flETH, NFTX_V4_FLETH) || !same(manager, UNISWAP_V4_MANAGER) || !same(token, poolToken)) {
    throw new PurchaseUnavailable("The NFTX V4 contract configuration did not match the verified purchase route.");
  }
  if (listed.some(Boolean)) throw new PurchaseSelectionUnavailable("A selected NFT is an active listing and cannot be redeemed as pool inventory.");
  await checkOwners(client, input.collection, ids, NFTX_V4_LOCKER, blockNumber);
  const withoutCeiling = { ...input, maxValueWei: undefined };
  const estimatedMax = maximum(estimate.quoted, withoutCeiling);
  const accepted = input.maxValueWei === undefined ? estimatedMax : BigInt(input.maxValueWei);
  // A token swap estimate can exceed a previously reviewed redemption quote.
  // Ask the zap for the actual cost without ever simulating above that ceiling.
  const simulationValue = accepted < estimatedMax ? accepted : estimatedMax;
  const build = (max: bigint): PurchaseTransaction => ({
    chainId: 1, to: NFTX_V4_ZAP, value: max.toString(),
    data: encodeFunctionData({ abi: purchasesAbi, functionName: "redeemFloorWithETH", args: [input.collection, ids, max] }),
  });
  let transaction = build(simulationValue);
  const data = await simulateAt(client, input.buyer, transaction, blockNumber, observation);
  const actual = decodeFunctionResult({ abi: purchasesAbi, functionName: "redeemFloorWithETH", data });
  if (actual <= 0n || actual > simulationValue) throw new PurchaseSimulationFailed("NFTX V4 returned an invalid simulated purchase cost.");
  // The RPC simulation, not the ERC20 API estimate, determines the quoted NFT
  // cost. Tighten an overestimated maximum and simulate that exact calldata.
  const actualMax = maximum(actual, withoutCeiling);
  const max = actualMax < estimatedMax ? actualMax : estimatedMax;
  if (max > accepted) throw new PurchaseSelectionUnavailable("The new purchase maximum exceeds the amount you accepted. Review a fresh quote.");
  if (max !== simulationValue) {
    transaction = build(max);
    const narrowed = await simulateAt(client, input.buyer, transaction, blockNumber, observation);
    if (decodeFunctionResult({ abi: purchasesAbi, functionName: "redeemFloorWithETH", data: narrowed }) !== actual) {
      throw new PurchaseSimulationFailed("The simulated NFTX V4 cost changed unexpectedly.");
    }
  }
  return { transaction, quotedValueWei: actual.toString(), maximumValueWei: max.toString(), expiresAt: estimate.expiresAt };
}

export async function quoteNftxPurchase(env: Env, request: NftxPurchaseInput, observation = false): Promise<PurchaseQuote> {
  const parsed = Input.safeParse(request);
  if (!parsed.success) {
    throw new PurchaseInvalidRequest("Choose 1–10 different NFTs, or 1–10 random NFTs from a V2 vault, from an NFTX pool on Ethereum, with a valid buyer and slippage between 0 and 500 basis points.");
  }
  const input = parsed.data;
  // Sepolia: one V4 route for any collection with a pool there, checked at each quote (nftx-v4-onchain.ts).
  const onChain = v4OnChain(input.chainId) !== null;
  const route = onChain ? null : nftxRoutesFor(input.chainId, input.collection, "buy").find((route) => route.poolId === input.poolId);
  if (onChain ? input.poolId !== "v4" : !route) throw new PurchaseInvalidRequest("This NFTX purchase route is unavailable.");
  const started = Date.now();
  try {
    const client = await rpcClient(env, input.chainId);
    const blockNumber = await client.getBlockNumber();
    const result = !route
      ? await quoteOnChainV4(client, input, blockNumber, observation)
      : route.version === "v2"
        ? await quoteV2(client, input, blockNumber, observation)
        : await quoteV4(env, client, input, blockNumber, route, observation);
    const upstreamExpiry = "expiresAt" in result && typeof result.expiresAt === "number" ? result.expiresAt : Infinity;
    const expiresAt = Math.min(started + QUOTE_LIFETIME_MS, upstreamExpiry);
    if (expiresAt <= Date.now()) throw new PurchaseUnavailable("The purchase quote expired while it was being checked. Try again.");
    return {
      ...result, expiresAt,
      simulation: { blockNumber: blockNumber.toString(), ok: true }, feeWei: "0",
      label: `${input.random ?? input.tokenIds.length}${input.random ? " random" : ""} ${input.collection === SPACE_POGGERS ? "Space Pogger" : "NFT"}${(input.random ?? input.tokenIds.length) === 1 ? "" : "s"} · NFTX ${input.poolId === "v4" ? "V4" : "V2"}`,
    };
  } catch (error) { return upstreamFailure(error); }
}
