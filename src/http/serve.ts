/**
 * `Deno.serve` and `Deno.HttpServer` over `Bun.serve` (item 46 §3.6, B4).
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
 *   `completed`, which resolves when the response has been sent and rejects
 *   when the client goes away first. `remoteAddr` after the response throws
 *   `TypeError("Request closed")`.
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
 * `idleTimeout`. Known difference: Deno compresses response bodies
 * automatically; Bun does not.
 */

import type { Server, ServerWebSocket } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { mapError, NotSupported } from "../errors.ts";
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

const kContext = Symbol("context");

export class ServeHandlerInfo {
  [kContext]: ServeContext;

  constructor(ctx: ServeContext) {
    this[kContext] = ctx;
  }

  get remoteAddr(): Addr {
    const ctx = this[kContext];
    if (ctx.remoteAddr) return ctx.remoteAddr;
    if (ctx.unix !== undefined) return (ctx.remoteAddr = { transport: "unix", path: ctx.unix });
    const ip = ctx.done ? null : ctx.server.requestIP(ctx.request);
    if (!ip) throw new TypeError("Request closed");
    return (ctx.remoteAddr = { transport: "tcp", hostname: ip.address, port: ip.port });
  }

  get completed(): Promise<void> {
    const ctx = this[kContext];
    if (!ctx.completed) {
      ctx.completed = Promise.withResolvers<void>();
      // Deno never settles a `completed` first read after the response; an
      // already-finished request resolves instead of hanging.
      if (ctx.done) ctx.completed.resolve();
    }
    return ctx.completed.promise;
  }
}
Object.defineProperty(ServeHandlerInfo.prototype, kContext, { enumerable: false });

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

/** Deno's port validation (shared with `Deno.listen`). */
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

  const unixPath = wantsUnix ? String(opts.path) : undefined;
  const dispatch = makeDispatcher(handler as ServeHandler, onError, unixPath);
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
      open: (ws: ServerWebSocket<BunSocketData>) => openAdapter(ws),
      message: (ws: ServerWebSocket<BunSocketData>, data: string | Buffer) => socketMessage(ws, data),
      close: (ws: ServerWebSocket<BunSocketData>, code: number, reason: string) => socketClosed(ws, code, reason),
      drain: (ws: ServerWebSocket<BunSocketData>) => socketDrain(ws),
      pong: (ws: ServerWebSocket<BunSocketData>) => socketPong(ws),
    },
  };

  let server: Server<BunSocketData>;
  try {
    server = wantsUnix
      ? Bun.serve<BunSocketData>({ ...common, unix: unixPath! } as never)
      : Bun.serve<BunSocketData>({
        ...common,
        hostname: opts.hostname ?? "0.0.0.0",
        port: validatePort(opts.port ?? 8000),
        reusePort: opts.reusePort ?? false,
        http2: true,
        ...(wantsHttps ? { tls: { cert: opts.cert, key: opts.key } } : {}),
      } as never);
  } catch (err) {
    throw mapError(err);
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

  const { promise: finished, resolve: resolveFinished } = Promise.withResolvers<void>();
  let stopping: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    stopping ??= (async () => {
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        // Bun's graceful stop() also waits for upgraded WebSockets; Deno's
        // shutdown finishes once HTTP requests have drained and leaves
        // upgraded sockets open. So stop listening and wait for the requests.
        const stopped = server.stop();
        stopped.catch(() => {});
        while (server.pendingRequests > 0) await new Promise((r) => setTimeout(r, 5));
      } finally {
        resolveFinished();
      }
    })();
    return stopping.then(() => undefined);
  };
  const onAbort = () => void shutdown();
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
    const local = net.hostname === "0.0.0.0" || net.hostname === "::"
      ? ` (${scheme}localhost:${net.port}/)`
      : "";
    console.error(`Listening on ${scheme}${host}:${net.port}/${local}`);
  }
  return httpServer;
}

const RETURN_TYPE_ERROR = "Return value from serve handler must be a response or a promise resolving to a response";

function makeDispatcher(
  handler: ServeHandler,
  onError: (error: unknown) => Response | Promise<Response>,
  unix: string | undefined,
) {
  const runOnError = async (error: unknown): Promise<Response> => {
    try {
      const r = await onError(error);
      if (r instanceof Response) return r;
      throw new TypeError(RETURN_TYPE_ERROR);
    } catch (e) {
      console.error("Exception in onError while handling exception", e);
      return internalServerError();
    }
  };

  return function dispatch(request: Request, server: Server<BunSocketData>): Response | Promise<Response | undefined> | undefined {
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
        (r) => (r instanceof Response ? r : runOnError(new TypeError(RETURN_TYPE_ERROR))),
        (error) => runOnError(error),
      ).then((r) => finishSync(ctx, r));
    }
    if (!(result instanceof Response)) {
      return runOnError(new TypeError(RETURN_TYPE_ERROR)).then((r) => finishSync(ctx, r));
    }
    return finishSync(ctx, result);
  };

  function finishSync(ctx: ServeContext, response: Response): Response | undefined {
    // After an upgrade Bun ignores the response. The socket opens only when
    // the handler returned upgradeWebSocket's response; after a throw (the
    // onError response) or another response it is disposed ("never
    // attached"), since Bun has already completed the handshake (B4).
    if (ctx.upgrade) {
      ctx.done = true;
      if (ctx.upgrade.isSentinel(response)) ctx.upgrade.attach();
      else disposeUnattached(ctx.upgrade);
      return undefined;
    }
    const out = ctx.completed ? trackCompletion(ctx, response) : response;
    ctx.done = true;
    return out;
  }
}

/** Wraps the body so `info.completed` settles when it has been sent (or the client left). */
function trackCompletion(ctx: ServeContext, response: Response): Response {
  const completed = ctx.completed!;
  const body = response.body;
  const onAbort = () => completed.reject(new TypeError("Request closed"));
  ctx.request.signal?.addEventListener("abort", onAbort, { once: true });
  const done = () => {
    ctx.request.signal?.removeEventListener("abort", onAbort);
    completed.resolve();
  };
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
        completed.reject(err);
      }
    },
    cancel(reason) {
      ctx.request.signal?.removeEventListener("abort", onAbort);
      completed.reject(reason ?? new TypeError("Request closed"));
      // Deno cancels a response body the client abandoned with "resource closed".
      return reader.cancel("resource closed");
    },
  });
  completed.promise.catch(() => {});
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}
