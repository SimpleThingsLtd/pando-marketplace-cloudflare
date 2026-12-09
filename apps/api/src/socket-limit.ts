import { attemptKey } from "./attempt-key.ts";

export function visitorSocketTag(request: Request): string {
  return `visitor/${attemptKey(request.headers.get("cf-connecting-ip"))}`;
}

/** Per collection (or feed), including hibernating connections. Check and accept in one object turn. */
export function socketFull(ctx: DurableObjectState, visitor: string): Response | null {
  if (ctx.getWebSockets(visitor).length < 12 && ctx.getWebSockets().length < 512) return null;
  return new Response("Too many live connections. Try again in a minute.", {
    status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" },
  });
}
