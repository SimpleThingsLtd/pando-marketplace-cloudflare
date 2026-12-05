import { keccak256, type Hex } from "viem";
import { parseJsonLossless } from "@hub/shared";
import { z } from "zod";
import { thinkers, type InkSettings } from "./config.ts";
import { checkInkBuyerFunds, confirmInkPurchase, encodeInkFulfillment, exchange, inkPurchaseRpc, requireInk, simulateInkPurchase } from "./purchase.ts";
import { purchaseBrowser } from "./purchase-browser.ts";
import { inkPrice } from "./sources.ts";

export const purchasePath = "/api/ink/purchase";
export const purchaseScript = "/api/ink/purchase.js";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/).refine(value => BigInt(value) < 2n ** 256n);
const address = z.string().regex(/^0x[\da-f]{40}$/i).transform(value => value.toLowerCase() as Hex);
const hash = z.string().regex(/^0x[\da-f]{64}$/i).transform(value => value.toLowerCase() as Hex);
const purchaseInput = z.object({
  buyer: address, tokenId: uint, orderHash: hash, maxValueWei: uint.refine(value => value !== "0"),
});
const receiptInput = purchaseInput.extend({ hash, calldataHash: hash });
const fulfillment = z.object({
  fulfillment_data: z.object({ transaction: z.object({
    chain: z.union([z.number(), z.string()]), to: address, function: z.string(),
    value: z.union([z.number(), z.string(), z.bigint()]),
    input_data: z.record(z.string(), z.unknown()), calldata_suffix: z.string().nullish(),
  }) }),
});

export function purchaseRpcConfigured(env: InkSettings) {
  try {
    return new URL(env.INK_PURCHASE_RPC_URL?.trim() ?? "").protocol === "https:";
  } catch {
    return false;
  }
}

export function purchaseEnabled(env: InkSettings) {
  return Boolean(env.OPENSEA_API_KEY?.trim()) && purchaseRpcConfigured(env);
}

export async function inkPurchaseRoute(request: Request, env: InkSettings, path: string) {
  if (path === purchaseScript && ["GET", "HEAD"].includes(request.method)) {
    return new Response(request.method === "HEAD" ? null : purchaseBrowser, {
      headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" },
    });
  }
  if (![purchasePath, purchasePath + "/receipt"].includes(path)) return;
  if (request.method !== "POST") return json({ error: "Use POST for Ink purchase requests." }, 405);
  const isReceipt = path.endsWith("/receipt");
  if (!purchaseRpcConfigured(env) || (!isReceipt && !purchaseEnabled(env))) {
    return json({ error: isReceipt ? "The operator’s Ink receipt service is unavailable. Check your wallet or the Ink explorer." :
      "Operator checkout is unavailable. Open this listing on OpenSea." }, 503);
  }
  const origin = request.headers.get("Origin");
  if ((origin && origin !== new URL(request.url).origin) || request.headers.get("Sec-Fetch-Site") === "cross-site") return json({ error: "Invalid origin." }, 403);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return json({ error: "Expected a JSON purchase request." }, 415);
  }
  let body: unknown;
  try {
    const reader = request.body?.getReader();
    const decoder = new TextDecoder();
    let text = "", size = 0;
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) {
        await reader.cancel();
        return json({ error: "Purchase request is too large." }, 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    body = JSON.parse(text + decoder.decode());
  } catch {
    return json({ error: "Invalid purchase request." }, 400);
  }
  const input = (isReceipt ? receiptInput : purchaseInput).safeParse(body);
  if (!input.success) return json({ error: "Invalid purchase request." }, 400);
  const rpc = inkPurchaseRpc(env.INK_PURCHASE_RPC_URL!.trim());
  const fallback = `https://opensea.io/item/ink/${thinkers.address}/${input.data.tokenId}`;
  try {
    await requireInk(rpc);
    if (isReceipt) {
      const status = await confirmInkPurchase(rpc, receiptInput.parse(body));
      return json({ status }, status === "pending" ? 202 : 200);
    }
    const started = Date.now();
    const { orderHash, buyer } = input.data;
    const response = await fetch("https://api.opensea.io/api/v2/listings/fulfillment_data", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", "Accept": "application/json", "X-API-KEY": env.OPENSEA_API_KEY!.trim() },
      body: JSON.stringify({ listing: { hash: orderHash, chain: "ink", protocol_address: exchange }, fulfiller: { address: buyer } }),
    });
    if (!response.ok) throw new Error();
    const transaction = encodeInkFulfillment(fulfillment.parse(parseJsonLossless(await response.text())).fulfillment_data.transaction);
    const block = await rpc<{ number: Hex; hash: Hex; timestamp: Hex }>("eth_getBlockByNumber", ["latest", false]);
    if (Math.abs(Date.now() - Number(BigInt(block.timestamp)) * 1000) > 60_000) throw new Error();
    const { gasUsed, orderEndTime } = await simulateInkPurchase(rpc, input.data, transaction, block.number);
    const estimatedExecutionFeeWei = await checkInkBuyerFunds(rpc, input.data, gasUsed, block.number);
    const canonical = await rpc<{ hash: Hex }>("eth_getBlockByNumber", [block.number, false]);
    const expiresAt = Math.min(started + 25_000, Number(orderEndTime) * 1000);
    if (!canonical || canonical.hash !== block.hash || Date.now() >= expiresAt) throw new Error();
    return json({
      ...input.data, transaction, calldataHash: keccak256(transaction.data), feeWei: "0",
      price: inkPrice(input.data.maxValueWei), expiresAt, simulatedAtBlock: block.number, gasUsed, estimatedExecutionFeeWei,
    });
  } catch {
    return json({
      error: isReceipt ? "Delivery could not be verified. Check the transaction in your wallet or the Ink explorer." :
        "This listing could not be verified for Ink checkout. Open it on OpenSea.",
      fallback,
    }, 422);
  }
}
