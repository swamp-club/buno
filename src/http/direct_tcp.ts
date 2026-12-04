/**
 * `proxy: { transport: "tcp", hostname, port }` for `fetch` (item 46 §3.6,
 * B2): every request of the client goes to the fixed endpoint, in plaintext
 * for `http:` URLs, with the original URL's authority as `Host` and proxy
 * environment variables ignored (the client's session has `proxy: false`).
 *
 * Measured on Deno 2.9.8: the listener sees `Host: <authority of the URL>` and
 * the original URL in `req.url`; the response's `url` is the requested URL.
 *
 * Bun resolves an absolute redirect to the original authority through DNS,
 * so redirects are fetched with `redirect: "manual"` and each hop is re-issued
 * against the endpoint here. A 307/308 hop resends the body only when the
 * caller passed a reusable one (string, buffer, `Blob`, `FormData`,
 * `URLSearchParams`); a streaming body cannot be replayed (as in Deno).
 */

import type { ClientSettings } from "./client.ts";

type Body = ConstructorParameters<typeof Response>[0];
type NativeFetch = (input: string | URL | Request, init?: RequestInit & Record<string, unknown>) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

function endpointUrl(url: URL, direct: { hostname: string; port: number }): string {
  const host = direct.hostname.includes(":") ? `[${direct.hostname}]` : direct.hostname;
  return `${url.protocol}//${host}:${direct.port}${url.pathname}${url.search}`;
}

function reusableBody(body: unknown): boolean {
  return body === undefined || body === null || typeof body === "string" || body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) || body instanceof Blob || body instanceof FormData || body instanceof URLSearchParams;
}

function markResponse(res: Response, url: string, redirected: boolean): Response {
  Object.defineProperty(res, "url", { value: url, configurable: true, enumerable: false });
  if (redirected) Object.defineProperty(res, "redirected", { value: true, configurable: true, enumerable: false });
  return res;
}

/** `fetch(input, { client })` for a direct-TCP client. */
export async function directFetch(
  nativeFetch: NativeFetch,
  input: string | URL | Request,
  init: RequestInit & Record<string, unknown>,
  settings: ClientSettings,
): Promise<Response> {
  const direct = settings.direct!;
  const request = new Request(input as string, init as RequestInit);
  const mode = request.redirect;
  let url = new URL(request.url);
  let method = request.method;
  const headers = new Headers(request.headers);
  // A body the caller passed directly can be resent on a 307/308 hop.
  const initBody = init.body;
  const replayable = !(input instanceof Request && input.body !== null) && reusableBody(initBody);
  // The caller's own body keeps its framing (a fixed `content-length`).
  let body: Body | null = method === "GET" || method === "HEAD"
    ? null
    : replayable && initBody != null
    ? initBody as Body
    : request.body;
  let redirected = false;

  for (let hop = 0;; hop++) {
    headers.set("host", url.host);
    const fetchInit: RequestInit & Record<string, unknown> = {
      method,
      headers,
      body,
      redirect: "manual",
      signal: request.signal,
      session: settings.session,
    };
    if (body instanceof ReadableStream) fetchInit.duplex = "half";
    if (url.protocol === "https:") fetchInit.tls = { ...settings.tls, serverName: url.hostname };
    const res = await nativeFetch(endpointUrl(url, direct), fetchInit);
    const location = res.headers.get("location");
    if (mode === "manual" || !REDIRECT_STATUSES.has(res.status) || location === null) {
      return markResponse(res, url.href, redirected);
    }
    if (mode === "error") {
      await res.body?.cancel();
      throw new TypeError("Fetch failed: Redirect mode is 'error'");
    }
    if (hop >= MAX_REDIRECTS) {
      await res.body?.cancel();
      throw new TypeError("Fetch failed: Too many redirects");
    }
    await res.body?.cancel();
    const next = new URL(location, url);
    if (res.status === 303 && method !== "GET" && method !== "HEAD" || (res.status === 301 || res.status === 302) && method === "POST") {
      method = "GET";
      body = null;
      for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) {
        headers.delete(h);
      }
    } else if (body !== null) {
      if (!replayable) throw new TypeError("Fetch failed: Can not redirect a request with a streaming body");
      body = initBody as Body;
    }
    if (next.origin !== url.origin) headers.delete("authorization");
    url = next;
    redirected = true;
  }
}
