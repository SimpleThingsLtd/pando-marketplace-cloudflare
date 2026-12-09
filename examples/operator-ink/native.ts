import { compromisedIn } from "@hub/shared";
import { z } from "zod";
import { inkSettings, type InkSettings } from "./config.ts";
import { inventoryObservation } from "./sources.ts";
import { canonical, inkClient, inkHead, NativeRefused } from "./native-chain.ts";
import { buy, cancel, cancelDraft, cancellation, draftCancellation, confirm, draft, hash, health, prepare, purchase, receipt, replaySubmission, submission, submit, type NativeStore } from "./native-orders.ts";

export type NativeHost = {
  store: NativeStore;
  allow: (wallet: boolean) => Promise<boolean>;
  checkNewOrder?: (salt: string, refuse: (message: string) => never) => Promise<void>;
};
export const nativeBase = "/api/ink/native";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const walletRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("/prepare"), input: draft }),
  z.object({ action: z.literal("/submit"), input: submission }),
  z.object({ action: z.literal("/buy"), input: purchase }),
  z.object({ action: z.literal("/cancel"), input: cancellation }),
  z.object({ action: z.literal("/cancel-draft"), input: draftCancellation }),
  z.object({ action: z.literal("/receipt"), input: receipt }),
]);
const limited = () => Response.json({ error: "Too many Ink requests. Retry in a minute." },
  { status: 429, headers: { ...headers, "Retry-After": "60" } });

const makerQuery = cancellation.shape.account;

function pastFeeWallet(env: InkSettings) {
  return env.SUSPEND_PAST_FEE_LISTINGS === "true" ? (inkSettings(env).feeRecipient ?? "") : undefined;
}

export async function nativePage(env: InkSettings, host: NativeHost, after: string | null, maker?: string) {
  if (after !== null) hash.parse(after);
  const page = await host.store.page(after);
  const candidates = page.rows.filter(row => !maker || row.order.offerer === maker);
  const describe = (row: typeof candidates[number], state: "active" | "suspended" | "unverified") => ({
    orderHash: row.orderHash, tokenId: row.order.offer[0]!.identifierOrCriteria, maker: row.order.offerer,
    priceWei: row.priceWei, state, expires: row.order.endTime,
  });
  const h = await inkHead(inkClient(env.INK_RPC_URL!)).catch(error => {
    if (!maker || error instanceof NativeRefused) throw error;
    return null;
  });
  if (!h) return {
    status: "partial", rows: candidates.filter(row => Number(row.order.endTime) > Date.now() / 1000).map(row => describe(row, "unverified")),
    next: page.next, block: "", readAt: null, freshUntil: null,
  };
  let unavailable = false;
  const rows = await Promise.all(candidates.map(async row => {
    let state: Awaited<ReturnType<typeof health>> | "unverified";
    try { state = await health(h, row, host.store, pastFeeWallet(env)); }
    catch { unavailable = true; state = "unverified"; }
    if (state === "closed" || (!maker && state === "suspended")) return [];
    return [describe(row, state)];
  }));
  await canonical(h);
  return { status: unavailable ? "partial" : "available", rows: rows.flat(), next: page.next, block: h.block.toString(),
    ...inventoryObservation(Date.now(), h.now * 1000) };
}

export async function nativeRoute(request: Request, env: InkSettings, host?: NativeHost) {
  const url = new URL(request.url);
  const action = url.pathname.slice(nativeBase.length);
  const writing = request.method === "POST";
  const missingConfiguration = () => json({ error: "Configure the operator Ink RPC and order storage." }, 503);
  if (!host || (!env.INK_RPC_URL && !(writing && action === "/submit"))) return missingConfiguration();
  if (writing && (request.headers.get("sec-fetch-site") === "cross-site" ||
    (request.headers.has("origin") && request.headers.get("origin") !== url.origin))) return json({ error: "Use the operator marketplace origin." }, 403);
  if (!writing && (request.method !== "GET" || action)) return json({ error: "Unknown Ink order route." }, 405);
  if (writing && !["/prepare","/submit","/buy","/cancel","/cancel-draft","/receipt"].includes(action)) return json({ error: "Unknown Ink order route." }, 404);
  try {
    if (!await host.allow(writing)) return limited();
    if (!writing) {
      const makers = url.searchParams.getAll("maker");
      if (makers.length > 1) return json({ error: "Name one maker." }, 400);
      const maker = makers.length ? makerQuery.parse(makers[0]) : undefined;
      return json(await nativePage(env, host, url.searchParams.get("after"), maker));
    }
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return json({ error: "Expected JSON." }, 415);
    const reader = request.body?.getReader();
    if (!reader) return json({ error: "Expected a listing request." }, 400);
    const bytes = new Uint8Array(4096);
    let length = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) { await reader.cancel(); return json({ error: "Request too large." }, 413); }
      bytes.set(value, length);
      length += value.length;
    }
    const raw = new TextDecoder().decode(bytes.subarray(0, length));
    if (compromisedIn(raw).length) throw new NativeRefused("The request references a compromised contract.");
    const parsed = walletRequest.parse({ action, input: JSON.parse(raw) });
    if (parsed.action === "/submit") {
      const replay = await replaySubmission(parsed.input, url.origin, host.store);
      if (replay) return json(replay);
      await host.checkNewOrder?.(parsed.input.salt, message => { throw new NativeRefused(message); });
    }
    if (!env.INK_RPC_URL) return missingConfiguration();
    const fee = inkSettings(env);
    const policy = { feeBps: fee.feeBps, feeRecipient: fee.feeRecipient };
    const h = await inkHead(inkClient(env.INK_RPC_URL));
    let result;
    switch (parsed.action) {
      case "/prepare": result = await prepare(h, parsed.input, policy, url.origin, host.store); break;
      case "/submit": result = await submit(h, parsed.input, policy, url.origin, host.store); break;
      case "/buy": result = await buy(h, parsed.input, host.store, pastFeeWallet(env)); break;
      case "/cancel": result = await cancel(h, parsed.input, host.store); break;
      case "/cancel-draft": result = await cancelDraft(h, parsed.input, url.origin); break;
      case "/receipt": result = await confirm(h, parsed.input, host.store); break;
    }
    if (action !== "/submit") await canonical(h);
    if (compromisedIn(JSON.stringify(result)).length) throw new NativeRefused("The review references a compromised contract.");
    const reviewEnd = h.now + 45;
    const expiry = action === "/buy" && "listing" in result ? Math.min(reviewEnd, Number(result.listing.order.endTime)) : reviewEnd;
    return json({ ...result, block: h.block.toString(), validUntil: expiry * 1000 });
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json({ error: "Invalid Ink order request." }, 400);
    if (error instanceof NativeRefused) return json({ error: error.message }, 422);
    return json({ error: "Ink state, simulation or operator order storage is unavailable. Retry the review." }, 503);
  }
}
