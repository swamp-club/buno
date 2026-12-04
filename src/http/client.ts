/**
 * `Deno.createHttpClient` and `Deno.HttpClient` (item 46 §3.6, B2).
 *
 * A client holds its options and, once used, a `Bun.FetchSession`, which
 * gives it its own connection pool as in Deno and carries the TLS, proxy and
 * Unix-socket settings. Option mapping:
 * - `caCerts` → `tls.ca` *after* `tls.rootCertificates`: Bun's `ca` replaces
 *   the default roots, Deno's adds to them (B2, measured).
 * - `cert`/`key` → `tls.cert`/`tls.key`.
 * - `proxy: { url, basicAuth }` → `proxy: { url, headers: {
 *   "Proxy-Authorization" } }`.
 * - `proxy: { transport: "unix", path }` → `unix`.
 * - `proxy: { transport: "tcp", hostname, port }` → `direct_tcp.ts`.
 * - `poolIdleTimeout` (ms) / `poolMaxIdlePerHost` → the session's
 *   `keepAlive.idleTimeout` (s) / `maxIdleSockets`; `poolIdleTimeout: false`
 *   disables the idle timeout (Deno's d.ts), so idle sockets stay pooled for
 *   Bun's longest timeout.
 * - `http1`/`http2`: Bun's `fetch` speaks HTTP/1.1, so `{ http1: true, http2:
 *   false }` is native and HTTP/2-only is not reproduced (Tier 3).
 * - `localAddress` and `allowHost` are accepted and not enforced (Bun always
 *   sends a caller-supplied `Host`).
 * - SOCKS5 and vsock proxies are accepted (as Deno does) and reject with
 *   `NotSupported` when used.
 *
 * Measured on Deno 2.9.8: `new Deno.HttpClient()` constructs; a second
 * `close()`, or a request through a closed client, throws `BadResource("Bad
 * resource ID")`, while `[Symbol.dispose]()` after `close()` does not;
 * `cert` without `key` throws `TypeError("If `cert` is specified, `key` must
 * be specified as well for `Deno.createHttpClient`")`; a proxy URL that does
 * not parse throws `URIError("relative URL without a base")`, a scheme other
 * than http/https/socks5/socks5h `TypeError("invalid proxy url")`, an unknown
 * transport `TypeError("Invalid value for 'proxy.transport' option:
 * \"<value>\"")`, a transport that does not match the URL's scheme
 * (`socks5` also takes `socks5h:`) `TypeError("The url passed into
 * 'proxy.url' has an invalid scheme for this transport.")`; certificate data
 * without a PEM certificate throws `InvalidData("No certificates found in
 * certificate data")`, key data without a PEM key `InvalidData("No keys found
 * in key data")`, and a key that does not match the certificate
 * `TypeError("keys may not be consistent: KeyMismatch")`.
 */

import { BadResource, InvalidData, NotSupported } from "../errors.ts";

export interface BasicAuth {
  username: string;
  password: string;
}

export type Proxy =
  | { transport?: "http" | "https" | "socks5" | "socks5h"; url: string; basicAuth?: BasicAuth }
  | { transport: "tcp"; hostname: string; port: number }
  | { transport: "unix"; path: string }
  | { transport: "vsock"; cid: number; port: number };

export interface CreateHttpClientOptions {
  caCerts?: string[];
  proxy?: Proxy;
  poolMaxIdlePerHost?: number;
  poolIdleTimeout?: number | false;
  http1?: boolean;
  http2?: boolean;
  allowHost?: boolean;
  localAddress?: string;
  cert?: string;
  key?: string;
}

/** What a request through a client needs (see `clientRequest`). */
export interface ClientSettings {
  session: Bun.FetchSession;
  tls: Record<string, unknown> | undefined;
  /** `proxy: { transport: "tcp" }`: the fixed endpoint. */
  direct: { hostname: string; port: number } | undefined;
  /** The proxy URL and headers for `WebSocket`, or `undefined`. */
  proxy: { url: string; headers?: Record<string, string> } | undefined;
  unix: string | undefined;
  unsupported: string | undefined;
}

interface ClientState {
  options: CreateHttpClientOptions;
  closed: boolean;
  settings: ClientSettings | undefined;
}

/**
 * Kept off the instance: the options hold the client key and proxy
 * credentials, which `console.log(client)` must not print (Deno shows
 * `HttpClient {}`).
 */
const clientStates = new WeakMap<object, ClientState>();

function stateOf(client: HttpClient): ClientState {
  return clientStates.get(client)!;
}

/**
 * A copy of the options deep enough that later changes to the caller's
 * objects do not reach the client: Deno reads them at creation, while the
 * settings here are built on first use.
 */
function snapshot(options: CreateHttpClientOptions | undefined): CreateHttpClientOptions {
  const o: CreateHttpClientOptions = { ...options };
  if (Array.isArray(o.caCerts)) o.caCerts = [...o.caCerts];
  if (o.proxy !== null && typeof o.proxy === "object") {
    const p = { ...o.proxy } as Record<string, unknown>;
    if (p.basicAuth !== null && typeof p.basicAuth === "object") p.basicAuth = { ...p.basicAuth };
    o.proxy = p as unknown as Proxy;
  }
  return o;
}

export class HttpClient {
  constructor(options?: CreateHttpClientOptions) {
    clientStates.set(this, { options: snapshot(options), closed: false, settings: undefined });
  }

  close(): void {
    const state = stateOf(this);
    if (state.closed) throw new BadResource("Bad resource ID");
    state.closed = true;
    try {
      state.settings?.session.close();
    } catch {
      // Already closed.
    }
  }

  [Symbol.dispose](): void {
    if (!stateOf(this).closed) this.close();
  }
}

const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);

/** `Bun.FetchSession`'s longest `keepAlive.idleTimeout`, in seconds. */
const MAX_IDLE_TIMEOUT_S = 14280;

/** `Deno.createHttpClient()`. */
export function createHttpClient(options?: CreateHttpClientOptions): HttpClient {
  options = snapshot(options);
  if (options.cert !== undefined && options.key === undefined) {
    throw new TypeError("If `cert` is specified, `key` must be specified as well for `Deno.createHttpClient`");
  }
  if (options.key !== undefined && options.cert === undefined) {
    throw new TypeError("If `key` is specified, `cert` must be specified as well for `Deno.createHttpClient`");
  }
  if (options.cert !== undefined) checkKeyPair(String(options.cert), String(options.key));
  const proxy = options.proxy as Record<string, unknown> | undefined;
  if (proxy) {
    const transport = proxy.transport;
    if (transport === undefined || transport === "http" || transport === "https" || transport === "socks5" || transport === "socks5h") {
      let url: URL;
      try {
        url = new URL(String(proxy.url));
      } catch {
        throw new URIError("relative URL without a base");
      }
      if (!PROXY_SCHEMES.has(url.protocol)) throw new TypeError("invalid proxy url");
      if (transport !== undefined && url.protocol !== `${transport}:` && !(transport === "socks5" && url.protocol === "socks5h:")) {
        throw new TypeError("The url passed into 'proxy.url' has an invalid scheme for this transport.");
      }
    } else if (transport !== "tcp" && transport !== "unix" && transport !== "vsock") {
      throw new TypeError(`Invalid value for 'proxy.transport' option: ${JSON.stringify(transport)}`);
    }
  }
  return new HttpClient(options);
}

/** Deno parses the PEM pair at creation: no certificate, no key, or a key that does not match. */
function checkKeyPair(cert: string, key: string): void {
  if (!/-----BEGIN [A-Z0-9 ]*CERTIFICATE-----/.test(cert)) {
    throw new InvalidData("No certificates found in certificate data");
  }
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(key)) throw new InvalidData("No keys found in key data");
  const crypto = require("node:crypto") as typeof import("node:crypto");
  let matches: boolean;
  try {
    matches = new crypto.X509Certificate(cert).checkPrivateKey(crypto.createPrivateKey(key));
  } catch {
    // Unparseable PEM bodies are left to the TLS handshake.
    return;
  }
  if (!matches) throw new TypeError("keys may not be consistent: KeyMismatch");
}

let rootCertificates: readonly string[] | undefined;
/**
 * The roots a connection trusts without `ca`: the bundled ones plus
 * `NODE_EXTRA_CA_CERTS` (and the system store when enabled), which
 * `tls.rootCertificates` leaves out.
 */
function defaultRoots(): readonly string[] {
  if (rootCertificates) return rootCertificates;
  const tls = require("node:tls") as typeof import("node:tls") & { getCACertificates?: (type?: string) => string[] };
  return (rootCertificates = tls.getCACertificates?.("default") ?? tls.rootCertificates);
}

/**
 * The fetch settings of a client, built on first use. Throws `BadResource`
 * for a closed client.
 */
export function clientSettings(client: HttpClient): ClientSettings {
  const state = typeof client === "object" && client !== null ? clientStates.get(client) : undefined;
  if (!state) throw new TypeError("Failed to execute 'fetch': 'client' is not a Deno.HttpClient");
  if (state.closed) throw new BadResource("Bad resource ID");
  if (state.settings) return state.settings;
  const o = state.options;

  let tls: Record<string, unknown> | undefined;
  if (o.caCerts?.length || o.cert !== undefined) {
    tls = {};
    if (o.caCerts?.length) tls.ca = [...defaultRoots(), ...o.caCerts];
    if (o.cert !== undefined) {
      tls.cert = o.cert;
      tls.key = o.key;
    }
  }

  let direct: ClientSettings["direct"];
  let proxy: ClientSettings["proxy"];
  let unix: string | undefined;
  let unsupported: string | undefined;
  const p = o.proxy as Record<string, unknown> | undefined;
  if (p) {
    if (p.transport === "tcp") {
      direct = { hostname: String(p.hostname), port: Number(p.port) };
    } else if (p.transport === "unix") {
      unix = String(p.path);
    } else if (p.transport === "vsock") {
      unsupported = "vsock proxies are not supported by buno";
    } else {
      const url = new URL(String(p.url));
      if (url.protocol === "socks5:" || url.protocol === "socks5h:") {
        unsupported = "SOCKS5 proxies are not supported by buno";
      } else {
        const auth = p.basicAuth as BasicAuth | undefined;
        // Base64 of the UTF-8 bytes, as Deno sends it (`btoa` rejects non-Latin-1 text).
        const token = auth && Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64");
        proxy = auth ? { url: url.href, headers: { "Proxy-Authorization": `Basic ${token}` } } : { url: url.href };
      }
    }
  }

  const init: Record<string, unknown> = {};
  if (tls) init.tls = tls;
  // Direct TCP ignores proxy environment variables, as Deno does.
  if (direct) init.proxy = false;
  else if (proxy) init.proxy = proxy;
  if (unix !== undefined) init.unix = unix;
  if (o.poolIdleTimeout !== undefined || o.poolMaxIdlePerHost !== undefined) {
    const keepAlive: Record<string, number> = {};
    // `false` turns the idle timeout off (it does not turn keep-alive off):
    // Bun has no unlimited timeout, so its longest (238 minutes) stands in.
    if (o.poolIdleTimeout === false) keepAlive.idleTimeout = MAX_IDLE_TIMEOUT_S;
    else if (typeof o.poolIdleTimeout === "number") keepAlive.idleTimeout = Math.max(1, Math.ceil(o.poolIdleTimeout / 1000));
    if (o.poolMaxIdlePerHost !== undefined) keepAlive.maxIdleSockets = o.poolMaxIdlePerHost;
    init.keepAlive = keepAlive;
  }
  const session = new Bun.FetchSession(init as Bun.FetchSessionInit);
  state.settings = { session, tls, direct, proxy, unix, unsupported };
  return state.settings;
}

/** Throws for a client whose proxy kind buno cannot use. */
export function checkSupported(settings: ClientSettings): void {
  if (settings.unsupported) throw new NotSupported(settings.unsupported);
}
