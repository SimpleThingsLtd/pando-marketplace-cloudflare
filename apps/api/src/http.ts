import { SELL_SOURCE_MAX_AGE_MS } from "../public/venue-pages.js";
import { boundedRequest } from "./bounded-request.ts";
import { compromisedIn } from "@hub/shared";
import { zValidator } from "@hono/zod-validator";
import type { Context, ValidationTargets } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import type { Env } from "./env.ts";

/**
 * How the API answers, in one place: one error shape, a request id on every
 * response, and an explicit caching decision for everything.
 */

export type ErrorType =
  | "invalid_request"
  | "unauthorized"
  | "not_found"
  | "unprocessable"
  | "upstream_error"
  | "not_configured"
  | "rate_limited"
  | "internal_error";

export type AppEnv = { Bindings: Env; Variables: { requestId: string; socketSession?: Pick<Fetcher, "fetch"> } };

/** An error response. `param` names the offending input, when there is one. */
export function fail(c: Context, status: ContentfulStatusCode, type: ErrorType, message: string, param?: string) {
  return c.json({ error: { type, message, ...(param ? { param } : {}) } }, status, { "Cache-Control": "no-store" });
}

const jsonMediaType = /^application\/([\w.-]+\+)?json$/i;

/** A validator that answers in the API's own error shape. */
export function validate<Target extends keyof ValidationTargets, Schema extends z.ZodType>(target: Target, schema: Schema) {
  const middleware = zValidator(target, schema, (result, c) => {
    if (!result.success) {
      const issue = result.error.issues[0];
      const param = issue?.path.map(String).join(".");
      return fail(c, 400, "invalid_request", issue?.message ?? "the request is not valid", param || undefined);
    }
  });
  if (target !== "json" && target !== "form") return middleware;
  return (async (c, next) => {
    if (target === "json") {
      const contentType = c.req.header("Content-Type");
      const mediaType = contentType ? contentType.split(";")[0]!.trim().toLowerCase() : "";
      if (mediaType && !jsonMediaType.test(mediaType)) {
        // A non-JSON body is read as no fields, as before: a route with a required field answers its
        // own error for it, and only a route whose fields are all optional is told to send JSON.
        const empty = schema.safeParse({});
        if (!empty.success) {
          const issue = empty.error.issues[0];
          const param = issue?.path.map(String).join(".");
          return fail(c, 400, "invalid_request", issue?.message ?? "the request is not valid", param || undefined);
        }
        return fail(c, 400, "invalid_request", "Expected a JSON request body.");
      }
    }
    // A legitimate bulk signature may carry 100 orders. Ingest is authenticated and carries up to 500 events.
    const limit = c.req.path === "/v1/internal/ingest" ? 2 * 1024 * 1024 : 512 * 1024;
    const bounded = await boundedRequest(c.req.raw, limit);
    if (!bounded) return fail(c, 413, "invalid_request", "The request body is too large.");
    c.req.raw = bounded;
    let validated = false;
    try {
      return await middleware(c, async () => {
        validated = true;
        await next();
      });
    } catch (error) {
      if (!validated && error instanceof HTTPException && error.status === 400) {
        return fail(c, 400, "invalid_request", target === "json" ? "Expected a valid JSON request body." : error.message);
      }
      throw error;
    }
  }) as typeof middleware;
}

/**
 * Lets a response be cached at the edge for `seconds`, and served a little
 * past that while a fresh copy is fetched. If the Worker fails, a stale copy
 * is kept for five minutes rather than indefinitely.
 */
export function cacheFor(c: Context, seconds: number, staleSeconds = seconds * 6): void {
  c.header("Cache-Control", `public, max-age=${seconds}, stale-while-revalidate=${staleSeconds}, stale-if-error=300`);
}

/**
 * Like `cacheFor`, for a response that shows prices valid only until
 * `untilMs` (a pool quote's `validUntil`, an order's expiry). No cached copy
 * may outlive that moment: max-age, stale-while-revalidate and stale-if-error
 * together stay inside it, and a response with nothing left is not cached.
 * With `untilMs` null (no expiring price in it) this is `cacheFor`.
 */
export function cacheUntil(c: Context, seconds: number, untilMs: number | null, staleSeconds = seconds * 6): void {
  c.env.browseDeadline?.(untilMs);
  if (untilMs === null) return cacheFor(c, seconds, staleSeconds);
  const budget = Math.floor((untilMs - Date.now()) / 1000);
  if (budget <= 0) {
    c.header("Cache-Control", "no-store");
    return;
  }
  const maxAge = Math.min(seconds, budget);
  const left = budget - maxAge;
  c.header("Cache-Control", `public, max-age=${maxAge}, stale-while-revalidate=${Math.min(staleSeconds, left)}, stale-if-error=${Math.min(300, left)}`);
}

/** The earliest of some moments (Unix ms), ignoring missing ones; null when none. */
export function earliest(...moments: (number | null | undefined)[]): number | null {
  const known = moments.filter((at): at is number => typeof at === "number" && Number.isFinite(at));
  return known.length ? Math.min(...known) : null;
}

/** When the first expiring order in a depth stops being valid (Unix ms). */
export function depthUntil(depth: Pick<import("@hub/shared").Depth, "asks" | "bids" | "best" | "openSeaListings" | "nativeOrderHealth"> & Partial<Pick<import("@hub/shared").Depth, "sellSources">> | null | undefined): number | null {
  if (!depth) return null;
  const native = depth.nativeOrderHealth;
  return earliest(native && (native.asks === "checked" || native.bids === "checked") ? native.validUntil : null,
    depth.openSeaListings?.validUntil, ...(depth.sellSources ?? []).filter(source => source.status === "ok").map(source => source.asOf + SELL_SOURCE_MAX_AGE_MS), ...[...depth.asks, ...depth.bids, depth.openSeaListings?.floor, depth.best.openSeaCollectionBid]
    .map((level) => (typeof level?.expiresAt === "number" ? level.expiresAt * 1000 : null)));
}

/** When the first pool quote shown stops being valid (Unix ms). */
export function quotesUntil(pools: { quote?: { validUntil?: number | null } }[] | null | undefined): number | null {
  return earliest(...(pools ?? []).map((pool) => pool.quote?.validUntil ?? null));
}

/** Whether two secrets are the same, compared without leaking where they differ or how long either is. */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
  const digest = async (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function requestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return `req_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Runs around every request. The Worker's cache stores any response that does
 * not say otherwise, for hours, so the default here is "no-store" and a route
 * must ask to be cached.
 */
export const envelope = createMiddleware<AppEnv>(async (c, next) => {
  const started = Date.now();
  const id = requestId();
  c.set("requestId", id);
  await next();
  // A WebSocket handshake carries its socket on the response object. Leave it be.
  if (c.res.status === 101) return;
  c.header("Request-Id", id);
  c.header("Server-Timing", `hub;dur=${Date.now() - started}`);
  // Operator pages and API answers depend on current settings. Reviewed media
  // keeps the image route's policy, including while a thumbnail is pending.
  const image = c.req.path.startsWith("/img/") && (c.res.status === 200 || c.res.status === 304);
  if ((c.env.operatorMarket && !c.req.path.endsWith(".js") && !image) || !c.res.headers.has("Cache-Control")) {
    c.header("Cache-Control", "no-store");
  }
});

/**
 * Every POST under /v1 builds something a wallet may approve, sign or send.
 * None of it may name a compromised contract (packages/shared/src/compromised.ts):
 * not as a transaction target, not as an approval spender inside calldata,
 * not as a typed-data domain. A response that does is replaced by an error,
 * so a mistake elsewhere in the code can never reach a wallet.
 */
export async function refuseCompromised(c: Context, next: () => Promise<void>) {
  await next();
  // Only a successful response carries something for a wallet; an error may name a contract to revoke.
  if (c.req.method !== "POST" || c.res.status >= 300 || !c.res.headers.get("content-type")?.includes("json")) return;
  const hits = compromisedIn(await c.res.clone().text());
  if (!hits.length) return;
  console.error("refused a response naming a compromised contract", c.req.path, hits.join(","));
  c.res = undefined as unknown as Response;
  c.res = fail(c, 503, "upstream_error", "The Hub refused to build this: it would involve a contract with a known exploit. Nothing was sent to your wallet.");
}
