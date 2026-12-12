import { slugify, syncConfigOf } from "../../apps/api/src/collections.ts";
import { bookFor, collectionKey, registryFor } from "../../apps/api/src/env.ts";
import { seedOperatorDescriptions } from "../../apps/api/src/marketplace-scheduled.ts";
import type { operatorEnv, OperatorBindings } from "./config.ts";
import { STARTUP_MARKER_PREFIX } from "./placement.ts";

type Marketplace = ReturnType<typeof operatorEnv>;
const placedRevisions = new Set<string>();
const placing = new Set<string>();
const keeping = new Set<string>();
const checkedUntil = new Map<string, number>();
const CHECK_INTERVAL_MS = 15_000;

/** Only the requested collection receives a renewable interest lease. Other books retain their own expiry alarms. */
export async function viewedCollection(path: string, env: Marketplace) {
  const market = env.operatorMarket;
  const api = /^\/v1\/collections\/(\d+)\/(0x[\da-f]{40})\/(?:items|depth|tokens|ws)(?:\/|$)/i.exec(path);
  if (api) return market.pins.find(pin => pin.chainId === Number(api[1]) && pin.address === api[2]!.toLowerCase());
  if (market.pins.length === 1 && /^\/(?:items(?:\/\d+)?|for-sale)?$/.test(path)) return market.pins[0];
  const slug = /^\/c\/([a-z0-9-]+)(?:\/|$)/i.exec(path)?.[1]?.toLowerCase();
  if (!slug) return;
  const named = market.pins.filter(pin => pin.address === slug || slugify(pin.openseaSlug || pin.name) === slug);
  if (named.length === 1) return named[0];
  // The registry assigns a suffix when two collections want the same slug.
  const record = await registryFor(env).getBySlug(slug).catch(() => null);
  return record ? market.pins.find(pin => pin.address === record.address) : undefined;
}

function keepAlive(env: Marketplace, key: string, ctx: ExecutionContext, collection?: string): void {
  if (!collection) return;
  const pin = env.operatorMarket.pins.find(pin => pin.address === collection);
  if (!pin) return;
  const ident = { chainId: pin.chainId, collection };
  const flight = key + "/" + collectionKey(ident);
  const now = Date.now();
  if (keeping.has(flight) || (checkedUntil.get(flight) ?? 0) > now) return;
  keeping.add(flight);
  ctx.waitUntil((async () => {
    await seedOperatorDescriptions(env, Date.now(), collection).catch(() => undefined);
    const record = await registryFor(env).get(collectionKey(ident));
    if (record && record.status !== "hidden") {
      await bookFor(env, ident).watchMarket(syncConfigOf(record), env.operatorMarket.registryName);
      if (checkedUntil.size >= 128 && !checkedUntil.has(flight)) checkedUntil.delete(checkedUntil.keys().next().value!);
      checkedUntil.set(flight, now + CHECK_INTERVAL_MS);
    }
  })().catch(() => undefined).finally(() => keeping.delete(flight)));
}

function markerPrefix(env: Pick<OperatorBindings, "CF_VERSION">) {
  const deployment = env.CF_VERSION?.id;
  return deployment ? STARTUP_MARKER_PREFIX + encodeURIComponent(deployment) + "/" : null;
}

/** A schedule added by hand must wait for this deployment to start its objects over HTTP. */
export async function marketplaceWasStarted(env: OperatorBindings): Promise<boolean> {
  const prefix = markerPrefix(env);
  if (!env.MEDIA || prefix === null) return false;
  const { objects } = await env.MEDIA.list({ prefix, limit: 1 });
  return objects.length > 0;
}

/** A previous claim places the settings object, but may have selected different books. */
export async function marketWasPlaced(env: OperatorBindings, revision: string): Promise<boolean> {
  const prefix = markerPrefix(env);
  if (!env.MEDIA || prefix === null) return false;
  const key = prefix + revision;
  if (placedRevisions.has(key)) return true;
  if (!await env.MEDIA.head(key)) return false;
  placedRevisions.add(key);
  return true;
}

/** Books check their own RPC's chain where they first use it (objects.ts, rpc-chain.ts). */
export function queueMarketplaceStartup(env: Marketplace, revision: string, settingsName: string, ctx: ExecutionContext, collection?: string): void {
  const prefix = markerPrefix(env);
  const key = prefix === null ? null : prefix + revision;
  // Placement lasts for a deployment. Interest in the viewed collection expires independently.
  keepAlive(env, key ?? revision, ctx, collection);
  if (key !== null && placedRevisions.has(key)) return;
  if (key !== null && placing.has(key)) return;
  if (key !== null) placing.add(key);
  ctx.waitUntil((async () => {
    if (await marketWasPlaced(env, revision)) return;
    // No marker is written, so a later view tries again once the RPC is put right.
    const registry = registryFor(env);
    await Promise.all(env.operatorMarket.pins.map(async pin => {
      const ident = { chainId: pin.chainId, collection: pin.address };
      const record = await registry.get(collectionKey(ident));
      if (!record) throw new Error("The registry has not loaded this collection.");
      const book = bookFor(env, ident);
      if (record.status === "hidden") await book.unconfigure(env.operatorMarket.registryName);
      else await book.startFirstSync(syncConfigOf(record), env.operatorMarket.registryName);
    }));
    // The marker is immutable per revision. A late initializer cannot replace
    // a newer claim's proof. Its name contains only the deployment ID and claim
    // timestamp (or "unclaimed"). Its settings name can recover the placement
    // record if the record is deleted after startup.
    if (env.MEDIA && prefix !== null && key !== null) {
      await env.MEDIA.put(key, "", { onlyIf: new Headers({ "If-None-Match": "*" }), customMetadata: { settings: settingsName } });
      placedRevisions.add(key);
    }
    // The template ships no Cron Trigger (see wrangler.jsonc), so the once-only read of each
    // collection's description, picture and supply runs here, and again on a later view while it
    // fails (keepAlive). The books were started above.
    await seedOperatorDescriptions(env, Date.now()).catch(() => undefined);
  })().catch(() => { /* The next page view can retry. */ }).finally(() => {
    if (key !== null) placing.delete(key);
  }));
}
