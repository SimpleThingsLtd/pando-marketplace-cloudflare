import { etherLogReader } from "../../apps/api/src/ether-logs.ts";
import { addTip, encodeFulfillment } from "../../packages/shared/src/tip.ts";
import { compromisedIn } from "../../packages/shared/src/compromised.ts";
import { seaportAbi } from "../../packages/shared/src/seaport-abi.ts";
import { fulfillmentToCartOrder } from "../../packages/shared/src/seaport-cart.ts";
import { orderHash } from "../../packages/shared/src/seaport.ts";
import {
  decodeFunctionData, encodeFunctionData, keccak256, padHex, parseAbi, toHex, zeroAddress, zeroHash,
  type Address, type Hex,
} from "viem";
import { thinkers } from "./thinkers.ts";

export const exchange = "0x0000000000000068f116a894984e2db1123eb395";
export const conduitKey = "0x61159fefdfada89302ed55f8b9e89e2d67d8258712b3a3f89aa88525877f1d5e";
const conduit = "0x963f00d3ff000064ffcba824b800c0000000c300";
const controller = "0x00000000f9490004c11cef243f5400493c00ad63";
const venueSafe = "0x07d3a100c3880830dd43fe5c938b5144721ce9d6";
const safeSingleton = "0x29fcb43b46531bca003ddc8fcb67ffe91900c762";
const reviewedCode = {
  [thinkers.address]: "0x2c2587d6fcf336aac3b1be094ae3cd1371e758a3a8736211989d3fab3e9575e4",
  "0x4dc442403e8c758425b93c59dc737da522f32640": "0x743fd5d32203e469c2e06c67433e8969fea23594ade5ba766b8169347b9c4c0f",
  [exchange]: "0x0f76d57c0da8e8957f16a3cccc80fb830217d4250440b2a541ab2e986aebece2",
  [controller]: "0x880348b652e7cce91216153a4d0107e70c77b92192f3d7a127ff1f1351961948",
  [conduit]: "0x069efdc9b946a332dce9951324fa197268e3ff0e00e44c6bf36049fc53113a41",
  [venueSafe]: "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c",
  [safeSingleton]: "0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff",
};
const basicSelectors = {
  fulfillBasicOrder: "0xfb0f3ee1",
  fulfillBasicOrder_efficient_6GL6yc: "0x00000000",
};
const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const fulfilled = "0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31";
const safeReceived = "0x3d0ce9bfc3ed7d6862dbb28b2dea94561fe714a1b4d019aa8af39730d1ad7c3d";
const ownership = parseAbi(["function ownerOf(uint256) view returns (address)"]);
const makerCounter = parseAbi(["function getCounter(address) view returns (uint256)"]);
const reviewAbi = parseAbi(["function getConduit(bytes32) view returns(address,bool)", "function getChannelStatus(address,address) view returns(bool)"]);
const word = (value: Hex) => padHex(value, { size: 32 }).toLowerCase();
const wordInt = (value: bigint) => word(toHex(value));

type PurchaseInput = { tokenId: string; buyer: Address; orderHash: Hex; maxValueWei: string };
type Call = { to: Address; data: Hex; value: Hex };
type Log = { address: string; topics: string[]; data: string };
type SimCall = { status: string; returnData: string; logs: Log[]; gasUsed: string };
export type InkRpc = <T>(method: string, params?: unknown[]) => Promise<T>;

export class InkPurchaseUnavailable extends Error {}
function requireCheck(condition: unknown): asserts condition {
  if (!condition) throw new InkPurchaseUnavailable("This listing could not be verified for Ink checkout. Open it on OpenSea.");
}

export function inkPurchaseRpc(url: string): InkRpc {
  return async <T>(method: string, params: unknown[] = []) => {
    const result = await fetch(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(8_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    requireCheck(result.ok);
    const body = await result.json() as { id?: number; result?: T; error?: unknown };
    requireCheck(body.id === 1 && !body.error && Object.hasOwn(body, "result"));
    return body.result as T;
  };
}

export async function requireInk(rpc: InkRpc) {
  requireCheck(await rpc("eth_chainId") === "0xdef1");
}

function ownerCall(tokenId: string) {
  return { to: thinkers.address, data: encodeFunctionData({ abi: ownership, functionName: "ownerOf", args: [BigInt(tokenId)] }) };
}

export function checkInkCall(transaction: Call, input: PurchaseInput) {
  requireCheck(transaction.to.toLowerCase() === exchange && BigInt(transaction.value) === BigInt(input.maxValueWei));
  const selector = transaction.data.slice(0, 10);
  requireCheck(selector === basicSelectors.fulfillBasicOrder || selector === basicSelectors.fulfillBasicOrder_efficient_6GL6yc);
  const decoded = decodeFunctionData({ abi: seaportAbi, data: transaction.data });
  requireCheck(decoded.functionName === "fulfillBasicOrder" || decoded.functionName === "fulfillBasicOrder_efficient_6GL6yc");
  const [p] = decoded.args;
  const canonical = encodeFunctionData({ abi: seaportAbi, functionName: decoded.functionName, args: [p] });
  const data = transaction.data.toLowerCase();
  requireCheck(data === canonical || (data.startsWith(canonical) && data.length === canonical.length + 8));
  const seller = p.offerer.toLowerCase() as Address;
  requireCheck(p.offerToken.toLowerCase() === thinkers.address && p.offerIdentifier === BigInt(input.tokenId) && p.offerAmount === 1n &&
    p.considerationToken === zeroAddress && p.considerationIdentifier === 0n && p.considerationAmount > 0n &&
    (p.basicOrderType === 0 || p.basicOrderType === 1) && p.zone === zeroAddress &&
    p.offererConduitKey.toLowerCase() === conduitKey &&
    (p.fulfillerConduitKey === zeroHash || p.fulfillerConduitKey.toLowerCase() === conduitKey) &&
    p.totalOriginalAdditionalRecipients === BigInt(p.additionalRecipients.length) &&
    p.additionalRecipients.length <= 1 && seller !== input.buyer &&
    BigInt(seller) > 0xffffn && BigInt(input.buyer) > 0xffffn &&
    !compromisedIn(seller).length && !compromisedIn(input.buyer).length);
  const payouts = new Map<string, bigint>([[seller, p.considerationAmount]]);
  for (const line of p.additionalRecipients) {
    requireCheck(line.recipient.toLowerCase() === venueSafe && line.amount > 0n && !payouts.has(venueSafe));
    payouts.set(venueSafe, line.amount);
  }
  requireCheck([...payouts.values()].reduce((sum, value) => sum + value, 0n) === BigInt(transaction.value));
  return { seller, payouts, start: p.startTime, end: p.endTime, parameters: p, method: decoded.functionName };
}

/** Bind the decoded basic order to the ask the visitor chose. The maker's counter
 * is part of the signed hash but absent from the fill, so read it from the wallet. */
export async function checkInkWalletPurchase(rpc: InkRpc, transaction: Call, input: PurchaseInput, calldataHash: Hex) {
  requireCheck(keccak256(transaction.data) === calldataHash);
  const { seller, parameters, method } = checkInkCall(transaction, input);
  const order = fulfillmentToCartOrder({
    chain: thinkers.chainId, to: exchange, value: input.maxValueWei, function: method, input_data: { parameters },
  }, { chainId: thinkers.chainId, collection: thinkers.address, ...input });
  const counter = await rpc<Hex>("eth_call", [{ to: exchange, data: encodeFunctionData({
    abi: makerCounter, functionName: "getCounter", args: [seller],
  }) }, "latest"]);
  requireCheck(/^0x[\da-f]{64}$/i.test(counter) &&
    orderHash({ ...order.advancedOrder.parameters, counter: BigInt(counter).toString() }) === input.orderHash);
}

async function verifyContracts(rpc: InkRpc, block: Hex, buyer: Address, seller: Address) {
  const fetchCode = (address: string) => rpc<Hex>("eth_getCode", [address, block]);
  const [codes, buyerCode, sellerCode, singleton, resolved, channel] = await Promise.all([
    Promise.all(Object.entries(reviewedCode).map(async ([address, hash]) => keccak256(await fetchCode(address)) === hash)),
    fetchCode(buyer), fetchCode(seller),
    rpc<string>("eth_getStorageAt", [venueSafe, "0x0", block]),
    rpc<string>("eth_call", [{ to: controller, data: encodeFunctionData({
      abi: reviewAbi, functionName: "getConduit", args: [conduitKey],
    }) }, block]),
    rpc<string>("eth_call", [{ to: controller, data: encodeFunctionData({
      abi: reviewAbi, functionName: "getChannelStatus", args: [conduit, exchange],
    }) }, block]),
  ]);
  requireCheck(codes.every(Boolean) && buyerCode === "0x" && sellerCode === "0x" &&
    singleton?.toLowerCase() === word(safeSingleton) &&
    resolved?.toLowerCase() === word(conduit) + wordInt(1n).slice(2) && channel === wordInt(1n));
}

function verifyLogs(logs: Log[], input: PurchaseInput, checked: ReturnType<typeof checkInkCall>, simulated: boolean) {
  let delivered = false, orderFilled = false, funded = false, safePaid = false;
  const outstanding = new Map(checked.payouts);
  // ETH movements: traced in a simulation from 0xee…ee today; logged from EIP-7708's system address, in
  // simulations and in real receipts, once Ink adopts it (apps/api/src/ether-logs.ts). A receipt with no
  // ETH log is read as before; one with ETH logs has them checked as exactly as a simulation's.
  const ether = etherLogReader(logs);
  requireCheck(ether.readable);
  const readsEther = simulated || ether.emitter !== null;
  for (const entry of logs) {
    const emitter = entry.address.toLowerCase();
    const kind = ether.kind(entry);
    const [topic, from, to, token] = entry.topics.map(t => t.toLowerCase());
    const data = entry.data.toLowerCase();
    if (emitter === thinkers.address && topic === transfer) {
      requireCheck(!delivered && entry.topics.length === 4 && data === "0x" && from === word(checked.seller) &&
        to === word(input.buyer) && token === wordInt(BigInt(input.tokenId)));
      delivered = true;
    } else if (emitter === exchange && topic === fulfilled) {
      requireCheck(!orderFilled && entry.topics.length === 3 && from === word(checked.seller) && to === zeroHash &&
        data.startsWith(input.orderHash + word(input.buyer).slice(2)));
      orderFilled = true;
    } else if (emitter === venueSafe && topic === safeReceived) {
      requireCheck(!safePaid && entry.topics.length === 2 && from === word(exchange) &&
        checked.payouts.has(venueSafe) && data === wordInt(checked.payouts.get(venueSafe)!));
      safePaid = true;
    } else if (kind === "skip") {
      continue;
    } else if (readsEther && kind === "ether" && topic === transfer) {
      requireCheck(entry.topics.length === 3 && /^0x[\da-f]{64}$/.test(data));
      if (from === word(input.buyer) && to === word(exchange)) {
        requireCheck(!funded && data === wordInt(BigInt(input.maxValueWei)));
        funded = true;
      } else {
        requireCheck(from === word(exchange) && /^0x0{24}[\da-f]{40}$/.test(to ?? ""));
        const recipient = "0x" + to!.slice(26);
        const amount = outstanding.get(recipient);
        requireCheck(amount !== undefined && data === wordInt(amount));
        outstanding.delete(recipient);
      }
    } else {
      // This basic path emits only the reviewed fill, delivery and payout logs.
      throw new InkPurchaseUnavailable("Unexpected purchase log. Open this listing on OpenSea.");
    }
  }
  requireCheck(delivered && orderFilled && safePaid === checked.payouts.has(venueSafe) &&
    (!readsEther || (funded && outstanding.size === 0)));
}

export async function simulateInkPurchase(rpc: InkRpc, input: PurchaseInput, transaction: Call, block: Hex) {
  const checked = checkInkCall(transaction, input);
  await verifyContracts(rpc, block, input.buyer, checked.seller);
  const owner = ownerCall(input.tokenId);
  const results = await rpc<{ timestamp: Hex; calls: SimCall[] }[]>("eth_simulateV1", [{
    blockStateCalls: [{ calls: [owner, { from: input.buyer, ...transaction }, owner] }],
    traceTransfers: true, validation: false,
  }, block]);
  requireCheck(results.length === 1 && results[0]?.calls.length === 3);
  const [{ timestamp, calls: [before, fill, after] }] = results as [{ timestamp: Hex; calls: [SimCall, SimCall, SimCall] }];
  requireCheck(/^0x[\da-f]+$/i.test(timestamp) && BigInt(timestamp) >= checked.start && BigInt(timestamp) < checked.end &&
    before.status === "0x1" && fill.status === "0x1" && after.status === "0x1" &&
    before.returnData.toLowerCase() === word(checked.seller) && fill.returnData === wordInt(1n) &&
    after.returnData.toLowerCase() === word(input.buyer));
  verifyLogs(fill.logs, input, checked, true);
  requireCheck(/^0x[\da-f]+$/i.test(fill.gasUsed) && BigInt(fill.gasUsed) > 0n);
  return { gasUsed: fill.gasUsed, orderEndTime: checked.end };
}

export async function checkInkBuyerFunds(rpc: InkRpc, input: PurchaseInput, gasUsed: string, block: Hex) {
  const [balance, gasPrice] = await Promise.all([
    rpc<Hex>("eth_getBalance", [input.buyer, block]),
    rpc<Hex>("eth_gasPrice"),
  ]);
  requireCheck(/^0x[\da-f]{1,64}$/i.test(balance) && /^0x[\da-f]{1,64}$/i.test(gasPrice) && BigInt(gasPrice) > 0n);
  const fee = BigInt(gasUsed) * BigInt(gasPrice);
  requireCheck(BigInt(balance) >= BigInt(input.maxValueWei) + fee);
  return fee.toString();
}

export function encodeInkFulfillment(fill: Parameters<typeof encodeFulfillment>[0]) {
  requireCheck([57073, "57073", "ink"].includes(fill.chain) && fill.to.toLowerCase() === exchange &&
    (!fill.calldata_suffix || /^0x[\da-f]{8}$/i.test(fill.calldata_suffix)));
  const method = fill.function.split("(")[0]?.trim();
  requireCheck(method === "fulfillBasicOrder" || method === "fulfillBasicOrder_efficient_6GL6yc");
  const checked = addTip(fill, { recipient: zeroAddress, feeBps: 0n });
  const transaction = encodeFulfillment({ ...checked.transaction, chain: thinkers.chainId, to: exchange });
  requireCheck(checked.currency === "native" && BigInt(transaction.value) === checked.basisWei);
  return transaction;
}

type Receipt = {
  status: string; transactionHash: string; blockHash: string; blockNumber: Hex;
  from: string; to: string; logs: Log[];
};
type MinedCall = {
  hash: string; blockHash: string; blockNumber: string; from: string;
  to: Address; input: Hex; value: Hex;
};

export async function confirmInkPurchase(rpc: InkRpc, input: PurchaseInput & { hash: Hex; calldataHash: Hex }) {
  const [receipt, tx] = await Promise.all([
    rpc<Receipt | null>("eth_getTransactionReceipt", [input.hash]),
    rpc<MinedCall | null>("eth_getTransactionByHash", [input.hash]),
  ]);
  if (!tx) return "pending";
  requireCheck(tx.hash.toLowerCase() === input.hash && tx.from.toLowerCase() === input.buyer &&
    keccak256(tx.input) === input.calldataHash);
  const checked = checkInkCall({ to: tx.to, data: tx.input, value: tx.value }, input);
  if (!receipt || !tx.blockHash) return "pending";
  requireCheck(receipt.transactionHash.toLowerCase() === input.hash && tx.blockHash === receipt.blockHash &&
    tx.blockNumber === receipt.blockNumber && receipt.from.toLowerCase() === input.buyer && receipt.to.toLowerCase() === exchange);
  if (receipt.status === "0x1") {
    verifyLogs(receipt.logs, input, checked, false);
    const owner = await rpc<string>("eth_call", [ownerCall(input.tokenId), receipt.blockNumber]);
    requireCheck(owner?.toLowerCase() === word(input.buyer));
  } else {
    requireCheck(receipt.status === "0x0" && receipt.logs.length === 0);
  }
  const canonical = await rpc<{ hash: Hex } | null>("eth_getBlockByNumber", [receipt.blockNumber, false]);
  requireCheck(canonical?.hash === receipt.blockHash);
  return receipt.status === "0x0" ? "reverted" : "delivered";
}
