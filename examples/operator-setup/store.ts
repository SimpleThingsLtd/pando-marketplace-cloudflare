// Where an operator's deployment keeps its settings: a Durable Object on
// Cloudflare, the operator's own Postgres on Vercel. Each host implements this
// one interface and hands it to setupRoute() in claim.ts.
import { OPTIONAL_SETTINGS, type SettingsInput } from "../operator-settings/settings.ts";

export type StoredSettings = {
  settings: SettingsInput;
  /** Milliseconds since the epoch, by the server's clock, when the record was stored. */
  claimedAt: number;
  /**
   * A salted token hash that identifies the record and derives its unlock code.
   * It does not determine whether the deployment's token is current.
   */
  tokenCheck: string;
  /** Previous order binding retained when the covered settings stay the same. Otherwise use tokenCheck. */
  orderBinding?: string;
  /** MARKETPLACE_VERSION of the code that stored the record. */
  version: string;
};

export type StoredSettingsRecord = StoredSettings | { tokenCheck: string; settings: null };

/** Null for a hosting-variable site, undefined for an unreadable stored record. */
export function storedOrderBinding(record: StoredSettingsRecord | null): string | null | undefined {
  if (!record) return null;
  return record.settings ? record.orderBinding ?? record.tokenCheck : undefined;
}

export type SettingsStore = {
  /** The stored record, or null on a deployment that has none. Throws if storage cannot be read or unlocked. */
  read(): Promise<StoredSettingsRecord | null>;
  /**
   * Stores `record` only if what is stored now is what the caller saw: `replaces`
   * is null for a first claim, or the tokenCheck of the record being replaced.
   * Compare and swap, in one transaction. Returns false when something else is stored.
   */
  claim(record: StoredSettings, replaces: string | null): Promise<boolean>;
  /**
   * Counts one try at the admin token for this visitor before the token is looked
   * at, and says whether it may go ahead. The count is exact (a transaction in the
   * operator's storage), never an approximate rate-limit binding: see pull request #73.
   */
  attempt(visitor: string, now: number): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
  /** Returns a successful token check's try. Adapters that refund include the counted windowStart in their verdict. */
  refundAttempt?(visitor: string, windowStart: number): Promise<void>;
};

function hasFields(value: object, fields: string[]) {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

const tokenCheckFormat = /^p1\.[a-f0-9]{64}\.[a-f0-9]{64}$/;
const recordFields = ["settings", "claimedAt", "tokenCheck", "version"];
const baseSettingsFields = ["v", "chainId", "collections", "reviews", "venues", "feeBps", "feeRecipient", "siteName", "theme", "dataOrigin"];
/**
 * The stored settings carry every base field, and any of the fields added since (OPTIONAL_SETTINGS) and
 * nothing else. A record with an order binding was written after `design` existed, so it has `design`.
 */
function settingsShape(settings: object, hasBinding: boolean) {
  const keys = Object.keys(settings);
  const later = Object.keys(OPTIONAL_SETTINGS);
  return baseSettingsFields.every(field => Object.hasOwn(settings, field)) &&
    keys.every(key => baseSettingsFields.includes(key) || later.includes(key)) &&
    (!hasBinding || Object.hasOwn(settings, "design"));
}

/** Read the stored format without applying this release's marketplace rules. */
export function readStoredSettings(value: unknown, columnTokenCheck?: string): StoredSettingsRecord {
  const record = value as Partial<StoredSettings> | null;
  const tokenCheck = columnTokenCheck ?? record?.tokenCheck;
  if (typeof tokenCheck !== "string" || !tokenCheckFormat.test(tokenCheck)) {
    throw new Error("Invalid token check.");
  }
  // The token in the storage column is also what compare-and-swap uses. Keep
  // it available for replacement even if this release cannot use the record.
  const hasBinding = record != null && Object.hasOwn(record, "orderBinding");
  const settings = record?.settings;
  if (record?.tokenCheck !== tokenCheck ||
      (hasBinding
        ? !hasFields(record, [...recordFields, "orderBinding"]) ||
          typeof record.orderBinding !== "string" || !tokenCheckFormat.test(record.orderBinding)
        : !hasFields(record, recordFields)) ||
      !Number.isSafeInteger(record.claimedAt) || typeof record.version !== "string" ||
      !settings || !settingsShape(settings, hasBinding) ||
      typeof settings.dataOrigin !== "string" ||
      !Array.isArray(settings.reviews) || !settings.reviews.every(review => review && hasFields(review, ["address", "name", "openseaSlug"]))) {
    return { tokenCheck, settings: null };
  }
  // All remaining field types and values are checked by checkSettings before use.
  return record as StoredSettingsRecord;
}

/** At most this many wrong or still-in-flight tries per visitor in one window. */
export const CLAIM_ATTEMPTS = 5;
export const CLAIM_WINDOW_MS = 10 * 60_000;
