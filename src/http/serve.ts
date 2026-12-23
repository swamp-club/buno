/**
 * `Deno.serve` and `Deno.HttpServer` over `Bun.serve` (B4).
 *
 * Measured on Deno 2.9.8:
 * - Overloads `(handler)`, `(options, handler)`, `({ handler, ...options })`;
 *   with neither a handler nor options, `TypeError("Cannot serve HTTP
 *   requests: either a `handler` or `options` must be specified")`, and a
 *   non-function handler `TypeError("Cannot serve HTTP requests: handler must
 *   be a function, received <typeof>")`.
 * - `onListen` runs synchronously inside `serve()`, before it returns, with a
 *   fresh `{ hostname, port, transport: "tcp" }` (or `{ transport: "unix",
 *   path }`). Without it Deno prints to stderr `Listening on
 *   http://<host>:<port>/`, adding ` (http://localhost:<port>/)` when bound to
 *   `0.0.0.0` or `::`; IPv6 hosts are bracketed; Unix sockets print `Listening
 *   on <path>`. `hostname` defaults to `0.0.0.0`, `port` to 8000, and
 *   `localhost` resolves (to `::1` on Linux), as `Bun.serve` does.
 * - The server is a plain object with own `addr`, `finished`, `shutdown`,
 *   `ref`, `unref` and `[Symbol.asyncDispose]`; `shutdown()` and `finished`
 *   resolve to `undefined`, and a second `shutdown()` resolves too.
 * - The handler's `info` is a `ServeHandlerInfo` with prototype getters
 *   `remoteAddr` (`{ transport: "tcp", hostname, port }`; for a Unix socket
 *   `{ transport: "unix", path }` naming the listening socket) and
 *   `completed`, which resolves when the response has been sent. It also
 *   resolves (never rejects) when the client goes away mid-body or before
 *   the response, for a HEAD request, and at once for a WebSocket upgrade.
 *   `remoteAddr` after the response throws `TypeError("Request closed")`.
 * - A throwing handler, or one returning something other than a `Response`
 *   (`TypeError("Return value from serve handler must be a response or a
 *   promise resolving to a response")`), goes to `onError`; the default logs
 *   the error with `console.error` and answers a bare 500 `Internal Server
 *   Error` with only `content-length` (buno: Bun adds `content-type: text/plain`
 *   to any body it sends). A throwing `onError` logs `Exception in
 *   onError while handling exception <error>` and answers the same 500.
 * - TLS option errors: cert or key alone → `TypeError("Both 'cert' and 'key'
 *   must be provided to enable HTTPS")`; `certFile`/`keyFile` and
 *   `alpnProtocols` are rejected with Deno's messages.
 *
 * Bun defaults overridden to match Deno (B4): `idleTimeout: 0` (Bun cuts
 * idle connections at 10 s), an unlimited `maxRequestBodySize` (Bun answers
 * 413 past 128 MB), `development: false` (no error pages), and `http2: true`
 * (Deno negotiates HTTP/2 itself). WebSocket limits are per server in Bun, so
 * the server raises `maxPayloadLength` to Deno's 64 MiB and disables Bun's
 * idle timeout; the adapter in `websocket.ts` implements Deno's per-upgrade
 * `idleTimeout`. `automaticCompression` is in `compression.ts`.
 *
 * Known difference: Bun closes a connection whose request has a method it does
 * not know (`LIST`) before any JavaScript runs. Only this process's own `fetch`
 * can send one to the handler (methods.ts).
 *
 * Known difference: for an absolute-form request target (`GET
 * https://host/path`, as a direct-TCP client sends for `https:` URLs) Deno's
 * `req.url` is that target; `Bun.serve` rebuilds it from `Host` and the path
 * (`http://host/path`), and does not expose the original target.
 */

import type { Server, ServerWebSocket } from "bun";
import { NotSupported } from "../errors.ts";
// conn.ts imports node:net only as types, so this does not load it.
import { mapSocketError } from "../net/conn.ts";
import { automaticCompression, maybeCompress } from "./compression.ts";
import { addLocalServer, CARRIER_METHOD, restoreMethod } from "./methods.ts";
import {
  type BunSocketData,
  disposeUnattached,
  openAdapter,
  type ServerWebSocketAdapter,
  socketClosed,
  socketDrain,
  socketMessage,
  socketPong,
} from "./websocket.ts";

// Required, not imported: `bun build` (and `--compile`) hoists the static
// builtin imports of a lazily required module to the top of the bundle, so
// node:async_hooks would load at startup; a require() stays inside the
// module's lazy initializer (scripts/bench-startup.ts checks the bundle).
const { AsyncLocalStorage } = require("node:async_hooks") as typeof import("node:async_hooks");

export interface NetAddr {
  transport: "tcp" | "udp";
  hostname: string;
  port: number;
}
export interface UnixAddr {
  transport: "unix" | "unixpacket";
  path: string;
}
export type Addr = NetAddr | UnixAddr;

export type ServeHandler = (request: Request, info: ServeHandlerInfo) => Response | Promise<Response>;

export interface ServeOptions {
  port?: number;
  hostname?: string;
  path?: string;
  cert?: string;
  key?: string;
  reusePort?: boolean;
  automaticCompression?: boolean;
  signal?: AbortSignal;
  onListen?: (localAddr: Addr) => void;
  onError?: (error: unknown) => Response | Promise<Response>;
  handler?: ServeHandler;
  [key: string]: unknown;
}

/** Per-request state, found from the `Request` by `upgradeWebSocket`. */
export interface ServeContext {
  server: Server<BunSocketData>;
  request: Request;
  unix: string | undefined;
  remoteAddr: Addr | undefined;
  /** Set once the response has been handed to Bun. */
  done: boolean;
  /** Set when `info.completed` was read during the handler. */
  completed: PromiseWithResolvers<void> | undefined;
  /** The adapter of a WebSocket upgrade started for this request. */
  upgrade: ServerWebSocketAdapter | undefined;
}

const contexts = new WeakMap<Request, ServeContext>();
const currentContext = new AsyncLocalStorage<ServeContext>();

/** The serve context of a request (also through a re-wrapped `Request`). */
export function contextFor(request: Request): ServeContext | undefined {
  return contexts.get(request) ?? currentContext.getStore();
}

export class ServeHandlerInfo {
  // A private field: Deno inspects the info as `ServeHandlerInfo {}`.
  #ctx: ServeContext;

  constructor(ctx: ServeContext) {
    this.#ctx = ctx;
  }

  get remoteAddr(): Addr {
    const ctx = this.#ctx;
    if (ctx.remoteAddr) return ctx.remoteAddr;
    if (ctx.unix !== undefined) return (ctx.remoteAddr = { transport: "unix", path: ctx.unix });
    const ip = ctx.done ? null : ctx.server.requestIP(ctx.request);
    if (!ip) throw new TypeError("Request closed");
    return (ctx.remoteAddr = { transport: "tcp", hostname: ip.address, port: ip.port });
  }

  get completed(): Promise<void> {
    const ctx = this.#ctx;
    if (!ctx.completed) {
      ctx.completed = Promise.withResolvers<void>();
      // Deno never settles a `completed` first read after the response; an
      // already-finished request resolves instead of hanging.
      if (ctx.done) ctx.completed.resolve();
    }
    return ctx.completed.promise;
  }
}

export interface HttpServer<A extends Addr = Addr> {
  readonly addr: A;
  readonly finished: Promise<void>;
  shutdown(): Promise<void>;
  ref(): void;
  unref(): void;
  [Symbol.asyncDispose](): Promise<void>;
}


function internalServerError(): Response {
  // Deno sends only `content-length`; Bun adds a `content-type` to every body
  // it sends (`application/octet-stream` for bytes), so plain text it is.
  return new Response("Internal Server Error", { status: 500 });
}

/** TCP addresses are null-prototype objects in Deno (Unix ones are not); `onListen` receives `server.addr` itself. */
function nullProto<T extends object>(fields: T): T {
  return Object.assign(Object.create(null), fields);
}

function defaultOnError(error: unknown): Response {
  console.error(error);
  return internalServerError();
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return v !== null && (typeof v === "object" || typeof v === "function") &&
    typeof (v as { then?: unknown }).then === "function";
}

/**
 * Deno's port validation. A copy of `validatePort` in src/net/tcp.ts (keep
 * them in step): importing that module would load `node:net` with `Deno.serve`.
 */
export function validatePort(port: unknown): number {
  if (typeof port !== "number" && typeof port !== "string") {
    throw new TypeError(`Invalid port (expected number): ${String(port)}`);
  }
  if (typeof port === "string") {
    if (!/^\d+$/.test(port)) throw new TypeError(`Invalid port: '${port}'`);
    port = Number(port);
  }
  const n = port as number;
  if (!Number.isInteger(n)) throw new TypeError(`Invalid port: ${n}`);
  if (n < 0 || n > 65535) throw new RangeError(`Invalid port (out of range): ${n}`);
  return n;
}

function formatHost(hostname: string): string {
  return hostname.includes(":") ? `[${hostname}]` : hostname;
}

/** `Deno.serve()`. */
export function serve(arg1?: unknown, arg2?: unknown): HttpServer {
  let options: ServeOptions | undefined;
  let handler: unknown;
  if (typeof arg1 === "function") {
    handler = arg1;
  } else if (typeof arg2 === "function") {
    handler = arg2;
    options = arg1 as ServeOptions;
  } else {
    options = arg1 as ServeOptions | undefined;
  }
  if (handler === undefined) {
    if (options === undefined) {
      throw new TypeError("Cannot serve HTTP requests: either a `handler` or `options` must be specified");
    }
    handler = options.handler;
  }
  if (typeof handler !== "function") {
    throw new TypeError(`Cannot serve HTTP requests: handler must be a function, received ${typeof handler}`);
  }
  const opts: ServeOptions = options ?? {};
  const onError = (opts.onError ?? defaultOnError) as (error: unknown) => Response | Promise<Response>;
  if (opts.transport === "vsock" || opts.transport === "tunnel") {
    throw new NotSupported(`Deno.serve over the ${opts.transport} transport is not supported by buno`);
  }
  const wantsUnix = Object.hasOwn(opts, "path");
  const wantsHttps = !wantsUnix && (opts.cert !== undefined || opts.key !== undefined);

  if (!wantsUnix) {
    if (opts.certFile !== undefined || opts.keyFile !== undefined) {
      throw new TypeError("Unsupported 'certFile' / 'keyFile' options provided: use 'cert' / 'key' instead.");
    }
    if (opts.alpnProtocols) {
      throw new TypeError(
        "Unsupported 'alpnProtocols' option provided. 'h2' and 'http/1.1' are automatically supported.",
      );
    }
    if (wantsHttps && (!opts.cert || !opts.key)) {
      throw new TypeError("Both 'cert' and 'key' must be provided to enable HTTPS");
    }
  }
  // Checked as `Deno.listenTls` does: Bun has BoringSSL's rules and messages.
  let tls: { cert: string; key: string } | undefined;
  if (wantsHttps) {
    const { loadKeyPair, verifyKeyPair } = require("../net/tls.ts") as typeof import("../net/tls.ts");
    tls = verifyKeyPair(loadKeyPair(opts.cert!, opts.key!));
  }

  // Deno has no Unix-socket listener on Windows.
  if (wantsUnix && process.platform === "win32") {
    throw new Error('Operation `"op_net_listen_unix"` not supported on non-unix platforms.');
  }
  const unixPath = wantsUnix ? String(opts.path) : undefined;
  // Open upgraded sockets, closed with 1001 by a graceful shutdown.
  const sockets = new Set<ServerWebSocket<BunSocketData>>();
  let draining = false;
  const dispatch = makeDispatcher(handler as ServeHandler, onError, unixPath, automaticCompression(opts.automaticCompression));
  const common = {
    idleTimeout: 0,
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    development: false,
    fetch: dispatch,
    error: defaultOnError,
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
      idleTimeout: 0,
      sendPings: false,
      backpressureLimit: 0,
      perMessageDeflate: false,
      open: (ws: ServerWebSocket<BunSocketData>) => {
        sockets.add(ws);
        openAdapter(ws);
        // An upgrade answered after shutdown() began closes at once, as in Deno.
        if (draining) ws.close(1001);
      },
      message: (ws: ServerWebSocket<BunSocketData>, data: string | Buffer) => socketMessage(ws, data),
      close: (ws: ServerWebSocket<BunSocketData>, code: number, reason: string) => {
        sockets.delete(ws);
        socketClosed(ws, code, reason);
      },
      drain: (ws: ServerWebSocket<BunSocketData>) => socketDrain(ws),
      pong: (ws: ServerWebSocket<BunSocketData>) => socketPong(ws),
    },
  };

  let server: Server<BunSocketData>;
  try {
    if (wantsUnix) {
      server = Bun.serve<BunSocketData>({ ...common, unix: unixPath! } as never);
    } else {
      const tcp = (hostname: string) =>
        Bun.serve<BunSocketData>({
          ...common,
          hostname,
          port: validatePort(opts.port ?? 8000),
          // Deno sets SO_REUSEPORT only on Linux (as Deno.listen does, src/net/tcp.ts);
          // elsewhere a second server on the port gets AddrInUse.
          reusePort: !!opts.reusePort && process.platform === "linux",
          http2: true,
          ...(tls ? { tls } : {}),
        } as never);
      let hostname = opts.hostname ?? "0.0.0.0";
      // Bun would bind every interface for an empty host; Deno refuses it.
      if (hostname === "") throw new URIError("invalid empty host: ''");
      // Deno.serve binds through Deno.listen, which takes `[addr]` (src/net/tcp.ts).
      if (hostname.length > 2 && hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
      if (hostname === "localhost") {
        // Deno binds the first address `localhost` resolves to (::1 where
        // IPv6 is up). Bun tries ::1 then 127.0.0.1 even when ::1's port is
        // taken, which would hide AddrInUse; fall back only without IPv6.
        try {
          server = tcp("::1");
        } catch (err) {
          if ((err as { code?: string }).code === "EADDRINUSE") throw err;
          server = tcp("127.0.0.1");
        }
      } else {
        server = tcp(hostname);
      }
    }
  } catch (err) {
    // A hostname that does not resolve: Bun.serve reports ENXIO from `listen`
    // (or ENOTFOUND), and EAGAIN when no DNS server answered.
    const { code, syscall } = (err ?? {}) as { code?: string; syscall?: unknown };
    const lookup = !wantsUnix && syscall === "listen" ? { ENXIO: "ENOTFOUND", EAGAIN: "EAI_AGAIN" }[code!] : undefined;
    throw mapSocketError(lookup === undefined ? err : { code: lookup });
  }

  let addr: Addr;
  if (wantsUnix) {
    addr = { transport: "unix", path: unixPath! };
  } else {
    const a = (server as unknown as { address?: { address: string; port: number } }).address;
    addr = nullProto({
      hostname: a?.address ?? server.hostname ?? "0.0.0.0",
      port: a?.port ?? server.port!,
      transport: "tcp",
    });
  }

  // Not a port other processes may listen on too.
  const forget = addr.transport !== "tcp" || opts.reusePort
    ? undefined
    : addLocalServer({ hostname: (addr as NetAddr).hostname, port: (addr as NetAddr).port, tls: wantsHttps });

  const { promise: finished, resolve: resolveFinished } = Promise.withResolvers<void>();
  let stopping: Promise<void> | undefined;
  let aborted = false;
  const shutdown = (): Promise<void> => {
    stopping ??= (async () => {
      try {
        // Measured on Deno 2.9.8 (serve_test.ts): a graceful shutdown stops
        // listening, lets in-flight requests finish, sends Close(1001) to
        // upgraded WebSockets (also to ones upgraded after it began), waits
        // for them to close, then closes idle keep-alive connections. Bun's
        // stop() neither closes WebSockets nor idle connections itself.
        draining = true;
        forget?.();
        ignoreRejection(server.stop());
        const tick = () => new Promise((r) => setTimeout(r, 5));
        while (!aborted && server.pendingRequests > 0) await tick();
        for (const ws of sockets) ws.close(1001);
        while (!aborted && (sockets.size > 0 || server.pendingWebSockets > 0)) await tick();
        ignoreRejection(server.stop(true));
      } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        resolveFinished();
      }
    })();
    return stopping;
  };
  // Measured on Deno 2.9.8: aborting the signal is an abrupt stop (also
  // during a graceful shutdown): in-flight responses are cut, upgraded
  // WebSockets close, and `finished` resolves.
  const onAbort = () => {
    aborted = true;
    forget?.();
    ignoreRejection(server.stop(true));
    void shutdown();
  };
  if (opts.signal) {
    if (opts.signal.aborted) queueMicrotask(onAbort);
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  const httpServer = {
    addr,
    finished,
    shutdown,
    ref() {
      server.ref();
    },
    unref() {
      server.unref();
    },
    [Symbol.asyncDispose]() {
      return shutdown();
    },
  } as HttpServer;

  if (opts.onListen) {
    opts.onListen(addr);
  } else if (addr.transport === "unix") {
    console.error(`Listening on ${addr.path}`);
  } else {
    const scheme = wantsHttps ? "https://" : "http://";
    const net = addr as NetAddr;
    const host = formatHost(net.hostname);
    const wildcard = net.hostname === "0.0.0.0" || net.hostname === "::";
    if (wildcard && process.platform === "win32") {
      // Deno on Windows names a wildcard listener by localhost alone.
      console.error(`Listening on ${scheme}localhost:${net.port}/`);
    } else {
      const local = wildcard ? ` (${scheme}localhost:${net.port}/)` : "";
      console.error(`Listening on ${scheme}${host}:${net.port}/${local}`);
    }
  }
  return httpServer;
}

/**
 * A 204 or 304 has no body, and Deno (hyper) drops a caller's
 * `content-length`/`transfer-encoding` on it; Bun would send them.
 */
function stripBodyHeaders(response: Response): Response {
  if (response.status !== 204 && response.status !== 304) return response;
  const h = response.headers;
  if (!h.has("content-length") && !h.has("transfer-encoding")) return response;
  const headers = new Headers(h);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Response(null, { status: response.status, statusText: response.statusText, headers });
}

const responseStatus = Object.getOwnPropertyDescriptor(Response.prototype, "status")!.get!;
/** A real `Response`, not an object made from its prototype (brand check). */
function isResponse(r: unknown): r is Response {
  if (!(r instanceof Response)) return false;
  try {
    responseStatus.call(r);
    return true;
  } catch {
    return false;
  }
}

// Captured at load: shutdown and abort must work while user code has
// replaced Promise.prototype.then (serve_test.ts serveWithPrototypePollution).
const promiseThen = Promise.prototype.then;
function ignoreRejection(p: Promise<unknown>): void {
  promiseThen.call(p, undefined, () => {});
}

const RETURN_TYPE_ERROR = "Return value from serve handler must be a response or a promise resolving to a response";
const NOT_A_RESPONSE = "Return value from serve handler must be a Response constructed via the Response constructor in this realm";
const ERROR_RESPONSE = "Return value from serve handler must not be an error response (like Response.error())";
const BODY_USED = "The body of the Response returned from the serve handler has already been consumed";

function makeDispatcher(
  handler: ServeHandler,
  onError: (error: unknown) => Response | Promise<Response>,
  unix: string | undefined,
  compress: boolean,
) {
  const runOnError = async (error: unknown): Promise<Response> => {
    try {
      const r = await onError(error);
      if (isResponse(r)) return r;
      throw new TypeError((r as unknown) instanceof Response ? NOT_A_RESPONSE : RETURN_TYPE_ERROR);
    } catch (e) {
      console.error("Exception in onError while handling exception", e);
      return internalServerError();
    }
  };

  return function dispatch(request: Request, server: Server<BunSocketData>): Response | Promise<Response | undefined> | undefined {
    if (request.method === CARRIER_METHOD) restoreMethod(request);
    const ctx: ServeContext = {
      server,
      request,
      unix,
      remoteAddr: undefined,
      done: false,
      completed: undefined,
      upgrade: undefined,
    };
    contexts.set(request, ctx);
    const info = new ServeHandlerInfo(ctx);
    let result: unknown;
    try {
      result = currentContext.run(ctx, () => handler(request, info));
    } catch (error) {
      return runOnError(error).then((r) => finishSync(ctx, r));
    }
    if (isThenable(result)) {
      return Promise.resolve(result).then(
        (r) => {
          const invalid = invalidResponse(ctx, r);
          return invalid ? runOnError(invalid) : r as Response;
        },
        (error) => runOnError(error),
      ).then((r) => finishSync(ctx, r));
    }
    const invalid = invalidResponse(ctx, result);
    if (invalid) return runOnError(invalid).then((r) => finishSync(ctx, r));
    return finishSync(ctx, result as Response);
  };

  /** Deno's checks on a handler's return value (messages measured on 2.9.8). */
  function invalidResponse(ctx: ServeContext, r: unknown): TypeError | undefined {
    if (!(r instanceof Response)) return new TypeError(RETURN_TYPE_ERROR);
    if (!isResponse(r)) return new TypeError(NOT_A_RESPONSE);
    // After an upgrade, the response is checked against the sentinel instead.
    if (ctx.upgrade) return undefined;
    if (r.type === "error") return new TypeError(ERROR_RESPONSE);
    if (r.bodyUsed) return new TypeError(BODY_USED);
    return undefined;
  }

  function finishSync(ctx: ServeContext, response: Response): Response | undefined {
    // After an upgrade Bun ignores the response. The socket opens only when
    // the handler returned upgradeWebSocket's response; after a throw (the
    // onError response) or another response it is disposed ("never
    // attached"), since Bun has already completed the handshake (B4).
    if (ctx.upgrade) {
      ctx.done = true;
      // Deno resolves `completed` as soon as the upgrade has been answered.
      ctx.completed?.resolve();
      if (ctx.upgrade.isSentinel(response)) ctx.upgrade.attach();
      else disposeUnattached(ctx.upgrade);
      return undefined;
    }
    response = stripBodyHeaders(response);
    if (compress) response = maybeCompress(ctx.request, response);
    const out = ctx.completed ? trackCompletion(ctx, response) : response;
    ctx.done = true;
    return out;
  }
}

/**
 * Wraps the body so `info.completed` settles when it has been sent. Measured
 * on Deno 2.9.8: it resolves, never rejects, also when the client goes away
 * first (mid-body, or before a late response) and for a HEAD request (whose
 * body Bun never reads, ending with the request's abort signal).
 */
function trackCompletion(ctx: ServeContext, response: Response): Response {
  const completed = ctx.completed!;
  // Copied before `body` is read: Bun puts the content-type a Blob, FormData
  // or URLSearchParams body implies on `headers` only when they are read
  // first, and the stream that replaces the body below implies none. (Known
  // difference: a string body's `text/plain;charset=utf-8` is never on
  // `headers`, so a handler that reads `info.completed` sends it untyped.)
  const headers = new Headers(response.headers);
  const body = response.body;
  const done = () => {
    ctx.request.signal?.removeEventListener("abort", done);
    completed.resolve();
  };
  ctx.request.signal?.addEventListener("abort", done, { once: true });
  if (body === null) {
    setTimeout(done, 0);
    return response;
  }
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (end) {
          controller.close();
          done();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
        done();
      }
    },
    cancel() {
      done();
      // Deno cancels a response body the client abandoned with "resource closed".
      return reader.cancel("resource closed");
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers });
}
