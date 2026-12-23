/**
 * Request methods Bun (1.4) does not know, such as Vault's `LIST`.
 *
 * Bun's `Request` and `fetch` turn a method they do not know into `GET`, and
 * `Bun.serve` closes a connection that sends one before any JavaScript runs.
 * Deno takes any token as a method: it upper-cases `DELETE`, `GET`, `HEAD`,
 * `OPTIONS`, `POST` and `PUT`, keeps others as written (`patch` too), and
 * refuses `CONNECT`, `TRACE` and `TRACK`.
 *
 * - A `Request` with such a method is a native one with the method
 *   `CARRIER_METHOD`, and with a `method` (and `clone`) of its own.
 * - `fetch` sends it through `node:http` (direct_tcp.ts).
 * - A `Deno.serve` server of this very process (and thread) can still be
 *   sent one: `fetch` uses `CARRIER_METHOD` and names the real method in
 *   `METHOD_HEADER`, behind a random token only this process knows, and the
 *   server puts it back before the handler sees the request.
 *
 * Known differences: a request with such a method from anywhere else never
 * reaches a `Deno.serve` handler, and `console.log(request)` names
 * `CARRIER_METHOD`.
 */

/** A method Bun knows and that, like any custom one, may have a body. */
export const CARRIER_METHOD = "REPORT";
export const METHOD_HEADER = "x-buno-method";

/** The methods Bun keeps (`node:http`'s `METHODS`). */
const BUN_METHODS: ReadonlySet<string> = new Set([
  "ACL", "BIND", "CHECKOUT", "CONNECT", "COPY", "DELETE", "GET", "HEAD", "LINK", "LOCK", "M-SEARCH", "MERGE",
  "MKACTIVITY", "MKCALENDAR", "MKCOL", "MOVE", "NOTIFY", "OPTIONS", "PATCH", "POST", "PROPFIND", "PROPPATCH", "PURGE",
  "PUT", "QUERY", "REBIND", "REPORT", "SEARCH", "SOURCE", "SUBSCRIBE", "TRACE", "UNBIND", "UNLINK", "UNLOCK",
  "UNSUBSCRIBE",
]);
const NORMALIZED: ReadonlySet<string> = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);
const FORBIDDEN: ReadonlySet<string> = new Set(["CONNECT", "TRACE", "TRACK"]);
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** `method` as Deno sends it; throws Deno's errors for one it refuses. */
export function normalizeMethod(method: unknown): string {
  const text = `${method}`;
  if (!TOKEN.test(text)) throw new TypeError("Method is not valid");
  const upper = text.toUpperCase();
  if (FORBIDDEN.has(upper)) throw new TypeError("Method is forbidden");
  return NORMALIZED.has(upper) ? upper : text;
}

export function isCustomMethod(normalized: string): boolean {
  return !BUN_METHODS.has(normalized);
}

const customMethods = new WeakMap<Request, string>();

/** The inherited `clone` (a subclass may have its own), whose copy keeps the custom method. */
function clone(this: Request): Request {
  const copy = (Object.getPrototypeOf(this) as Request).clone.call(this) as Request;
  const method = customMethods.get(this);
  return method === undefined || copy.method !== CARRIER_METHOD ? copy : withMethod(copy, method);
}

/** Gives the native `request` the custom `method`. */
export function withMethod(request: Request, method: string): Request {
  customMethods.set(request, method);
  // The getter on `Request.prototype` cannot be replaced.
  Object.defineProperty(request, "method", { value: method, configurable: true });
  Object.defineProperty(request, "clone", { value: clone, configurable: true, writable: true });
  return request;
}

/**
 * The method a request made from `input` and `init` has, as Deno sends it: the
 * one `init` gives, else a custom one of `input`. Undefined without either.
 * Throws for a method Deno refuses.
 */
export function methodOf(input: unknown, init: { method?: unknown } | null | undefined): string | undefined {
  const given = init?.method;
  return given === undefined ? customMethods.get(input as Request) : normalizeMethod(given);
}

// ---------------------------------------------------------------------------
// Handing a custom method to a server of this process

export interface LocalServer {
  hostname: string;
  port: number;
  tls: boolean;
}

const localServers = new Set<LocalServer>();
let token: string | undefined;

/** Records a listening server; returns the function to call when it stops listening. */
export function addLocalServer(server: LocalServer): () => void {
  localServers.add(server);
  return () => {
    localServers.delete(server);
  };
}

const isLoopback4 = (host: string) => /^127\.\d+\.\d+\.\d+$/.test(host);

/** Whether `host` is an address of this machine's network interfaces, in the form a URL has it. */
function isOwnAddress(host: string): boolean {
  if (!/^[\d.]+$|:/.test(host)) return false;
  const { networkInterfaces } = require("node:os") as typeof import("node:os");
  return Object.values(networkInterfaces()).some((addresses) => addresses?.some((a) => a.address === host));
}

/**
 * The address at which a connection to `hostname:port` is sure to reach a
 * server of this process, or undefined. `localhost` may name either loopback
 * address, and another process can have the port on the other one, so the
 * address itself is returned.
 */
export function localServerAddress(hostname: string, port: number, tls: boolean): string | undefined {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  for (const s of localServers) {
    if (s.port !== port || s.tls !== tls) continue;
    if (host === s.hostname) return s.hostname === "0.0.0.0" ? "127.0.0.1" : s.hostname === "::" ? "::1" : s.hostname;
    if (host === "localhost") {
      if (s.hostname === "::1" || s.hostname === "::") return "::1";
      if (s.hostname === "0.0.0.0") return "127.0.0.1";
      if (isLoopback4(s.hostname)) return s.hostname;
    }
    if (isLoopback4(host) && (s.hostname === "0.0.0.0" || s.hostname === "::")) return host;
    if (host === "::1" && s.hostname === "::") return host;
    if ((s.hostname === "::" || (s.hostname === "0.0.0.0" && !host.includes(":"))) && isOwnAddress(host)) return host;
  }
  return undefined;
}

/** The header value that carries `method` to a server of this process. */
export function methodHeader(method: string): string {
  return `${token ??= crypto.randomUUID()} ${method}`;
}

/** Puts back the method of a request `fetch` handed over; leaves any other request alone. */
export function restoreMethod(request: Request): void {
  const value = request.headers.get(METHOD_HEADER);
  if (value === null || token === undefined || !value.startsWith(`${token} `)) return;
  request.headers.delete(METHOD_HEADER);
  withMethod(request, value.slice(token.length + 1));
}
