import type { ProbeResult, SetupStatus } from "./claim.ts";
import { probeCopy } from "./probes.ts";
import { isHttpsRpcUrl, notTextCopy } from "./variables.ts";

type Check = keyof SetupStatus["checks"];
export type ConfigurationIssue = { field: string; message: string; state?: "missing" | "fail" };

export class ConfigurationError extends Error {
  readonly issues: ConfigurationIssue[];
  constructor(...issues: ConfigurationIssue[]) {
    super(issues[0]?.message);
    this.issues = issues;
  }
}

export function ethereumRpcUrl(value: unknown, field: "RPC_URL" | "READ_RPC_URL" = "RPC_URL"): string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw new ConfigurationError({ field, message: `${field} is not text. Set it again in your hosting dashboard.` });
  }
  const url = value?.trim();
  if (!url) return undefined;
  if (!isHttpsRpcUrl(url)) {
    throw new ConfigurationError({ field, message: `${field} must be an HTTPS URL. Set it again in your hosting dashboard.` });
  }
  return url;
}

export function requiredOpenSeaKey(value: unknown): string {
  if (value !== undefined && typeof value !== "string") {
    throw new ConfigurationError({ field: "OPENSEA_API_KEY", message: notTextCopy.OPENSEA_API_KEY });
  }
  const key = value?.trim();
  if (!key) throw new ConfigurationError({
    field: "OPENSEA_API_KEY", message: probeCopy.key.missing, state: "missing",
  });
  return key;
}

/** Configuration readers provide their own fixed messages. Probe answers are sanitized separately. */
export function configurationChecks(issues: ConfigurationIssue[]) {
  const checks: Partial<Record<Check, ProbeResult>> = {};
  for (const { field, message, state = "fail" } of issues) {
    checks[configurationCheck(field)] ??= { state, sentence: message };
  }
  return checks;
}

export function configurationCheck(field: string): Check {
  if (field === "RPC_URL" || field === "READ_RPC_URL" || field === "INK_RPC_URL") return "rpc";
  if (field === "OPENSEA_API_KEY") return "key";
  if (field === "DATABASE_URL" || field === "MEDIA" || field === "SETTINGS") return "storage";
  if (field === "BOOK" || field === "REGISTRY") return "book";
  return "settings";
}
