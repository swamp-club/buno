/**
 * `Deno.connect`, `Deno.listen` and `Deno.Listener` over `node:net`
 * (B12).
 *
 * Measured on Deno 2.9.8:
 * - `connect` defaults to `hostname: "127.0.0.1"`; `listen` to
 *   `hostname: "0.0.0.0"` and `port: 0`. A string port is coerced. An
 *   out-of-range port is a `RangeError` "Invalid port (out of range): <n>"
 *   (rejected by `connect`, thrown by `listen`). An empty hostname is a
 *   `URIError` "invalid empty host: ''". A transport other than tcp/unix
 *   fails with Deno's own `ReferenceError` "transport is not defined".
 * - `listen` is synchronous: an address in use throws `AddrInUse`, an
 *   unresolvable hostname a plain `Error` "failed to lookup address
 *   information: …". `node:net` in Bun binds synchronously too but reports
 *   failures through a later "error" event, so a failed bind is repeated
 *   with `Bun.listen`, which throws the same errno synchronously.
 * - One `accept()` at a time: a second one rejects `Busy` "Another accept
 *   task is ongoing" (TCP) or "Listener already in use" (Unix). `close()`
 *   rejects a pending accept with `BadResource` "Listener has been closed",
 *   later accepts likewise, and a second `close()` throws `BadResource`
 *   "Bad resource ID". The async iterator ends (`done: true`) instead.
 * - A listener keeps the process alive only while an accept is pending and
 *   it is ref'd (`netListenUnref*`).
 * - `reusePort` only has an effect on Linux (elsewhere a second listener
 *   gets `AddrInUse`). Closing a Unix listener removes its socket file.
 * - A pending `connect` honors `signal`: an aborted signal rejects with its
 *   reason.
 */

import type * as net from "node:net";
import { unlinkSync } from "node:fs";
import { abortReason, AddrInUse, BadResource, Busy, throwIfAborted } from "../errors.ts";
import {
  type Addr,
  badResource,
  type Conn,
  holdEarlyError,
  mapSocketError,
  newTcpConn,
  newUnixConn,
  type NetAddr,
  tcpAddr,
  type UnixAddr,
} from "./conn.ts";

// Required, not imported: `bun build` (and `--compile`) hoists the static
// builtin imports of a lazily required module to the top of the bundle, so
// node:net would load at startup; a require() stays inside the
// module's lazy initializer (scripts/bench-startup.ts checks the bundle).
const nodeNet = require("node:net") as typeof net;

export interface ConnectOptions {
  transport?: "tcp";
  hostname?: string;
  port: number;
  signal?: AbortSignal;
}

export interface UnixConnectOptions {
  transport: "unix";
  path: string;
}

export interface ListenOptions {
  transport?: "tcp";
  hostname?: string;
  port?: number;
  reusePort?: boolean;
  loadBalanced?: boolean;
}

export interface UnixListenOptions {
  transport: "unix";
  path: string;
}

/**
 * Deno's port validation for `connect`, `listen` and `listenTls` (measured
 * on 2.9.8; the same rules as `Deno.serve`'s in src/http/serve.ts): a
 * non-number, non-string is a `TypeError` "Invalid port (expected number)",
 * a string must be all digits and a number an integer (`TypeError` "Invalid
 * port"), and only then is the range checked (`RangeError`).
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

/** `connectTls` hands the port to its op unchecked; only the u16 range is enforced here. */
export function validatePortRange(value: unknown): number {
  const port = typeof value === "string" ? Number(value) : value as number;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid port (out of range): ${String(value)}`);
  }
  return port;
}

/** Deno accepts a bracketed IPv6 address (`[::1]`) as a hostname; `node:net` does not. */
function unbracket(hostname: string): string {
  return hostname.length > 2 && hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function transportError(): ReferenceError {
  // Deno 2.9.8 builds its "unsupported transport" message from an undefined
  // variable, so what surfaces is this ReferenceError.
  return new ReferenceError("transport is not defined");
}

/** Waits for a client socket to connect, honoring an abort signal. */
export function waitConnected(socket: net.Socket, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      socket.off("connect", onConnect);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown) => {
      cleanup();
      socket.destroy();
      reject(mapSocketError(err));
    };
    const onAbort = () => {
      cleanup();
      socket.destroy();
      reject(abortReason(signal!));
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Deno parses a hostname to connect to as an FQDN before resolving it
 * (measured on 2.9.8): labels of letters, digits, `-`, `_` and `#`, with an
 * optional trailing dot. Anything else is a `URIError`, not a failed lookup.
 */
export function checkHostSyntax(hostname: string): void {
  const bare = unbracket(hostname);
  if (bare !== hostname || nodeNet.isIP(bare) || nodeNet.isIP(bare.split("%")[0]!)) return;
  if (/[^A-Za-z0-9._#-]/.test(hostname)) {
    throw new URIError(`invalid host '${hostname}': invalid char found in FQDN`);
  }
  if (/^\.|\.\./.test(hostname)) throw new URIError(`invalid host '${hostname}': empty label found in FQDN`);
}

/** Opens a connected TCP socket (shared by `connect` and `connectTls`). */
export async function connectTcpSocket(
  hostname: string,
  port: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  throwIfAborted(signal);
  if (hostname === "") throw new URIError("invalid empty host: ''");
  checkHostSyntax(hostname);
  const socket = nodeNet.connect({ host: unbracket(hostname), port, allowHalfOpen: true });
  socket.on("error", () => {});
  await waitConnected(socket, signal);
  return socket;
}

export async function connect(options: ConnectOptions | UnixConnectOptions): Promise<Conn> {
  const transport = options.transport ?? "tcp";
  if (transport === "tcp") {
    const o = options as ConnectOptions;
    const port = validatePort(o.port);
    const socket = await connectTcpSocket(o.hostname ?? "127.0.0.1", port, o.signal);
    return newTcpConn(socket);
  }
  if (transport === "unix") {
    const path = String((options as UnixConnectOptions).path);
    const socket = nodeNet.connect({ path, allowHalfOpen: true });
    socket.on("error", () => {});
    await waitConnected(socket);
    return newUnixConn(socket, null, path);
  }
  throw transportError();
}

interface Waiter {
  resolve(conn: Conn): void;
  reject(err: unknown): void;
}

/** Internal listener state. */
export class ListenerState {
  readonly server: net.Server;
  readonly addr: Addr;
  private readonly makeConn: (socket: net.Socket) => Conn;
  private readonly busyMessage: string;
  private readonly unixPath: string | undefined;
  private queue: net.Socket[] = [];
  private waiter: Waiter | undefined;
  closed = false;
  private refed = true;

  constructor(
    server: net.Server,
    addr: Addr,
    makeConn: (socket: net.Socket) => Conn,
    busyMessage: string,
    unixPath?: string,
  ) {
    this.server = server;
    this.addr = addr;
    this.makeConn = makeConn;
    this.busyMessage = busyMessage;
    this.unixPath = unixPath;
    server.on("connection", (socket: net.Socket) => {
      socket.pause();
      holdEarlyError(socket);
      if (this.closed) {
        socket.destroy();
        return;
      }
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = undefined;
        this.updateRef();
        w.resolve(this.makeConn(socket));
      } else {
        socket.unref();
        this.queue.push(socket);
      }
    });
    this.updateRef();
  }

  private updateRef(): void {
    if (this.closed) return;
    if (this.refed && this.waiter) this.server.ref();
    else this.server.unref();
  }

  accept(): Promise<Conn> {
    if (this.closed) return Promise.reject(new BadResource("Listener has been closed"));
    if (this.waiter) return Promise.reject(new Busy(this.busyMessage));
    const socket = this.queue.shift();
    if (socket) return Promise.resolve(this.makeConn(socket));
    return new Promise<Conn>((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.updateRef();
    });
  }

  close(): void {
    if (this.closed) throw badResource();
    this.closed = true;
    this.server.close();
    this.server.unref();
    for (const socket of this.queue) socket.destroy();
    this.queue = [];
    const w = this.waiter;
    this.waiter = undefined;
    w?.reject(new BadResource("Listener has been closed"));
    if (this.unixPath !== undefined && !this.unixPath.startsWith("\0")) {
      try {
        unlinkSync(this.unixPath);
      } catch {
        // Already removed (node:net unlinks it on close).
      }
    }
  }

  ref(): void {
    this.refed = true;
    this.updateRef();
  }

  unref(): void {
    this.refed = false;
    this.updateRef();
  }
}

const listenerStates = new WeakMap<object, ListenerState>();

function listenerState(l: unknown): ListenerState {
  const s = typeof l === "object" && l !== null ? listenerStates.get(l) : undefined;
  if (!s) throw badResource();
  return s;
}

export class Listener<T extends Conn = Conn> implements AsyncIterable<T> {
  /** @internal Use `Deno.listen`; not constructible by callers. */
  constructor(state: ListenerState) {
    listenerStates.set(this, state);
  }

  get addr(): Addr {
    return listenerState(this).addr;
  }

  accept(): Promise<T> {
    return listenerState(this).accept() as Promise<T>;
  }

  async next(): Promise<IteratorResult<T>> {
    let conn: T;
    try {
      conn = await this.accept();
    } catch (err) {
      if (err instanceof BadResource || (err as Error)?.name === "Interrupted") {
        return { value: undefined, done: true };
      }
      throw err;
    }
    return { value: conn, done: false };
  }

  return(value?: unknown): Promise<IteratorResult<T>> {
    const s = listenerState(this);
    if (!s.closed) s.close();
    return Promise.resolve({ value, done: true } as IteratorResult<T>);
  }

  close(): void {
    listenerState(this).close();
  }

  ref(): void {
    listenerState(this).ref();
  }

  unref(): void {
    listenerState(this).unref();
  }

  [Symbol.dispose](): void {
    const s = listenerState(this);
    if (!s.closed) s.close();
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this as unknown as AsyncIterator<T>;
  }
}

/** Repeats a bind that `node:net` failed with `Bun.listen` to get its errno synchronously. */
function bindError(opts: { hostname?: string; port?: number; unix?: string }): unknown {
  try {
    const probe = Bun.listen({
      ...(opts.unix !== undefined ? { unix: opts.unix } : { hostname: opts.hostname!, port: opts.port! }),
      socket: { data() {} },
    } as Parameters<typeof Bun.listen>[0]);
    probe.stop(true);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return mapSocketError(err);
    return mapSocketError({ code: "ENOTFOUND" });
  }
  return new Error(`Failed to listen at ${opts.unix ?? opts.hostname}`);
}

/** Binds a TCP server synchronously (shared by `listen` and `listenTls`). */
export function listenTcpServer(
  hostname: string,
  port: number,
  reusePort: boolean,
): { server: net.Server; addr: NetAddr } {
  // node:net would bind every interface for an empty host; Deno refuses it.
  if (hostname === "") throw new URIError("invalid empty host: ''");
  hostname = unbracket(hostname);
  const bind = (host: string) => {
    const server = nodeNet.createServer({ allowHalfOpen: true, pauseOnConnect: true });
    server.on("error", () => {});
    server.listen({ host, port, reusePort: reusePort && process.platform === "linux" } as net.ListenOptions);
    if (!server.listening) {
      server.close();
      throw bindError({ hostname: host, port });
    }
    return server;
  };
  let server: net.Server;
  if (hostname === "localhost") {
    // Deno binds the first address `localhost` resolves to (::1 where IPv6
    // is up). Bun moves on to 127.0.0.1 even when ::1's port is taken, which
    // would hide AddrInUse; fall back only when ::1 cannot be bound at all.
    try {
      server = bind("::1");
    } catch (err) {
      if (err instanceof AddrInUse) throw err;
      server = bind("127.0.0.1");
    }
  } else {
    server = bind(hostname);
  }
  const a = server.address() as net.AddressInfo;
  return { server, addr: tcpAddr(a.address, a.port) };
}

export function listen(options: ListenOptions | UnixListenOptions): Listener {
  const transport = options.transport ?? "tcp";
  if (transport === "tcp") {
    const o = options as ListenOptions;
    const port = validatePort(o.port ?? 0);
    const { server, addr } = listenTcpServer(o.hostname ?? "0.0.0.0", port, !!o.reusePort);
    return new Listener(
      new ListenerState(server, addr, newTcpConn, "Another accept task is ongoing"),
    );
  }
  if (transport === "unix") {
    const path = String((options as UnixListenOptions).path);
    const server = nodeNet.createServer({ allowHalfOpen: true, pauseOnConnect: true });
    server.on("error", () => {});
    server.listen({ path });
    if (!server.listening) {
      server.close();
      throw bindError({ unix: path });
    }
    const addr: UnixAddr = { transport: "unix", path };
    return new Listener(
      new ListenerState(
        server,
        addr,
        (socket) => newUnixConn(socket, path, null),
        "Listener already in use",
        path,
      ),
    );
  }
  throw transportError();
}
