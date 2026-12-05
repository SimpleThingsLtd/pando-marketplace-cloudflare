import type { SetupStatus } from "./claim.ts";
import { bookReading } from "./probes.ts";
import type { StoredSettingsRecord } from "./store.ts";

export const STATUS_TTL_MS = 60_000;
export const STATUS_SLOTS = 8;

/** Recheck a warming book sooner without changing how checks are tagged or retained. */
export function statusTtl(result: SetupStatus): number {
  const { state, sentence } = result.checks.book;
  return state === "unread" && (sentence === bookReading.book || sentence === bookReading.pools) ? 3_000 : STATUS_TTL_MS;
}

/** The timestamp of the claim is a public revision, independent of the token check used to authorize writes. */
export function statusRevision(record: StoredSettingsRecord | null): string {
  if (!record) return "unclaimed";
  return record.settings ? String(record.claimedAt) : "invalid";
}

export type StatusDeployment = { deployment: string; createdAt: number };
export type StatusTag = StatusDeployment & { revision: string };
export type StatusReservation = { lease: string } | { result: SetupStatus } | null;
export const olderDeployment = "This is an older deployment. Open your current site's setup page.";
export type StatusAnswer = SetupStatus | typeof olderDeployment | null;
export type RankedStatusReservation = StatusReservation | typeof olderDeployment;

/** Retain the newest eight deployments seen in this revision, even after their results expire. */
export function statusSlot(rows: StatusDeployment[], candidate: StatusDeployment) {
  if (rows.length < STATUS_SLOTS) return null;
  const compare = (a: StatusDeployment, b: StatusDeployment) => a.createdAt - b.createdAt ||
    (a.deployment < b.deployment ? -1 : Number(a.deployment !== b.deployment));
  const oldest = rows.reduce((a, b) => compare(a, b) <= 0 ? a : b);
  return compare(candidate, oldest) > 0 ? oldest.deployment : olderDeployment;
}

// Without shared storage this covers all aliases handled by the same function instance.
const recent = new Map<string, { until: number; checking: Promise<SetupStatus> }>();
export async function cachedLocally(tag: StatusTag, check: () => Promise<SetupStatus>): Promise<SetupStatus | null> {
  const key = JSON.stringify([tag.deployment, tag.revision]);
  const now = Date.now();
  for (const [k, entry] of recent) {
    if (entry.until <= now) recent.delete(k);
  }
  const cached = recent.get(key);
  if (cached) return cached.checking;
  if (recent.size >= STATUS_SLOTS) return null;
  const entry = {
    until: Infinity,
    checking: Promise.resolve().then(check).finally(() => { entry.until = Date.now() + STATUS_TTL_MS; }),
  };
  recent.set(key, entry);
  return entry.checking;
}
