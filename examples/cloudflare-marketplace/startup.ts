import { syncConfigOf } from "../../apps/api/src/collections.ts";
import { bookFor, collectionKey, registryFor } from "../../apps/api/src/env.ts";
import { seedOperatorDescriptions } from "../../apps/api/src/marketplace-scheduled.ts";
import type { operatorEnv, OperatorBindings } from "./config.ts";
import { STARTUP_MARKER_PREFIX } from "./placement.ts";

type Marketplace = ReturnType<typeof operatorEnv>;
const placedRevisions = new Set<string>();
const placing = new Set<string>();
const keeping = new Set<string>();

/**
 * What the minute trigger used to do, now on a visitor's page view, and only what is needed: a
 * book whose alarm the runtime gave up on is told what it is again, which sets the alarm, and a
 * collection's description is tried again if its wait is over. A healthy site costs one cheap
 * question for each book and starts no work. One at a time for each isolate; never holds a response.
 */
function keepAlive(env: Marketplace, key: string, ctx: ExecutionContext): void {
  if (keeping.has(key)) return;
  keeping.add(key);
  ctx.waitUntil((async () => {
    await seedOperatorDescriptions(env, Date.now()).catch(() => undefined);
    const registry = registryFor(env);
    await Promise.all(env.operatorMarket.pins.map(async pin => {
      const ident = { chainId: pin.chainId, collection: pin.address };
      const book = bookFor(env, ident);
      if (await book.loopAlive()) return;
      const record = await registry.get(collectionKey(ident));
      if (record && record.status !== "hidden") await book.configure(syncConfigOf(record), env.operatorMarket.registryName);
    }));
  })().catch(() => undefined).finally(() => { keeping.delete(key); }));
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
export function queueMarketplaceStartup(env: Marketplace, revision: string, settingsName: string, ctx: ExecutionContext): void {
  const prefix = markerPrefix(env);
  const key = prefix === null ? null : prefix + revision;
  // Placed already: nothing to place, but a book whose alarm stopped is restarted by this view.
  if (key !== null && placedRevisions.has(key)) return keepAlive(env, key, ctx);
  if (key !== null && placing.has(key)) return;
  if (key !== null) placing.add(key);
  ctx.waitUntil((async () => {
    if (await marketWasPlaced(env, revision)) return keepAlive(env, key!, ctx);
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
