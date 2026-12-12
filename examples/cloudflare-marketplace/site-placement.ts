import { usesOrderBooks } from "../../apps/api/public/chains.js";
import { collectionKey, type OperatorMarket } from "../../apps/api/src/env.ts";
import { selectMarketChain } from "../operator-ink/config.ts";
import { withStoredSettings } from "../operator-settings/settings.ts";
import { hasHostingVariables } from "../operator-setup/claim.ts";
import type { StoredSettings, StoredSettingsRecord } from "../operator-setup/store.ts";
import { operatorConfig, type OperatorBindings } from "./config.ts";
import {
  emptyPlacement, linkWithinDeadline, startupPlacement, PlacementSelection, readPlacement, SETTINGS_CANDIDATES,
  SETTINGS_NAME, writePlacement, type Measure, type MeasuredCandidate, type Placement, type SavedPlacement,
} from "./placement.ts";
import { deploymentFromRecord, settingsStorage } from "./settings-store.ts";
import { sharedReads } from "./batch-reads.ts";

type SettingsObject = NonNullable<ReturnType<typeof settingsStorage>>;
const browseSettings = sharedReads<Awaited<ReturnType<SettingsObject["readDeployment"]>>>("validate");
type Site = {
  site: SettingsObject | null;
  stored: StoredSettingsRecord | null;
  placement: Placement | null;
  saved: SavedPlacement | null;
  legacy: boolean;
};

/** R2 is the announcement that a site exists. Public requests only read an announced settings object. */
export async function readSite(raw: OperatorBindings, fresh = false, browseContext?: ExecutionContext): Promise<Site> {
  const saved = await readPlacement(raw.MEDIA, fresh);
  const marker = saved ? null : await startupPlacement(raw.MEDIA);
  const name = saved?.placement.settings ?? marker?.name;
  const site = name ? settingsStorage(raw, name) : null;
  const snapshot = site && browseContext
    ? await browseSettings.run(site.id.toString(), browseContext, () => site.readDeployment())
    : await site?.readDeployment();
  return { site, stored: snapshot?.stored ?? null, placement: snapshot?.placement ?? saved?.placement ?? null, saved, legacy: marker?.legacy ?? false };
}

export function siteDeployment(raw: OperatorBindings, site: Site) {
  return deploymentFromRecord(raw, site.stored, site.placement);
}

function marketNames(raw: OperatorBindings) {
  if (!usesOrderBooks(selectMarketChain(raw, { sepolia: true }))) return { registry: null, books: [] as string[] };
  // Placement can happen before the operator has set their RPC or OpenSea key.
  const { operatorMarket } = operatorConfig({ ...raw, RPC_URL: undefined }, true);
  return marketNamesFor(operatorMarket);
}

function marketNamesFor(market: OperatorMarket) {
  return { registry: market.registryName, books: market.pins.map(pin =>
    collectionKey({ chainId: pin.chainId, collection: pin.address })) };
}

function complete(placement: Placement | null, names: ReturnType<typeof marketNames>) {
  return placement && (!names.registry || Object.hasOwn(placement.registries, names.registry)) &&
    names.books.every(book => Object.hasOwn(placement.books, book));
}

type PlaceableObject = { placementPing(): Promise<void>; linkPlacement(settings: string): Promise<void> };

function candidate(raw: OperatorBindings, kind: "registry" | "book", name: string) {
  const namespace = kind === "registry" ? raw.REGISTRY : raw.BOOK;
  return namespace.get(namespace.idFromName(name)) as unknown as PlaceableObject;
}

async function selectPlacement(
  raw: OperatorBindings, current: Placement, names: ReturnType<typeof marketNames>,
  selection: PlacementSelection, legacy: boolean,
) {
  const samples: Record<string, number> = {};
  const placement = { ...current, registries: { ...current.registries }, books: { ...current.books } };
  const targets = [
    ...(names.registry && !Object.hasOwn(placement.registries, names.registry) ? [{ kind: "registry" as const, base: names.registry }] : []),
    ...names.books.filter(base => !Object.hasOwn(placement.books, base)).map(base => ({ kind: "book" as const, base })),
  ];
  const objects = await Promise.all(targets.map(async ({ kind, base }) => ({
    kind, base, picked: legacy ? null : await selection.choose(kind, base, name => candidate(raw, kind, name).placementPing()),
  })));
  await Promise.all(objects.map(async ({ kind, base, picked }) => {
    const name = picked?.name ?? base;
    (kind === "registry" ? placement.registries : placement.books)[base] = name;
    if (picked) samples[name] = picked.ms;
    // Legacy objects already read "site". Other objects must have their pointer
    // before a book reports or a registry seeds them.
    if (!legacy) await linkWithinDeadline(() => candidate(raw, kind, name).linkPlacement(placement.settings));
  }));
  return { placement, samples };
}

async function serialized<T>(raw: OperatorBindings, run: () => Promise<T>): Promise<T> {
  const coordinator = settingsStorage(raw, "placement");
  if (!coordinator || !raw.MEDIA) throw new Error("Object placement storage is unavailable.");
  let answer!: T;
  // The coordinator owns the lock. The callback runs in the request's Worker
  // so measurements are from the visitor's location, across isolates too.
  await coordinator.serializePlacement(async () => { answer = await run(); });
  return answer;
}

async function publish(raw: OperatorBindings, placement: Placement, saved: SavedPlacement | null) {
  if (!saved || JSON.stringify(saved.placement) !== JSON.stringify(placement)) {
    await writePlacement(raw.MEDIA, placement, saved);
  }
}

async function checkSettingsCandidates(raw: OperatorBindings, selection: PlacementSelection, measure: boolean) {
  const canonical = settingsStorage(raw)!;
  const inspect = (name: string) => (name === SETTINGS_NAME ? canonical : settingsStorage(raw, name)!).readPlacementCandidate();
  const checked = new Map<string, ReturnType<typeof inspect>>();
  const verify = (name: string) => {
    const pending = checked.get(name);
    if (pending) return pending;
    const result = inspect(name);
    checked.set(name, result);
    return result;
  };
  const first = await selection.wait(() => verify(SETTINGS_NAME));
  // The canonical object's occupancy check is its first read; its first timed
  // attempt reuses that read. Each subsequent candidate is woken in order.
  let reusedFirst = false;
  const picked = measure && !first.occupied && !first.hasHostingKey
    ? await selection.choose("settings", SETTINGS_NAME, name => {
      if (name === SETTINGS_NAME && !reusedFirst) {
        reusedFirst = true;
        return Promise.resolve(first);
      }
      return checked.has(name) ? inspect(name) : verify(name);
    }).catch(() => null)
    : null;
  // The absence of R2 is not proof of empty settings. Check all legal names
  // under the same lock as the write, including any skipped after a near result.
  const other = await selection.wait(() => Promise.all(SETTINGS_CANDIDATES.slice(1).map(async name => ({
    name, ...(await verify(name)),
  }))));
  const occupied = [{ name: SETTINGS_NAME, ...first }, ...other].filter(site => site.occupied);
  if (occupied.length > 1) throw new Error("More than one settings object is occupied.");
  if (!occupied[0]) return { picked, legacyHosting: first.hasHostingKey, occupied: null };
  const name = occupied[0].name;
  const site = settingsStorage(raw, name)!;
  return { picked: null, legacyHosting: first.hasHostingKey, occupied: {
    name, site, ...(await selection.wait(() => site.readDeployment())),
  } };
}

function originalPlacement(raw: OperatorBindings, record: StoredSettingsRecord, settingsName: string) {
  const placement = emptyPlacement(settingsName);
  if (record.settings) {
    try {
      const { registry, books } = marketNames(withStoredSettings(raw, record.settings));
      if (registry) placement.registries[registry] = registry;
      for (const book of books) placement.books[book] = book;
    } catch { /* The same unlock can replace unusable settings. */ }
  }
  return placement;
}

export async function claimSite(
  raw: OperatorBindings, record: StoredSettings, replaces: string | null, measure: Measure,
): Promise<{ stored: boolean; placement?: Placement }> {
  return serialized(raw, async () => {
    const current = await readSite(raw, true);
    if (!current.stored && hasHostingVariables(raw)) return { stored: false };
    const selection = new PlacementSelection(measure);
    let picked: MeasuredCandidate | null = null;
    let legacyHosting = false;
    if (!current.stored) {
      const { occupied: recovered, legacyHosting: oldHosting, picked: measured } =
        await checkSettingsCandidates(raw, selection, !current.saved && !current.legacy && !current.placement);
      picked = measured;
      legacyHosting = oldHosting;
      if (recovered) {
        const placement = recovered.placement ?? originalPlacement(raw, recovered.stored!, recovered.name);
        if (!current.saved) await publish(raw, placement, null).catch(() => undefined);
        return { stored: false };
      }
    }
    if ((current.stored?.tokenCheck ?? null) !== replaces) return { stored: false };
    const names = marketNames(withStoredSettings(raw, record.settings));
    // On the first visit to a legacy site, preserve only its existing
    // configuration. The replacement's newly added collections are measured.
    const known = current.placement ?? (current.stored ? originalPlacement(raw, current.stored, SETTINGS_NAME)
      : current.legacy || legacyHosting || picked ? emptyPlacement(picked?.name) : null);
    if (!known) throw new Error("No settings object answered the placement checks.");
    const { placement, samples } = await selectPlacement(raw, known, names, selection, false);
    const site = settingsStorage(raw, placement.settings)!;
    if (!await site.claim(record, replaces, placement)) return { stored: false };
    const measurements = picked ? { [picked.name]: picked.ms, ...samples } : samples;
    if (Object.keys(measurements).length) console.log(JSON.stringify(measurements));
    try { await publish(raw, placement, current.saved); }
    catch {
      // The settings transaction has committed. An authenticated retry can
      // recover its placement without committing another settings record.
      return { stored: true };
    }
    return { stored: true, placement };
  });
}

/** Called before an HTML view or another route that needs the site's objects. */
export async function ensureSitePlacement(raw: OperatorBindings, current: Site, measure: Measure, market?: OperatorMarket): Promise<Site> {
  if (!raw.MEDIA || (!current.stored && !hasHostingVariables(raw))) return current;
  const names = market ? marketNamesFor(market) : marketNames(siteDeployment(raw, current).bindings);
  if (current.saved && complete(current.placement, names)) return current;
  if (!raw.SETTINGS) return current;
  return serialized(raw, async () => {
    const latest = await readSite(raw, true);
    if (!latest.stored && !hasHostingVariables(raw)) return latest;
    const selection = new PlacementSelection(measure);
    let legacy = latest.legacy;
    let picked: MeasuredCandidate | null = null;
    if (!latest.saved && !latest.stored) {
      const checked = await checkSettingsCandidates(raw, selection, !legacy && !latest.placement);
      if (checked.occupied) {
        const { name, site, stored } = checked.occupied;
        const placement = checked.occupied.placement ?? originalPlacement(raw, stored!, name);
        await site.rememberPlacement(placement);
        await publish(raw, placement, null);
        return { ...latest, site, stored, placement };
      }
      legacy ||= checked.legacyHosting;
      picked = checked.picked;
    }
    const names = marketNames(siteDeployment(raw, latest).bindings);
    if (latest.saved && complete(latest.placement, names)) return latest;
    const known = latest.placement ?? (legacy || picked ? emptyPlacement(picked?.name) : null);
    if (!known) throw new Error("No settings object answered the placement checks.");
    const { placement } = await selectPlacement(raw, known, names, selection, legacy);
    const site = settingsStorage(raw, placement.settings)!;
    await site.rememberPlacement(placement);
    await publish(raw, placement, latest.saved);
    return { ...latest, site, placement };
  });
}
