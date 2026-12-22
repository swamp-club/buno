/**
 * `proxy: { transport: "tcp", hostname, port }` for `fetch` (B2): every
 * request of the client goes, in plaintext, to the fixed endpoint, with the
 * URL's authority as `Host` (a caller's `Host` is replaced, as in Deno) and
 * proxy environment variables ignored (the client's session has
 * `proxy: false`).
 *
 * Measured on Deno 2.9.8: the listener sees `Host: <authority of the URL>` and
 * the original URL in `req.url`, also for an `https:` URL, which travels in
 * plaintext with an absolute-form request target (`GET https://host/path`);
 * the response's `url` is the requested URL. Bun's `fetch` cannot send an
 * absolute-form target outside its proxy support (which tunnels `https:`
 * with CONNECT), so `https:` URLs go through `node:http`, which from Bun
 * 1.4.0 runs on `node:net` and ignores proxy variables. That path adds the
 * default `accept`, `accept-encoding` and `user-agent` headers Bun's `fetch`
 * sends, and decodes a `gzip`/`deflate`/`br` response body as `fetch` (and
 * Deno) do, keeping the `content-encoding` header.
 *
 * The URL's credentials (`http://user:pass@host/`) go out as Basic auth, as
 * in Deno and in Bun's own `fetch` (which would take them from the URL, but
 * the URL fetched here names the endpoint), unless the caller set an
 * `Authorization` header; the response's `url` keeps them and the request
 * target does not. The `text/plain;charset=UTF-8` of a string body passed in
 * `init` is set here too: Bun keeps it off `Request.headers` and adds it only
 * when it sends the string itself. (Known difference: the string body of a
 * `Request` input is sent as a stream, without a content-type.)
 *
 * Bun resolves an absolute redirect to the original authority through DNS,
 * so redirects are fetched manually and each hop is re-issued against the
 * endpoint here. A cross-origin hop drops `authorization`, `cookie` and
 * `proxy-authorization`, as Deno does. A 307/308 hop resends the body only
 * when it can be replayed: one the caller passed in `init` that is reusable
 * (string, buffer, `Blob`, `FormData`, `URLSearchParams`), or the body of a
 * `Request` input, kept as a tee (Deno replays the string or buffer such a
 * `Request` was built with, and its body cannot be told apart from a stream
 * here); a streaming `init` body cannot be replayed (as in Deno).
 */

import { type ClientSettings, urlBasicAuth } from "./client.ts";
import { fetchError, REDIRECT_ERRORS, requestError } from "./network_errors.ts";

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

/** `url` without its fragment, as a response's `url` is. */
function withoutFragment(url: URL): string {
  const u = new URL(url);
  u.hash = "";
  return u.href;
}

/** An absolute-form request target: `url` without its fragment and credentials. */
function requestTarget(url: URL): string {
  const u = new URL(url);
  u.hash = "";
  u.username = "";
  u.password = "";
  return u.href;
}

function markResponse(res: Response, url: string, redirected: boolean): Response {
  Object.defineProperty(res, "url", { value: url, configurable: true, enumerable: false });
  if (redirected) Object.defineProperty(res, "redirected", { value: true, configurable: true, enumerable: false });
  return res;
}

/** A decoder for a response's `content-encoding`, as `fetch` applies one. */
function decoderFor(encoding: string | undefined): import("node:stream").Transform | undefined {
  const zlib = require("node:zlib") as typeof import("node:zlib");
  switch (encoding?.trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return undefined;
  }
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
  const { pipeline, Readable } = require("node:stream") as typeof import("node:stream");
  // Serialize the body first: node:http needs bytes (or a stream) and a length.
  const req0 = new Request("http://x/", { method: "POST", body, headers: body === null ? undefined : headers });
  const bytes = body === null ? null : new Uint8Array(await req0.arrayBuffer());
  const outHeaders: Record<string, string> = {};
  headers.forEach((v, k) => (outHeaders[k] = v));
  // The defaults Bun's `fetch` sends on the plain-HTTP path (node:http sends none).
  outHeaders["accept"] ??= "*/*";
  outHeaders["accept-encoding"] ??= "gzip, deflate, br";
  outHeaders["user-agent"] ??= `Bun/${Bun.version}`;
  if (bytes) {
    outHeaders["content-length"] = String(bytes.byteLength);
    const ct = req0.headers.get("content-type");
    if (ct && !headers.has("content-type")) outHeaders["content-type"] = ct;
  }
  const target = requestTarget(url);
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
      let source: import("node:stream").Readable = res;
      const decoder = noBody ? undefined : decoderFor(res.headers["content-encoding"]);
      if (decoder) {
        // A decoding error (or the connection failing) errors the body stream.
        pipeline(res, decoder, () => {});
        source = decoder;
      }
      resolve(
        new Response(noBody ? null : (Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>), {
          status,
          statusText: res.statusMessage,
          headers: responseHeaders,
        }),
      );
    });
    req.on("error", (err) => {
      // An abort rejects with the signal's reason, as `fetch` does.
      if (signal.aborted) reject(signal.reason);
      else reject(requestError(err, url));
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
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return nativeFetch(request).catch((err) => {
      throw fetchError(err, request, undefined);
    });
  }
  let method = request.method;
  const headers = new Headers(request.headers);
  // Bun leaves the type a string body implies out of `request.headers`.
  if (typeof init.body === "string" && !headers.has("content-type")) {
    headers.set("content-type", "text/plain;charset=UTF-8");
  }
  // A `Request` input's body (when `init` gives none) is kept as a tee for a
  // 307/308 hop; a body passed in `init` (which replaces a `Request`'s) can
  // be resent when it is reusable.
  const fromRequest = init.body === undefined && input instanceof Request && input.body !== null;
  let spare = fromRequest ? request.clone() : undefined;
  const replayable = fromRequest || reusableBody(init.body);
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
    const auth = urlBasicAuth(url);
    if (auth !== undefined && !headers.has("authorization")) headers.set("authorization", auth);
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
      const requested = url;
      // The error names the requested URL, not the endpoint.
      res = await nativeFetch(endpointUrl(url, direct), fetchInit).catch((err) => {
        throw fetchError(err, requested, fetchInit);
      });
    }
    const location = res.headers.get("location");
    if (mode === "manual" || !REDIRECT_STATUSES.has(res.status) || location === null) {
      return markResponse(res, withoutFragment(url), redirected);
    }
    await res.body?.cancel();
    if (mode === "error") throw new TypeError(REDIRECT_ERRORS.UnexpectedRedirect);
    if (hop >= MAX_REDIRECTS) throw new TypeError(REDIRECT_ERRORS.TooManyRedirects);
    const next = new URL(location, url);
    // Only HTTP(S) hops go to the endpoint (fetch refuses other schemes on a redirect).
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new TypeError(REDIRECT_ERRORS.UnsupportedRedirectProtocol);
    }
    if (res.status === 303 && method !== "GET" && method !== "HEAD" || (res.status === 301 || res.status === 302) && method === "POST") {
      method = "GET";
      body = null;
      for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) {
        headers.delete(h);
      }
    } else if (body !== null) {
      if (!replayable) throw new TypeError("Fetch failed: Can not redirect a request with a streaming body");
      if (spare) {
        // Tee again first, so a further 307/308 hop can resend it too.
        const again = spare.clone();
        body = spare.body;
        spare = again;
      } else {
        body = initBody as Body;
      }
    }
    if (next.origin !== url.origin) for (const h of ORIGIN_SCOPED_HEADERS) headers.delete(h);
    url = next;
    redirected = true;
  }
}
