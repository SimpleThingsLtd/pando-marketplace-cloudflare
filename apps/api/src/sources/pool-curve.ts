import { createPublicClient, http, parseAbi, type Address } from "viem";
import { mainnet } from "viem/chains";
import { abortSignalOf, type Env, rpcFor } from "../env.ts";
import { NFTX_V2_FACTORY, PREVIEW_VAULTS_IN_FLIGHT, SUSHI_V2_FACTORY, V2_CURVE_VAULTS, WETH_MAINNET, type readV2Inventory } from "./liquidity.ts";
import { v2BaselineWei } from "../pool-quotes.ts";

/** How many NFTs one stored curve prices, in one transaction. */
export const CURVE_MAX = 50;
const BASE = 10n ** 18n;
const ZERO = "0x0000000000000000000000000000000000000000";

export interface PoolCurve {
  poolId: string;
  version: "v2" | "v4";
  /** `random` is an unspecified redeem. `specific` prices a chosen token. */
  kind: "random" | "specific";
  /** `totalsWei[n - 1]` is the cost of buying `n` NFTs together. */
  totalsWei: string[];
  fingerprint: string;
  asOf: number;
  /**
   * False while a V4 curve is still being extended: `totalsWei` holds the
   * sizes priced so far for this pool state, and the sweep stops at its end.
   */
  complete?: boolean;
  /** The block of the one-NFT amount (`totalsWei[0]`), when known. */
  block?: number;
  /**
   * V4 only: the rules its sizes were accepted under (`V4_CURVE_RULES` in
   * pool-impact.ts). A stored curve with other rules, or none, is not carried
   * on, because its sizes were not checked as they are now.
   */
  rules?: number;
  /**
   * The pool's own baseline for one NFT, read with the curve: V2, the spot
   * price of the tokens one NFT burns after the redeem fee and SushiSwap's
   * fee, at the same block; V4, NFTX's spot price from the pool record read
   * just before the quotes. `pool-quotes.ts` measures the curve's first point
   * against it.
   */
  baseWei?: string;
  note: string;
}

/**
 * SushiSwap V2 exact-output input, including the 0.3% fee.
 * Returns null when the pool cannot supply `amountOut`.
 */
export function sushiAmountIn(reserveIn: bigint, reserveOut: bigint, amountOut: bigint): bigint | null {
  if (amountOut <= 0n || reserveIn <= 0n || amountOut >= reserveOut) return null;
  return (reserveIn * amountOut * 1000n) / ((reserveOut - amountOut) * 997n) + 1n;
}

/**
 * Cumulative ETH cost of buying 1..k NFTs from one V2 vault.
 * Each NFT burns `1 + feePerNft` vault tokens. The list stops at the first
 * quantity the pool cannot fill.
 */
export function vaultBuyTotals(
  reserveEth: bigint,
  reserveToken: bigint,
  feePerNft: bigint,
  inventory: number,
  max = CURVE_MAX,
): string[] {
  if (feePerNft < 0n || feePerNft >= BASE || inventory <= 0) return [];
  const totals: string[] = [];
  const cap = Math.min(max, inventory, CURVE_MAX);
  for (let n = 1; n <= cap; n += 1) {
    const cost = sushiAmountIn(reserveEth, reserveToken, BigInt(n) * (BASE + feePerNft));
    if (cost === null) break;
    totals.push(cost.toString());
  }
  return totals;
}

/** Marginal cost of the next NFT, given a cumulative curve. */
export function marginalWei(totalsWei: string[], already: number): bigint | null {
  if (already < 0 || already >= totalsWei.length) return null;
  const next = BigInt(totalsWei[already]!);
  const prev = already === 0 ? 0n : BigInt(totalsWei[already - 1]!);
  return next - prev;
}

const abi = parseAbi([
  "function vaultsForAsset(address) view returns (address[])",
  "function vaultId() view returns (uint256)",
  "function assetAddress() view returns (address)",
  "function is1155() view returns (bool)",
  "function enableRandomRedeem() view returns (bool)",
  "function enableTargetRedeem() view returns (bool)",
  "function allHoldings() view returns (uint256[])",
  "function vaultFees(uint256) view returns (uint256 mintFee, uint256 randomRedeemFee, uint256 targetRedeemFee, uint256 randomSwapFee, uint256 targetSwapFee)",
  "function getPair(address,address) view returns (address)",
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112,uint112,uint32)",
]);

/**
 * V2 curves from one on-chain snapshot. V4 still needs NFTX's quote API for
 * each size, so this refresh does not invent a V4 curve from the spot price.
 * Unchanged reserves return the previous curves without rewriting them.
 */
export async function buildV2Curves(
  env: Env,
  chainId: number,
  collection: string,
  previous: PoolCurve[] = [],
  /** Filled with the vaults whose swap pool cannot supply one NFT's tokens. */
  short: string[] = [],
  /** A standalone operator can restrict curve reads to its reviewed vaults. */
  reviewedVaults?: readonly string[],
  /** Reuse the interactive lookup's verified vaults and block. */
  preview?: Awaited<ReturnType<typeof readV2Inventory>>["preview"],
): Promise<PoolCurve[] | null> {
  if (chainId !== 1) return [];
  const endpoint = rpcFor(env, chainId, "reads");
  if (!endpoint) return previous.length ? null : [];
  // Reads issued together go as one Multicall3 request at the same block.
  const client = preview?.client ?? createPublicClient({ chain: mainnet, batch: { multicall: true }, transport: http(endpoint.url, { retryCount: 0, timeout: 12_000, fetchOptions: { signal: abortSignalOf(env) } }) });
  const blockNumber = preview?.blockNumber ?? await client.getBlockNumber({ cacheTime: 0 });
  const vaults = preview?.vaults.map(vault => vault.address) ?? await client.readContract({
    address: NFTX_V2_FACTORY, abi, functionName: "vaultsForAsset", args: [collection as Address], blockNumber,
  });
  const asOf = Date.now();
  const readReserves = async (vault: Address) => {
    const pair = await client.readContract({
      address: SUSHI_V2_FACTORY, abi, functionName: "getPair", args: [vault, WETH_MAINNET], blockNumber,
    });
    if (pair === ZERO) return null;
    const [token0, reserves] = await Promise.all([
      client.readContract({ address: pair, abi, functionName: "token0", blockNumber }),
      client.readContract({ address: pair, abi, functionName: "getReserves", blockNumber }),
    ]);
    const vaultIs0 = token0.toLowerCase() === vault.toLowerCase();
    return { pair, vaultIs0, reserveToken: reserves[vaultIs0 ? 0 : 1], reserveEth: reserves[vaultIs0 ? 1 : 0] };
  };
  const readVault = async (vault: Address): Promise<PoolCurve[]> => {
    if (reviewedVaults && !reviewedVaults.includes(vault.toLowerCase())) return [];
    const known = preview?.vaults.find(row => row.address === vault);
    const [asset, vaultId, is1155, randomOn, targetOn, holdings] = await Promise.all([
      known ? collection : client.readContract({ address: vault, abi, functionName: "assetAddress", blockNumber }),
      known?.id ?? client.readContract({ address: vault, abi, functionName: "vaultId", blockNumber }),
      known ? false : client.readContract({ address: vault, abi, functionName: "is1155", blockNumber }),
      client.readContract({ address: vault, abi, functionName: "enableRandomRedeem", blockNumber }),
      client.readContract({ address: vault, abi, functionName: "enableTargetRedeem", blockNumber }),
      known?.count ?? client.readContract({ address: vault, abi, functionName: "allHoldings", blockNumber }).then(ids => ids.length),
    ]);
    if (asset.toLowerCase() !== collection.toLowerCase() || is1155 || holdings === 0 || holdings > 20_000) return [];
    const fees = await client.readContract({
      address: NFTX_V2_FACTORY, abi, functionName: "vaultFees", args: [vaultId], blockNumber,
    });
    const reserves = known?.reserves ?? await readReserves(vault);
    if (!reserves) return [];
    const { pair, vaultIs0, reserveToken, reserveEth } = reserves;
    if (reserveToken < BASE) {
      short.push(`v2-${vaultId}`);
      return [];
    }
    // Everything the curve depends on: which vault and pair, which redeems are
    // on and what they cost, how many NFTs it holds, and both reserves. While
    // all of it reads the same, the previous curve is still the price.
    const fingerprint = [
      vault.toLowerCase(), vaultId.toString(), randomOn ? "random" : "-", targetOn ? "target" : "-", holdings.toString(),
      fees[1].toString(), fees[2].toString(), pair.toLowerCase(), vaultIs0 ? "0" : "1", reserveEth.toString(), reserveToken.toString(),
    ].join(":");
    const poolId = `v2-${vaultId}`;
    const prior = previous.filter((curve) => curve.poolId === poolId);
    // A curve from before baselines were recorded is rebuilt once.
    if (prior.length > 0 && prior.every((curve) => curve.fingerprint === fingerprint && curve.baseWei !== undefined)) {
      return prior;
    }
    const curves: PoolCurve[] = [];
    const push = (kind: "random" | "specific", enabled: boolean, fee: bigint, note: string) => {
      if (!enabled) return;
      const totalsWei = vaultBuyTotals(reserveEth, reserveToken, fee, holdings);
      if (totalsWei.length === 0) return;
      // One NFT at spot: (1 + fee) vault tokens at reserveEth / reserveToken, through SushiSwap's 0.3%.
      const baseWei = v2BaselineWei((reserveEth * BASE) / reserveToken, fee).toString();
      curves.push({ poolId, version: "v2", kind, totalsWei, fingerprint, asOf, block: Number(blockNumber), baseWei, note });
    };
    push("random", randomOn, fees[1], "Random redeem. You do not choose the NFT. Swap and random-redeem fees are included. Gas is extra.");
    push("specific", targetOn, fees[2], "Chosen NFT. Swap and targeted-redeem fees are included. Gas is extra.");
    if (curves.length === 0 && (randomOn || targetOn)) short.push(poolId);
    return curves;
  };
  const candidates = vaults.slice(0, V2_CURVE_VAULTS);
  const curves: PoolCurve[] = [];
  const groupSize = preview ? PREVIEW_VAULTS_IN_FLIGHT : 1;
  for (let at = 0; at < candidates.length; at += groupSize) {
    if (preview) abortSignalOf(env)?.throwIfAborted();
    const group = await Promise.all(candidates.slice(at, at + groupSize).map(readVault));
    curves.push(...group.flat());
  }
  return curves;
}
