import type { Context, Next } from "hono";

/** The zone may apply a longer policy after its owner checks every subdomain. */
export const HSTS = "max-age=86400";

export function loopbackHost(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, "");
  return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function redirectToHttps(request: Request): Response | null {
  const url = new URL(request.url);
  if (url.protocol !== "http:" || loopbackHost(url)) return null;
  url.protocol = "https:";
  return new Response(null, { status: 308, headers: {
    Location: url.href, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  } });
}

/** Run before credentials, settings, assets or routing. Preserve the upgrade socket on a 101. */
export async function secureTransport(request: Request, serve: () => Promise<Response>): Promise<Response> {
  const redirect = redirectToHttps(request);
  if (redirect) return redirect;
  let response: Response;
  try {
    response = await serve();
  } catch {
    // Binding errors can include the upstream URL or credentials. Keep the
    // outer failure response generic and give it the same transport headers.
    console.error("The Worker could not complete the request.");
    response = new Response("Service unavailable.", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const tls = new URL(request.url).protocol === "https:";
  if (response.headers.get("X-Content-Type-Options") === "nosniff" &&
      (!tls || response.headers.has("Strict-Transport-Security"))) return response;
  const result = new Response(response.body, response);
  result.headers.set("X-Content-Type-Options", "nosniff");
  if (tls && !result.headers.has("Strict-Transport-Security")) result.headers.set("Strict-Transport-Security", HSTS);
  return result;
}

export async function secureHttp(c: Context, next: Next) {
  const redirect = redirectToHttps(c.req.raw);
  if (redirect) return redirect;
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  if (new URL(c.req.url).protocol === "https:" && !c.res.headers.has("Strict-Transport-Security")) {
    c.res.headers.set("Strict-Transport-Security", HSTS);
  }
}
