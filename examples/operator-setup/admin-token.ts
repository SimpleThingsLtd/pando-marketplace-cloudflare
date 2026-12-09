import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import type { SettingsStore } from "./store.ts";

export const adminTokenRequirement = "Set MARKET_ADMIN_TOKEN to at least 32 random characters in your hosting dashboard.";
export const settingsStorageUnavailable = "Settings storage is unavailable. Check your hosting dashboard.";

export function usableAdminToken(token: string | undefined) {
  if (typeof token !== "string") return null;
  const trimmed = token.trim();
  // Accept generated hex, base64 and printable password-manager tokens. A length
  // check alone also accepts padding, prose, or a short pattern repeated to fit.
  if (!/^[!-~]{32,512}$/.test(trimmed) || new Set(trimmed).size < 10 ||
      /^(.{1,32})\1+$/u.test(trimmed) || /(.)\1{7,}/u.test(trimmed)) return null;
  const groups = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter(group => group.test(trimmed)).length;
  return /^[a-f0-9]{32,}$/i.test(trimmed) || groups >= 3 ? trimmed : null;
}

export type AdminAttempts = {
  store: Pick<SettingsStore, "attempt" | "refundAttempt"> | null;
  visitor: string;
  now: () => number;
};

const digest = (token: string) => crypto.subtle.digest("SHA-256", Buffer.from(token, "utf16le"));

/** Every route that checks the admin token uses the same durable attempt counter. */
export async function checkAdminToken(
  token: string | undefined, attempts: AdminAttempts | undefined, supplied: () => string | undefined | Promise<string | undefined>,
) {
  const expected = usableAdminToken(token);
  if (!expected) return { status: 503, result: "not_ready", message: adminTokenRequirement, field: "MARKET_ADMIN_TOKEN" } as const;
  if (!attempts?.store) return { status: 503, result: "not_ready", message: settingsStorageUnavailable } as const;
  try {
    const verdict = await attempts.store.attempt(attempts.visitor, attempts.now());
    if (!verdict.allowed) return { status: 429, result: "too_many_tries", message: "Too many tries. Wait and try again.",
      retryAfter: String(verdict.retryAfterSeconds) } as const;
    const given = (await supplied())?.trim();
    if (given) {
      const [a, b] = await Promise.all([digest(given), digest(expected)]);
      if (timingSafeEqual(new Uint8Array(a), new Uint8Array(b))) {
        // The returned window is the one the store actually counted, even if a new window opened while we read the body.
        if ("windowStart" in verdict && typeof verdict.windowStart === "number") {
          await attempts.store.refundAttempt?.(attempts.visitor, verdict.windowStart);
        }
        return null;
      }
    }
    return { status: 401, result: "wrong_token", message: "That is not the admin token." } as const;
  } catch {
    return { status: 503, result: "not_ready", message: settingsStorageUnavailable } as const;
  }
}
