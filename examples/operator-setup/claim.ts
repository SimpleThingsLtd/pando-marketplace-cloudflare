// /setup on an operator's own site: the first-run claim of a settings code, and
// the finish screen that follows. Both hosts call setupRoute() with their own
// storage and probes. The types here are the contract between the hosts and this
// module.
import {
  MAX_CODE_LENGTH, SettingsError, checkSettings, decodeSettings, settingsFromVariables, withOpenSeaSlug, type OperatorSettings, type SettingVariables,
} from "../operator-settings/settings.ts";
import { COMPROMISED_CONTRACTS } from "@hub/shared";
import { checkAdminToken, settingsStorageUnavailable, usableAdminToken } from "./admin-token.ts";
import { renderSetup, setupHeaders } from "./page.ts";
import { fixedProbe, slugMismatch, slugMismatchByHand } from "./probes.ts";
import { chainHasVenue } from "../../apps/api/public/chains.js";
import { MARKETPLACE_VERSION } from "./version.ts";
import { storedOrderBinding, type SettingsStore, type StoredSettings, type StoredSettingsRecord } from "./store.ts";
import { sameOrderSettings, sameOrderSettingsBesideSlugs } from "./order-revision.ts";
import type { SettingsInput } from "../operator-settings/settings.ts";
import type { PurgeEntry } from "../../apps/api/src/opensea-retention.ts";
import { textVariables } from "./variables.ts";
import { configurationCheck, configurationChecks, type ConfigurationIssue } from "./configuration.ts";
import { cachedLocally, olderDeployment, statusRevision, type StatusAnswer, type StatusTag } from "./status-cache.ts";

export type Host = "Cloudflare" | "Vercel";

/** pass: confirmed. fail: tried and refused. missing: a secret or a store is not set. unread: could not be read just now. */
export type ProbeState = "pass" | "fail" | "missing" | "unread";
/** One finish line. The sentence is ours and fixed: never an upstream's text, a key or an RPC address. */
export type ProbeResult = { state: ProbeState; sentence: string };

/** What each host knows how to check about itself. Every probe uses the deployment's own secrets. */
export type SetupProbes = {
  /** The operator's own OpenSea key: missing, refused by OpenSea, or working. */
  key(settings: OperatorSettings): Promise<ProbeResult>;
  /** The RPC: the chain ID, a plain read, and eth_simulateV1 with transfer tracing. */
  rpc(settings: OperatorSettings): Promise<ProbeResult>;
  storage(): Promise<ProbeResult>;
  /** The first read of the default collection's book. */
  book(settings: OperatorSettings): Promise<ProbeResult>;
  /** The rendered home page credits every data source that is on (apps/api/src/ui/credits.ts). Hosts without it skip the line. */
  credits?(settings: OperatorSettings): Promise<ProbeResult>;
};

type HostingIssues = { blocking?: string[]; ignored?: string[] };

export type SetupDeps = {
  host: Host;
  /** null when the host has no storage to keep settings in (Vercel with no database). */
  store: SettingsStore | null;
  /** The deployment's MARKET_ADMIN_TOKEN secret. */
  adminToken: string | undefined;
  /** A deployment setting authorizing replacement of one particular stored record. */
  unlock?: string;
  /** The deployment's variables with the same defaults and normalization as its storefront. */
  variables: SettingVariables;
  /** Original variables, before applying storefront defaults or dropping irrelevant inputs. */
  hostingVariables?: SettingVariables;
  /** Runtime configuration issues that shared settings parsing would miss. */
  hostingIssues?: () => HostingIssues;
  /** What tries at the admin token are counted against: the visitor's address as the host reports it. */
  visitor: string;
  now: () => number;
  probes: SetupProbes;
  /** Called once a record is stored, so the host can drop whatever it kept from the old settings. */
  stored?: (record: StoredSettings) => Promise<void> | void;
  /** The storefront's own configuration reader, with the same stored settings applied. */
  configurationIssues?: (effective: EffectiveSettings) => ConfigurationIssue[];
  /** A shared cache for upstream probes. Null means a check is in progress. */
  cachedStatus?: (check: () => Promise<SetupStatus>, tag: StatusTag) => Promise<StatusAnswer>;
  /** A public identifier for the host version or build that serves this request. */
  deployment?: string;
  deploymentCreatedAt?: number;
  /** Optional existing visitor rate limit for the public status route. */
  allowStatus?: () => Promise<boolean>;
  /** The OpenSea purge control and its log, where the host has them. */
  openSea?: OpenSeaControls;
  /** The host's own refusal of a chain it does not run, as one sentence, checked before a claim is stored. */
  refuseChain?: (chainId: number) => string | null;
};

export const SETUP_PATH = "/setup";
export const CLAIM_PATH = "/setup/claim";
export const STATUS_PATH = "/setup/status";
/**
 * The operator's own changes to the settings that bind no signed order, made on the setup page with the
 * admin token: PAGE_OPTIONS, and the OpenSea slug of a collection the operator reviewed themselves
 * (`collection` and `openSeaSlug`, a slug or the collection's OpenSea link).
 */
export const OPTIONS_PATH = "/setup/options";
/**
 * The settings the setup page can change without a new settings code. None is in the list that binds
 * signed orders to a site's settings (order-revision.ts), so a change keeps every listing and offer.
 */
export const PAGE_OPTIONS = ["shareOpenSeaData", "openSeaCommercialUse", "openSeaComparisons"] as const;
export type PageOption = typeof PAGE_OPTIONS[number];
/** The operator's purge of OpenSea's data, by hand, and the log of every purge (apps/api/src/opensea-retention.ts). */
export const OPENSEA_PATH = "/setup/opensea";

/** What a host does for the OpenSea section of the setup page. */
export type OpenSeaControls = {
  /** Purges everything from OpenSea for one item, one collection, or (collection null) every collection. Throws a SettingsError for a collection outside the site. */
  purge(collection: string | null, tokenId: string | null): Promise<Record<string, number>>;
  /** Every purge the site's books and registry logged, newest first. */
  log(): Promise<PurgeEntry[]>;
};

export type EffectiveSettings =
  | { from: "stored"; record: StoredSettingsRecord } & (
    { settings: OperatorSettings; error: null } | { settings: null; error: SettingsError }
  )
  | { from: "variables"; settings: OperatorSettings | null; error: SettingsError | null; issues: HostingIssues }
  | { from: "none"; settings: null };

export const marketplaceVariables = [
  "MARKET_CHAIN_ID", "MARKET_COLLECTIONS", "MARKET_REVIEWED_COLLECTIONS", "FEE_RECIPIENT", "FEE_BPS",
] as const;

export function hasHostingVariables(variables: SettingVariables) {
  variables = textVariables(variables);
  return marketplaceVariables.some(name => Boolean(variables[name]?.trim()));
}

export const storedSettingsInvalid = "The stored settings no longer pass this version’s checks.";

function checkSelectedContracts(settings: OperatorSettings) {
  // A built-in reviewed collection might be blocked before it leaves the catalog.
  if (settings.collections.some(address => Object.hasOwn(COMPROMISED_CONTRACTS, address))) {
    throw new SettingsError("collections", "A selected collection is on this version’s compromised contract list.");
  }
  return settings;
}

export function checkStoredSettings(record: StoredSettingsRecord) {
  if (!record.settings) throw new SettingsError("code", "Replace this record with a settings code from the builder.");
  return checkSelectedContracts(checkSettings(record.settings));
}

function retainedOrderBinding(current: StoredSettingsRecord | null, settings: OperatorSettings) {
  if (!current?.settings) return undefined;
  try {
    if (sameOrderSettings(checkStoredSettings(current), settings)) return storedOrderBinding(current) ?? undefined;
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    // A record refused only for its missing OpenSea declaration (a rule added after it was stored) keeps its
    // binding when the replacement signs the same orders: its signed drafts stay valid.
    if (error.field === "openSeaCommercialUse" && sameOrderSettings(current.settings as SettingsInput as OperatorSettings, settings)) {
      return storedOrderBinding(current) ?? undefined;
    }
    // Any other obsolete record can still be replaced with its unlock, with a new order binding.
  }
  return undefined;
}

/**
 * The settings a deployment runs on. A stored record always wins. With none
 * stored, a deployment set up by hand runs on its variables. Throws only when
 * storage itself cannot be read: that is never treated as "no settings".
 */
export async function effectiveSettings(
  store: SettingsStore | null, variables: SettingVariables, hostingVariables = variables, hostingIssues?: SetupDeps["hostingIssues"],
): Promise<EffectiveSettings> {
  const record = store ? await store.read() : null;
  if (record) {
    try { return { from: "stored", settings: checkStoredSettings(record), error: null, record }; }
    catch (error) {
      if (error instanceof SettingsError) return { from: "stored", settings: null, error, record };
      throw error;
    }
  }
  if (!hasHostingVariables(hostingVariables)) return { from: "none", settings: null };
  const issues = hostingIssues?.() ?? {};
  try {
    const settings = settingsFromVariables(textVariables(variables));
    return { from: "variables", settings, error: null, issues };
  } catch (error) {
    if (error instanceof SettingsError) return { from: "variables", settings: null, error, issues };
    throw error;
  }
}

export type SetupStatus = {
  version: string;
  from: EffectiveSettings["from"];
  checks: Record<"settings" | Exclude<keyof SetupProbes, "credits">, ProbeResult> & { credits?: ProbeResult };
  checking: boolean;
};

const encoder = new TextEncoder();
const MAX_BODY_BYTES = MAX_CODE_LENGTH + 4096;
const toHex = (value: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("");

async function tokenHash(token: string, salt: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(token), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", iterations: 100_000, salt: encoder.encode(salt) }, key, 256);
}

export async function unlockCode(record: Pick<StoredSettings, "tokenCheck">) {
  if (!/^p1\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(record.tokenCheck)) throw new Error("Invalid token check.");
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode("unlock:" + record.tokenCheck));
  return toHex(hash).slice(0, 16);
}

const sentences = {
  stored: "Your settings were stored.",
  already_configured: "Nothing was changed. This site already has its settings.",
  hosting_variables: "This site is set up with hosting variables. To use stored settings, remove the marketplace settings variables in your hosting dashboard, redeploy, then claim your settings.",
  invalid_request: "Send JSON from this site's own origin.",
  method_not_allowed: "Use the method listed in the Allow header.",
  status_busy: "Too many setup checks. Wait and try again.",
} as const;

function reply(status: number, result: string, message: string, field?: string, headers?: Record<string, string>) {
  return Response.json({ result, message, ...(field ? { field } : {}) }, { status, headers: { ...setupHeaders, ...headers } });
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body || Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch { return null; }
  finally { reader.releaseLock(); }
}

async function claim(request: Request, deps: SetupDeps, url: URL) {
  if (request.headers.get("Origin") !== url.origin ||
      request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return reply(403, "invalid_request", sentences.invalid_request);
  }
  const { adminToken, store } = deps;
  let input: Record<string, unknown> = {};
  const auth = await checkAdminToken(adminToken, deps, async () => {
    input = await readBody(request) ?? {};
    return typeof input.token === "string" ? input.token : undefined;
  });
  if (auth) return reply(auth.status, auth.result, auth.message,
    "field" in auth ? auth.field : undefined, "retryAfter" in auth ? { "Retry-After": auth.retryAfter! } : undefined);
  if (!store) return reply(503, "not_ready", settingsStorageUnavailable);
  try {
    const current = await store.read();
    if (!current && hasHostingVariables(deps.hostingVariables ?? deps.variables)) {
      return reply(409, "hosting_variables", sentences.hosting_variables);
    }
    if (current && deps.unlock?.trim() !== await unlockCode(current)) {
      return reply(409, "already_configured", sentences.already_configured);
    }
    let settings: OperatorSettings;
    try { settings = checkSelectedContracts(decodeSettings(typeof input.code === "string" ? input.code : "")); }
    catch (error) {
      if (!(error instanceof SettingsError)) throw error;
      return reply(422, "invalid_code", error.message, error.field);
    }
    const refusal = deps.refuseChain?.(settings.chainId);
    if (refusal) return reply(422, "invalid_code", refusal, "chainId");
    const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const orderBinding = retainedOrderBinding(current, settings);
    const record = {
      settings, claimedAt: Math.max(deps.now(), current?.settings ? current.claimedAt + 1 : 0), version: MARKETPLACE_VERSION,
      tokenCheck: `p1.${salt}.${toHex(await tokenHash(adminToken!.trim(), salt))}`,
      ...(orderBinding && { orderBinding }),
    };
    if (!await store.claim(record, current?.tokenCheck ?? null)) {
      return reply(409, "already_configured", sentences.already_configured);
    }
    // The durable commit is authoritative even if a host's post-commit notification fails.
    try { await deps.stored?.(record); } catch { /* No request data belongs in logs. */ }
    return reply(200, "stored", sentences.stored);
  } catch { return reply(503, "not_ready", settingsStorageUnavailable); }
}

/**
 * Stores a change to PAGE_OPTIONS or to the OpenSea slug of one of the operator's own reviews, checked
 * as a whole record, keeping the record's identity and its order binding.
 */
async function changeOptions(request: Request, deps: SetupDeps, url: URL) {
  if (request.headers.get("Origin") !== url.origin ||
      request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return reply(403, "invalid_request", sentences.invalid_request);
  }
  const { adminToken, store } = deps;
  let input: Record<string, unknown> = {};
  const auth = await checkAdminToken(adminToken, deps, async () => {
    input = await readBody(request) ?? {};
    return typeof input.token === "string" ? input.token : undefined;
  });
  if (auth) return reply(auth.status, auth.result, auth.message,
    "field" in auth ? auth.field : undefined, "retryAfter" in auth ? { "Retry-After": auth.retryAfter! } : undefined);
  if (!store) return reply(503, "not_ready", settingsStorageUnavailable);
  const changes = Object.fromEntries(PAGE_OPTIONS.filter(name => typeof input[name] === "boolean").map(name => [name, input[name]]));
  // A slug correction names the collection by its contract and gives the slug, or the collection's OpenSea link.
  const slug = typeof input.openSeaSlug === "string" ? input.openSeaSlug : null;
  const collection = typeof input.collection === "string" ? input.collection.trim().toLowerCase() : "";
  if (!Object.keys(changes).length && slug === null) return reply(400, "invalid_request", "Nothing to change.");
  if (slug !== null && !/^0x[0-9a-f]{40}$/.test(collection)) return reply(422, "invalid_request", "Name the collection by its contract address.", "collection");
  try {
    const current = await store.read();
    if (!current) return reply(409, "hosting_variables", "This site has no stored settings. Change these in your hosting dashboard.");
    if (!current.settings) return reply(409, "invalid_code", "Replace these settings with a new code from the builder first.");
    let settings: OperatorSettings;
    try {
      settings = checkSelectedContracts(checkSettings({ ...current.settings, ...changes }));
      if (slug !== null) {
        const corrected = withOpenSeaSlug(settings, collection, slug);
        if (!Object.keys(changes).length && JSON.stringify(corrected.reviews) === JSON.stringify(settings.reviews)) {
          return reply(400, "invalid_request", "That is already this collection's OpenSea slug.", "reviews");
        }
        settings = corrected;
      }
    }
    catch (error) {
      if (!(error instanceof SettingsError)) throw error;
      return reply(422, "invalid_code", error.message, error.field);
    }
    // These settings bind no order, so the binding carries over (it changes only if the stored record's own settings do).
    // A corrected slug is compared with slugs set aside, and only here: a signed order names the contract, the fee
    // and the fee wallet, never the slug (order-revision.ts sameOrderSettingsBesideSlugs). A new settings code with
    // another slug still gets a new binding (retainedOrderBinding above).
    const same = slug === null ? sameOrderSettings : sameOrderSettingsBesideSlugs;
    const kept = same(current.settings as SettingsInput as OperatorSettings, settings) ? current.orderBinding ?? current.tokenCheck : undefined;
    // A fresh token check for each write, so two changes made at once cannot both succeed: the second
    // finds the record changed and is told to reload, never silently undoing the first.
    const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const record = {
      settings, claimedAt: Math.max(deps.now(), current.claimedAt + 1), version: MARKETPLACE_VERSION,
      tokenCheck: `p1.${salt}.${toHex(await tokenHash(adminToken!.trim(), salt))}`,
      ...(kept && { orderBinding: kept }),
    };
    if (!await store.claim(record, current.tokenCheck)) return reply(409, "already_configured", "The settings changed meanwhile. Reload this page.");
    try { await deps.stored?.(record); } catch { /* No request data belongs in logs. */ }
    return reply(200, "stored", slug === null ? "Your change was stored."
      : "Your change was stored. Your site checks the new slug with OpenSea before it reads any listing under it.");
  } catch { return reply(503, "not_ready", settingsStorageUnavailable); }
}

/** The operator's OpenSea control: purge now, by hand, or read the purge log. Admin token, same origin. */
async function openSeaControl(request: Request, deps: SetupDeps, url: URL) {
  if (request.headers.get("Origin") !== url.origin ||
      request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return reply(403, "invalid_request", sentences.invalid_request);
  }
  let input: Record<string, unknown> = {};
  const auth = await checkAdminToken(deps.adminToken, deps, async () => {
    input = await readBody(request) ?? {};
    return typeof input.token === "string" ? input.token : undefined;
  });
  if (auth) return reply(auth.status, auth.result, auth.message,
    "field" in auth ? auth.field : undefined, "retryAfter" in auth ? { "Retry-After": auth.retryAfter! } : undefined);
  if (!deps.openSea) return reply(503, "not_ready", "This site cannot reach its order books yet.");
  try {
    if (input.action === "log") return Response.json({ result: "log", entries: await deps.openSea.log() }, { headers: setupHeaders });
    if (input.action !== "purge") return reply(400, "invalid_request", "Choose purge or log.");
    const collection = typeof input.collection === "string" && input.collection.trim() ? input.collection.trim().toLowerCase() : null;
    const tokenId = typeof input.tokenId === "string" && input.tokenId.trim() ? input.tokenId.trim() : null;
    if (collection !== null && !/^0x[0-9a-f]{40}$/.test(collection)) return reply(422, "invalid_request", "Enter the collection's contract address.", "collection");
    if (tokenId !== null && (!/^(0|[1-9]\d{0,77})$/.test(tokenId) || collection === null)) {
      return reply(422, "invalid_request", "Enter a token ID as a whole number, with its collection.", "tokenId");
    }
    const removed = await deps.openSea.purge(collection, tokenId);
    return Response.json({ result: "purged", message: "OpenSea's data was removed and the purge logged.", removed }, { headers: setupHeaders });
  } catch (error) {
    if (error instanceof SettingsError) return reply(422, "invalid_request", error.message, error.field);
    return reply(503, "not_ready", "The purge could not finish. Try again.");
  }
}

async function checkProbe(kind: keyof SetupProbes, run: () => Promise<ProbeResult>, settings: OperatorSettings | null) {
  try { return fixedProbe(kind, await run(), settings); }
  catch { return fixedProbe(kind, { state: "unread", sentence: "" }, settings); }
}

function settingsCheck(effective: EffectiveSettings): ProbeResult {
  if (effective.from === "variables" && (!effective.settings ||
      effective.issues.blocking?.some(field => configurationCheck(field) === "settings"))) {
    return { state: "fail", sentence: "Check the marketplace settings in your hosting dashboard." };
  }
  if (effective.settings) return { state: "pass", sentence: "Marketplace settings in use." };
  if (effective.from === "stored") return { state: "fail", sentence: storedSettingsInvalid };
  return { state: "missing", sentence: "This site has no settings yet." };
}

function pending(effective: EffectiveSettings, checking: boolean): SetupStatus {
  const { from, settings } = effective;
  const waiting = (sentence: string): ProbeResult => ({ state: "unread", sentence });
  return {
    version: MARKETPLACE_VERSION, from, checking,
    checks: {
      settings: settingsCheck(effective),
      key: waiting(settings ? "Checking the OpenSea key…" : "Waiting for your marketplace settings."),
      rpc: waiting(settings ? "Checking the RPC…" : "Waiting for your marketplace settings."),
      storage: waiting("Checking storage…"),
      book: waiting(settings ? "Reading the first book…" : "Waiting for your marketplace settings."),
    },
  };
}

const bookWaiting = {
  key: "Waiting for the OpenSea key check to pass.",
  rpc: "Waiting for the RPC check to pass.",
  storage: "Waiting for the storage check to pass.",
} as const;

async function status(effective: EffectiveSettings, deps: SetupDeps) {
  const { settings } = effective;
  const check = async () => {
    const result = pending(effective, false);
    const refused = configurationChecks(settings ? deps.configurationIssues?.(effective) ?? [] : []);
    const storage = refused.storage?.state === "fail" ? refused.storage : checkProbe("storage", deps.probes.storage, settings);
    if (settings && result.checks.settings.state === "pass" && !refused.settings) {
      [result.checks.key, result.checks.rpc] = await Promise.all([
        refused.key ?? (settings.venues.includes("opensea")
          ? checkProbe("key", () => deps.probes.key(settings), settings)
          : { state: "pass", sentence: chainHasVenue(settings.chainId, "opensea")
            ? "OpenSea is switched off. No API key is needed."
            : "OpenSea does not serve this test network. No API key is needed." }),
        refused.rpc ?? checkProbe("rpc", () => deps.probes.rpc(settings), settings),
      ]);
      // Only stored settings have the field the page shows for a wrong slug; a site set up by hand corrects it in its variables.
      if (effective.from !== "stored" && result.checks.key.sentence === slugMismatch) result.checks.key = { state: "fail", sentence: slugMismatchByHand };
      const blocking = (["key", "rpc"] as const).find(name =>
        result.checks[name].state === "fail" || result.checks[name].state === "missing");
      const waitFor = blocking ?? (refused.storage || (await storage).state === "missing" ? "storage" : undefined);
      result.checks.book = refused.book ?? (waitFor
        ? { state: "unread", sentence: bookWaiting[waitFor] }
        : await checkProbe("book", () => deps.probes.book(settings), settings));
      // The footer is checked on a page drawn from a read book.
      if (deps.probes.credits && result.checks.book.state === "pass") result.checks.credits = await checkProbe("credits", () => deps.probes.credits!(settings), settings);
    } else if (settings) {
      for (const name of ["key", "rpc", "book"] as const) {
        result.checks[name] = { state: "unread", sentence: "Waiting for your marketplace settings." };
      }
    }
    if (refused.settings) result.checks.settings = { state: "fail", sentence: "Check the marketplace settings in your hosting dashboard." };
    result.checks.storage = await storage;
    return result;
  };
  if (!deps.deployment || deps.deploymentCreatedAt === undefined || !Number.isSafeInteger(deps.deploymentCreatedAt)) {
    return reply(503, "not_ready", "Setup checks couldn't identify this deployment.");
  }
  const tag = {
    deployment: deps.deployment,
    createdAt: deps.deploymentCreatedAt,
    revision: statusRevision(effective.from === "stored" ? effective.record : null),
  };
  const answer = await (deps.cachedStatus ? deps.cachedStatus(check, tag) : cachedLocally(tag, check));
  if (answer === olderDeployment) {
    const result = pending(effective, false);
    for (const name of ["key", "rpc", "storage", "book"] as const) {
      result.checks[name] = { state: "unread", sentence: "Check this on your current site's setup page." };
    }
    return Response.json({ checking: false, message: olderDeployment, checks: result.checks, version: MARKETPLACE_VERSION }, { headers: setupHeaders });
  }
  const { checking, checks } = answer ?? pending(effective, true);
  return Response.json({ checking, checks, version: MARKETPLACE_VERSION }, { headers: setupHeaders });
}

/**
 * The chain the deployment asked for, whether or not the rest of its settings pass: the stored
 * record's chain, else MARKET_CHAIN_ID. Only so a page can say a would-be test-network site is one.
 */
function requestedChain(effective: EffectiveSettings | null, deps: Pick<SetupDeps, "hostingVariables" | "variables">): number | null {
  if (effective?.settings) return effective.settings.chainId;
  const stored = effective?.from === "stored" ? (effective.record.settings as { chainId?: unknown } | null)?.chainId : undefined;
  if (typeof stored === "number") return stored;
  const asked = Number(textVariables(deps.hostingVariables ?? deps.variables).MARKET_CHAIN_ID?.trim() || NaN);
  return Number.isSafeInteger(asked) ? asked : null;
}

/** Answers the three setup routes, or returns null so the host can carry on. */
export async function setupRoute(request: Request, deps: SetupDeps): Promise<Response | null> {
  const url = new URL(request.url);
  if (![SETUP_PATH, CLAIM_PATH, STATUS_PATH, OPTIONS_PATH, OPENSEA_PATH].includes(url.pathname)) return null;
  const method = [CLAIM_PATH, OPTIONS_PATH, OPENSEA_PATH].includes(url.pathname) ? "POST" : "GET";
  if (request.method !== method) return reply(405, "method_not_allowed", sentences.method_not_allowed, undefined, { Allow: method });
  if (url.pathname === CLAIM_PATH) return claim(request, deps, url);
  if (url.pathname === OPTIONS_PATH) return changeOptions(request, deps, url);
  if (url.pathname === OPENSEA_PATH) return openSeaControl(request, deps, url);
  try {
    if (url.pathname === STATUS_PATH && deps.allowStatus && !await deps.allowStatus()) {
      return reply(429, "status_busy", sentences.status_busy, undefined, { "Retry-After": "60" });
    }
    const effective = await effectiveSettings(deps.store, deps.variables, deps.hostingVariables, deps.hostingIssues);
    if (url.pathname === STATUS_PATH) return await status(effective, deps);
    const unlock = effective.from === "stored" ? await unlockCode(effective.record) : undefined;
    const dataOrigin = effective.settings?.dataOrigin ?? textVariables(deps.variables).PANDO_DATA_ORIGIN;
    return renderSetup(deps.host, effective, Boolean(usableAdminToken(deps.adminToken) && dataOrigin), 200, unlock,
      deps.host === "Vercel" && !deps.store, requestedChain(effective, deps));
  } catch {
    if (url.pathname === STATUS_PATH) return reply(503, "not_ready", settingsStorageUnavailable);
    return renderSetup(deps.host, null, false, 200, undefined, false, requestedChain(null, deps));
  }
}
