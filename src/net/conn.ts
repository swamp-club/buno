/**
 * `Deno.Conn`, `Deno.TcpConn`, `Deno.UnixConn` and `Deno.TlsConn` over
 * `node:net` / `node:tls` sockets.
 *
 * Measured on Deno 2.9.8:
 * - `read(p)` resolves the number of bytes read, `null` at EOF, and `0` for
 *   an empty buffer. Reads are pull-based: bytes stay in the kernel until a
 *   read asks for them, so a later `Deno.startTls` sees the raw stream.
 * - `write(p)` resolves `p.byteLength` once the bytes reached the kernel, and
 *   `0` for an empty buffer. After `closeWrite()` a write rejects
 *   `BrokenPipe` "Broken pipe (os error 32)" on TCP/Unix, even an empty one;
 *   on TLS an empty write still resolves `0` and others reject
 *   `NotConnected` "not connected" (code `ENOTCONN`).
 * - `closeWrite()` returns a promise (resolving `null`); a second call is a
 *   no-op. Reads keep working after it.
 * - `close()` throws `BadResource` "Bad resource ID" the second time; reads,
 *   writes and `closeWrite()` on a closed conn reject with it, and
 *   `setNoDelay`/`setKeepAlive` throw it. A read pending at `close()`
 *   rejects `Interrupted` "operation canceled" (code `EINTR`), and the peer
 *   sees EOF. `localAddr`/`remoteAddr`/`ref`/`unref` keep working.
 * - A conn keeps the process alive only while one of its reads or writes is
 *   pending (and it is ref'd), like any Deno op; an idle conn does not.
 * - `readable` closes the conn at EOF or on cancel; `writable` closes it on
 *   close/abort (Deno's `readableStreamForRid`/`writableStreamForRid`).
 * - Unix addresses are `{ transport: "unix", path }`, with `path: null` for
 *   the unbound end (the client's `localAddr`, the server's `remoteAddr`).
 * - TLS: the handshake is lazy; `connectTls`/`startTls`/`accept()` resolve
 *   before it, and a handshake failure rejects `handshake()` and every later
 *   read and write with `InvalidData` (rustls wording, reproduced from the
 *   Node error). `handshake()` on a closed conn rejects `BadResource`
 *   "Listener has been closed" (Deno's wording).
 */

import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { BadResource, Interrupted, InvalidData, mapError, NotConnected, UnexpectedEof } from "../errors.ts";

export interface NetAddr {
  hostname: string;
  port: number;
  transport: "tcp";
}

export interface UnixAddr {
  transport: "unix";
  path: string | null;
}

export type Addr = NetAddr | UnixAddr;

/** Buffered, unread bytes above which the socket stops reading from the kernel. */
const HIGH_WATER = 64 * 1024;
/** Chunk size of `conn.readable` (Deno reads 64 KiB at a time). */
const STREAM_CHUNK = 64 * 1024;

export function badResource(message = "Bad resource ID"): BadResource {
  return new BadResource(message);
}

function withCode<E extends Error>(err: E, code: string): E {
  (err as E & { code: string }).code = code;
  return err;
}

function interrupted(): Interrupted {
  return withCode(new Interrupted("operation canceled"), "EINTR");
}

function brokenPipe(): unknown {
  // Windows reports WSAESHUTDOWN, which Deno surfaces as a plain Error with
  // code EPIPE (measured on Deno 2.9.8, CI run 47866886255).
  if (process.platform === "win32") {
    return withCode(
      new Error(
        "A request to send or receive data was disallowed because the socket had already been shut down in that direction with a previous shutdown call. (os error 10058)",
      ),
      "EPIPE",
    );
  }
  return mapError(Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
}

/**
 * `getaddrinfo` failure, as Deno prints it: Rust's `gai_strerror` text on
 * POSIX; on Windows the OS error alone (WSAHOST_NOT_FOUND).
 */
export function lookupError(): Error {
  if (process.platform === "win32") return new Error("No such host is known. (os error 11001)");
  const text = process.platform === "darwin" ? "nodename nor servname provided, or not known" : "Name or service not known";
  return new Error(`failed to lookup address information: ${text}`);
}

/** Maps a socket error from Node/Bun to Deno's error. */
export function mapSocketError(err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME") return lookupError();
  return mapError(err);
}

// ---------------------------------------------------------------------------
// TLS error wording (rustls, as Deno prints it).

const UNKNOWN_ISSUER = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_UNTRUSTED",
]);

const ALERTS: Readonly<Record<string, string>> = {
  CLOSE_NOTIFY: "CloseNotify",
  UNEXPECTED_MESSAGE: "UnexpectedMessage",
  BAD_RECORD_MAC: "BadRecordMac",
  DECRYPTION_FAILED: "DecryptionFailed",
  RECORD_OVERFLOW: "RecordOverflow",
  DECOMPRESSION_FAILURE: "DecompressionFailure",
  HANDSHAKE_FAILURE: "HandshakeFailure",
  NO_CERTIFICATE: "NoCertificate",
  BAD_CERTIFICATE: "BadCertificate",
  UNSUPPORTED_CERTIFICATE: "UnsupportedCertificate",
  CERTIFICATE_REVOKED: "CertificateRevoked",
  CERTIFICATE_EXPIRED: "CertificateExpired",
  CERTIFICATE_UNKNOWN: "CertificateUnknown",
  ILLEGAL_PARAMETER: "IllegalParameter",
  UNKNOWN_CA: "UnknownCA",
  ACCESS_DENIED: "AccessDenied",
  DECODE_ERROR: "DecodeError",
  DECRYPT_ERROR: "DecryptError",
  EXPORT_RESTRICTION: "ExportRestriction",
  PROTOCOL_VERSION: "ProtocolVersion",
  INSUFFICIENT_SECURITY: "InsufficientSecurity",
  INTERNAL_ERROR: "InternalError",
  INAPPROPRIATE_FALLBACK: "InappropriateFallback",
  USER_CANCELLED: "UserCanceled",
  NO_RENEGOTIATION: "NoRenegotiation",
  MISSING_EXTENSION: "MissingExtension",
  UNSUPPORTED_EXTENSION: "UnsupportedExtension",
  CERTIFICATE_UNOBTAINABLE: "CertificateUnobtainable",
  UNRECOGNIZED_NAME: "UnrecognisedName",
  BAD_CERTIFICATE_STATUS_RESPONSE: "BadCertificateStatusResponse",
  BAD_CERTIFICATE_HASH_VALUE: "BadCertificateHashValue",
  UNKNOWN_PSK_IDENTITY: "UnknownPSKIdentity",
  CERTIFICATE_REQUIRED: "CertificateRequired",
  NO_APPLICATION_PROTOCOL: "NoApplicationProtocol",
};

/** rustls' `certificate is only valid for …` list from a Node `subjectaltname`. */
function presentedNames(altnames: string | undefined): string {
  const names = (altnames ?? "").split(/,\s*/).filter(Boolean).map((entry) => {
    const i = entry.indexOf(":");
    const kind = entry.slice(0, i);
    const value = entry.slice(i + 1);
    return kind === "DNS" ? `DnsName(${JSON.stringify(value)})` : kind === "IP Address" ? `IpAddress(${value})` : `${kind}(${value})`;
  });
  if (names.length === 0) return "is not valid for any names (according to its subjectAltName extension)";
  if (names.length === 1) return `is only valid for ${names[0]}`;
  return `is only valid for ${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** Maps a TLS-layer failure (handshake, certificate, record) to Deno's error. */
export function mapTlsError(err: unknown, handshakeDone: boolean): unknown {
  if (!(err instanceof Error)) return err;
  const e = err as Error & { code?: string; host?: string; cert?: { subjectaltname?: string } };
  const code = e.code ?? "";
  if (UNKNOWN_ISSUER.has(code)) return new InvalidData("invalid peer certificate: UnknownIssuer");
  if (code === "CERT_HAS_EXPIRED") return new InvalidData("invalid peer certificate: Expired");
  if (code === "CERT_NOT_YET_VALID") return new InvalidData("invalid peer certificate: NotValidYet");
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return new InvalidData(
      `invalid peer certificate: certificate not valid for name ${JSON.stringify(e.host ?? "")}; certificate ${presentedNames(e.cert?.subjectaltname)}`,
    );
  }
  const alert = /ALERT_([A-Z_]+)/.exec(code) ?? /alert ([a-z ]+?)(?:$|:)/i.exec(e.message);
  if (alert) {
    const key = alert[1]!.trim().toUpperCase().replace(/ /g, "_").replace(/^(TLSV1|SSLV3)_/, "");
    const name = ALERTS[key];
    if (name) return new InvalidData(`received fatal alert: ${name}`);
  }
  if (
    !handshakeDone &&
    (code === "ECONNRESET" || code === "ERR_SOCKET_CLOSED" ||
      /before secure TLS connection|Socket is closed|socket hang up/i.test(e.message))
  ) {
    // The peer went away mid-handshake.
    return new UnexpectedEof("unexpected end of file");
  }
  if (/^E[A-Z0-9]+$/.test(code)) return mapSocketError(e);
  return new InvalidData(e.message);
}

// ---------------------------------------------------------------------------

interface PendingRead {
  buf: Uint8Array;
  resolve(n: number | null): void;
  reject(err: unknown): void;
}

interface PendingWrite {
  reject(err: unknown): void;
}

type Kind = "tcp" | "unix" | "tls";

/** The first error of a socket that failed before a conn was made for it. */
const earlyErrors = new WeakMap<Socket, unknown>();

/**
 * Keeps the first error a socket reports while it waits to become a conn
 * (in a listener's accept queue), so the conn can report it: the socket's
 * "error" and "close" events have fired by the time `ConnState` listens.
 */
export function holdEarlyError(socket: Socket): void {
  socket.on("error", (err: unknown) => {
    if (!earlyErrors.has(socket)) earlyErrors.set(socket, err);
  });
}

/** Per-conn state (kept off the instance, which Deno leaves empty). */
export class ConnState {
  socket: Socket;
  readonly kind: Kind;
  readonly local: Addr;
  readonly remote: Addr;
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private reads: PendingRead[] = [];
  private writes = new Set<PendingWrite>();
  private eof = false;
  private error: unknown = undefined;
  closed = false;
  /** The socket was shut down or handed over; incoming bytes are dropped. */
  private shut = false;
  /** Consumed by a failed `startTls`: shut down once the pending reads settle. */
  private closeWhenIdle = false;
  private writeClosed = false;
  private refed = true;
  private pending = 0;
  /** The socket's "close" event has fired. */
  private socketClosed = false;
  /** TLS only: handshake finished (non-TLS conns start "secure"). */
  private secure: boolean;
  private handshakeResult: Promise<{ alpnProtocol: string | null }> | undefined;
  private handshakeSettle: { resolve(v: { alpnProtocol: string | null }): void; reject(e: unknown): void } | undefined;
  private readonly onData = (chunk: Uint8Array) => this.handleData(chunk);
  private readonly onEnd = () => {
    this.eof = true;
    this.deliver();
  };
  private readonly onError = (err: unknown) => this.fail(err);
  private readonly onClose = () => {
    this.eof = true;
    this.socketClosed = true;
    this.deliver();
    for (const w of this.writes) w.reject(this.error ?? brokenPipe());
    this.writes.clear();
  };
  private readonly onSecure = () => {
    this.secure = true;
    const alpn = (this.socket as TLSSocket).alpnProtocol;
    const result = Object.create(null) as { alpnProtocol: string | null };
    result.alpnProtocol = typeof alpn === "string" && alpn !== "" ? alpn : null;
    this.handshakeSettle?.resolve(result);
    this.flow();
  };
  readable: ReadableStream<Uint8Array> | undefined;
  writable: WritableStream<Uint8Array> | undefined;

  constructor(socket: Socket, kind: Kind, local: Addr, remote: Addr, isServer = false) {
    this.socket = socket;
    this.kind = kind;
    this.local = local;
    this.remote = remote;
    this.secure = kind !== "tls";
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
    if (kind === "tls") {
      this.handshakeResult = new Promise((resolve, reject) => {
        this.handshakeSettle = { resolve, reject };
      });
      this.handshakeResult.catch(() => {});
      // Server-side sockets finish with "secure"; client sockets with
      // "secureConnect", which follows the certificate check ("secure"
      // precedes it).
      socket.once(isServer ? "secure" : "secureConnect", this.onSecure);
    }
    if (socket.destroyed) {
      // Closed before this conn existed (a peer that reset while the
      // connection waited to be accepted): no event will come, so settle
      // the state now rather than leave reads waiting forever.
      this.eof = true;
      this.socketClosed = true;
      const err = earlyErrors.get(socket);
      if (err !== undefined) this.fail(err);
      else if (!this.secure) this.fail(Object.assign(new Error("Socket is closed"), { code: "ERR_SOCKET_CLOSED" }));
    }
    this.flow();
    this.updateRef();
  }

  /** Reads from the kernel only while a read waits (or the TLS handshake runs). */
  private flow(): void {
    if (this.socket.destroyed) return;
    const want = (this.reads.length > 0 || !this.secure) && this.buffered < HIGH_WATER;
    if (want) this.socket.resume();
    else this.socket.pause();
  }

  private updateRef(): void {
    if (this.socket.destroyed) return;
    // A TLS handshake in progress is an op of its own in Deno only once
    // something awaits it, which is when `pending` counts it.
    if (this.refed && this.pending > 0) this.socket.ref();
    else this.socket.unref();
  }

  private handleData(chunk: Uint8Array): void {
    if (this.shut) return;
    this.chunks.push(chunk);
    this.buffered += chunk.byteLength;
    this.deliver();
    this.flow();
  }

  private fail(err: unknown): void {
    if (this.error !== undefined) return;
    this.error = this.kind === "tls" ? mapTlsError(err, this.secure) : mapSocketError(err);
    this.handshakeSettle?.reject(this.error);
    this.deliver();
    for (const w of this.writes) w.reject(this.error);
    this.writes.clear();
  }

  private take(buf: Uint8Array): number {
    let n = 0;
    while (n < buf.byteLength && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const count = Math.min(head.byteLength, buf.byteLength - n);
      buf.set(head.subarray(0, count), n);
      n += count;
      if (count === head.byteLength) this.chunks.shift();
      else this.chunks[0] = head.subarray(count);
    }
    this.buffered -= n;
    return n;
  }

  private deliver(): void {
    while (this.reads.length > 0) {
      const r = this.reads[0]!;
      if (this.buffered > 0) {
        this.reads.shift();
        r.resolve(this.take(r.buf));
      } else if (this.error !== undefined) {
        this.reads.shift();
        r.reject(this.error);
      } else if (this.cleanEof()) {
        this.reads.shift();
        r.resolve(null);
      } else {
        break;
      }
    }
    if (this.closeWhenIdle && this.reads.length === 0) {
      this.closeWhenIdle = false;
      this.shutdown();
    }
  }

  /**
   * EOF a read reports as `null`. On a TLS conn whose handshake has not
   * finished, the "end" event can precede the handshake's error (a peer gone
   * mid-handshake), which Deno reports on `read()` as `UnexpectedEof`: wait
   * for the error, or for "close" without one.
   */
  private cleanEof(): boolean {
    return this.eof && (this.secure || this.socketClosed);
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.pending++;
    this.updateRef();
    const done = () => {
      this.pending--;
      this.updateRef();
    };
    p.then(done, done);
    return p;
  }

  hasPendingRead(): boolean {
    return this.reads.length > 0;
  }

  read(buf: Uint8Array): Promise<number | null> {
    if (this.closed) return Promise.reject(badResource());
    if (buf.byteLength === 0) return Promise.resolve(0);
    if (this.buffered > 0) {
      const n = this.take(buf);
      this.flow();
      return Promise.resolve(n);
    }
    if (this.error !== undefined) return Promise.reject(this.error);
    if (this.cleanEof()) return Promise.resolve(null);
    const p = new Promise<number | null>((resolve, reject) => {
      this.reads.push({ buf, resolve, reject });
    });
    this.flow();
    return this.track(p).finally(() => this.flow());
  }

  write(buf: Uint8Array): Promise<number> {
    if (this.closed) return Promise.reject(badResource());
    // After closeWrite() a TCP/Unix write fails even when empty (the kernel
    // reports EPIPE); rustls accepts an empty write and refuses the rest.
    if (this.writeClosed && this.kind !== "tls") return Promise.reject(brokenPipe());
    if (buf.byteLength === 0) return Promise.resolve(0);
    if (this.error !== undefined) return Promise.reject(this.error);
    if (this.writeClosed) return Promise.reject(withCode(new NotConnected("not connected"), "ENOTCONN"));
    const copy = new Uint8Array(buf);
    const p = new Promise<number>((resolve, reject) => {
      const entry: PendingWrite = { reject };
      this.writes.add(entry);
      this.socket.write(copy, (err?: Error | null) => {
        if (!err) {
          if (this.writes.delete(entry)) resolve(buf.byteLength);
          return;
        }
        // The socket's "error" event (with the real cause, e.g. a failed
        // certificate check) can follow the write callback's generic error.
        setImmediate(() => {
          if (!this.writes.delete(entry)) return;
          reject(this.error ?? (this.kind === "tls" ? mapTlsError(err, this.secure) : mapSocketError(err)));
        });
      });
    });
    return this.track(p);
  }

  closeWrite(): Promise<null> {
    if (this.closed) return Promise.reject(badResource());
    if (!this.writeClosed) {
      this.writeClosed = true;
      this.socket.end();
    }
    return Promise.resolve(null);
  }

  handshake(): Promise<{ alpnProtocol: string | null }> {
    if (this.closed) return Promise.reject(badResource("Listener has been closed"));
    return this.track(this.handshakeResult!);
  }

  close(): void {
    if (this.closed) throw badResource();
    this.closed = true;
    this.chunks = [];
    this.buffered = 0;
    const reads = this.reads;
    this.reads = [];
    for (const r of reads) r.reject(interrupted());
    for (const w of this.writes) w.reject(interrupted());
    this.writes.clear();
    // A handshake still under way is canceled too (a finished one stays resolved).
    this.handshakeSettle?.reject(interrupted());
    this.shutdown();
  }

  /** Closes the socket, flushing what was already written (and TLS close_notify). */
  private shutdown(): void {
    this.shut = true;
    const socket = this.socket;
    socket.off("data", this.onData);
    socket.resume();
    if (socket.destroyed) return;
    if (this.kind !== "tls" && socket.writableLength === 0) {
      socket.destroy();
      return;
    }
    const destroy = () => socket.destroy();
    const timer = setTimeout(destroy, 2000);
    (timer as { unref?: () => void }).unref?.();
    socket.unref();
    const end = () => {
      if (socket.destroyed) return;
      socket.once("finish", destroy);
      if (!this.writeClosed) socket.end();
      else if (socket.writableFinished) destroy();
    };
    if (this.kind === "tls" && !this.secure && this.error === undefined) {
      // Let a handshake already under way finish first (rustls has sent or
      // queued its flight by then), so the peer sees the handshake outcome
      // (e.g. its own certificate error) rather than a bare disconnect.
      socket.once("secure", end);
      socket.once("secureConnect", end);
      socket.once("error", end);
      socket.once("close", end);
      return;
    }
    end();
  }

  /** Hands the socket over (Deno.startTls); the conn behaves as closed afterwards. */
  detach(): Socket {
    this.closed = true;
    this.shut = true;
    const socket = this.socket;
    socket.off("data", this.onData);
    socket.off("end", this.onEnd);
    socket.off("error", this.onError);
    socket.off("close", this.onClose);
    return socket;
  }

  /**
   * Marks the conn consumed (a `startTls` that failed with `Busy`): later
   * calls see `BadResource`, but the pending read still completes.
   */
  consume(): void {
    this.closed = true;
    this.closeWhenIdle = true;
    this.deliver();
  }

  ref(): void {
    this.refed = true;
    this.updateRef();
  }

  unref(): void {
    this.refed = false;
    this.updateRef();
  }

  tryClose(): void {
    if (!this.closed) this.close();
  }
}

const states = new WeakMap<object, ConnState>();

/** The internal state behind a conn (throws `BadResource` for foreign objects). */
export function stateOf(conn: unknown): ConnState {
  const s = typeof conn === "object" && conn !== null ? states.get(conn) : undefined;
  if (!s) throw badResource();
  return s;
}

function readableFor(state: ConnState): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buf = new Uint8Array(STREAM_CHUNK);
      try {
        const n = await state.read(buf);
        if (n === null) {
          state.tryClose();
          controller.close();
        } else {
          controller.enqueue(buf.subarray(0, n));
        }
      } catch (err) {
        controller.error(err);
        state.tryClose();
      }
    },
    cancel() {
      state.tryClose();
    },
  });
}

function writableFor(state: ConnState): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    async write(chunk, controller) {
      try {
        let off = 0;
        while (off < chunk.byteLength) off += await state.write(chunk.subarray(off));
      } catch (err) {
        controller.error(err);
        state.tryClose();
      }
    },
    close() {
      state.tryClose();
    },
    abort() {
      state.tryClose();
    },
  });
}

export class Conn {
  /** @internal Use `Deno.connect`/`Deno.listen`; not constructible by callers. */
  constructor(state: ConnState) {
    states.set(this, state);
  }

  get remoteAddr(): Addr {
    return stateOf(this).remote;
  }

  get localAddr(): Addr {
    return stateOf(this).local;
  }

  write(p: Uint8Array): Promise<number> {
    return stateOf(this).write(p);
  }

  read(p: Uint8Array): Promise<number | null> {
    return stateOf(this).read(p);
  }

  close(): void {
    stateOf(this).close();
  }

  closeWrite(): Promise<null> {
    return stateOf(this).closeWrite();
  }

  get readable(): ReadableStream<Uint8Array> {
    const s = stateOf(this);
    return (s.readable ??= readableFor(s));
  }

  get writable(): WritableStream<Uint8Array> {
    const s = stateOf(this);
    return (s.writable ??= writableFor(s));
  }

  ref(): void {
    stateOf(this).ref();
  }

  unref(): void {
    stateOf(this).unref();
  }

  [Symbol.dispose](): void {
    stateOf(this).tryClose();
  }
}

export class TcpConn extends Conn {
  setNoDelay(noDelay = true): void {
    const s = stateOf(this);
    if (s.closed) throw badResource();
    s.socket.setNoDelay(noDelay);
  }

  setKeepAlive(keepAlive = true): void {
    const s = stateOf(this);
    if (s.closed) throw badResource();
    s.socket.setKeepAlive(keepAlive);
  }
}

export class UnixConn extends Conn {}

export class TlsConn extends Conn {
  handshake(): Promise<{ alpnProtocol: string | null }> {
    return stateOf(this).handshake();
  }
}

/** TCP address of one end of a socket, as Deno reports it. */
export function tcpAddr(address: string | undefined, port: number | undefined): NetAddr {
  // Deno builds TCP addresses in Rust: null-prototype objects (Unix ones are
  // ordinary objects).
  const addr = Object.create(null) as NetAddr;
  addr.hostname = address ?? "";
  addr.port = port ?? 0;
  addr.transport = "tcp";
  return addr;
}

export function newTcpConn(socket: Socket): TcpConn {
  const state = new ConnState(
    socket,
    "tcp",
    tcpAddr(socket.localAddress, socket.localPort),
    tcpAddr(socket.remoteAddress, socket.remotePort),
  );
  return new TcpConn(state);
}

export function newUnixConn(socket: Socket, local: string | null, remote: string | null): UnixConn {
  const state = new ConnState(
    socket,
    "unix",
    { transport: "unix", path: local },
    { transport: "unix", path: remote },
  );
  return new UnixConn(state);
}

export function newTlsConn(socket: TLSSocket, local: Addr, remote: Addr, isServer: boolean): TlsConn {
  return new TlsConn(new ConnState(socket, "tls", local, remote, isServer));
}
