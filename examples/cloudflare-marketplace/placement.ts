/**
 * Where a site's Durable Objects are created.
 *
 * An object lives for good where it is first created, and it cannot be moved. What was seen on
 * real deployments of this template, with every request served in London (4 December 2026):
 *
 * - On four deployments where a scheduled run had executed before the first visitor, the
 *   settings object landed in Los Angeles or San Jose, and every read from London then took
 *   135 to 160 ms. On one of them the scheduled runs were watched and touched no object at
 *   all, so keeping a scheduled run away from the objects is not enough.
 * - On five deployments where a visitor came before any scheduled run, three of them with no
 *   Cron Trigger at all, it landed in London or Amsterdam and a read took 1 to 9 ms.
 * - A location hint is usually honoured at creation and sometimes is not: "weur" gave London
 *   or Amsterdam every time; "wnam" gave the west coast on one deployment and Europe on another.
 *
 * The template ships without a Cron Trigger and asks for new objects with a visitor's
 * location hint. It chooses the settings, registry and books by the time of a second
 * call. The selected settings object is permanent and holds the authoritative routing
 * for each configuration. R2 tells a new Worker isolate where to find that object.
 */

import { MARKET_CHAIN_IDS, usesOrderBooks } from "../../apps/api/public/chains.js";

const middleEast = new Set(["AE", "BH", "IL", "IQ", "IR", "JO", "KW", "LB", "OM", "PS", "QA", "SA", "SY", "YE"]);

/** Cloudflare's location hint for the place a request came from, or none when it is not known. */
export function locationHintFor(request: unknown): DurableObjectLocationHint | undefined {
  const cf = (typeof request === "object" && request !== null ? request : {}) as { continent?: unknown; country?: unknown; longitude?: unknown };
  const longitude = typeof cf.longitude === "string" || typeof cf.longitude === "number" ? Number(cf.longitude) : NaN;
  switch (cf.continent) {
    case "EU": return Number.isFinite(longitude) && longitude > 20 ? "eeur" : "weur";
    case "NA": return Number.isFinite(longitude) && longitude < -100 ? "wnam" : "enam";
    case "SA": return "sam";
    case "AS": return typeof cf.country === "string" && middleEast.has(cf.country) ? "me" : "apac";
    case "OC": return "oc";
    case "AF": return "afr";
    default: return undefined;
  }
}

/** The same namespace, creating any new object near the visitor. The visitor's place outranks a hint written in code. */
export function nearVisitor<T extends object | undefined>(namespace: T, hint: DurableObjectLocationHint | undefined): T {
  if (!namespace || !hint) return namespace;
  return new Proxy(namespace as unknown as DurableObjectNamespace, {
    get(target, key) {
      if (key === "get") {
        return (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions) => target.get(id, { ...options, locationHint: hint });
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as T;
}

const placed = ["SETTINGS", "REGISTRY", "BOOK"] as const;
type ObjectBinding = typeof placed[number];

function wrapBindings<T extends object>(bindings: T, names: readonly ObjectBinding[], wrap: (value: object | undefined, name: ObjectBinding) => unknown): T {
  const descriptors = Object.getOwnPropertyDescriptors(bindings) as PropertyDescriptorMap;
  for (const name of names) {
    const own = descriptors[name];
    if (!own || ("value" in own && !own.value)) continue;
    let wrapped: unknown;
    let read = false;
    descriptors[name] = {
      enumerable: own.enumerable, configurable: true,
      get() {
        if (!read) {
          wrapped = wrap((bindings as Record<string, object | undefined>)[name], name);
          read = true;
        }
        return wrapped;
      },
    };
  }
  return Object.create(Object.getPrototypeOf(bindings), descriptors) as T;
}

/**
 * The same bindings, with the three object namespaces creating near the visitor. Each namespace
 * is read from the bindings only when something asks for it: a request that needs no object
 * (a file, a page on a site with no settings) must not so much as look at one.
 */
export function bindingsNearVisitor<T extends object>(bindings: T, hint: DurableObjectLocationHint | undefined): T {
  if (!hint) return bindings;
  return wrapBindings(bindings, placed, value => nearVisitor(value, hint));
}

export const PLACEMENT_KEY = "marketplace-runtime/placement/v1";
const STARTUP_PREFIX = "marketplace-runtime/cron-ready/";
export const LEGACY_STARTUP_PREFIX = STARTUP_PREFIX + "v1/";
export const STARTUP_MARKER_PREFIX = STARTUP_PREFIX + "v2/";
export const SETTINGS_NAME = "site";
export const SETTINGS_CANDIDATES = candidateNames(SETTINGS_NAME);
export const NEAR_OBJECT_MS = 40;
const PROBE_LIMIT_MS = 450;
const SELECTION_LIMIT_MS = 2_500;
const LINK_LIMIT_MS = 600;

export type Placement = {
  settings: string;
  registries: Record<string, string>;
  books: Record<string, string>;
};

export type SavedPlacement = { placement: Placement; etag: string };
export type ObjectKind = "settings" | "registry" | "book";
type Probe = () => Promise<unknown>;
export type Measure = (kind: ObjectKind, name: string, probe: Probe) => Promise<number>;
export type MeasuredCandidate = { name: string; ms: number };

export const emptyPlacement = (settings = SETTINGS_NAME): Placement => ({ settings, registries: {}, books: {} });

function candidateNames(base: string): string[] {
  return [base, ...[2, 3, 4, 5].map(n => `${base}/${n}`)];
}

export const measureCandidate: Measure = async (_kind, _name, probe) => {
  await probe();
  const started = performance.now();
  await probe();
  return performance.now() - started;
};

async function within<T>(operation: () => Promise<T>, remaining: number): Promise<T> {
  if (remaining <= 0) throw new Error("Object placement timed out.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Object placement timed out.")), remaining);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Leave time to link the chosen objects even when selection uses its full budget. */
export const linkWithinDeadline = <T>(operation: () => Promise<T>): Promise<T> => within(operation, LINK_LIMIT_MS);

/** Settings, registry and book series share this deadline, but each series tries its names in order. */
export class PlacementSelection {
  private readonly until: number;
  private readonly measure: Measure;

  constructor(measure: Measure, limit = SELECTION_LIMIT_MS) {
    this.measure = measure;
    this.until = Date.now() + limit;
  }

  wait<T>(operation: () => Promise<T>, limit = SELECTION_LIMIT_MS): Promise<T> {
    return within(operation, Math.min(limit, this.until - Date.now()));
  }

  async choose(kind: ObjectKind, base: string, probe: (name: string) => Promise<unknown>): Promise<MeasuredCandidate> {
    let fastest: MeasuredCandidate | undefined;
    for (const name of candidateNames(base)) {
      if (Date.now() >= this.until) break;
      try {
        const ms = await this.wait(() => this.measure(kind, name, () => probe(name)), PROBE_LIMIT_MS);
        if (!Number.isFinite(ms) || ms < 0) continue;
        if (ms <= NEAR_OBJECT_MS) return { name, ms };
        if (!fastest || ms < fastest.ms) fastest = { name, ms };
      } catch { /* An unreachable candidate contributes no measurement. */ }
    }
    if (!fastest) throw new Error("No object answered the placement checks.");
    return fastest;
  }
}

const remembered = new WeakMap<R2Bucket, SavedPlacement>();

function validNames(value: unknown, pattern: RegExp): value is Record<string, string> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([base, name]) => pattern.test(base) && candidateNames(base).includes(name));
}

/**
 * A book is named for its chain and contract (collectionKey), on every chain whose market keeps
 * order books. The chains come from the chain module: a pattern written for Ethereum alone refused
 * the record a Sepolia site had just saved, so every isolate that had not saved it answered 503.
 */
const BOOK_NAME = new RegExp(`^(?:${MARKET_CHAIN_IDS.filter(usesOrderBooks).join("|")}):0x[\\da-f]{40}$`);

function parsePlacement(value: unknown): Placement {
  const record = value as Partial<Placement> | null;
  if (!record || Object.keys(record).length !== 3 || !SETTINGS_CANDIDATES.includes(record.settings ?? "") ||
      !validNames(record.registries, /^0x[\da-f]{64}$/) || !validNames(record.books, BOOK_NAME)) {
    throw new Error("Could not read the object placement.");
  }
  return { settings: record.settings!, registries: record.registries, books: record.books };
}

export async function readPlacement(bucket: R2Bucket | undefined, fresh = false): Promise<SavedPlacement | null> {
  if (!bucket) return null;
  const cached = fresh ? undefined : remembered.get(bucket);
  if (cached) return cached;
  const object = await bucket.get(PLACEMENT_KEY);
  if (!object) {
    remembered.delete(bucket);
    return null; // Another isolate can claim the site at any time.
  }
  const saved = { placement: parsePlacement(await object.json()), etag: object.etag };
  remembered.set(bucket, saved);
  return saved;
}

export async function writePlacement(bucket: R2Bucket, placement: Placement, previous: SavedPlacement | null): Promise<void> {
  const onlyIf = previous ? { etagMatches: previous.etag } : new Headers({ "If-None-Match": "*" });
  const written = await bucket.put(PLACEMENT_KEY, JSON.stringify(placement), { onlyIf });
  if (!written) throw new Error("The object placement changed while saving.");
  remembered.set(bucket, { placement, etag: written.etag });
}

export async function startupPlacement(bucket: R2Bucket | undefined): Promise<{ name: string; legacy: boolean } | null> {
  if (!bucket) return null;
  const { objects: [marker] } = await bucket.list({ prefix: STARTUP_PREFIX, include: ["customMetadata"], limit: 1 });
  if (!marker) return null;
  if (marker.key.startsWith(LEGACY_STARTUP_PREFIX)) return { name: SETTINGS_NAME, legacy: true };
  const name = marker.customMetadata?.settings;
  return name && SETTINGS_CANDIDATES.includes(name) ? { name, legacy: false } : null;
}

/** Map the engine's logical collection and registry names to the selected object names. */
export function bindingsAtPlacement<T extends object>(bindings: T, placement: Placement | null): T {
  if (!placement) return bindings;
  return wrapBindings(bindings, ["REGISTRY", "BOOK"], (namespace, name) => {
    if (!namespace) return namespace;
    const names = name === "REGISTRY" ? placement.registries : placement.books;
    return new Proxy(namespace as DurableObjectNamespace, {
      get(target, key) {
        if (key === "idFromName") return (base: string) => target.idFromName(names[base] ?? base);
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
}
