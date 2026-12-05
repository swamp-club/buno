/**
 * `Deno.upgradeWebSocket` bridged onto `Bun.serve` (B4, B14).
 *
 * `serve.ts` records each request's context in a `WeakMap` and in
 * `AsyncLocalStorage`, so a re-wrapped `Request` (or a call after `await`)
 * still finds it. `upgradeWebSocket()` validates the headers synchronously,
 * starts Bun's upgrade at once with an explicit `Sec-WebSocket-Protocol`
 * (`opts.protocol`, or empty to decline: Bun otherwise echoes the client's
 * first offer), and returns `{ socket, response }`: a `WebSocket`-shaped
 * adapter and a 101 `Response` with Deno's headers. The adapter opens only
 * once Bun has opened the socket *and* the handler has returned that
 * response, as Deno opens after the handler returns; messages that arrive in
 * between are queued. A handler that throws after upgrading, or returns
 * another response, gets its socket disposed ("never attached"): Bun has
 * already completed the handshake (B4), so the connection is closed with 1011
 * and the adapter dispatches `error` then `close`. (Deno 2.9.8 hangs the
 * client in the first case and stops serving in the second.)
 *
 * Measured on Deno 2.9.8:
 * - Header errors are `TypeError`s: `Invalid Header: 'upgrade' header must
 *   contain 'websocket'`, `... 'connection' header must contain 'Upgrade'`,
 *   `... 'sec-websocket-key' header must be set`; a protocol the client did
 *   not offer, `Protocol '<p>' not in the request's protocol list (non
 *   negotiable)`.
 * - The response is a `Response` with status 101, a null body and headers
 *   `connection: Upgrade`, `sec-websocket-accept`, optional
 *   `sec-websocket-protocol`, `upgrade: websocket`.
 * - The socket is an instance of `WebSocket` (its prototype is
 *   `WebSocket.prototype`), with `readyState` 0 until open, `protocol`, `url`
 *   and `extensions` all `""` (also after open), `binaryType`
 *   `"arraybuffer"`, `bufferedAmount` 0.
 * - `send()` before open throws `DOMException("'readyState' not OPEN",
 *   "InvalidStateError")`; on a closing or closed socket it does nothing.
 *   `close()` does not validate the code on the server side, a reason over
 *   123 bytes throws `DOMException("The close reason may not be longer than
 *   123 bytes", "SyntaxError")`, and `close()` before open moves to CLOSING.
 * - `close()` returns with `readyState` CLOSING; the `close` event follows
 *   later, never from inside the call. What was sent before it (a `Blob`
 *   still being read included) is delivered ahead of the Close frame.
 * - Messages are `MessageEvent`s with `origin` `""`; closes are `CloseEvent`s.
 * - `idleTimeout` (seconds, default 30, `0` disables): after half of it
 *   without traffic the server pings; without an answer within the other
 *   half it closes with 1001 `No response from ping frame.`, dispatching
 *   `error` then `close` (`wasClean: false`).
 * `opts.socket` / `opts.head` (Node interop) are not supported.
 */

import type { ServerWebSocket } from "bun";
import { Http } from "../errors.ts";
import { contextFor } from "./serve.ts";

export interface BunSocketData {
  adapter: ServerWebSocketAdapter;
}

export interface UpgradeWebSocketOptions {
  protocol?: string;
  idleTimeout?: number;
}

export interface WebSocketUpgrade {
  response: Response;
  socket: WebSocket;
}

/**
 * The global constructor when this module loads (on first use of
 * `Deno.serve`/`upgradeWebSocket`, so usually after `patchWebSocket` wrapped
 * it). Only its `prototype` is used, which the wrapping `Proxy` forwards to
 * the native one.
 */
const NativeWebSocket: typeof WebSocket = globalThis.WebSocket;

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const encoder = new TextEncoder();

function acceptKey(key: string): string {
  const h = new Bun.CryptoHasher("sha1");
  h.update(key + GUID);
  return h.digest("base64");
}

function hasToken(value: string | null, token: string): boolean {
  return value !== null && value.split(",").some((o) => o.trim().toLowerCase() === token);
}

type Handler = ((this: WebSocket, ev: Event) => unknown) | null;

const kInternal = Symbol("adapter");

/**
 * The server-side socket. It is a real `EventTarget` whose prototype chain
 * runs through `WebSocket.prototype`, so `socket instanceof WebSocket` holds;
 * every `WebSocket` accessor is shadowed here.
 */
export class ServerWebSocketAdapter extends EventTarget {
  // Non-enumerable (set in the constructor), so `Deno.inspect(socket)` does
  // not list the adapter's internals.
  declare [kInternal]: {
    ws: ServerWebSocket<BunSocketData> | undefined;
    state: number;
    bunOpen: boolean;
    bunClosed: [number, string] | undefined;
    attached: boolean;
    disposed: boolean;
    queue: Event[];
    sentinel: Response;
    binaryType: "blob" | "arraybuffer";
    idleTimeout: number;
    idleTimer: ReturnType<typeof setTimeout> | undefined;
    closeRequest: [number | undefined, string | undefined] | undefined;
    /** `ws.close()` is running: Bun calls its `close` handler from inside it. */
    closingBun: boolean;
    sendChain: Promise<void> | undefined;
    handlers: Record<string, { fn: Handler; listener: EventListener } | undefined>;
  };

  constructor(sentinel: Response, idleTimeout: number) {
    super();
    const internal: ServerWebSocketAdapter[typeof kInternal] = {
      ws: undefined,
      state: CONNECTING,
      bunOpen: false,
      bunClosed: undefined,
      attached: false,
      disposed: false,
      queue: [],
      sentinel,
      binaryType: "arraybuffer",
      idleTimeout,
      idleTimer: undefined,
      closeRequest: undefined,
      closingBun: false,
      sendChain: undefined,
      handlers: {},
    };
    Object.defineProperty(this, kInternal, { value: internal, writable: true, configurable: true, enumerable: false });
  }

  get readyState(): number {
    return this[kInternal].state;
  }
  get url(): string {
    return "";
  }
  get protocol(): string {
    return "";
  }
  get extensions(): string {
    return "";
  }
  get bufferedAmount(): number {
    const ws = this[kInternal].ws;
    if (!ws || this[kInternal].state !== OPEN) return 0;
    try {
      return ws.getBufferedAmount();
    } catch {
      return 0;
    }
  }
  get binaryType(): "blob" | "arraybuffer" {
    return this[kInternal].binaryType;
  }
  set binaryType(value: "blob" | "arraybuffer") {
    const v = String(value);
    if (v === "blob" || v === "arraybuffer") this[kInternal].binaryType = v;
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    const s = this[kInternal];
    if (s.state === CONNECTING) throw new DOMException("'readyState' not OPEN", "InvalidStateError");
    // Deno drops a send on a closing or closed socket without an error.
    if (s.state !== OPEN) return;
    const ws = s.ws!;
    const write = (payload: string | Uint8Array) => {
      try {
        ws.send(payload);
      } catch {
        // The connection went away; Bun's close callback reports it.
      }
    };
    if (data instanceof Blob || s.sendChain) {
      // Blobs are read asynchronously; later sends wait so order is kept.
      // A queued buffer is copied now: the caller may reuse it once send()
      // returns, as it may with a send that goes out at once.
      const queued = data instanceof Blob ? undefined : toPayload(data);
      const owned = queued instanceof Uint8Array ? queued.slice() : queued;
      const prev = s.sendChain ?? Promise.resolve();
      const next = prev.then(async () => {
        if (data instanceof Blob) write(new Uint8Array(await data.arrayBuffer()));
        else write(owned!);
      }).catch(() => {
        // A Blob that cannot be read (a `Bun.file` that is gone) is dropped:
        // no unhandled rejection, and the sends queued behind it still go out.
      });
      s.sendChain = next;
      void next.finally(() => {
        if (s.sendChain === next) s.sendChain = undefined;
      });
      return;
    }
    write(toPayload(data));
  }

  close(code?: number, reason?: string): void {
    const s = this[kInternal];
    if (code !== undefined) code = Math.min(Math.max(Math.trunc(Number(code)) || 0, 0), 0xffff);
    if (reason !== undefined) {
      reason = String(reason);
      if (encoder.encode(reason).byteLength > 123) {
        throw new DOMException("The close reason may not be longer than 123 bytes", "SyntaxError");
      }
    }
    if (s.state === CLOSING || s.state === CLOSED) return;
    if (s.state === CONNECTING) {
      s.closeRequest = [code, reason];
      s.state = CLOSING;
      return;
    }
    s.state = CLOSING;
    const ws = s.ws!;
    // Sends still queued behind a Blob go out before the Close frame.
    if (s.sendChain) void s.sendChain.then(() => closeBun(ws, code, reason));
    else closeBun(ws, code, reason);
  }

  get onopen(): Handler {
    return this[kInternal].handlers.open?.fn ?? null;
  }
  set onopen(fn: Handler) {
    setHandler(this, "open", fn);
  }
  get onmessage(): Handler {
    return this[kInternal].handlers.message?.fn ?? null;
  }
  set onmessage(fn: Handler) {
    setHandler(this, "message", fn);
  }
  get onclose(): Handler {
    return this[kInternal].handlers.close?.fn ?? null;
  }
  set onclose(fn: Handler) {
    setHandler(this, "close", fn);
  }
  get onerror(): Handler {
    return this[kInternal].handlers.error?.fn ?? null;
  }
  set onerror(fn: Handler) {
    setHandler(this, "error", fn);
  }

  /** Whether `response` is the one `upgradeWebSocket` returned for this socket. */
  isSentinel(response: Response): boolean {
    return response === this[kInternal].sentinel;
  }

  /** The handler returned the upgrade response: open once Bun has. */
  attach(): void {
    this[kInternal].attached = true;
    maybeOpen(this);
  }
}
Object.setPrototypeOf(ServerWebSocketAdapter.prototype, NativeWebSocket.prototype);
for (const name of ["readyState", "url", "protocol", "extensions", "bufferedAmount", "binaryType", "onopen", "onmessage", "onclose", "onerror"]) {
  Object.defineProperty(ServerWebSocketAdapter.prototype, name, {
    ...Object.getOwnPropertyDescriptor(ServerWebSocketAdapter.prototype, name),
    enumerable: true,
  });
}

function toPayload(data: string | ArrayBufferLike | ArrayBufferView): string | Uint8Array {
  if (typeof data === "string") return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer) return new Uint8Array(data);
  return String(data);
}

function closeBun(ws: ServerWebSocket<BunSocketData>, code: number | undefined, reason: string | undefined): void {
  const s = ws.data.adapter[kInternal];
  const outer = s.closingBun;
  s.closingBun = true;
  try {
    // `close()` without a code sends a Close frame without one, as Deno does
    // (the peer sees 1005); Bun's `ws.close()` would send 1000, `close(0)` none.
    if (code === undefined) ws.close(0);
    else ws.close(code, reason);
  } catch {
    // Already closed.
  } finally {
    s.closingBun = outer;
  }
}

function setHandler(target: ServerWebSocketAdapter, type: string, fn: Handler): void {
  const handlers = target[kInternal].handlers;
  const prev = handlers[type];
  if (prev) target.removeEventListener(type, prev.listener);
  if (typeof fn !== "function") {
    handlers[type] = undefined;
    return;
  }
  const listener = function (this: unknown, ev: Event) {
    return fn.call(target as unknown as WebSocket, ev);
  } as EventListener;
  handlers[type] = { fn, listener };
  target.addEventListener(type, listener);
}

function dispatch(target: ServerWebSocketAdapter, ev: Event): void {
  const s = target[kInternal];
  if (s.state === CONNECTING || !s.attached || s.queue.length > 0 && ev.type !== "open") {
    if (!s.disposed) s.queue.push(ev);
    return;
  }
  target.dispatchEvent(ev);
}

function maybeOpen(target: ServerWebSocketAdapter): void {
  const s = target[kInternal];
  if (!s.bunOpen || !s.attached || s.disposed) return;
  if (s.state === CONNECTING) {
    s.state = OPEN;
    target.dispatchEvent(new Event("open"));
  } else if (s.state === CLOSING && s.closeRequest) {
    // close() before open: close at once, without an `open` event.
    const [code, reason] = s.closeRequest;
    s.closeRequest = undefined;
    if (s.ws) closeBun(s.ws, code, reason);
  }
  const queued = s.queue.splice(0);
  for (const ev of queued) {
    if (ev.type === "close") s.state = CLOSED;
    target.dispatchEvent(ev);
  }
  if (s.state === OPEN) resetIdle(target);
}

function resetIdle(target: ServerWebSocketAdapter): void {
  const s = target[kInternal];
  if (s.idleTimer !== undefined) clearTimeout(s.idleTimer);
  s.idleTimer = undefined;
  if (!s.idleTimeout || s.state !== OPEN) return;
  const half = (s.idleTimeout / 2) * 1000;
  s.idleTimer = setTimeout(() => {
    if (s.state !== OPEN || !s.ws) return;
    try {
      s.ws.ping();
    } catch {
      // Closed meanwhile.
    }
    s.idleTimer = setTimeout(() => {
      if (s.state !== OPEN) return;
      const reason = "No response from ping frame.";
      s.state = CLOSED;
      s.idleTimer = undefined;
      if (s.ws) closeBun(s.ws, 1001, reason);
      target.dispatchEvent(new ErrorEvent("error", { message: reason }));
      target.dispatchEvent(new CloseEvent("close", { wasClean: false, code: 1001, reason }));
    }, half);
    s.idleTimer.unref?.();
  }, half);
  s.idleTimer.unref?.();
}

/** Bun's `open`. */
export function openAdapter(ws: ServerWebSocket<BunSocketData>): void {
  const target = ws.data.adapter;
  const s = target[kInternal];
  s.ws = ws;
  s.bunOpen = true;
  if (s.disposed) {
    closeBun(ws, 1011, "");
    return;
  }
  maybeOpen(target);
}

/** Bun's `message`. */
export function socketMessage(ws: ServerWebSocket<BunSocketData>, data: string | Buffer): void {
  const target = ws.data.adapter;
  const s = target[kInternal];
  if (s.disposed || s.state === CLOSED) return;
  let payload: string | ArrayBuffer | Blob;
  if (typeof data === "string") {
    payload = data;
  } else {
    const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    payload = s.binaryType === "blob" ? new Blob([copy]) : copy;
  }
  dispatch(target, new MessageEvent("message", { data: payload, origin: "" }));
  if (s.state === OPEN) resetIdle(target);
}

/** Bun's `pong`. */
export function socketPong(ws: ServerWebSocket<BunSocketData>): void {
  const target = ws.data.adapter;
  if (target[kInternal].state === OPEN) resetIdle(target);
}

/** Bun's `drain` (nothing buffered on our side to flush). */
export function socketDrain(_ws: ServerWebSocket<BunSocketData>): void {}

/** Bun's `close`. */
export function socketClosed(ws: ServerWebSocket<BunSocketData>, code: number, reason: string): void {
  const target = ws.data.adapter;
  const s = target[kInternal];
  if (s.idleTimer !== undefined) clearTimeout(s.idleTimer);
  s.idleTimer = undefined;
  if (s.closingBun) {
    // Bun runs this handler inside `ws.close()`. Deno's `close` event comes
    // once the peer has answered the Close frame: after `close()` has
    // returned and the caller's microtasks have run, with `readyState`
    // CLOSING until then. So the socket's own close is handled in a later task.
    setTimeout(() => socketClosed(ws, code, reason), 0);
    return;
  }
  // Bun reports a Close frame without a status code as 0; Deno (per the spec) as 1005.
  if (code === 0) code = 1005;
  if (s.disposed || s.state === CLOSED) {
    s.state = CLOSED;
    return;
  }
  const ev = new CloseEvent("close", { code, reason: reason ?? "", wasClean: code !== 1006 });
  if (s.state === CONNECTING || !s.attached || s.queue.length > 0) {
    // Not open yet: the close is delivered after `open` once attached.
    s.bunClosed = [code, reason];
    s.queue.push(ev);
    if (s.attached && s.state === CLOSING) {
      s.state = CLOSED;
      const queued = s.queue.splice(0);
      for (const e of queued) target.dispatchEvent(e);
    }
    return;
  }
  s.state = CLOSED;
  target.dispatchEvent(ev);
}

/**
 * The handler threw after upgrading, or returned another response: close the
 * already-upgraded connection and report `error` then `close`.
 */
export function disposeUnattached(target: ServerWebSocketAdapter): void {
  const s = target[kInternal];
  if (s.disposed || s.attached) return;
  s.disposed = true;
  s.queue = [];
  const wasClosed = s.state === CLOSED;
  s.state = CLOSED;
  if (s.ws) closeBun(s.ws, 1011, "");
  if (wasClosed) return;
  const message = "The WebSocket upgrade response was not returned from the handler";
  target.dispatchEvent(new ErrorEvent("error", { message }));
  target.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "", wasClean: false }));
}

/** `Deno.upgradeWebSocket()`. */
export function upgradeWebSocket(request: Request, options: UpgradeWebSocketOptions = {}): WebSocketUpgrade {
  const headers = request.headers;
  if (!hasToken(headers.get("upgrade"), "websocket")) {
    throw new TypeError("Invalid Header: 'upgrade' header must contain 'websocket'");
  }
  if (!hasToken(headers.get("connection"), "upgrade")) {
    throw new TypeError("Invalid Header: 'connection' header must contain 'Upgrade'");
  }
  const key = headers.get("sec-websocket-key");
  if (key === null) throw new TypeError("Invalid Header: 'sec-websocket-key' header must be set");

  const responseHeaders: [string, string][] = [
    ["upgrade", "websocket"],
    ["connection", "Upgrade"],
    ["sec-websocket-accept", acceptKey(key)],
  ];
  const protocols = (headers.get("sec-websocket-protocol") || "").split(", ");
  const protocol = options.protocol;
  if (protocol) {
    if (!protocols.includes(protocol)) {
      throw new TypeError(`Protocol '${protocol}' not in the request's protocol list (non negotiable)`);
    }
    responseHeaders.push(["sec-websocket-protocol", protocol]);
  }

  const ctx = contextFor(request);
  if (ctx?.upgrade) throw new Http("Already upgraded");
  if (ctx?.done) throw new Http("already closed");

  const response = new Response(null, { status: 101, headers: responseHeaders });
  const socket = new ServerWebSocketAdapter(response, options.idleTimeout ?? 30);
  if (ctx) {
    const data: BunSocketData = { adapter: socket };
    const ok = ctx.server.upgrade(ctx.request, {
      // An explicit (possibly empty) value: Bun otherwise echoes the first
      // protocol the client offered, while Deno selects none.
      headers: { "Sec-WebSocket-Protocol": protocol ?? "" },
      data,
    });
    if (!ok) throw new Http("Already upgraded");
    ctx.upgrade = socket;
    // Deno closes the request on upgrade: a later `info.remoteAddr` throws "Request closed".
    ctx.done = true;
  }
  return { response, socket: socket as unknown as WebSocket };
}
