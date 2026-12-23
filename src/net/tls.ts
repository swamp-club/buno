/**
 * `Deno.connectTls`, `Deno.listenTls`, `Deno.startTls` and
 * `Deno.TlsListener` over `node:tls` (B12).
 *
 * Every TLS conn is a raw TCP socket wrapped in a `TLSSocket`, on both
 * ends, so that `connectTls`/`startTls`/`accept()` resolve before the
 * handshake (Deno's handshake is lazy and its failures surface on
 * `handshake()`, `read()` and `write()`), and so that a server sees a
 * conn even when the handshake later fails (`tls.Server` would drop it).
 *
 * Measured on Deno 2.9.8:
 * - `connectTls` defaults to `hostname: "127.0.0.1"`; a hostname that is
 *   neither an IP address nor a valid DNS name rejects `TypeError`
 *   "Invalid hostname: '<name>'". `cert` without `key` (or the reverse) is a
 *   `TypeError`. `caCerts` add to the default roots.
 * - `listenTls` requires `cert` and `key` (`TypeError` "A key and
 *   certificate are required for `Deno.listenTls`"), only supports tcp
 *   (`TypeError` "Unsupported transport: '<t>'"), and defaults to
 *   `hostname: "0.0.0.0"`.
 * - PEM errors are `InvalidData`: no PEM block → "No certificates found in
 *   certificate data" / "No keys found in key data"; a block that is not
 *   base64, or is cut short → "Unable to decode certificate" / "Unable to
 *   decode key"; the same in `caCerts` → "Unable to add pem file to
 *   certificate store: <reason>".
 * - Base64 that decodes to no certificate or key is a plain `Error`, as is a
 *   key that does not match (`verifyKeyPair`). `connectTls` reports these
 *   after connecting, the PEM errors before. Since 2.9.9 (rustls 0.23.48)
 *   nonzero trailing bits and inner whitespace count as base64.
 * - `startTls` on a conn with a pending read rejects `Busy` "TCP stream is
 *   currently in use"; either way the TCP conn is consumed (later use
 *   throws `BadResource`).
 * - `unsafelyDisableHostnameVerification` skips the name check only.
 */

import type { KeyObject, X509Certificate } from "node:crypto";
import type { Socket } from "node:net";
import type * as tls from "node:tls";
import { Busy, InvalidData } from "../errors.ts";
import { type Addr, badResource, stateOf, type TcpConn, type TlsConn, newTlsConn, tcpAddr } from "./conn.ts";
import { checkHostSyntax, connectTcpSocket, Listener, ListenerState, listenTcpServer, validatePort, validatePortRange } from "./tcp.ts";

// Required, not imported: `bun build` (and `--compile`) hoists the static
// builtin imports of a lazily required module to the top of the bundle, so
// node:net and node:tls would load at startup; a require() stays inside the
// module's lazy initializer (scripts/bench-startup.ts checks the bundle).
const { isIP } = require("node:net") as typeof import("node:net");
const nodeTls = require("node:tls") as typeof tls;

export interface ConnectTlsOptions {
  port: number;
  hostname?: string;
  transport?: "tcp";
  caCerts?: string[];
  alpnProtocols?: string[];
  cert?: string;
  key?: string;
  unsafelyDisableHostnameVerification?: boolean;
}

export interface ListenTlsOptions {
  port?: number;
  hostname?: string;
  transport?: "tcp";
  cert?: string;
  key?: string;
  alpnProtocols?: string[];
  reusePort?: boolean;
}

export interface StartTlsOptions {
  hostname?: string;
  caCerts?: string[];
  alpnProtocols?: string[];
  unsafelyDisableHostnameVerification?: boolean;
}

interface PemBlock {
  label: string;
  body: string;
}

/** The labels rustls knows; it skips any other block, whatever that holds. */
const PEM_LABELS = new Set([
  "CERTIFICATE", "PUBLIC KEY", "RSA PRIVATE KEY", "PRIVATE KEY", "EC PRIVATE KEY", "X509 CRL", "CERTIFICATE REQUEST",
]);

/** rustls's error for base64 it does not decode: padding is optional, but complete when present. */
function base64Error(body: string): string | undefined {
  const other = /[^A-Za-z0-9+/=]/u.exec(body)?.[0];
  if (other !== undefined) return `InvalidCharacter(${Buffer.from(other)[0]})`;
  if (/=[^=]/.test(body)) return "PrematurePadding";
  const complete = body.endsWith("=") ? body.length % 4 === 0 && !body.endsWith("===") : body.length % 4 !== 1;
  return complete ? undefined : "InvalidTrailingPadding";
}

/**
 * The PEM blocks of `text`, read by line as rustls does. One that is cut short
 * or does not decode is `InvalidData`, with the `message` for rustls's reason.
 */
function pemBlocks(text: string, message: (reason: string) => string): PemBlock[] {
  const blocks: PemBlock[] = [];
  let open: PemBlock | undefined;
  const cutShort = () => new InvalidData(message(`section end ${JSON.stringify(open!.label)} missing`));
  for (const line of String(text).split(/[\r\n]/)) {
    if (open && line.startsWith(`-----END ${open.label}-----`)) {
      if (PEM_LABELS.has(open.label)) {
        const reason = base64Error(open.body);
        if (reason !== undefined) throw new InvalidData(message(reason));
        blocks.push(open);
      }
      open = undefined;
    } else if (line.startsWith("-----BEGIN ")) {
      if (open) throw cutShort();
      const label = /^-----BEGIN (.*[^-])----- *$/.exec(line)?.[1];
      if (label === undefined) throw new InvalidData(message(`illegal section start: ${JSON.stringify(`${line}\n`)}`));
      open = { label, body: "" };
    } else if (open) {
      open.body += line.replace(/\s+/g, "");
    }
  }
  if (open) throw cutShort();
  return blocks;
}

/** The block with canonical base64, which is all BoringSSL reads. */
function toPem({ label, body }: PemBlock): string {
  return `-----BEGIN ${label}-----\n${Buffer.from(body, "base64").toString("base64")}\n-----END ${label}-----\n`;
}

interface KeyPair {
  /** One PEM text per certificate, leaf first. */
  certs: string[];
  key: string;
}

/** Reads a PEM pair as rustls does, with Deno's messages; `verifyKeyPair` checks the contents. */
export function loadKeyPair(cert: string, key: string): KeyPair {
  const certs = pemBlocks(cert, () => "Unable to decode certificate").filter((b) => b.label === "CERTIFICATE");
  if (certs.length === 0) throw new InvalidData("No certificates found in certificate data");
  const blocks = pemBlocks(key, () => "Unable to decode key");
  // Deno looks for all of one kind before the next.
  const keys = ["RSA PRIVATE KEY", "PRIVATE KEY", "EC PRIVATE KEY"].flatMap((label) => blocks.filter((b) => b.label === label));
  if (keys.length === 0) throw new InvalidData("No keys found in key data");
  return { certs: certs.map(toPem), key: toPem(keys[0]!) };
}

function parseCert(pem: string): X509Certificate | undefined {
  try {
    return new (require("node:crypto") as typeof import("node:crypto")).X509Certificate(pem);
  } catch {
    return undefined;
  }
}

/**
 * rustls's checks on a loaded pair, in its order: the key, the leaf
 * certificate, then whether they match. Returns what node:tls needs. rustls
 * never parses the rest of the chain; BoringSSL does, so certificates it
 * would refuse are left out.
 */
export function verifyKeyPair({ certs, key }: KeyPair): { cert: string; key: string } {
  let privateKey: KeyObject;
  try {
    privateKey = (require("node:crypto") as typeof import("node:crypto")).createPrivateKey(key);
  } catch {
    throw new Error("unexpected error: failed to parse private key as RSA, ECDSA, or EdDSA");
  }
  const leaf = parseCert(certs[0]!);
  if (!leaf) throw new Error("invalid peer certificate: BadEncoding");
  if (!leaf.checkPrivateKey(privateKey)) throw new Error("keys may not be consistent: KeyMismatch");
  return { cert: certs.filter((c, i) => i === 0 || parseCert(c)).join(""), key };
}

/** The certificates of `caCerts` as BoringSSL reads them, with Deno's errors. A string without any adds none. */
export function readCaCerts(caCerts: readonly string[]): string[] {
  const blocks = caCerts.flatMap((text) => pemBlocks(text, (reason) => `Unable to add pem file to certificate store: ${reason}`));
  return blocks.filter((b) => b.label === "CERTIFICATE").map((block) => {
    const pem = toPem(block);
    if (!parseCert(pem)) throw new Error("invalid peer certificate: BadEncoding");
    return pem;
  });
}

/** A certificate and key come together, for `api`. */
function checkPairGiven(options: { cert?: string; key?: string }, api: string): void {
  if (options.cert !== undefined && options.key === undefined) {
    throw new TypeError(`If \`cert\` is specified, \`key\` must be specified as well for \`${api}\``);
  }
  if (options.key !== undefined && options.cert === undefined) {
    throw new TypeError(`If \`key\` is specified, \`cert\` must be specified as well for \`${api}\``);
  }
}

/** rustls `ServerName` validation: an IP address or a syntactically valid DNS name. */
function checkHostname(hostname: string): void {
  if (isIP(hostname) || isIP(hostname.replace(/^\[|\]$/g, ""))) return;
  const name = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  const labels = name.split(".");
  const ok = name.length > 0 && name.length <= 253 &&
    labels.every((l) => /^[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/.test(l)) &&
    !/^[0-9]+$/.test(labels[labels.length - 1]!);
  if (!ok) throw new TypeError(`Invalid hostname: '${hostname}'`);
}

function rootsWith(caCerts: string[] | undefined): string[] | undefined {
  const own = readCaCerts(caCerts ?? []);
  if (own.length === 0) return undefined;
  // Deno adds caCerts to its default roots; Node's `ca` replaces them. The
  // default set includes NODE_EXTRA_CA_CERTS, which `rootCertificates` omits.
  const defaults = (nodeTls as { getCACertificates?: (type?: string) => string[] }).getCACertificates?.("default") ??
    nodeTls.rootCertificates;
  return [...defaults, ...own];
}

function secureContextError(err: unknown): InvalidData {
  return new InvalidData((err as Error)?.message ?? String(err));
}

/** Wraps a connected client socket in TLS (handshake starts, resolves lazily). */
function clientTls(
  socket: Socket,
  hostname: string,
  options: { caCerts?: string[]; alpnProtocols?: string[]; cert?: string; key?: string; unsafelyDisableHostnameVerification?: boolean },
): TlsConn {
  const local = tcpAddr(socket.localAddress, socket.localPort);
  const remote = tcpAddr(socket.remoteAddress, socket.remotePort);
  const bare = hostname.replace(/^\[|\]$/g, "");
  let ca: string[] | undefined;
  try {
    ca = rootsWith(options.caCerts);
  } catch (err) {
    socket.destroy();
    throw err;
  }
  let tlsSocket: tls.TLSSocket;
  try {
    tlsSocket = nodeTls.connect({
      socket,
      host: bare,
      servername: isIP(bare) ? undefined : bare,
      ca,
      cert: options.cert,
      key: options.key,
      ALPNProtocols: options.alpnProtocols,
      rejectUnauthorized: true,
      allowHalfOpen: true,
      ...(options.unsafelyDisableHostnameVerification ? { checkServerIdentity: () => undefined } : {}),
    } as tls.ConnectionOptions);
  } catch (err) {
    socket.destroy();
    throw secureContextError(err);
  }
  tlsSocket.on("error", () => {});
  return newTlsConn(tlsSocket, local, remote, false);
}

export async function connectTls(options: ConnectTlsOptions): Promise<TlsConn> {
  const hostname = options.hostname ?? "127.0.0.1";
  const port = validatePortRange(options.port);
  if (options.transport !== undefined && options.transport !== "tcp") {
    throw new TypeError(`Unsupported transport: '${options.transport}'`);
  }
  // Deno names an empty hostname "localhost" for TLS; the TCP connect then
  // rejects it (URIError "invalid empty host").
  const serverName = hostname === "" ? "localhost" : hostname;
  // The FQDN check comes first: a hostname with a character no FQDN has is a `URIError`.
  checkHostSyntax(serverName);
  checkHostname(serverName);
  checkPairGiven(options, "Deno.connectTls");
  const pair = options.cert !== undefined ? loadKeyPair(options.cert, options.key!) : undefined;
  const socket = await connectTcpSocket(hostname, port);
  if (!pair) return clientTls(socket, serverName, options);
  let verified: { cert: string; key: string };
  try {
    verified = verifyKeyPair(pair);
  } catch (err) {
    socket.destroy();
    throw err;
  }
  return clientTls(socket, serverName, { ...options, ...verified });
}

export async function startTls(conn: TcpConn, options: StartTlsOptions = {}): Promise<TlsConn> {
  const state = stateOf(conn);
  if (state.closed) throw badResource();
  // Deno 2.9.8 treats an empty hostname as "localhost" (measured).
  const hostname = (options.hostname ?? "127.0.0.1") || "localhost";
  if (state.hasPendingRead()) {
    state.consume();
    throw new Busy("TCP stream is currently in use");
  }
  checkHostname(hostname);
  const socket = state.detach();
  return clientTls(socket, hostname, options);
}

export class TlsListener extends Listener<TlsConn> {
  override accept(): Promise<TlsConn> {
    return super.accept();
  }
}

export function listenTls(options: ListenTlsOptions): TlsListener {
  checkPairGiven(options, "Deno.listenTls");
  if (options.cert === undefined || options.key === undefined) {
    throw new TypeError("A key and certificate are required for `Deno.listenTls`");
  }
  const transport = options.transport ?? "tcp";
  if (transport !== "tcp") throw new TypeError(`Unsupported transport: '${transport}'`);
  const pair = verifyKeyPair(loadKeyPair(options.cert, options.key));
  let secureContext: tls.SecureContext;
  try {
    secureContext = nodeTls.createSecureContext(pair);
  } catch (err) {
    throw secureContextError(err);
  }
  const port = validatePort(options.port ?? 0);
  const { server, addr } = listenTcpServer(options.hostname ?? "0.0.0.0", port, !!options.reusePort);
  const alpn = options.alpnProtocols;
  const makeConn = (socket: Socket) => {
    const local: Addr = tcpAddr(socket.localAddress, socket.localPort);
    const remote: Addr = tcpAddr(socket.remoteAddress, socket.remotePort);
    // A connection reset while it waited to be accepted: a TLSSocket over it
    // would never emit anything, so the conn reports the raw socket's failure.
    if (socket.destroyed) return newTlsConn(socket as tls.TLSSocket, local, remote, true);
    const tlsSocket = new nodeTls.TLSSocket(socket, {
      isServer: true,
      secureContext,
      ALPNProtocols: alpn,
      requestCert: false,
    } as tls.TLSSocketOptions);
    tlsSocket.on("error", () => {});
    return newTlsConn(tlsSocket, local, remote, true);
  };
  return new TlsListener(new ListenerState(server, addr, makeConn, "Another accept task is ongoing"));
}
