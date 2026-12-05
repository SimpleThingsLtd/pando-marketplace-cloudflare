import { createPublicClient, decodeAbiParameters, encodeFunctionData, http, isAddress, parseAbi, toEventSelector, toHex, zeroAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import { validTokenId } from "./catalogue.ts";
import type { CollectionRecord } from "./collections.ts";
import { bookFor, rpcFor, type Env } from "./env.ts";
import { listingWallet } from "./listings.ts";
import { NFTX_V4_LOCKER, SPACE_POGGERS } from "./purchases.ts";
import { BALANCE_READER, balanceReaderCode } from "./sell.ts";

const locker = NFTX_V4_LOCKER;
const token = SPACE_POGGERS;
export const swapAbi = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function getApproved(uint256) view returns (address)",
  "function isApprovedForAll(address,address) view returns (bool)",
  "function approve(address,uint256)",
  "function paused() view returns (bool)",
  "function collectionSunset(address) view returns (bool)",
  "function collectionToken(address) view returns (address)",
  "function isListing(address,uint256) view returns (bool)",
  "function swap(address,uint256,uint256)",
]);

export const SwapReviewInput = z.object({
  owner: z.string().refine((value) => isAddress(value, { strict: false }) && value !== zeroAddress, "Expected a nonzero Ethereum address.")
    .transform((value) => value.toLowerCase() as Address),
  tokenIdOut: z.string().refine(validTokenId, "Expected a decimal token ID within uint256."),
});
export const SwapOptionsQuery = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const swapSupported = (record: CollectionRecord) =>
  record.chainId === 1 && record.address.toLowerCase() === token && record.standard === "erc721" && record.status === "verified";

export class SwapError extends Error {}

function clientFor(env: Env, use: "all" | "reads") {
  return createPublicClient({ transport: http(rpcFor(env, 1, use)!.url, { retryCount: 0, timeout: 12_000 }) });
}
type Client = ReturnType<typeof clientFor>;

async function mainnetBlock(client: Client) {
  const [chainId, block] = await Promise.all([client.getChainId(), client.getBlockNumber({ cacheTime: 0 })]);
  if (chainId !== 1) throw new SwapError("NFTX swaps require Ethereum mainnet.");
  return block;
}

async function assertOpen(client: Client, blockNumber: bigint) {
  const at = { address: locker, abi: swapAbi, blockNumber } as const;
  const [paused, sunset, collectionToken] = await Promise.all([
    client.readContract({ ...at, functionName: "paused" }),
    client.readContract({ ...at, functionName: "collectionSunset", args: [token] }),
    client.readContract({ ...at, functionName: "collectionToken", args: [token] }),
  ]);
  if (paused) throw new SwapError("The NFTX Locker is paused.");
  if (sunset || collectionToken === zeroAddress) throw new SwapError("This collection is closed for NFTX swaps.");
}

function ownerAt(client: Client, blockNumber: bigint, id: bigint) {
  return client.readContract({ address: token, abi: swapAbi, functionName: "ownerOf", args: [id], blockNumber });
}

async function floorAt(client: Client, blockNumber: bigint, id: bigint) {
  if ((await ownerAt(client, blockNumber, id)).toLowerCase() !== locker) return false;
  return !await client.readContract({ address: locker, abi: swapAbi, functionName: "isListing", args: [token, id], blockNumber });
}

export async function swapOptions(env: Env, tokenIdIn: string, offset: number) {
  const page = await bookFor(env, { chainId: 1, collection: token }).poolTokenPage("v4", offset, 16);
  if (!page) throw new SwapError("NFTX V4 inventory is not available yet.");
  const client = clientFor(env, "reads");
  const block = await mainnetBlock(client);
  await assertOpen(client, block);
  const candidates = page.tokenIds.filter((id) => id !== tokenIdIn);
  const floor = await Promise.all(candidates.map((id) => floorAt(client, block, BigInt(id))));
  return {
    poolId: "v4", tokenIdIn, asOf: page.asOf, blockNumber: block.toString(),
    data: candidates.filter((_, index) => floor[index]).map((id) => ({ tokenId: id, image: `/img/1/${token}/${id}` })),
    nextOffset: offset + page.tokenIds.length < page.total ? offset + page.tokenIds.length : null,
  };
}

type Tx = { chainId: 1; to: Address; data: Hex; value: "0x0" };
type SimLog = { address: Address; topics: Hex[]; data: Hex };
type SimCall = { status: Hex; logs: SimLog[]; returnData: Hex };

const transfer = toEventSelector("Transfer(address,address,uint256)");
const approvalEvent = toEventSelector("Approval(address,address,uint256)");
const lockerSwap = toEventSelector("TokenSwap(address,uint256,uint256,address)");
const topic = (address: Address) => `0x${address.slice(2).padStart(64, "0")}`;
const checked = (call: SimCall) => call.status === "0x1" && Array.isArray(call.logs);

function assertSwapLogs(call: SimCall, owner: Address, idIn: bigint, idOut: bigint) {
  if (!checked(call)) throw new SwapError("This swap would fail now. Refresh the pool inventory.");
  let input = 0;
  let output = 0;
  for (const log of call.logs) {
    const [event, from, to, id] = log.topics.map((value) => value.toLowerCase());
    const contract = log.address.toLowerCase();
    if (contract === locker && event === lockerSwap) continue;
    if (contract === token && event === transfer && id !== undefined && log.topics.length === 4) {
      if (from === topic(owner) && to === topic(locker) && BigInt(id) === idIn) { input++; continue; }
      if (from === topic(locker) && to === topic(owner) && BigInt(id) === idOut) { output++; continue; }
    }
    // Space Poggers clears the existing per-token approval on each transfer.
    if (contract === token && event === approvalEvent && log.topics.length === 4 && to === topic(zeroAddress) &&
      ((from === topic(owner) && BigInt(id!) === idIn) || (from === topic(locker) && BigInt(id!) === idOut))) continue;
    throw new SwapError("The simulation recorded an unexpected transfer or event.");
  }
  if (input !== 1 || output !== 1) throw new SwapError("The simulation did not exchange exactly the two selected NFTs.");
}

async function simulate(client: Client, block: bigint, owner: Address, idIn: bigint, idOut: bigint, approval: Tx | null, transaction: Tx) {
  const reader = { to: BALANCE_READER, data: "0x" };
  const ownerOf = (id: bigint) => ({ to: token, data: encodeFunctionData({ abi: swapAbi, functionName: "ownerOf", args: [id] }) });
  const calls = [
    reader, ...(approval ? [approval] : []), transaction, reader, ownerOf(idIn), ownerOf(idOut),
  ].map(({ to, data }) => ({ from: owner, to, data, value: "0x0", maxFeePerGas: "0x0", maxPriorityFeePerGas: "0x0" }));

  const result = await client.request({
    method: "eth_simulateV1",
    params: [{
      blockStateCalls: [{
        blockOverrides: { baseFeePerGas: "0x0" },
        stateOverrides: { [BALANCE_READER]: { code: balanceReaderCode(owner) } },
        calls,
      }],
      validation: false, traceTransfers: true,
    }, toHex(block)],
  } as never) as { calls: SimCall[] }[];
  const out = result?.[0]?.calls;
  if (!out || out.length !== calls.length) throw new SwapError("The swap could not be simulated just now.");
  if (approval) {
    const call = out[1]!;
    const log = call.logs?.[0];
    if (!checked(call) || call.logs.length !== 1 || log?.address.toLowerCase() !== token ||
      log.topics.length !== 4 || log.topics[0] !== approvalEvent ||
      log.topics[1]?.toLowerCase() !== topic(owner) || log.topics[2]?.toLowerCase() !== topic(locker) ||
      BigInt(log.topics[3]!) !== idIn) throw new SwapError("The single-token approval could not be verified.");
  }
  const step = approval ? 2 : 1;
  assertSwapLogs(out[step]!, owner, idIn, idOut);
  const [before, after, heldByLocker, heldByOwner] = [out[0]!, ...out.slice(step + 1)];
  if (![before, after, heldByLocker, heldByOwner].every((call) => call && checked(call) && call.returnData?.length === 66)) {
    throw new SwapError("The simulation could not verify balances and ownership.");
  }
  if (BigInt(before!.returnData) !== BigInt(after!.returnData)) throw new SwapError("The simulation changed your ETH balance.");
  const addressType = [{ type: "address" }] as const;
  if (decodeAbiParameters(addressType, heldByLocker!.returnData)[0].toLowerCase() !== locker ||
    decodeAbiParameters(addressType, heldByOwner!.returnData)[0].toLowerCase() !== owner) {
    throw new SwapError("The simulation did not leave each NFT with its expected owner.");
  }
}

export async function reviewSwap(env: Env, tokenIdIn: string, { owner, tokenIdOut }: z.infer<typeof SwapReviewInput>) {
  if (!listingWallet(env)) throw new SwapError("Swapping from a wallet is switched off.");
  const idIn = BigInt(tokenIdIn), idOut = BigInt(tokenIdOut);
  if (idIn === idOut) throw new SwapError("Choose a different NFT from the pool.");
  if (owner === locker) throw new SwapError("The Locker cannot be the swapping wallet.");
  const client = clientFor(env, "all");
  const block = await mainnetBlock(client);
  await assertOpen(client, block);
  if ((await ownerAt(client, block, idIn)).toLowerCase() !== owner) throw new SwapError("The wallet does not hold the input NFT.");
  if (!await floorAt(client, block, idOut)) throw new SwapError("The selected NFT is no longer floor inventory.");

  const at = { address: token, abi: swapAbi, blockNumber: block } as const;
  const [approved, operator] = await Promise.all([
    client.readContract({ ...at, functionName: "getApproved", args: [idIn] }),
    client.readContract({ ...at, functionName: "isApprovedForAll", args: [owner, locker] }),
  ]);
  const approval: (Tx & { label: string }) | null = operator || approved.toLowerCase() === locker ? null : {
    chainId: 1, to: token, value: "0x0", label: `Approve Space Poggers #${tokenIdIn} for NFTX Locker`,
    data: encodeFunctionData({ abi: swapAbi, functionName: "approve", args: [locker, idIn] }),
  };
  const transaction: Tx = {
    chainId: 1, to: locker, value: "0x0",
    data: encodeFunctionData({ abi: swapAbi, functionName: "swap", args: [token, idIn, idOut] }),
  };
  await simulate(client, block, owner, idIn, idOut, approval, transaction);
  return { poolId: "v4", owner, tokenIdIn, tokenIdOut, blockNumber: block.toString(), protocolFeeWei: "0", approval, transaction: approval ? null : transaction };
}
