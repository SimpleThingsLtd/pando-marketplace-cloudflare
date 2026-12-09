import { readRetryFetch } from "../../apps/api/src/chain.ts";
import { bookFor, collectionKey, registryFor, rpcFor } from "../../apps/api/src/env.ts";
import { syncConfigOf } from "../../apps/api/src/collections.ts";
import { attemptKey } from "../../apps/api/src/attempt-key.ts";
import { inkR2 } from "./ink-store.ts";
import { inkSettings, inkVariables, inkVariableIssues, MarketChainError, selectMarketChain } from "../operator-ink/config.ts";
import { usesOrderBooks } from "../../apps/api/public/chains.js";
import { CLAIM_PATH, OPENSEA_PATH, OPTIONS_PATH, setupRoute, type SetupDeps } from "../operator-setup/claim.ts";
import { SettingsError } from "../operator-settings/settings.ts";
import { PURGE_REASONS, type PurgeEntry } from "../../apps/api/src/opensea-retention.ts";
import { bookReading, openSeaProbe, probeCopy, rpcProbe } from "../operator-setup/probes.ts";
import { ConfigurationError, ethereumRpcUrl, type ConfigurationIssue } from "../operator-setup/configuration.ts";
import { withStoredSettings } from "../operator-settings/settings.ts";
import { operatorConfig, operatorEnv, OperatorSettingError, type OperatorBindings } from "./config.ts";
import { deploymentFromRecord, hasSettingsBinding, settingsStore } from "./settings-store.ts";
import { textVariables } from "../operator-setup/variables.ts";
import { olderDeployment } from "../operator-setup/status-cache.ts";
import { designNotice } from "../../apps/api/src/ui/design.ts";
import { esc } from "../../apps/api/public/render.js";
import { queueMarketplaceStartup } from "./startup.ts";
import { app as marketplaceApp } from "../../apps/api/src/marketplace.ts";
import { creditsExpected, creditsFound } from "../../apps/api/src/ui/credits.ts";
import { claimSite, ensureSitePlacement, readSite, siteDeployment } from "./site-placement.ts";
import { type Measure, type Placement } from "./placement.ts";

export type SetupBindings = OperatorBindings & { MARKET_SETUP_UNLOCK?: string };

function configurationIssues(raw: OperatorBindings): ConfigurationIssue[] {
  try {
    if (selectMarketChain(raw, { sepolia: true }) === 57073) inkSettings(raw);
    else operatorConfig(raw);
    return [];
  } catch (error) {
    if (error instanceof ConfigurationError) return error.issues;
    if (error instanceof MarketChainError || error instanceof OperatorSettingError) return [{ field: error.field, message: error.message }];
    throw error;
  }
}

export function cloudflareAdminAttempts(request: Request, raw: OperatorBindings): Pick<SetupDeps, "store" | "visitor" | "now"> {
  return { store: settingsStore(raw), visitor: attemptKey(request.headers.get("cf-connecting-ip")), now: Date.now };
}

/**
 * The design the site's settings name, when they can be read: the stored
 * record laid over the variables, on either chain. Read from the variable
 * itself, because an Ink site has no Ethereum storefront settings to parse.
 */
function requestedDesign(bindings: SetupBindings): { design?: string; oneCollection: boolean } {
  let chain: number | undefined;
  try { chain = selectMarketChain(bindings, { sepolia: true }); } catch { chain = undefined; }
  // Only a site with exactly one order-book collection (Ethereum or Sepolia) loads one-collection.css.
  const collections = (bindings.MARKET_COLLECTIONS ?? "").split(",").filter(item => item.trim());
  return { design: bindings.MARKET_DESIGN?.trim().toLowerCase() || undefined, oneCollection: usesOrderBooks(chain) && collections.length === 1 };
}

/**
 * /setup says in one plain line when the pages are not using the design the
 * site asked for. The setup page itself never reads a design file.
 */
export async function withDesignNotice(response: Response | null, notice: string | null): Promise<Response | null> {
  if (!notice || !response?.headers.get("Content-Type")?.startsWith("text/html")) return response;
  const html = await response.text();
  const at = html.indexOf("</header>");
  const line = `<p class="notice" id="design-notice" role="status">${esc(notice)}</p>`;
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  return new Response(at < 0 ? html : html.slice(0, at + 9) + "\n" + line + html.slice(at + 9), { status: response.status, headers });
}

export async function cloudflareSetup(request: Request, raw: SetupBindings, ctx: ExecutionContext, measure: Measure) {
  raw = textVariables(raw);
  const attempts = cloudflareAdminAttempts(request, raw);
  // A change of options on the setup page writes the record as a claim does.
  const isClaim = [CLAIM_PATH, OPTIONS_PATH, OPENSEA_PATH].includes(new URL(request.url).pathname);
  let reading: ReturnType<typeof readSite> | undefined;
  const read = () => reading ??= readSite(raw, isClaim);
  let claimed: Placement | undefined;
  let placementPending = false;
  let ink = false;
  try { ink = selectMarketChain(raw, { sepolia: true }) === 57073; }
  catch (error) { if (!(error instanceof MarketChainError)) throw error; }
  const deps: SetupDeps = {
    ...attempts,
    store: settingsStore(raw, {
      read: async () => (await read()).stored,
      claim: async (record, replaces) => {
        const saved = await claimSite(raw, record, replaces, measure);
        claimed = saved.placement;
        placementPending = saved.stored && !claimed;
        return saved.stored;
      },
    }),
    host: "Cloudflare", adminToken: raw.MARKET_ADMIN_TOKEN, unlock: raw.MARKET_SETUP_UNLOCK,
    variables: ink ? inkVariables(raw) : raw,
    hostingVariables: raw,
    hostingIssues: () => ink ? inkVariableIssues(raw) : { blocking: configurationIssues(raw).map(issue => issue.field) },
    configurationIssues: effective => configurationIssues(withStoredSettings(raw, effective.from === "stored" ? effective.settings : null)),
    stored: async record => {
      if (!usesOrderBooks(record.settings.chainId) || !claimed) return;
      const { bindings, revision } = deploymentFromRecord(raw, record, claimed);
      queueMarketplaceStartup(operatorEnv(bindings, true), revision, claimed.settings, ctx);
    },
    // The OpenSea purge control works on the books and registry of the settings in use.
    openSea: {
      purge: async (collection, tokenId) => {
        const env = operatorEnv(siteDeployment(raw, await read()).bindings, true);
        const pins = env.operatorMarket.pins.filter(pin => collection === null || pin.address === collection);
        if (!pins.length) throw new SettingsError("collections", "That collection is not on this marketplace.");
        const totals: Record<string, number> = {};
        for (const pin of pins) {
          const ident = { chainId: pin.chainId, collection: pin.address };
          const book = bookFor(env, ident);
          const removed = tokenId === null ? await book.purgeOpenSeaCollection("byHand", false) : await book.purgeOpenSeaItem(tokenId, "byHand");
          if (tokenId === null) await registryFor(env).clearOpenSea(collectionKey(ident), "byHand");
          for (const [what, count] of Object.entries(removed)) totals[what] = (totals[what] ?? 0) + count;
        }
        return totals;
      },
      log: async () => {
        const env = operatorEnv(siteDeployment(raw, await read()).bindings, true);
        const logs: PurgeEntry[][] = await Promise.all([
          registryFor(env).openSeaPurgeLog(200),
          ...env.operatorMarket.pins.map(pin => bookFor(env, { chainId: pin.chainId, collection: pin.address }).openSeaPurgeLog(200)),
        ]);
        // The registry names a collection by its key (chain:address), a book by its address: the log shows the address.
        return logs.flat().sort((a, b) => b.at - a.at).slice(0, 200)
          .map(entry => ({ ...entry, collection: entry.collection.replace(/^\d+:/, ""), why: PURGE_REASONS[entry.reason] }));
      },
    },
    allowStatus: async () => !raw.CHAIN_READS || (await raw.CHAIN_READS.limit({ key: `setup/${attempts.visitor}` })).success,
    probes: {
      key: openSeaProbe(raw.OPENSEA_API_KEY),
      rpc: async settings => {
        // Ethereum mainnet trading needs the operator's endpoint. Sepolia can use its public node.
        const sepolia = settings.chainId === 11155111 ? rpcFor({ RPC_URL: ethereumRpcUrl(raw.RPC_URL) }, settings.chainId) : null;
        return rpcProbe({
          ethereum: settings.chainId === 1 ? ethereumRpcUrl(raw.RPC_URL) : sepolia?.url,
          ethereumRead: settings.chainId === 1 ? ethereumRpcUrl(raw.READ_RPC_URL, "READ_RPC_URL") : undefined,
          ink: raw.INK_RPC_URL, sharedEthereum: sepolia?.configured === false,
        }, readRetryFetch(settings.chainId) ?? fetch)(settings);
      },
      async storage() {
        if (!hasSettingsBinding(raw) || !raw.MEDIA) return { state: "missing", sentence: probeCopy.storage.missing };
        await raw.MEDIA.list({ limit: 1 });
        return { state: "pass", sentence: probeCopy.storage.pass };
      },
      // The home page as a visitor would get it, checked for a credit to each data source that is on.
      async credits(settings) {
        if (settings.chainId !== 1) return { state: "pass", sentence: probeCopy.credits.pass };
        const env = operatorEnv(siteDeployment(raw, await read()).bindings, true);
        const origin = new URL(request.url).origin;
        let page = await marketplaceApp.fetch(new Request(origin + "/"), env, ctx);
        const next = page.status === 302 ? page.headers.get("Location") : null;
        if (next) { void page.body?.cancel(); page = await marketplaceApp.fetch(new Request(new URL(next, origin)), env, ctx); }
        if (!page.ok) { void page.body?.cancel(); return { state: "unread", sentence: probeCopy.credits.unread }; }
        const found = creditsFound(await page.text());
        return creditsExpected(settings.venues).every(venue => found.includes(venue))
          ? { state: "pass", sentence: probeCopy.credits.pass } : { state: "fail", sentence: probeCopy.credits.fail };
      },
      async book(settings) {
        if (settings.chainId === 57073) {
          if (!raw.MEDIA) return { state: "unread", sentence: probeCopy.book.unread };
          await inkR2(raw.MEDIA).page(null);
        } else {
          const current = await read();
          if (!current.site) return { state: "unread", sentence: bookReading.book };
          const { bindings } = siteDeployment(raw, current);
          const { operatorMarket } = operatorConfig(bindings, true);
          const ident = { chainId: settings.chainId, collection: settings.collections[0]! };
          if (!current.legacy && (!current.placement?.registries[operatorMarket.registryName] ||
              !current.placement.books[collectionKey(ident)])) return { state: "unread", sentence: bookReading.book };
          const record = await registryFor({ REGISTRY: bindings.REGISTRY, operatorMarket }).get(collectionKey(ident));
          if (!record) {
            return { state: "fail", sentence: probeCopy.book.fail };
          }
          const book = bookFor(bindings, ident);
          const state = await book.firstReadState();
          if (state !== "complete") {
            ctx.waitUntil(book.startFirstSync(syncConfigOf(record), operatorMarket.registryName).catch(() => undefined));
            return { state: "unread", sentence: bookReading[state] };
          }
        }
        return { state: "pass", sentence: probeCopy.book.pass };
      },
    },
    // 2 December 2026: a Worker version has its own code, variables, secrets and bindings.
    // R2 and Durable Object contents and availability can change within a version, so checks expire.
    // https://developers.cloudflare.com/workers/configuration/versions-and-deployments/
    // https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/
    deployment: raw.CF_VERSION?.id,
    deploymentCreatedAt: Date.parse(raw.CF_VERSION?.timestamp ?? ""),
    cachedStatus: async (check, tag) => {
      const { site } = await read();
      if (!site) return check();
      const reservation = await site.reserveRankedSetupStatus(tag, Date.now());
      if (reservation === olderDeployment) return reservation;
      if (!reservation) return null;
      if ("result" in reservation) return reservation.result;
      const result = await check();
      return await site.finishRankedSetupStatus(tag, reservation.lease, result, Date.now()) ? result : null;
    },
  };
  const response = await setupRoute(request, deps);
  if (placementPending) {
    // The setup form keeps the code and displays the message for a non-success result.
    return Response.json({
      result: "placement_pending",
      message: "Your settings were stored, but the site couldn’t record where, so re-enter your admin token and press Store settings again.",
    }, { status: 503, headers: response?.headers });
  }
  if (!response?.headers.get("Content-Type")?.startsWith("text/html")) return response;
  const current = await read().catch(() => null);
  const deployment = current && (() => {
    try { return siteDeployment(raw, current); }
    catch { return null; }
  })();
  if (current && deployment && !deployment.unconfigured && raw.MEDIA && raw.CF_VERSION?.id) {
    try {
      const placed = await ensureSitePlacement(raw, current, measure);
      const effective = siteDeployment(raw, placed);
      if (placed.placement) queueMarketplaceStartup(operatorEnv(effective.bindings, true), effective.revision, placed.placement.settings, ctx);
    }
    catch { /* The setup page names the configuration to fix. */ }
  }
  const { design, oneCollection } = deployment ? requestedDesign(deployment.bindings) : { oneCollection: false };
  return withDesignNotice(response, designNotice(design, undefined, { oneCollection }));
}
