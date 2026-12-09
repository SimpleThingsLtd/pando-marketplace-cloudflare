import { etherLogReader } from "../../apps/api/src/ether-logs.ts";
import { orderHash, type OrderComponentsJson } from "@hub/shared";
import { createPublicClient, decodeFunctionResult, encodeFunctionData, http, keccak256, parseAbi, toEventSelector, toHex, type Address, type Hex } from "viem";
import { cancelAbi } from "../../apps/api/src/cancel.ts";
import { simulateListingFill, validateCall, type Call } from "../../apps/api/src/order-admission.ts";
import { approvalTx, cancelTx, exchange, splitter } from "./native-tx.ts";
import { thinkers } from "./config.ts";

const runtimes: [Address, Hex][] = [
  [exchange, "0x0f76d57c0da8e8957f16a3cccc80fb830217d4250440b2a541ab2e986aebece2"],
  [thinkers.address, "0x2c2587d6fcf336aac3b1be094ae3cd1371e758a3a8736211989d3fab3e9575e4"],
  ["0x4dc442403e8c758425b93c59dc737da522f32640", "0x743fd5d32203e469c2e06c67433e8969fea23594ade5ba766b8169347b9c4c0f"],
  [splitter, "0x3133a6b5826f954bc387c2e5edbbd55341c41fb8c4c4a5a6f0c3583ed369e55c"],
  ["0xa6f6c5135ac912420a9192e52fcc6efe77d2d7ce", "0xfd8036cbce6575363e0d90f6043a168a2faa7fc5e8c2472484e25c6443e8bd0d"],
];
const inkAbi = parseAbi([
  "function royaltyInfo(uint256,uint256) view returns(address,uint256)",
  "function holderRewards() view returns(bool)",
  "function information() view returns(string,bytes32,address)",
]);
export class NativeRefused extends Error {}
export function requireNative(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new NativeRefused(reason);
}

export function inkClient(url: string) {
  return createPublicClient({ cacheTime: 0, transport: http(url, {
    batch: { batchSize: 16 }, retryCount: 0, timeout: 9000, fetchOptions: { redirect: "manual" },
  }) });
}
export type InkClient = ReturnType<typeof inkClient>;
export async function inkHead(c: InkClient, blockNumber?: bigint) {
  requireNative(await c.getChainId() === thinkers.chainId, "The operator RPC is on the wrong chain.");
  const head = await c.getBlock(blockNumber === undefined ? { blockTag: "latest" } : { blockNumber });
  requireNative(head.number !== null && (blockNumber !== undefined || Math.abs(Date.now()/1000 - Number(head.timestamp)) < 90),
    "The Ink RPC head is stale.");
  const at = { blockNumber: head.number };
  const [info, rewards, codes] = await Promise.all([
    c.readContract({ ...at, address: exchange, abi: inkAbi, functionName: "information" }),
    c.readContract({ ...at, address: thinkers.address, abi: inkAbi, functionName: "holderRewards" }),
    Promise.all(runtimes.map(([address]) => c.getCode({ ...at, address }))),
  ]);
  requireNative(info[2].toLowerCase() === "0x00000000f9490004c11cef243f5400493c00ad63", "Seaport returned an unreviewed Ink conduit controller.");
  requireNative(info[0] === "1.6" && info[1] === "0x040e74580be89d732ae1e3c9e14f10e3891b749514c1bd4285e3ffec22c5d238" &&
    !rewards && codes.every((code, i) => code && keccak256(code) === runtimes[i]![1]), "Ink contract configuration differs from its review.");
  return { client: c, block: head.number, hash: head.hash, now: Number(head.timestamp) };
}
export type InkHead = Awaited<ReturnType<typeof inkHead>>;

export async function canonical(h: InkHead) {
  requireNative((await h.client.getBlock({ blockNumber: h.block })).hash === h.hash, "Ink reorganized during this review. Request a fresh review.");
}

export async function ordinaryWallet(h: InkHead, address: Address) {
  requireNative(BigInt(address) > 0xffffn && !(await h.client.getCode({ address, blockNumber: h.block })),
    "This path requires a wallet without contract or delegated code on Ink.");
}
export async function listingState(h: InkHead, maker: Address, tokenId: string, priceWei: string) {
  const read = { blockNumber: h.block, address: thinkers.address, abi: cancelAbi } as const;
  const id = BigInt(tokenId);
  const [owner, approval, all, counter, [recipient, amountWei]] = await Promise.all([
    h.client.readContract({ ...read, functionName: "ownerOf", args: [id] }),
    h.client.readContract({ ...read, functionName: "getApproved", args: [id] }),
    h.client.readContract({ ...read, functionName: "isApprovedForAll", args: [maker, exchange] }),
    h.client.readContract({ ...read, address: exchange, functionName: "getCounter", args: [maker] }),
    h.client.readContract({ ...read, abi: inkAbi, functionName: "royaltyInfo", args: [id, BigInt(priceWei)] }),
  ]);
  requireNative(amountWei * 10n <= BigInt(priceWei), "The creator royalty exceeds 10% at this price.");
  requireNative(recipient.toLowerCase() === splitter, "The creator royalty recipient needs a new contract review.");
  return { owner: owner.toLowerCase(), approval, approved: all || approval.toLowerCase() === exchange,
    counter, royalty: { recipient: splitter, amountWei } };
}
export const seaportStatus = (h: InkHead, hash: Hex) => h.client.readContract({
  address: exchange, abi: cancelAbi, functionName: "getOrderStatus", args: [hash], blockNumber: h.block,
});

const transfer = toEventSelector("Transfer(address,address,uint256)");
const approval = toEventSelector("Approval(address,address,uint256)");
const fulfilled = toEventSelector("OrderFulfilled(bytes32,address,address,address,(uint8,address,uint256,uint256)[],(uint8,address,uint256,uint256,address)[])");
const word = (account: string) => "0x" + account.toLowerCase().slice(2).padStart(64, "0");
type TraceLog = { address: string; topics: Hex[]; data: Hex };
type TraceCall = { logs?: TraceLog[] };

// This direct route's only contracts are the pinned exchange, NFT and passive
// royalty receiver. Reject additional approvals, token transfers or ETH senders.
function checkDirectTrace(result: { calls: TraceCall[] }[], prelude: number, order: OrderComponentsJson) {
  const calls = result[0]?.calls;
  requireNative(calls?.length === prelude + 2, "Incomplete Ink simulation trace.");
  const tokenId = toHex(BigInt(order.offer[0]!.identifierOrCriteria), { size: 32 });
  if (prelude === 2) {
    const logs = calls[0]?.logs ?? [];
    const log = logs[0];
    requireNative(logs.length === 1 && log?.address.toLowerCase() === thinkers.address && log.topics.length === 4 &&
      log.topics[0] === approval && log.topics[1] === word(order.offerer) && log.topics[2] === word(exchange) &&
      log.topics[3] === tokenId, "The approval simulation did not approve only this NFT to Seaport.");
  }
  if (prelude) requireNative(calls[prelude - 1]?.logs?.every(l => l.address.toLowerCase() === exchange),
    "Unexpected activity while validating the proposed listing.");
  const logs = calls[prelude]?.logs ?? [];
  const nft = logs.filter(l => l.address.toLowerCase() === thinkers.address);
  const seaport = logs.filter(l => l.address.toLowerCase() === exchange);
  requireNative(nft.length === 1 && nft[0]?.topics[0] === transfer && nft[0].topics[3] === tokenId &&
    seaport.length === 1 && seaport[0]?.topics[0] === fulfilled && seaport[0].data.slice(0, 66) === orderHash(order),
    "The simulation did not fill this exact order and token.");
  const buyer = nft[0].topics[2];
  const recipients = new Set(order.consideration.map(line => word(line.recipient)));
  const pays = word(exchange);
  // Traced ETH: from 0xee…ee today, from EIP-7708's system address once Ink adopts it (apps/api/src/ether-logs.ts).
  // Two forms that disagree cannot be read, so the fill is refused.
  const ether = etherLogReader(logs);
  requireNative(ether.readable, "The simulation's ETH movements could not be read.");
  requireNative(logs.every(log => {
    const emitter = log.address.toLowerCase();
    if (emitter === exchange || emitter === thinkers.address) return true;
    const kind = ether.kind(log);
    if (kind === "skip") return true;
    return kind === "ether" && log.topics.length === 3 &&
      log.topics[0] === transfer && ((log.topics[1] === buyer && log.topics[2] === pays) ||
      (log.topics[1] === pays && recipients.has(log.topics[2]!)));
  }), "Unexpected asset movement in the simulated sale.");
}

export async function checkFill(h: InkHead, order: OrderComponentsJson, signature: Hex, approved: boolean, buyer?: Address) {
  const maker = order.offerer as Address;
  const prelude: Call[] = [];
  if (signature === "0x") {
    if (!approved) {
      const { to, from, data } = approvalTx(maker, order.offer[0]!.identifierOrCriteria);
      prelude.push({ to, from, data });
    }
    prelude.push({ from: maker, to: exchange, data: validateCall(order) });
  } else requireNative(approved, "The selected NFT needs an approval to Seaport.");
  const verdict = await simulateListingFill({ request: async args => {
    const result = await h.client.request(args as never) as { calls: TraceCall[] }[];
    checkDirectTrace(result, prelude.length, order);
    return result;
  } }, {
    order, signature, block: h.block, chainId: thinkers.chainId, prelude, buyer, useBuyerBalance: Boolean(buyer),
  });
  requireNative(verdict.ok, "The exact NFT delivery and ETH payouts could not be confirmed in the fill simulation.");
  return verdict.gasUsed?.toString() ?? null;
}

export async function checkCancel(h: InkHead, order: OrderComponentsJson) {
  const tx = cancelTx(order);
  const check = encodeFunctionData({ abi: cancelAbi, functionName: "getOrderStatus", args: [orderHash(order)] });
  const result = await h.client.request({ method: "eth_simulateV1", params: [{ blockStateCalls: [{ calls: [
    tx, { from: tx.from, to: exchange, data: check },
  ] }], validation: false }, toHex(h.block)] } as never) as { calls: { status: string; returnData: Hex }[] }[];
  const [sent, read] = result[0]?.calls ?? [];
  requireNative(sent?.status === "0x1" && read?.status === "0x1" &&
    decodeFunctionResult({ abi: cancelAbi, functionName: "getOrderStatus", data: read.returnData })[1],
    "Seaport did not confirm this specific cancellation in simulation.");
  return tx;
}
