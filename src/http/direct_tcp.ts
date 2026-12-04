/**
 * `proxy: { transport: "tcp", hostname, port }` for `fetch` (item 46 §3.6,
 * B2): every request of the client goes, in plaintext, to the fixed
 * endpoint, with the URL's authority as `Host` (a caller's `Host` is
 * replaced, as in Deno) and proxy environment variables ignored (the
 * client's session has `proxy: false`).
 *
 * Measured on Deno 2.9.8: the listener sees `Host: <authority of the URL>` and
 * the original URL in `req.url`, also for an `https:` URL, which travels in
 * plaintext with an absolute-form request target (`GET https://host/path`);
 * the response's `url` is the requested URL. Bun's `fetch` cannot send an
 * absolute-form target outside its proxy support (which tunnels `https:`
 * with CONNECT), so `https:` URLs go through `node:http`, which from Bun
 * 1.4.0 runs on `node:net` and ignores proxy variables.
 *
 * Bun resolves an absolute redirect to the original authority through DNS,
 * so redirects are fetched manually and each hop is re-issued against the
 * endpoint here. A cross-origin hop drops `authorization`, `cookie` and
 * `proxy-authorization`, as Deno does. A 307/308 hop resends the body only
 * when the caller passed a reusable one (string, buffer, `Blob`, `FormData`,
 * `URLSearchParams`); a streaming body cannot be replayed (as in Deno).
 */

import type { ClientSettings } from "./client.ts";

type Body = ConstructorParameters<typeof Response>[0];
type NativeFetch = (input: string | URL | Request, init?: RequestInit & Record<string, unknown>) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;
const ORIGIN_SCOPED_HEADERS = ["authorization", "cookie", "proxy-authorization"];

function endpointUrl(url: URL, direct: { hostname: string; port: number }): string {
  const host = direct.hostname.includes(":") ? `[${direct.hostname}]` : direct.hostname;
  return `http://${host}:${direct.port}${url.pathname}${url.search}`;
}

function reusableBody(body: unknown): boolean {
  return body === undefined || body === null || typeof body === "string" || body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) || body instanceof Blob || body instanceof FormData || body instanceof URLSearchParams;
}

/** `url` without its fragment, as a response's `url` and a request target are. */
function withoutFragment(url: URL): string {
  const u = new URL(url);
  u.hash = "";
  return u.href;
}

function markResponse(res: Response, url: string, redirected: boolean): Response {
  Object.defineProperty(res, "url", { value: url, configurable: true, enumerable: false });
  if (redirected) Object.defineProperty(res, "redirected", { value: true, configurable: true, enumerable: false });
  return res;
}

/** One request with an absolute-form target over a plaintext connection. */
async function absoluteFormRequest(
  url: URL,
  direct: { hostname: string; port: number },
  method: string,
  headers: Headers,
  body: Body | null,
  signal: AbortSignal,
): Promise<Response> {
  const http = require("node:http") as typeof import("node:http");
  const { Readable } = require("node:stream") as typeof import("node:stream");
  // Serialize the body first: node:http needs bytes (or a stream) and a length.
  const req0 = new Request("http://x/", { method: "POST", body, headers: body === null ? undefined : headers });
  const bytes = body === null ? null : new Uint8Array(await req0.arrayBuffer());
  const outHeaders: Record<string, string> = {};
  headers.forEach((v, k) => (outHeaders[k] = v));
  if (bytes) {
    outHeaders["content-length"] = String(bytes.byteLength);
    const ct = req0.headers.get("content-type");
    if (ct && !headers.has("content-type")) outHeaders["content-type"] = ct;
  }
  const target = withoutFragment(url);
  return await new Promise<Response>((resolve, reject) => {
    const req = http.request({
      host: direct.hostname,
      port: direct.port,
      method,
      path: target,
      headers: outHeaders,
      signal,
    });
    req.on("response", (res) => {
      const status = res.statusCode ?? 200;
      const responseHeaders = new Headers();
      const raw = res.rawHeaders;
      for (let i = 0; i + 1 < raw.length; i += 2) responseHeaders.append(raw[i]!, raw[i + 1]!);
      const noBody = method === "HEAD" || status === 204 || status === 304;
      if (noBody) res.resume();
      resolve(
        new Response(noBody ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>), {
          status,
          statusText: res.statusMessage,
          headers: responseHeaders,
        }),
      );
    });
    req.on("error", (err) => {
      // An abort rejects with the signal's reason, as `fetch` does.
      if (signal.aborted) reject(signal.reason);
      else reject(new TypeError(`error sending request for url (${target}):${err.message}`, { cause: err }));
    });
    req.end(bytes ?? undefined);
  });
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
  // Only HTTP(S) goes to the endpoint; Deno fetches `data:`/`blob:` URLs as usual.
  if (url.protocol !== "http:" && url.protocol !== "https:") return nativeFetch(request);
  let method = request.method;
  const headers = new Headers(request.headers);
  // A body the caller passed directly can be resent on a 307/308 hop.
  const replayable = !(input instanceof Request && input.body !== null) && reusableBody(init.body);
  // `request` serialized a FormData with a multipart boundary that its
  // content-type (copied below) names; serializing it again would pick a new
  // boundary, so its bytes are sent (and resent) instead.
  const initBody = replayable && init.body instanceof FormData
    ? new Uint8Array(await request.arrayBuffer())
    : init.body;
  // The caller's own body keeps its framing (a fixed `content-length`).
  let body: Body | null = method === "GET" || method === "HEAD"
    ? null
    : replayable && initBody != null
    ? initBody as Body
    : request.body;
  let redirected = false;

  for (let hop = 0;; hop++) {
    headers.set("host", url.host);
    let res: Response;
    if (url.protocol === "https:") {
      res = await absoluteFormRequest(url, direct, method, headers, body, request.signal);
    } else {
      const fetchInit: RequestInit & Record<string, unknown> = {
        method,
        headers,
        body,
        redirect: "manual",
        signal: request.signal,
        session: settings.session,
      };
      if (body instanceof ReadableStream) fetchInit.duplex = "half";
      res = await nativeFetch(endpointUrl(url, direct), fetchInit);
    }
    const location = res.headers.get("location");
    if (mode === "manual" || !REDIRECT_STATUSES.has(res.status) || location === null) {
      return markResponse(res, withoutFragment(url), redirected);
    }
    await res.body?.cancel();
    if (mode === "error") throw new TypeError("Fetch failed: Redirect mode is 'error'");
    if (hop >= MAX_REDIRECTS) throw new TypeError("Fetch failed: Too many redirects");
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
    if (next.origin !== url.origin) for (const h of ORIGIN_SCOPED_HEADERS) headers.delete(h);
    url = next;
    redirected = true;
  }
}
