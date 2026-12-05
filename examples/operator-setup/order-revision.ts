import { createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { buildBulkOrders, orderHash, type OrderComponentsJson } from "@hub/shared";
import { keccak256, stringToHex } from "viem";
import { variablesFromSettings, type OperatorSettings, type SettingVariables } from "../operator-settings/settings.ts";
import { settingText } from "./variables.ts";

export const changedOrderSettings = "Marketplace settings changed. Prepare the order again.";

// Ethereum's order parser accepts leading zeroes on decimal amounts.
const uint256 = /^\d{1,78}$/;

type OrderRevision = { stored: string } | { hostingKey: string | null; identity: string };

// Keep this list and its order compatible with salts issued by earlier releases.
// Stored settings use the same list (plus their format version) when deciding
// whether a replacement needs a new binding.
const orderSettingsVariables = [
  "MARKET_CHAIN_ID", "MARKET_COLLECTIONS", "MARKET_REVIEWED_COLLECTIONS", "MARKET_VENUES",
  "FEE_BPS", "FEE_RECIPIENT", "MARKET_SITE_NAME", "MARKET_THEME", "PANDO_DATA_ORIGIN",
] as const satisfies readonly (keyof SettingVariables)[];

function orderSettingsIdentity(env: SettingVariables) {
  return JSON.stringify(orderSettingsVariables.map(name => settingText(env[name])));
}

export function sameOrderSettings(before: OperatorSettings, after: OperatorSettings): boolean {
  return before.v === after.v &&
    orderSettingsIdentity(variablesFromSettings(before)) === orderSettingsIdentity(variablesFromSettings(after));
}

/**
 * sameOrderSettings, except that the operator's own reviews may name different OpenSea slugs. Only the
 * setup page's slug correction asks this (claim.ts changeOptions). An order a seller signs names the
 * contract, the fee and the fee wallet, never an OpenSea slug, so a corrected slug changes no order
 * signed or still to be signed, and keeping the binding keeps every listing, offer and unsent draft
 * valid. Every other change still goes through sameOrderSettings. orderSettingsIdentity itself is
 * unchanged: a site set up by hand still mixes it, slug and all, into the salts it issues.
 */
export function sameOrderSettingsBesideSlugs(before: OperatorSettings, after: OperatorSettings): boolean {
  const withoutSlugs = (settings: OperatorSettings) => ({ ...settings, reviews: settings.reviews.map(review => ({ ...review, openseaSlug: "" })) });
  return sameOrderSettings(withoutSlugs(before), withoutSlugs(after));
}

export function orderRevision(stored: string | null, env: SettingVariables, hostingKey: string | null = null): OrderRevision {
  if (stored) return { stored };
  return { hostingKey, identity: orderSettingsIdentity(env) };
}

function tag(key: string, purpose: string, nonce: string, identity = "") {
  return createHmac("sha256", key).update(purpose + "\0").update(Buffer.from(nonce, "hex")).update(identity).digest("hex");
}

function matches(a: string, b: string) {
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function storedTag(record: string, nonce: string) {
  return tag(record, "operator-order/v2", nonce).slice(0, 32);
}

function hostingTags(key: string, nonce: string, identity: string) {
  return tag(key, "operator-hand-order/v2", nonce).slice(0, 16) +
    tag(key, "operator-hand-settings/v2", nonce, identity).slice(0, 16);
}

function validRevision(salt: string, revision: OrderRevision) {
  const nonce = salt.slice(0, 32);
  const tail = salt.slice(32);
  if ("stored" in revision) return matches(tail, storedTag(revision.stored, nonce));
  const { hostingKey, identity } = revision;
  if (hostingKey) {
    const expected = hostingTags(hostingKey, nonce, identity);
    if (matches(tail.slice(0, 16), expected.slice(0, 16))) return matches(tail, expected);
  }
  // Manually configured sites historically accepted independent orders with the
  // current terms. Also honor the old revision check on drafts from earlier kits.
  return !tail.startsWith("70616e64") || tail.slice(8, 20) === keccak256(stringToHex("operator-order:" + identity)).slice(2, 14);
}

function saltHex(value: unknown) {
  if (typeof value !== "string" || !uint256.test(value)) return null;
  const hex = BigInt(value).toString(16);
  return hex.length <= 64 ? hex.padStart(64, "0") : null;
}

export function matchesOrderRevision(value: string, revision: OrderRevision) {
  const salt = saltHex(value);
  return salt !== null && validRevision(salt, revision);
}

function bindOrder(order: OrderComponentsJson, revision: OrderRevision): OrderComponentsJson {
  const salt = saltHex(order.salt);
  if (!salt) throw new Error("Prepared order has an invalid salt.");
  const nonce = salt.slice(0, 32);
  const suffix = "stored" in revision ? storedTag(revision.stored, nonce)
    : revision.hostingKey ? hostingTags(revision.hostingKey, nonce, revision.identity) : salt.slice(32);
  return { ...order, salt: BigInt(`0x${nonce}${suffix}`).toString() };
}

type OrderPlan = { typedData?: { domain: { chainId: number }; message: OrderComponentsJson } | null; orders?: OrderComponentsJson[] | null;
  intent?: { salt: string }; orderHash?: string };

export async function bindPreparedOrder(response: Response, revision: OrderRevision, bulk: boolean) {
  if ("hostingKey" in revision && !revision.hostingKey) return response;
  const plan = await response.json() as OrderPlan;
  if (bulk && plan.orders && plan.typedData) {
    const orders = plan.orders.map(order => bindOrder(order, revision));
    // Only the tree changes with the salts. The domain (name, version, chain and
    // verifying contract), the types and the primary type are the prepared plan's,
    // kept whole: a Sepolia site's plan is signed for Sepolia, never for chain 1.
    const { message } = buildBulkOrders(plan.typedData.domain.chainId, orders).typedData;
    return Response.json({ ...plan, orders, typedData: { ...plan.typedData, message } }, response);
  }
  if (!plan.typedData) return Response.json(plan, response);
  const message = bindOrder(plan.typedData.message, revision);
  return Response.json({
    ...plan, typedData: { ...plan.typedData, message }, orderHash: orderHash(message),
    ...(plan.intent && { intent: { ...plan.intent, salt: message.salt } }),
  }, response);
}

type Submission = { order?: { salt?: unknown }; orders?: { salt?: unknown }[]; salt?: unknown };

export async function submissionRevision(request: Request, revision: (() => Promise<OrderRevision>) | undefined, kind: "bulk" | "ink" | "single") {
  // Active admission checks the validated order after replay detection. On a
  // different chain there is no admission route, but stale drafts still get
  // the existing response asking the maker to prepare again.
  const reader = request.clone().body?.getReader();
  if (!reader) return "unchecked";
  let length = 0;
  let text = "";
  const decoder = new TextDecoder();
  let input: Submission | null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > (kind === "ink" ? 4096 : 512 * 1024)) return "too_large";
      if (revision) text += decoder.decode(value, { stream: true });
    }
    if (!revision) return "unchecked";
    input = JSON.parse(text + decoder.decode());
  } catch { return "unchecked"; }
  finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const values = kind === "bulk" && Array.isArray(input?.orders) ? input.orders
    : kind === "ink" ? [input] : [input?.order];
  const salts = values.map(order => saltHex(order?.salt)).filter((salt): salt is string => salt !== null);
  if (!salts.length) return "unchecked";
  const current = await revision();
  return salts.some(salt => !validRevision(salt, current)) ? "stale" : "current";
}
