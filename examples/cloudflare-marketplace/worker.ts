import { browseResponse, cacheableBrowseRequest } from "./browse-cache.ts";
import { withholdsOpenSea } from "../../apps/api/src/opensea-sharing.ts";
import { secureTransport } from "../../apps/api/src/transport.ts";
import { attemptKey } from "../../apps/api/src/attempt-key.ts";
import { nativeBase } from "../operator-ink/native.ts";
import { NativeRefused } from "../operator-ink/native-chain.ts";
import { purchasePath } from "../operator-ink/purchase-route.ts";
import { MarketChainError, inkSettings, selectMarketChain, thinkers, type MarketChain } from "../operator-ink/config.ts";
import { chainOf, usesOrderBooks } from "../../apps/api/public/chains.js";
import { marketplaceAssets } from "./assets.mjs";
import { inkR2 } from "./ink-store.ts";
import { inkMarket } from "../operator-ink/market.ts";
import { designFor } from "../../apps/api/src/ui/design.ts";
import { app } from "../../apps/api/src/marketplace.ts";
import { runOperatorScheduled } from "../../apps/api/src/marketplace-scheduled.ts";
import { isOperatorDataPath, operatorData } from "../operator-data/routes.mjs";
import { selectedCollections, operatorEnv, OperatorSettingError, type OperatorBindings } from "./config.ts";
import { ConfigurationError } from "../operator-setup/configuration.ts";
import { SETUP_PATH, CLAIM_PATH, STATUS_PATH, OPTIONS_PATH, OPENSEA_PATH, storedSettingsInvalid } from "../operator-setup/claim.ts";
import { SettingsError } from "../operator-settings/settings.ts";
import { ListingError } from "../../apps/api/src/listings.ts";
import { bindPreparedOrder, changedOrderSettings, submissionRevision, matchesOrderRevision, orderRevision } from "../operator-setup/order-revision.ts";
import { cloudflareAdminAttempts, cloudflareSetup, type SetupBindings } from "./setup.ts";
import { deploymentFromRecord, settingsStorage } from "./settings-store.ts";
import type { CollectionBook } from "../../apps/api/src/book.ts";
import type { NativeStore } from "../operator-ink/native-orders.ts";
import { textVariables } from "../operator-setup/variables.ts";
import { storedOrderBinding } from "../operator-setup/store.ts";
import { statusRevision } from "../operator-setup/status-cache.ts";
import { marketplaceWasStarted, marketWasPlaced, queueMarketplaceStartup, viewedCollection } from "./startup.ts";
import { bindingsNearVisitor, locationHintFor, measureCandidate, readPlacement, type Measure } from "./placement.ts";
import { ensureSitePlacement, readSite, siteDeployment } from "./site-placement.ts";
import type { OperatorMarket } from "../../apps/api/src/env.ts";

export { OperatorBook, OperatorRegistry } from "./objects.ts";
export { OperatorSettingsStorage } from "./settings-store.ts";

function failure(status: number, message: string) {
  return Response.json({ error: { type: status === 404 ? "not_found" : status === 409 ? "configuration_changed" :
    status === 413 ? "invalid_request" : "not_configured", message } }, {
    status, headers: { "Cache-Control": "no-store" },
  });
}

const missing = () => failure(404, "No such marketplace route.");
/** A path no route of the engine has, so the engine answers it with its own 404 page (marketplace.ts, notFound). */
const UNLISTED_PAGE = "/__no-such-page";
const isHtmlView = (request: Request, response: Response) =>
  request.method === "GET" && response.ok && response.headers.get("Content-Type")?.startsWith("text/html");

// Positive entry-point list: new top-level PoC APIs never become public on a fork
// as a side effect of an upstream update. Collection APIs are wallet-reviewed
// paths except for the old raw fill builder, which accepts arbitrary OpenSea hashes.
export function marketplacePath(path: string, addresses: string[], chainId: number): boolean {
  if (path.includes("%")) return false;
  if (["/", "/docs", "/v1", "/v1/health", "/v1/collections", "/favicon.ico"].includes(path)) return true;
  // A site with one collection has its pages at the root (collectionPaths); on any other the engine answers 404.
  if (/^\/(?:items(?:\/\d+)?|for-sale)$/.test(path)) return true;
  if (/^\/(?:w|v1\/wallets)\/0x[\da-f]{40}$/i.test(path)) return true;
  if (/^\/v1\/listings\/bulk\/(build|submit)$/.test(path)) return true;
  if (/^\/c\/[a-z0-9-]+(?:\/sale|\/tokens\/\d+)?$/i.test(path) || /^\/v1\/collections\/[a-z0-9-]+$/i.test(path)) return true;
  // Only the site's own chain: a Sepolia site answers nothing under /1/, and an Ethereum site nothing under /11155111/.
  const ident = /^\/(?:v1\/collections|img)\/(\d+)\/(0x[\da-fA-F]{40})(\/.*)?$/.exec(path);
  return Boolean(ident && ident[1] === String(chainId) && addresses.includes(ident[2]!.toLowerCase()) && ident[3] !== "/fills/opensea");
}

const preparesBookOrder = /^\/v1\/(?:listings\/bulk\/build|collections\/(?:1|11155111)\/[^/]+\/(?:listings|offers)\/prepare)$/;
const admitsBookOrder = /^\/v1\/collections\/(?:1|11155111)\/0x[\da-fA-F]{40}\/(?:listings(?:\/submit)?|offers\/submit)$/;

function guardBooks(books: OperatorBindings["BOOK"], apply: CollectionBook["apply"]): OperatorBindings["BOOK"] {
  return new Proxy(books, {
    get(target, key) {
      if (key === "get") return (id: DurableObjectId) => new Proxy(target.get(id), {
        get(stub, method) {
          if (method === "apply") return apply;
          const value = Reflect.get(stub, method);
          return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, stub, args) : value;
        },
      });
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const handlers = {
  async fetch(request: Request, raw: SetupBindings, ctx: ExecutionContext, measure: Measure): Promise<Response> {
    raw = textVariables(raw);
    // Any object this request creates is created near this visitor (see placement.ts).
    raw = bindingsNearVisitor(raw, locationHintFor(request.cf));
    const url = new URL(request.url);
    const path = url.pathname;
    if ([SETUP_PATH, CLAIM_PATH, STATUS_PATH, OPTIONS_PATH, OPENSEA_PATH].includes(path)) return (await cloudflareSetup(request, raw, ctx, measure))!;
    // The operator data console can open before marketplace setup and on Ink.
    // Its unversioned wallet modules revalidate just like its payment script.
    if (!url.search && ["/wallet.js", "/wallet-provider.js", "/chains.js", "/page-context.js"].includes(path) &&
        ["GET", "HEAD"].includes(request.method)) return raw.ASSETS.fetch(request);
    if (["/operator-payment.js", "/operator-setup.js", "/fonts/hanken-grotesk.woff2"].includes(path) && ["GET", "HEAD"].includes(request.method)) {
      return raw.ASSETS.fetch(request);
    }
    // A design's fonts and images (.woff2, .png, .ico only), staged by the build
    // from the files the design check accepted. The URL parser has already
    // removed "." and ".." segments; a name such as brand..woff2 is a file.
    if (/^\/themes\/[a-z0-9-]+(?:\/[\w.-]+)+$/.test(path) && !path.split("/").some(part => part === "." || part === "..") &&
        ["GET", "HEAD"].includes(request.method)) return raw.ASSETS.fetch(request);
    const requestBindings = raw;
    // As on Vercel: the home page of a site whose settings are missing or do not pass goes to /setup,
    // which names what to fix. Other paths keep their own answer, unless the site has no settings at all.
    const reads = request.method === "GET" || request.method === "HEAD";
    const opensHome = reads && (path === "/" || path === "/index.html");
    const showSetup = () => new Response(null, { status: 302, headers: { Location: SETUP_PATH, "Cache-Control": "no-store" } });
    let current: Awaited<ReturnType<typeof readSite>>;
    let deployment: ReturnType<typeof siteDeployment>;
    try {
      current = await readSite(raw, false, cacheableBrowseRequest(request, url) ? ctx : undefined);
      deployment = siteDeployment(raw, current);
    }
    catch (error) {
      if (error instanceof SettingsError) {
        if (opensHome) return showSetup();
        return failure(503, storedSettingsInvalid);
      }
      return failure(503, "Could not read the marketplace settings.");
    }
    raw = deployment.bindings;
    let site = current.site;
    const ensurePlacement = async (market?: OperatorMarket) => {
      const placed = await ensureSitePlacement(requestBindings, current, measure, market);
      if (placed === current) return false;
      current = placed;
      deployment = siteDeployment(requestBindings, placed);
      raw = deployment.bindings;
      site = placed.site;
      return true;
    };
    // A site with no settings at all names no internal variable on any path: a page goes to /setup,
    // a file (such as /favicon.ico, which the browser asks for itself) is not there yet, and anything
    // else is pointed at /setup. /setup and what it loads were answered above, so nothing loops.
    if (deployment.unconfigured && !isOperatorDataPath(path)) {
      if (reads && !opensHome && /\.[a-z0-9]+$/i.test(path)) return missing();
      if (opensHome || (reads && request.headers.get("Accept")?.includes("text/html"))) return showSetup();
      return failure(503, "Open /setup to give your marketplace its settings.");
    }
    const preparesOrder = request.method === "POST" && (preparesBookOrder.test(path) || path === nativeBase + "/prepare");
    const admission = request.method !== "POST" ? null : path === "/v1/listings/bulk/submit" ? "bulk"
      : path === nativeBase + "/submit" ? "ink" : admitsBookOrder.test(path) ? "single" : null;
    const revision = async () => orderRevision(deployment.orderBinding, raw, deployment.orderBinding ? null : await site?.hostingOrderKey());
    const settingsChanged = () => path === nativeBase + "/submit"
      ? Response.json({ error: changedOrderSettings }, { status: 409, headers: { "Cache-Control": "no-store" } })
      : failure(409, changedOrderSettings);
    let writeRefused = false;
    function admitted<T>(value: T | null): T {
      if (value !== null) return value;
      writeRefused = true;
      throw new ListingError(changedOrderSettings);
    }
    async function checkNewOrder(salt: string, refuse: (message: string) => never) {
      if (matchesOrderRevision(salt, await revision())) return;
      writeRefused = true;
      refuse(changedOrderSettings);
    }
    const publish = async (response: Response) => {
      if (writeRefused && admission !== "bulk") {
        void response.body?.cancel().catch(() => undefined);
        return settingsChanged();
      }
      if (writeRefused && admission === "bulk" && response.ok) {
        const { results } = await response.clone().json<{ results: { ok: boolean; reason?: string }[] }>();
        if (results.length && results.every(result => !result.ok && result.reason === changedOrderSettings)) {
          void response.body?.cancel().catch(() => undefined);
          const error = settingsChanged();
          return Response.json({ ...await error.json<object>(), results }, error);
        }
      }
      if (!preparesOrder || !response.ok) return response;
      try {
        const result = await bindPreparedOrder(response, await revision(), path === "/v1/listings/bulk/build");
        if (site && storedOrderBinding(await site.read()) !== deployment.orderBinding) {
          void result.body?.cancel().catch(() => undefined);
          return settingsChanged();
        }
        return result;
      } catch { return failure(503, "Could not read the marketplace settings."); }
    };
    const dataRoute = isOperatorDataPath(path);
    let chainId: MarketChain | undefined;
    try {
      chainId = selectMarketChain(raw, { sepolia: true });
      if (admission) {
        const inactive = (admission === "ink") !== (chainId === 57073);
        const result = await submissionRevision(request, inactive ? revision : undefined, admission);
        if (result === "stale") return settingsChanged();
        if (result === "too_large") return failure(413, "Request too large.");
      }
      if (chainId === 57073 && !dataRoute) {
        if (["/ink-native.js", "/wallet-codec-bundle.js", "/market-data.js", "/venues/opensea-mark-black.svg", "/venues/opensea-mark-white.svg"].includes(path) &&
            ["GET", "HEAD"].includes(request.method)) return raw.ASSETS.fetch(request);
        inkSettings(raw);
        if ((request.method === "GET" && ["/", "/index.html", "/c/thinkers_"].includes(path)) || path === nativeBase || path.startsWith(nativeBase + "/")) {
          await ensurePlacement();
        }
        if (((request.method === "GET" && ["/", "/index.html", "/c/thinkers_", "/api/ink/market"].includes(path)) ||
            (request.method === "POST" && (path === purchasePath || path === purchasePath + "/receipt"))) &&
            raw.CHAIN_READS && !(await raw.CHAIN_READS.limit({ key: attemptKey(request.headers.get("cf-connecting-ip")) })).success) {
          return new Response("Too many market reads. Retry in a minute.", { status: 429, headers: { "Retry-After": "60" } });
        }
        const key = attemptKey(request.headers.get("cf-connecting-ip"));
        const store = raw.MEDIA && inkR2(raw.MEDIA);
        const orderSite = site;
        const nativeStore: NativeStore | undefined = store && orderSite ? {
          ...store, exposure: (maker, tokenId) => orderSite.inkExposure(maker, tokenId),
          observe: (id, state) => orderSite.observeInk(id, state),
          insert: async order => {
            const result = admitted(await orderSite.admitInk(deployment.orderBinding, order));
            if (typeof result === "object") throw new NativeRefused(result.refused);
            return result;
          },
        } : undefined;
        return publish(await inkMarket(request, raw, nativeStore && (raw.INK_RPC_URL || admission === "ink") ? {
          store: nativeStore,
          checkNewOrder: admission === "ink" ? checkNewOrder : undefined,
          allow: async wallet => (await (wallet ? raw.WALLET_READS : raw.CHAIN_READS)?.limit({ key }))?.success === true,
        // raw is the effective deployment here: a stored settings record has
        // already been laid over the variables, so MARKET_DESIGN is the site's design.
        } : undefined, { tokens: designFor(raw.MARKET_DESIGN?.trim().toLowerCase()).tokens }));
      }
    } catch (error) {
      if (!(error instanceof MarketChainError)) return failure(503, "Could not read the marketplace.");
      if (opensHome) return showSetup();
      return failure(503, error.message);
    }
    if (dataRoute && chainId !== undefined && !chainOf(chainId)?.dataService) {
      return failure(404, "The data service covers Ethereum and Ink only. A Sepolia marketplace has no data console.");
    }
    if (dataRoute) {
      // Requests to index a new collection work even before it has passed a
      // marketplace review. The console enforces membership for snapshot access.
      let collections: string[] = [];
      try { collections = chainId === 57073 ? [thinkers.address] : selectedCollections(raw).map(pin => pin.address); } catch { /* incomplete setup */ }
      const key = (address: string, kind: string) => {
        const network = chainId === 57073 ? "ink" : "ethereum";
        if (kind === "activation") return `operator-data/${network}/activation/${address}`;
        if (!collections.includes(address)) throw new Error("Collection outside this marketplace.");
        if (kind === "ownership" || kind === "vault-inventory") return `operator-data/${network}/${kind}/${address}.json`;
        if (kind !== "activity") throw new Error("Unknown snapshot kind.");
        return `operator-data/${network}/${address}.json`;
      };
      const response = await operatorData(request, {
        origin: raw.PANDO_DATA_ORIGIN, paymentPolicy: raw.PANDO_DATA_PAYMENT_POLICY, adminToken: raw.MARKET_ADMIN_TOKEN,
        adminAttempts: cloudflareAdminAttempts(request, raw), collections, chainId, storefront: "cloudflare",
        read: async (address: string, kind: string, entry: string) => {
          const base = key(address, kind);
          const object = await raw.MEDIA.get(entry === "legacy" ? base : base + "/" + entry);
          return object ? { value: await object.json(), etag: object.etag } : null;
        },
        find: async (address: string, kind: string, entry: string, after?: string) => {
          const base = key(address, kind) + "/";
          const { objects } = await raw.MEDIA.list({ prefix: base + entry, startAfter: after ? base + after : undefined, limit: 1 });
          if (!objects.length) return null;
          const object = await raw.MEDIA.get(objects[0]!.key);
          if (!object) throw new Error("Snapshot manifest missing.");
          return { value: await object.json(), etag: object.etag };
        },
        write: async (address: string, kind: string, entry: string, value: unknown, saved: { etag: string } | null) => {
          const onlyIf = saved ? { etagMatches: saved.etag } : new Headers({ "If-None-Match": "*" });
          return Boolean(await raw.MEDIA.put(key(address, kind) + "/" + entry, JSON.stringify(value), { onlyIf }));
        },
      }) ?? missing();
      if (chainId === 1 && !deployment.unconfigured && raw.MEDIA && raw.CF_VERSION?.id && isHtmlView(request, response)) {
        try {
          await ensurePlacement();
          if (current.placement) queueMarketplaceStartup(operatorEnv(raw, true), deployment.revision, current.placement.settings, ctx);
        }
        catch { /* The data console also serves an incomplete marketplace. */ }
      }
      // The collection page asks for an optional first page. Published copies
      // still show after the provider is disconnected, and explicit reads keep
      // their normal response when a particular page is missing.
      if (chainId === 1 && response.status === 404 && url.searchParams.size === 2 &&
          url.searchParams.get("preview") === "1" && url.searchParams.has("kind")) {
        const address = /^\/v1\/market-data\/(?:1\/)?(0x[\da-f]{40})$/i.exec(path)?.[1]?.toLowerCase();
        if (address && collections.includes(address)) {
          void response.body?.cancel().catch(() => undefined);
          const headers = new Headers(response.headers);
          headers.delete("Content-Type");
          return new Response(null, { status: 204, headers });
        }
      }
      return response;
    }

    let env;
    try { env = operatorEnv(raw); }
    catch (error) {
      if (!(error instanceof OperatorSettingError || error instanceof ConfigurationError)) return failure(503, "Check marketplace configuration.");
      if (opensHome) return showSetup();
      return failure(503, error.message);
    }
    if ((marketplaceAssets.has(path.slice(1)) || path === "/wallet-codec-bundle.js") && ["GET", "HEAD"].includes(request.method)) {
      return path.endsWith(".js") ? app.fetch(request, env, ctx) : raw.ASSETS.fetch(request);
    }
    if (!marketplacePath(path, env.operatorMarket.addresses, env.operatorMarket.chainId ?? 1)) {
      // A path not on the list, asked for as a page, gets the site's own 404 page (with the test-network
      // line on a test network). The engine draws it for a path no route has, so nothing the list keeps
      // out is reached. An API path keeps its JSON error whatever it accepts.
      if (reads && !/^\/(?:v1|img)(?:\/|$)/.test(path) && request.headers.get("Accept")?.includes("text/html")) {
        const page = new URL(request.url);
        page.pathname = UNLISTED_PAGE;
        page.search = "";
        return app.fetch(new Request(page, { method: request.method, headers: request.headers }), env, ctx);
      }
      return missing();
    }
    if (!["/v1/health", "/favicon.ico"].includes(path)) {
      try {
        if (await ensurePlacement(env.operatorMarket)) env = operatorEnv(raw);
      } catch {
        return failure(503, "Could not read the marketplace settings.");
      }
    }
    if (current.placement) {
      const prefix = env.operatorMarket.chainId + ":";
      env.priorOrderCollections = Object.keys(current.placement.books).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
    }
    if (admission === "single" || admission === "bulk") env.checkNewOrder = checkNewOrder;
    const orderSite = site;
    if (orderSite && (admission === "single" || admission === "bulk")) {
      env.BOOK = guardBooks(env.BOOK, async (input, extra) => admitted(await orderSite.admitEthereum(deployment.orderBinding, input, extra)));
    }
    const view = request.method === "GET" ? await viewedCollection(path, env) : undefined;
    const response = await publish(await browseResponse(request, env, deployment.revision, view, ctx, scoped => app.fetch(request, scoped, ctx)));
    // A public read with OpenSea withheld cannot renew polling on the operator's private key.
    const eligible = !path.startsWith("/v1/") || !withholdsOpenSea(env, request);
    const viewing = eligible && (response.ok || response.status === 101) ? view : undefined;
    if ((isHtmlView(request, response) || viewing) && env.MEDIA && env.CF_VERSION?.id && current.placement) {
      queueMarketplaceStartup(env, deployment.revision, current.placement.settings, ctx, viewing?.address);
    }
    return response;
  },

  async scheduled(controller: ScheduledController, raw: OperatorBindings, ctx: ExecutionContext) {
    // The template declares no Cron Trigger (see wrangler.jsonc). This handler is kept so that a
    // trigger added by hand still cannot be the first to touch an object.
    // Cron runs in different regions, and a Durable Object stays where its
    // first call placed it. From LHR a Cron-placed settings object in LAX took
    // 135–160 ms per read, compared with 4–9 ms for one placed by an HTTP request.
    // Read R2 before touching any object. With no MEDIA binding, skip Cron.
    const saved = await readPlacement(raw.MEDIA, true);
    if (!saved || !await marketplaceWasStarted(raw)) return;
    try {
      const snapshot = await settingsStorage(raw, saved.placement.settings)?.readDeployment();
      const stored = snapshot?.stored ?? null;
      if (!await marketWasPlaced(raw, statusRevision(stored))) return;
      const { bindings: effective } = deploymentFromRecord(raw, stored, snapshot?.placement ?? saved.placement);
      if (!usesOrderBooks(selectMarketChain(effective, { sepolia: true }))) return;
      const env = operatorEnv(effective);
      ctx.waitUntil(runOperatorScheduled(env, controller.scheduledTime));
    } catch (error) {
      // An empty first deployment serves setup until the operator adds settings.
      if (!(error instanceof SettingsError || error instanceof MarketChainError ||
          error instanceof OperatorSettingError || error instanceof ConfigurationError)) throw error;
    }
  },
};

export function createMarketplaceWorker(measure: Measure = measureCandidate) {
  return {
    fetch: (request: Request, raw: SetupBindings, ctx: ExecutionContext) => secureTransport(request, () => handlers.fetch(request, raw, ctx, measure)),
    scheduled: handlers.scheduled,
  } satisfies ExportedHandler<OperatorBindings>;
}

export default createMarketplaceWorker();
