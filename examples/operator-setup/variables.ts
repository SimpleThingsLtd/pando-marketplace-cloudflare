import { z } from "zod";
import type { SettingVariables } from "../operator-settings/settings.ts";

const https = z.url({ protocol: /^https$/ });
export const isHttpsRpcUrl = (value: string) => /^https:\/\/[^/\\?#\s]/i.test(value) && https.safeParse(value).success;

export const settingsVariables = [
  "MARKET_CHAIN_ID", "MARKET_COLLECTIONS", "MARKET_REVIEWED_COLLECTIONS", "MARKET_VENUES",
  "FEE_BPS", "FEE_RECIPIENT", "MARKET_SITE_NAME", "MARKET_THEME", "MARKET_DESIGN", "PANDO_DATA_ORIGIN", "MARKET_SHARE_OPENSEA_DATA",
  "MARKET_OPENSEA_COMMERCIAL_USE", "MARKET_OPENSEA_COMPARISONS",
] as const satisfies readonly (keyof SettingVariables)[];

export function settingText(value: unknown): string | undefined {
  if (value === undefined || typeof value === "string") return value;
  try { return String(value); }
  catch { return Object.prototype.toString.call(value); }
}

export function textVariables<T extends SettingVariables>(env: T): T {
  let normalized = env;
  for (const name of settingsVariables) {
    const value = env[name];
    if (value !== undefined && typeof value !== "string") {
      if (normalized === env) normalized = { ...env };
      normalized[name] = settingText(value);
    }
  }
  return normalized;
}

/**
 * A variable bound to something other than text (a number, say). Retry cannot help, so the
 * line names the variable and says to set it again. Fixed sentences only: never the value.
 */
export const notTextCopy = {
  RPC_URL: "RPC_URL is not text. Set it again in your hosting dashboard.",
  INK_RPC_URL: "INK_RPC_URL is not text. Set it again in your hosting dashboard.",
  OPENSEA_API_KEY: "OPENSEA_API_KEY is not text. Set it again in your hosting dashboard.",
} as const;
