/**
 * `new WebSocket(url, { headers, client, protocols })` (B3):
 * `installDenoGlobal({ patchWebSocket: true })` replaces
 * `globalThis.WebSocket` with a `Proxy` of the native constructor, so
 * `instanceof`, the prototype, the static constants and subclassing all stay
 * native. Bun's constructor already takes `{ headers, protocols, tls, proxy }`;
 * the wrapper translates `client`:
 * - `caCerts`/`cert`/`key` → `tls` (roots kept, as for `fetch`);
 * - an HTTP(S) proxy → `proxy` (Bun tunnels with `CONNECT` for both schemes);
 * - direct TCP → the endpoint in the URL and the original authority as
 *   `Host` (B3: a caller-supplied `Host` reaches the server), with the
 *   socket's `url` still the requested one;
 * - Unix, SOCKS5 and vsock proxies → `NotSupported`.
 * Every socket starts with `binaryType` "blob", Deno's default (Bun's is
 * "nodebuffer").
 * A socket that fails to connect reports Deno's error and close code 0
 * (`http/network_errors.ts`) in place of Bun's text and 1006. So does one
 * whose connection breaks off later, for which Bun has no `error` event.
 * Bun's `WebSocket` ignores `HTTP_PROXY`/`HTTPS_PROXY`, which Deno honors
 * (measured), so for a socket without a client proxy the wrapper resolves
 * them (and `NO_PROXY`) itself.
 *
 * Known difference (B3): when the client offers subprotocols and the
 * server selects none, Deno opens with `protocol === ""` while Bun fails the
 * handshake ("Missing client protocol").
 */

import { NotSupported } from "../errors.ts";
import { checkSupported, clientSettings, type HttpClient, urlBasicAuth } from "../http/client.ts";

interface DenoWebSocketOptions {
  headers?: ConstructorParameters<typeof Headers>[0];
  protocols?: string | string[];
  client?: HttpClient;
}

let installed: {
  previous: PropertyDescriptor | undefined;
  patched: typeof WebSocket;
  nativeClose: WebSocket["close"];
  nativeTerminate: WebSocket["terminate"];
} | undefined;

/**
 * An environment variable, upper-case name first. An empty value counts as
 * unset, as in Deno (measured): `HTTPS_PROXY=` leaves `https_proxy` and
 * `ALL_PROXY` in effect.
 */
function env(name: string): string | undefined {
  return process.env[name] || process.env[name.toLowerCase()] || undefined;
}

/** An IPv4 or IPv6 address as bytes (4 or 16), or `undefined` for anything else. */
function ipBytes(text: string): number[] | undefined {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    const parts = text.split(".").map(Number);
    return parts.every((n) => n <= 255) ? parts : undefined;
  }
  if (!text.includes(":")) return undefined;
  let canonical: string;
  try {
    // URL canonicalizes IPv6 to hex groups (an embedded IPv4 tail included).
    canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const [head = "", tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.length !== 8) return undefined;
  return groups.flatMap((g) => {
    const n = parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
}

/** Whether `host` (an IP address) is in the network `addr/prefix`. */
export function inNetwork(host: string, addr: string, prefix: string): boolean {
  const h = ipBytes(host);
  const net = ipBytes(addr);
  const bitsLen = Number(prefix);
  if (!h || !net || h.length !== net.length || !/^\d+$/.test(prefix) || bitsLen > h.length * 8) return false;
  for (let bit = 0; bit < bitsLen; bit++) {
    const mask = 0x80 >> (bit % 8);
    if ((h[bit >> 3]! & mask) !== (net[bit >> 3]! & mask)) return false;
  }
  return true;
}

function noProxy(url: URL): boolean {
  const list = env("NO_PROXY");
  if (!list) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  for (let entry of list.split(",")) {
    entry = entry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    // An IP network (`10.0.0.0/8`, `fd00::/8`), which Deno's NO_PROXY handling accepts.
    const slash = entry.indexOf("/");
    if (slash !== -1) {
      if (inNetwork(host, entry.slice(0, slash).replace(/^\[|\]$/g, ""), entry.slice(slash + 1))) return true;
      continue;
    }
    // Drop a port (`host:80`, `[::1]:80`), but not the last group of a bare IPv6 address (`::1`).
    if (entry.startsWith("[")) entry = entry.replace(/^\[([^\]]*)\](?::\d+)?$/, "$1");
    else if (entry.indexOf(":") === entry.lastIndexOf(":")) entry = entry.replace(/:\d+$/, "");
    if (entry.startsWith("*.")) entry = entry.slice(1);
    if (entry.startsWith(".")) {
      if (host.endsWith(entry) || host === entry.slice(1)) return true;
    } else if (host === entry || host.endsWith(`.${entry}`)) {
      return true;
    }
  }
  return false;
}

/**
 * The environment proxy Deno would use for a WebSocket URL, if any, as a URL
 * Bun's `proxy` option takes. Deno reads a value without a scheme
 * (`proxy.corp:3128`) as an HTTP proxy, and Bun's constructor would throw
 * on it. Bun tunnels only through HTTP(S) proxies, so a SOCKS one (which
 * Deno uses) is left out and the socket connects directly, as Bun's `fetch`
 * does with `ALL_PROXY`; a constructor that throws for every socket would be
 * worse.
 */
export function environmentProxy(url: URL): string | undefined {
  const value = url.protocol === "wss:" || url.protocol === "https:"
    ? env("HTTPS_PROXY") ?? env("ALL_PROXY")
    : env("HTTP_PROXY") ?? env("ALL_PROXY");
  if (!value || noProxy(url)) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  let proxy: URL;
  try {
    proxy = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") return undefined;
  return withScheme;
}

function isOptionsObject(v: unknown): v is DenoWebSocketOptions {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(Symbol.iterator in (v as object));
}

/**
 * The constructor arguments for Bun, and the `url` the socket reports when
 * it differs from the one Bun connects to (a direct-TCP client).
 */
function translate(urlArg: unknown, second: unknown): [string | URL, unknown, string?] {
  // A template literal, not `String()`: a Symbol throws a `TypeError`, as in Deno.
  const href = urlArg instanceof URL ? urlArg.href : `${urlArg}`;
  let url: URL;
  try {
    url = new URL(href, (globalThis as { location?: { href: string } }).location?.href);
  } catch {
    // Deno's `DOMException` ("SyntaxError"), not URL's `TypeError`; Bun
    // throws a plain `SyntaxError` ("Invalid url for WebSocket …").
    throw new DOMException(`Invalid URL: '${href}'`, "SyntaxError");
  }
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new DOMException(`Only ws & wss schemes are allowed in a WebSocket URL: received ${url.protocol}`, "SyntaxError");
  }
  const opts: Record<string, unknown> = {};
  let headers: Headers | undefined;
  let settings: ReturnType<typeof clientSettings> | undefined;
  if (isOptionsObject(second)) {
    if (second.protocols !== undefined) opts.protocols = second.protocols;
    if (second.headers !== undefined) headers = new Headers(second.headers);
    if (second.client !== undefined && second.client !== null) {
      settings = clientSettings(second.client);
      checkSupported(settings);
      if (settings.unix !== undefined) throw new NotSupported("WebSocket over a Unix socket client is not supported by buno");
      if (settings.tls) opts.tls = { ...settings.tls };
      if (settings.proxy) opts.proxy = settings.proxy;
    }
  } else if (typeof second === "string" || (typeof second === "object" && second !== null)) {
    // Deno takes anything else, `null` too, for no options.
    opts.protocols = second;
  }
  // Deno sends URL credentials as Basic auth and strips them from `url`.
  let plainUrl = urlArg instanceof URL ? urlArg : String(urlArg);
  const auth = urlBasicAuth(url);
  if (auth !== undefined) {
    headers ??= new Headers();
    if (!headers.has("authorization")) headers.set("authorization", auth);
    url.username = "";
    url.password = "";
    plainUrl = url.href;
  }
  if (settings?.direct) {
    // Direct TCP: connect to the endpoint, name the original authority.
    headers ??= new Headers();
    headers.set("host", url.host);
    opts.headers = headers;
    const host = settings.direct.hostname.includes(":") ? `[${settings.direct.hostname}]` : settings.direct.hostname;
    if (url.protocol === "wss:") opts.tls = { ...(opts.tls as object), serverName: url.hostname };
    return [`${url.protocol}//${host}:${settings.direct.port}${url.pathname}${url.search}`, opts, url.href];
  }
  if (opts.proxy === undefined) {
    const proxy = environmentProxy(url);
    if (proxy) opts.proxy = proxy;
  }
  if (headers) opts.headers = headers;
  // The plain `(url, protocols)` form when there is nothing else to pass.
  const keys = Object.keys(opts);
  if (keys.length === 0) return [plainUrl, undefined];
  if (keys.length === 1 && keys[0] === "protocols") return [plainUrl, opts.protocols];
  return [url.href, opts];
}

/** The sockets `close()` was called on. */
const closing = new WeakSet<WebSocket>();
/** Those Bun's own `terminate()` was called on. */
const terminated = new WeakSet<WebSocket>();

function setOn(event: Event, values: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(event, name, { value, enumerable: true, configurable: true });
  }
}

/**
 * Gives the `error` event of a socket that fails to connect Deno's `message`
 * and `error`, and the `close` event of a connection that fails Deno's code 0
 * (Bun: 1006), after an `error` event if there was none. One that ends without
 * an answer to `close()` closes cleanly, without a code; one ended by Bun's own
 * `terminate()` closes as in Bun. These are the socket's first listeners, and
 * capturing ones (which run before the others), so every later one, and
 * `onerror`/`onclose`, sees the new values. Events the caller dispatches on the
 * socket are left alone.
 */
function reportFailures(socket: WebSocket): void {
  let opened = false;
  let failed = false;
  socket.addEventListener("open", (event) => {
    if (event.isTrusted) opened = true;
  }, true);
  socket.addEventListener("error", (event) => {
    if (!event.isTrusted) return;
    failed = true;
    if (opened) return;
    const { webSocketError } = require("../http/network_errors.ts") as typeof import("../http/network_errors.ts");
    const { message, error } = event as ErrorEvent;
    setOn(event, webSocketError(message, error, socket.url));
  }, true);
  socket.addEventListener("close", (event) => {
    if (!event.isTrusted || (opened && (event.code !== 1006 || terminated.has(socket)))) return;
    if (opened && !failed) {
      if (closing.has(socket)) return setOn(event, { code: 1005, wasClean: true });
      const error = new Error("Unexpected EOF");
      socket.dispatchEvent(new ErrorEvent("error", { message: error.message, error }));
    }
    setOn(event, { code: 0 });
  }, true);
}

export function installWebSocketPatch(): void {
  if (installed) return;
  const g = globalThis as { WebSocket: typeof WebSocket };
  const previous = Object.getOwnPropertyDescriptor(g, "WebSocket");
  const native = g.WebSocket;
  const patched: typeof WebSocket = new Proxy(native, {
    construct(target, args: unknown[], newTarget): object {
      const [url, second, reportedUrl] = translate(args[0], args[1]);
      const ctorArgs = second === undefined ? [url] : [url, second];
      const socket = Reflect.construct(target, ctorArgs, newTarget === patched ? target : newTarget) as WebSocket;
      // Bun's default is "nodebuffer" (binary messages arrive as `Buffer`);
      // Deno's, and the standard's, is "blob".
      socket.binaryType = "blob";
      // A direct-TCP socket connects to the endpoint; `url` is the one asked for, as in Deno.
      if (reportedUrl !== undefined) {
        Object.defineProperty(socket, "url", { value: reportedUrl, enumerable: false, configurable: true });
      }
      reportFailures(socket);
      return socket;
    },
  });
  Object.defineProperty(g, "WebSocket", {
    value: patched,
    writable: true,
    enumerable: previous?.enumerable ?? false,
    configurable: true,
  });
  const { close: nativeClose, terminate: nativeTerminate } = native.prototype;
  native.prototype.close = function close(this: WebSocket, ...args: Parameters<WebSocket["close"]>) {
    nativeClose.apply(this, args);
    closing.add(this);
  };
  native.prototype.terminate = function terminate(this: WebSocket) {
    terminated.add(this);
    nativeTerminate.call(this);
  };
  installed = { previous, patched, nativeClose, nativeTerminate };
}

export function uninstallWebSocketPatch(): void {
  if (!installed) return;
  const g = globalThis as { WebSocket: typeof WebSocket };
  if (g.WebSocket === installed.patched) {
    if (installed.previous) Object.defineProperty(g, "WebSocket", installed.previous);
    else delete (g as Partial<typeof g>).WebSocket;
  }
  installed.patched.prototype.close = installed.nativeClose;
  installed.patched.prototype.terminate = installed.nativeTerminate;
  installed = undefined;
}
