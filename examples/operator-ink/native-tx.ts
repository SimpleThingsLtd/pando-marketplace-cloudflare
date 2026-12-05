import { buildNativeFill, seaportCancelAbi } from "../../packages/shared/src/fill.ts";
import { SEAPORT_ADDRESS, toViemOrder, type OrderComponentsJson } from "../../packages/shared/src/seaport.ts";
import { encodeFulfillment } from "../../packages/shared/src/tip.ts";
import { encodeFunctionData, keccak256, parseAbi, stringToHex, type Address, type Hex } from "viem";
import { thinkers } from "./config.ts";

export const splitter = "0xa254df69135d8853d6a387a1e84d2863d4e9c34a";
// Vetted Ink deployment. Refuse the shared builders if their exchange changes.
export const exchange = "0x0000000000000068f116a894984e2db1123eb395";
if (SEAPORT_ADDRESS.toLowerCase() !== exchange) throw new Error("Review the Ink Seaport deployment before building orders.");
const approvalAbi = parseAbi(["function approve(address,uint256)"]);

export function orderNamespace(origin: string, draftNonce?: string) {
  // Older drafts committed to the origin alone. New drafts add a private
  // per-order nonce so the origin cannot be identified from the signed order.
  const identity = draftNonce ? `${origin}/draft/${draftNonce}` : origin;
  return keccak256(stringToHex("operator-native/57073/" + identity)).slice(0, 34) as Hex;
}

export function approvalTx(maker: Address, tokenId: string) {
  return { from: maker, to: thinkers.address, value: "0x0" as const,
    data: encodeFunctionData({ abi: approvalAbi, functionName: "approve", args: [exchange, BigInt(tokenId)] }) };
}
export function fillTx(order: OrderComponentsJson, signature: Hex, buyer: Address) {
  const { to, data, value } = encodeFulfillment(buildNativeFill({ chainId: thinkers.chainId, order, signature, fulfiller: buyer }));
  return { from: buyer, to, data, value };
}
export function cancelTx(order: OrderComponentsJson) {
  return { from: order.offerer as Address, to: exchange, value: "0x0" as const,
    data: encodeFunctionData({ abi: seaportCancelAbi, functionName: "cancel", args: [[toViemOrder(order)]] }) };
}
