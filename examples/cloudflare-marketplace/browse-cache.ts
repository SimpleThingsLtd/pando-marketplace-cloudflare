import { bookFor, registryFor, type Env, type OperatorMarket } from "../../apps/api/src/env.ts";
import { requestId } from "../../apps/api/src/http.ts";
import { hasPageStanding } from "../../apps/api/src/opensea-sharing.ts";
import { SharedReadBusy, sharedReads } from "./batch-reads.ts";

const FRESH_MS = 30_000;
const STALE_MS = 30_000;
// A 100-listing HTML page can exceed 256 KiB. Keep at most 8 MiB of response bodies per isolate.
const MAX_ENTRIES = 16;
const MAX_BYTES = 512 * 1024;
type Entry = { body: ArrayBuffer; headers: [string, string][]; status: number; fresh: number; until: number };
const recent = new Map<string, Entry>();
const renders = sharedReads<Entry>("render");
const browseVersions = sharedReads<string[]>("validate");

export function cacheableBrowseRequest(request: Request, url: URL): boolean {
  if (request.method !== "GET" || ["authorization", "cookie", "if-none-match", "if-modified-since", "range", "upgrade"].some(key => request.headers.has(key))) return false;
  if (request.headers.has("Origin") && request.headers.get("Origin") !== url.origin) return false;
  // Bound key cardinality to common browse pages. Wallets, searches, setup and checkout use their ordinary routes.
  if (!/^\/(?:items|for-sale|c\/[\w-]+(?:\/sale)?|v1\/collections\/\d+\/0x[\da-f]{40}\/(?:items|depth))$/i.test(url.pathname)) return false;
  for (const [k, v] of url.searchParams) {
    if (url.searchParams.getAll(k).length !== 1) return false;
    if (k === "limit" && ["12", "25", "50", "100"].includes(v)) continue;
    if (k === "sort" && ["low", "high", "token"].includes(v)) continue;
    return false;
  }
  return true;
}

function remember(key: string, entry: Entry) {
  if (entry.status !== 200 || entry.until <= Date.now() || entry.body.byteLength > MAX_BYTES) return;
  if (!recent.has(key) && recent.size >= MAX_ENTRIES) recent.delete(recent.keys().next().value!);
  recent.set(key, entry);
}

function answer(entry: Entry) {
  const headers = new Headers(entry.headers);
  headers.delete("Server-Timing");
  if (entry.status === 200) headers.set("Request-Id", requestId());
  headers.set("Cache-Control", "no-store");
  return new Response([204, 205, 304].includes(entry.status) ? null : entry.body, { status: entry.status, headers });
}

function busy(url: URL) {
  const message = "The marketplace view is still updating. Try again shortly.";
  const init = { status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store", "Request-Id": requestId() } };
  return url.pathname.startsWith("/v1/") ? Response.json({ error: { type: "upstream_error", message } }, init) : new Response(message, init);
}

/** Internal cache only. Every request first passes the deployment and visibility checks.
 * A cancellation, purge or settings change changes the key even at another edge location. */
export async function browseResponse(request: Request, env: Env & { operatorMarket: OperatorMarket }, revision: string,
  pin: OperatorMarket["pins"][number] | undefined, ctx: ExecutionContext, render: (env: Env) => Response | Promise<Response>): Promise<Response> {
  const url = new URL(request.url);
  if (!pin || !cacheableBrowseRequest(request, url)) return render(env);
  const ident = { chainId: pin.chainId, collection: pin.address };
  const book = bookFor(env, ident);
  const registry = registryFor(env);
  let versions: string[];
  try {
    versions = await browseVersions.run(book.id + "/" + registry.id, ctx, () =>
      Promise.all([book.browseRevision(), registry.browseRevision()]));
  }
  catch (error) {
    if (error instanceof SharedReadBusy) return busy(url);
    return render(env); // An older object can still be active during an upgrade.
  }
  const inside = hasPageStanding(request);
  url.searchParams.sort();
  const key = JSON.stringify([url.href, revision, env.CF_VERSION?.id, env.operatorMarket, inside, versions]);
  // A page can never be retrieved via a shared cache URL. Reuse is local to this Worker isolate.
  const read = async (): Promise<Entry> => {
    let deadline: number | undefined;
    const response = await render({
      ...env,
      browseDeadline(until) { deadline = Math.min(deadline ?? Infinity, until ?? Infinity); },
    });
    const now = Date.now();
    const body = await response.arrayBuffer();
    const shareable = response.status === 200 && !response.headers.has("Set-Cookie") && response.headers.get("Vary") !== "*";
    const until = shareable ? Math.min(deadline ?? 0, now + FRESH_MS + STALE_MS) : 0;
    const entry: Entry = { body, headers: [...response.headers], status: response.status, fresh: now + FRESH_MS, until };
    remember(key, entry);
    return entry;
  };

  const entry = recent.get(key);
  if (entry && Date.now() < entry.until) {
    if (Date.now() >= entry.fresh && !renders.active(key)) void renders.run(key, ctx, read).catch(() => undefined);
    return answer(entry);
  }
  const joined = renders.active(key);
  let refreshed: Entry;
  try { refreshed = await renders.run(key, ctx, read); }
  catch (error) {
    if (error instanceof SharedReadBusy) return busy(url);
    throw error;
  }
  // Only successful, cacheable route output can be shared with a second request.
  if (joined && refreshed.until <= Date.now()) return refreshed.status >= 500 ? busy(url) : render(env);
  return answer(refreshed);
}
