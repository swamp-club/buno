/**
 * `proxy: { transport: "tcp", hostname, port }` for `fetch` (B2): every
 * request of the client goes, in plaintext, to the fixed endpoint, with the
 * URL's authority as `Host` (a caller's `Host` is replaced, as in Deno,
 * unless the client has `allowHost`) and
 * proxy environment variables ignored (the client's session has
 * `proxy: false`). The same goes for `proxy: { transport: "unix", path }`,
 * whose session has the socket.
 *
 * Measured on Deno 2.9.9: the listener sees `Host: <authority of the URL>` and
 * the original URL in `req.url`, also for an `https:` URL, which travels in
 * plaintext; the response's `url` is the requested URL. The request target is
 * in absolute form (`GET https://host/path`). Bun's `fetch` cannot send that
 * outside its proxy support (which tunnels `https:` with CONNECT), so `https:`
 * URLs go through `node:http`, which from Bun 1.4.0 runs on `node:net` and
 * ignores proxy variables. `http:` URLs stay with Bun's `fetch` and its
 * connection pool: `GET /path` and the `Host` say the same. A URL whose path
 * starts with `//` goes through `node:http` too, as Bun's `fetch` sends one
 * slash. That way adds the default `accept`, `accept-encoding` and
 * `user-agent` headers Bun's `fetch` sends, and decodes a `gzip`/`deflate`/`br`
 * response body as it does (Deno: `gzip` and `br`), keeping the
 * `content-encoding` header.
 *
 * The URL's credentials (`http://user:pass@host/`) go out as Basic auth, as
 * in Deno and in Bun's own `fetch` (which would take them from the URL, but
 * the URL fetched here names the endpoint), unless the caller set an
 * `Authorization` header; the response's `url` keeps them and the request
 * target does not.
 *
 * Requests with a method Bun does not know (methods.ts) come here too, with
 * any client or none: Bun's `fetch` would send `GET`, so they go through
 * `node:http`; to a `Deno.serve` server of this process as a method Bun knows,
 * and by its address, as another process may have the port on another one of
 * `localhost`'s. None can go through an HTTP proxy, which is refused, but for
 * a method Bun knows in upper case (`patch`): that is sent as Bun has it.
 *
 * Bun resolves an absolute redirect to the original authority through DNS,
 * so redirects are fetched manually and each hop is re-issued against the
 * endpoint here. A cross-origin hop drops `authorization`, `cookie` and
 * `proxy-authorization`, as Deno does. A hop resends the body only when it
 * can be replayed: a string, buffer, `Blob`, `FormData` or `URLSearchParams`,
 * also one a `Request` was made with (see `readAhead`). After a streaming body
 * any redirect other than a 303 is an error, as in Deno.
 */

import { NotSupported } from "../errors.ts";
import { inNetwork } from "../globals/websocket.ts";
import { type ClientSettings, urlBasicAuth } from "./client.ts";
import { CARRIER_METHOD, isCustomMethod, localServerAddress, METHOD_HEADER, methodHeader } from "./methods.ts";
import { fetchError, REDIRECT_ERRORS, requestError } from "./network_errors.ts";

type Body = ConstructorParameters<typeof Response>[0];
type NativeFetch = (input: string | URL | Request, init?: RequestInit & Record<string, unknown>) => Promise<Response>;

interface Address {
  hostname: string;
  port: number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;
const ORIGIN_SCOPED_HEADERS = ["authorization", "cookie", "proxy-authorization"];

/** The path and query of `url` as its `href` has them (`search` leaves out the `?` of an empty query). */
function pathOf(url: URL): string {
  const href = withoutCredentials(url);
  return href.slice(href.indexOf("/", href.indexOf("//") + 2));
}

function endpointUrl(url: URL, { hostname, port }: Address): string {
  return `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}${pathOf(url)}`;
}

/** Whether `body` is sent whole, and can be sent again. */
function reusableBody(body: unknown): boolean {
  return typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof Blob ||
    body instanceof FormData || body instanceof URLSearchParams;
}

/** `url` without its fragment, as a response's `url` is. */
function withoutFragment(url: URL): string {
  const u = new URL(url);
  u.hash = "";
  return u.href;
}

/** `url` without its fragment and credentials: an absolute-form request target. */
function withoutCredentials(url: URL): string {
  const u = new URL(url);
  u.hash = "";
  u.username = "";
  u.password = "";
  return u.href;
}

/** What a response shows other than Bun's `Response` would: that is never told a URL, and refuses a status above 599. */
interface Shown {
  url?: string;
  redirected?: boolean;
  status?: number;
  ok?: boolean;
}
const shownBy = new WeakMap<Response, Shown>();

/** The inherited `clone`, whose copy shows the same. */
function clone(this: Response): Response {
  return show((Object.getPrototypeOf(this) as Response).clone.call(this) as Response, shownBy.get(this)!);
}

/** The inherited `blob`, with the type that Bun (1.4) leaves out of one read from a stream. */
async function blob(this: Response): Promise<Blob> {
  const read = await (Object.getPrototypeOf(this) as Response).blob.call(this) as Blob;
  return read.type === "" ? read.slice(0, read.size, this.headers.get("content-type") ?? "") : read;
}

export function show(res: Response, values: Shown): Response {
  shownBy.set(res, { ...shownBy.get(res), ...values });
  // The getters on `Response.prototype` cannot be replaced.
  for (const [name, value] of Object.entries(values)) Object.defineProperty(res, name, { value, configurable: true });
  for (const [name, value] of Object.entries({ clone, blob })) {
    Object.defineProperty(res, name, { value, configurable: true, writable: true });
  }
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

/** A streaming request body: the chunks read from it already, and the read under way after them. */
interface Upload {
  reader: { read(): Promise<ReadResult>; cancel(reason?: unknown): Promise<void> };
  chunks: Uint8Array<ArrayBuffer>[];
  next?: Promise<ReadResult>;
}
type ReadResult = { done: boolean; value?: Uint8Array<ArrayBuffer> };

/**
 * The most chunks and bytes `readAhead` takes: a stream that never waits would
 * keep the event loop from turning, and fill the memory. (Bun gives a large
 * buffer in chunks of 2 MB.)
 */
const MAX_READ_AHEAD = 1000;
const MAX_READ_AHEAD_BYTES = 256 * 1024 * 1024;

/**
 * The bytes of `stream` if it ends before the event loop turns, as the body of
 * a `Request` made from a string or a buffer does (measured), which cannot be
 * told apart from a stream otherwise. Else what is needed to send it as one.
 */
async function readAhead(stream: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer> | Upload> {
  const reader = stream.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  const turn = new Promise<undefined>((resolve) => setImmediate(resolve, undefined));
  for (;;) {
    const next = reader.read() as Promise<ReadResult>;
    // Whoever sends the upload reports a failure.
    const read = await Promise.race([next, turn]).catch(() => undefined);
    if (read === undefined || (!read.done && (chunks.length >= MAX_READ_AHEAD || bytes >= MAX_READ_AHEAD_BYTES))) {
      return { reader, chunks, next };
    }
    if (read.done) return new Uint8Array(await new Blob(chunks).arrayBuffer());
    chunks.push(read.value!);
    bytes += read.value!.byteLength;
  }
}

const isUpload = (body: Body | Upload | null): body is Upload => body !== null && typeof body === "object" && "reader" in body;

/** `upload` as a stream again, which Bun's `fetch` takes (and cancels when the request ends early). */
function uploadStream({ reader, chunks, next }: Upload): ReadableStream<Uint8Array<ArrayBuffer>> {
  return new ReadableStream({
    async pull(controller) {
      const ahead = chunks.shift();
      if (ahead) return controller.enqueue(ahead);
      const read = next ?? reader.read();
      next = undefined;
      const { done, value } = await read;
      if (done) controller.close();
      else controller.enqueue(value!);
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

/**
 * Writes `upload` to `req` as it is produced, at the pace the connection takes
 * it. Rejects with the stream's error; when `req` closes first (it failed, was
 * aborted, or the response was cancelled), cancels the stream and resolves.
 */
async function sendUpload(req: import("node:http").ClientRequest, { reader, chunks, next }: Upload, signal: AbortSignal): Promise<void> {
  let closed = false;
  let resume: (() => void) | undefined;
  req.on("drain", () => resume?.());
  req.on("close", () => {
    closed = true;
    resume?.();
    // Does nothing to a stream that has ended.
    reader.cancel(signal.reason).catch(() => {});
  });
  const write = async (chunk: unknown) => {
    if (!(chunk instanceof Uint8Array)) throw new Error("expected typed ArrayBufferView");
    if (chunk.byteLength > 0 && !req.write(chunk) && !closed) await new Promise<void>((resolve) => (resume = resolve));
  };
  // The server may answer before the first chunk.
  req.flushHeaders();
  for (const chunk of chunks) {
    if (closed) return;
    await write(chunk);
  }
  for (;; next = reader.read()) {
    const { done, value }: ReadResult = await (next ?? reader.read());
    if (closed) return;
    if (done) return void req.end();
    await write(value);
    if (closed) return;
  }
}

/** Deno's error for a response body that fails while it is read, from `node:http`'s or the decoder's (then a `cause`). */
function bodyError(err: unknown): TypeError {
  const { code = "", message = "" } = ((err as Error | undefined)?.cause ?? err ?? {}) as { code?: string; message?: string };
  if (code.startsWith("ERR__ERROR_")) return new TypeError("brotli error");
  if (!code.startsWith("Z_")) return new TypeError("error reading a body from connection");
  return new TypeError(
    message === "incorrect header check" ? "Invalid gzip header" : message === "incorrect data check" ? "CRC computed does not match" : message,
  );
}

/** Closes the connection of a response that nobody can read any more. */
const unreachable = new FinalizationRegistry<import("node:http").IncomingMessage>((res) => {
  // One read to its end has given its connection back already.
  if (!res.readableEnded) res.destroy();
});

/**
 * The body of `res`, whose bytes come from `source` (`res` itself, or its
 * decoder). It fails with the signal's reason, as `fetch`'s does, or Deno's
 * errors. As in Deno the connection keeps the process running only while a read
 * waits for it, or until `uploaded`, when the request is still being sent.
 */
function responseBody(
  res: import("node:http").IncomingMessage,
  source: import("node:stream").Readable,
  signal: AbortSignal,
  uploaded: Promise<unknown> | undefined,
): ReadableStream<Uint8Array> {
  const { Readable } = require("node:stream") as typeof import("node:stream");
  const reader = (Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>).getReader();
  const { socket } = res;
  let waiting = 0;
  const wait = (more: 1 | -1) => {
    waiting += more;
    // At the end of the response its connection may be another request's.
    if (res.readableEnded) return;
    if (waiting > 0) socket.ref();
    else socket.unref();
  };
  wait(1);
  if (uploaded) uploaded.finally(() => wait(-1));
  else wait(-1);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      wait(1);
      try {
        const { done, value } = await reader.read();
        // An abort during the upload can end a response already received without an error, and without its data.
        if (signal.aborted) throw signal.reason;
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        throw signal.aborted ? signal.reason : bodyError(err);
      } finally {
        wait(-1);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
  unreachable.register(body, res);
  return body;
}

/** Where and how `nodeRequest` connects. */
interface Connection {
  /** Other than the URL's: a client's fixed endpoint, or that of a server of this process. */
  address: Address | undefined;
  unix: string | undefined;
  /** Whether an `https:` URL is sent without TLS, as Deno does to a client's endpoint. */
  plaintext: boolean;
  tls: Record<string, unknown> | undefined;
}

/** About where Deno gives up on the status line and headers of a response (`node:http`: 16 KB). */
const MAX_HEADER_SIZE = 418 * 1024;

/**
 * One request through `node:http`. An `https:` URL sent in plaintext to a
 * client's endpoint has an absolute-form target; any other request goes as
 * usual.
 * One that finds its kept-alive connection closed by the server is sent again
 * on a new connection, as Deno does with any method. A streaming body cannot
 * be sent again, so it gets a new connection to begin with; as in Deno it is
 * sent chunked while it is produced, also after the response has arrived.
 */
async function nodeRequest(
  url: URL,
  { address, unix, plaintext, tls }: Connection,
  method: string,
  headers: Headers,
  body: Body | Upload | null,
  signal: AbortSignal,
  decompress: boolean,
): Promise<Response> {
  const secure = url.protocol === "https:" && !plaintext;
  const http = (secure ? require("node:https") : require("node:http")) as typeof import("node:http");
  const { pipeline } = require("node:stream") as typeof import("node:stream");
  const upload = isUpload(body) ? body : undefined;
  // Serialize any other body first: node:http needs bytes and a length.
  const whole = upload ? null : body as Body | null;
  const req0 = new Request("http://x/", { method: "POST", body: whole, headers: whole === null ? undefined : headers });
  const bytes = whole === null ? null : new Uint8Array(await req0.arrayBuffer());
  const outHeaders: Record<string, string> = {};
  headers.forEach((v, k) => (outHeaders[k] = v));
  // Set below for the body: a caller's (copied from another request, say) may not fit them, or go out next to ours.
  delete outHeaders["content-length"];
  delete outHeaders["transfer-encoding"];
  // Only a chunked body can have trailers; node:http refuses the header next to any other.
  if (!upload) delete outHeaders["trailer"];
  // Set on the request below: with it among the options node:http writes the request line before `method` is put right.
  const expect = outHeaders["expect"];
  delete outHeaders["expect"];
  // The defaults Bun's `fetch` sends on the plain-HTTP path (node:http sends none).
  outHeaders["accept"] ??= "*/*";
  outHeaders["accept-encoding"] ??= "gzip, deflate, br";
  outHeaders["user-agent"] ??= `Bun/${Bun.version}`;
  if (upload) outHeaders["transfer-encoding"] = "chunked";
  if (bytes) {
    outHeaders["content-length"] = String(bytes.byteLength);
    const ct = req0.headers.get("content-type");
    if (ct && !headers.has("content-type")) outHeaders["content-type"] = ct;
  }
  const target = plaintext && url.protocol === "https:" ? withoutCredentials(url) : pathOf(url);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  // Else it comes from `Host`, which may name another server (`allowHost`). "" for an address: it is checked, not sent.
  const servername = secure && (require("node:net") as typeof import("node:net")).isIP(hostname) === 0 ? hostname : "";
  // Kept alive, or node:http would close it at the end of the response with the body half sent.
  const ownAgent = upload ? new http.Agent({ keepAlive: true }) : undefined;
  let uploaded: Promise<void> | undefined;
  // Resolved with the `IncomingMessage`: the connection keeps what it is resolved with, so a `Response` would never be collected.
  const send = (retry: boolean) => new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    // Set by whichever comes first: the connection can still fail while the response body is read.
    let settled = false;
    const req = http.request({
      ...(ownAgent ? { agent: ownAgent } : retry ? { agent: false as const } : undefined),
      // (With a socket the host is what the certificate must name.)
      host: address?.hostname ?? hostname,
      port: address?.port ?? (url.port || (secure ? 443 : 80)),
      ...(unix === undefined ? undefined : { socketPath: unix }),
      // (`serverName` is Bun's spelling, in the `tls` option of its `fetch`.)
      ...(secure ? { servername: tls?.serverName ?? servername, ...tls } : undefined),
      method,
      path: target,
      headers: outHeaders,
      maxHeaderSize: MAX_HEADER_SIZE,
      signal,
    });
    // node:http upper-cases it; the request line is written with the first of the body, or by `end()`.
    req.method = method;
    if (expect !== undefined) req.setHeader("expect", expect);
    // Else it sends `content-length: 0` for want of a body, which only these two methods have (some servers insist on it).
    if (body === null && method !== "POST" && method !== "PUT") req.useChunkedEncodingByDefault = false;
    req.on("response", (res) => {
      settled = true;
      resolve(res);
    });
    // Without a listener node:http only closes the connection, and `fetch` would never settle.
    req.on("upgrade", (_res, socket) => {
      settled = true;
      socket.destroy();
      const err = Object.assign(new Error("unexpected 101 response"), { code: "UnrequestedUpgrade" });
      reject(requestError(err, url, unix !== undefined));
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      // After the response the body reports it: sending the request again would do its work twice.
      if (settled) return;
      settled = true;
      // An abort rejects with the signal's reason, as `fetch` does.
      if (signal.aborted) reject(signal.reason);
      else if (!retry && req.reusedSocket && (err.code === "ECONNRESET" || err.code === "EPIPE")) resolve(send(true));
      else reject(requestError(err, url, unix !== undefined));
    });
    if (!upload) return void req.end(bytes ?? undefined);
    req.on("close", () => ownAgent!.destroy());
    uploaded = sendUpload(req, upload, signal).catch((err) => {
      if (!settled) {
        settled = true;
        reject(signal.aborted ? signal.reason : new TypeError("fetch failed", { cause: err }));
      }
      // After the response its body fails.
      req.destroy();
    });
  });
  const res = await send(false);
  const status = res.statusCode ?? 200;
  const responseHeaders = new Headers();
  const raw = res.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) responseHeaders.append(raw[i]!, raw[i + 1]!);
  const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
  if (noBody) res.resume();
  let source: import("node:stream").Readable = res;
  // Nothing to decode in an empty body: a decoder would fail on it (`unexpected end of file`).
  const empty = noBody || res.headers["content-length"] === "0";
  const decoder = empty || !decompress ? undefined : decoderFor(res.headers["content-encoding"]);
  if (decoder) {
    // A decoding error (or the connection failing) errors the body stream.
    pipeline(res, decoder, () => {});
    source = decoder;
  }
  const known = status <= 599;
  const response = new Response(noBody ? null : responseBody(res, source, signal, uploaded), {
    status: known ? status : 200,
    statusText: res.statusMessage,
    headers: responseHeaders,
  });
  return show(response, known ? {} : { status, ok: false });
}

/**
 * The proxy Bun's `fetch` would take from the environment for `url` (measured):
 * `ALL_PROXY` where the scheme's own variable is unset or empty, unless it
 * names a proxy that is not an HTTP one. `NO_PROXY` may list networks
 * (`10.0.0.0/8`), and an address there matches itself only.
 */
function environmentProxy(url: URL): string | undefined {
  const env = process.env;
  const all = env.all_proxy || env.ALL_PROXY;
  const proxy = (url.protocol === "https:" ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy || env.HTTP_PROXY) ||
    (all && /^(?!https?:)[a-z][a-z0-9+.-]*:\/\//i.test(all) ? undefined : all);
  if (!proxy) return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isAddress = host.includes(":") || /^\d+(\.\d+){3}$/.test(host);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const entry of (env.no_proxy || env.NO_PROXY || "").split(",")) {
    let name = entry.trim().toLowerCase();
    if (name === "*") return undefined;
    const slash = name.indexOf("/");
    if (slash !== -1) {
      if (inNetwork(host, name.slice(0, slash), name.slice(slash + 1))) return undefined;
      continue;
    }
    const withPort = /^(\[.*\]|[^:]*):(\d+)$/.exec(name);
    if (withPort) {
      if (withPort[2] !== port) continue;
      name = withPort[1]!;
    }
    name = name.replace(/^\[|\]$/g, "").replace(/^\*?\.|\.$/g, "");
    if (name === "") continue;
    if (host === name || (isAddress ? inNetwork(host, name, host.includes(":") ? "128" : "32") : host.endsWith(`.${name}`))) return undefined;
  }
  return proxy;
}

/**
 * `fetch(input, { client })` for a direct-TCP or Unix-socket client, and any
 * `fetch` with a `customMethod` (`init` then has `CARRIER_METHOD`) or a path
 * that starts with `//`. `init` may have its options as accessors, or inherit
 * them: a spread would drop them.
 */
export async function directFetch(
  nativeFetch: NativeFetch,
  input: string | URL | Request,
  init: RequestInit & Record<string, unknown>,
  settings: ClientSettings | undefined,
  customMethod?: string,
): Promise<Response> {
  const direct = settings?.direct;
  const plaintext = direct !== undefined || settings?.unix !== undefined;
  // Bun's own `fetch` options, which a client's settings replace.
  const unix = settings ? settings.unix : typeof init.unix === "string" ? init.unix : undefined;
  const tls = settings ? settings.tls : init.tls as Record<string, unknown> | undefined;
  const session = settings ? { session: settings.session } : undefined;
  const decompress = init.decompress !== false;
  const request = new Request(input as string, init);
  const mode = request.redirect;
  let url = new URL(request.url);
  // Only HTTP(S) goes to the endpoint; Deno fetches `data:`/`blob:` URLs as usual.
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return nativeFetch(request).catch((err) => {
      throw fetchError(err, request, undefined);
    });
  }
  let method = customMethod ?? request.method;
  const headers = new Headers(request.headers);
  const given = init.body;
  let body: Body | Upload | null;
  if (method === "GET" || method === "HEAD") body = null;
  // `request` serialized a FormData with a multipart boundary that its content-type (copied above) names;
  // serializing it again would pick a new boundary, so its bytes are sent (and resent) instead.
  else if (given instanceof FormData) body = new Uint8Array(await request.arrayBuffer());
  // The caller's own body keeps its framing (a fixed `content-length`).
  else if (reusableBody(given)) body = given as Body;
  else if (request.body === null) body = null;
  // A `Request`'s body is a stream here, whatever it was made with.
  else if (init instanceof Request || (input instanceof Request && given === input.body)) body = await readAhead(request.body);
  else body = { reader: request.body.getReader(), chunks: [] };
  let redirected = false;
  const ownHost = settings?.allowHost ? headers.get("host") : null;

  for (let hop = 0;; hop++) {
    headers.set("host", ownHost ?? url.host);
    const auth = urlBasicAuth(url);
    if (auth !== undefined && !headers.has("authorization")) headers.set("authorization", auth);
    let res: Response;
    let custom = isCustomMethod(method);
    // `proxy: false` is Bun's way to ignore the environment.
    const proxied = !direct && unix === undefined &&
      (settings?.proxy || (init.proxy !== false && (init.proxy || environmentProxy(url))));
    if (custom && proxied) {
      const upper = method.toUpperCase();
      if (isCustomMethod(upper)) {
        throw new NotSupported(`fetch with the method '${method}' through an HTTP proxy is not supported by buno`);
      }
      method = upper;
      custom = false;
    }
    const secure = url.protocol === "https:";
    if (custom || (plaintext && secure) || (!proxied && url.pathname.startsWith("//"))) {
      const port = direct?.port ?? Number(url.port || (secure ? 443 : 80));
      // A server of this process, which takes the method from a header.
      const local = custom && unix === undefined
        ? localServerAddress(direct?.hostname ?? url.hostname, port, secure && !plaintext)
        : undefined;
      const sent = new Headers(headers);
      if (local !== undefined) sent.set(METHOD_HEADER, methodHeader(method));
      const to = { address: local === undefined ? direct : { hostname: local, port }, unix, plaintext, tls };
      res = await nodeRequest(url, to, local === undefined ? method : CARRIER_METHOD, sent, body, request.signal, decompress);
    } else {
      const fetchInit: RequestInit & Record<string, unknown> = {
        method,
        headers,
        body: isUpload(body) ? uploadStream(body) : body,
        redirect: "manual",
        signal: request.signal,
        decompress,
        ...session,
      };
      if (!settings) {
        // After a redirect to `GET`: what the caller gave Bun's `fetch`.
        for (const key of ["tls", "unix", "proxy"]) if (init[key] !== undefined) fetchInit[key] = init[key];
      }
      if (isUpload(body)) fetchInit.duplex = "half";
      const requested = url;
      // The error names the requested URL, not the endpoint.
      res = await nativeFetch(direct ? endpointUrl(url, direct) : withoutCredentials(url), fetchInit).catch((err) => {
        throw fetchError(err, requested, { signal: request.signal, unix } as RequestInit);
      });
    }
    const location = res.headers.get("location");
    if (mode === "manual" || !REDIRECT_STATUSES.has(res.status) || location === null) {
      return show(res, { url: withoutFragment(url), redirected });
    }
    await res.body?.cancel();
    if (mode === "error") throw new TypeError(REDIRECT_ERRORS.UnexpectedRedirect);
    if (hop >= MAX_REDIRECTS) throw new TypeError(REDIRECT_ERRORS.TooManyRedirects);
    const next = new URL(location, url);
    // Only HTTP(S) hops go to the endpoint (fetch refuses other schemes on a redirect).
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new TypeError(REDIRECT_ERRORS.UnsupportedRedirectProtocol);
    }
    if (res.status !== 303 && isUpload(body)) throw new TypeError(REDIRECT_ERRORS.RequestBodyNotReusable);
    if (res.status === 303 && method !== "GET" && method !== "HEAD" || (res.status === 301 || res.status === 302) && method === "POST") {
      method = "GET";
      body = null;
      for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) {
        headers.delete(h);
      }
    }
    if (next.origin !== url.origin) for (const h of ORIGIN_SCOPED_HEADERS) headers.delete(h);
    url = next;
    redirected = true;
  }
}
