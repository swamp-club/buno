/**
 * `fetch(input, { client })`: `installDenoGlobal({
 * patchFetch: true })` wraps `globalThis.fetch`. Without `init.client` the
 * wrapper passes its arguments to the native `fetch`; with a `Deno.HttpClient` it
 * applies the client's settings (`http/client.ts`). Either way a network
 * error becomes Deno's `TypeError: fetch failed` (`http/network_errors.ts`).
 *
 * Invalid URLs: Deno rejects a URL it cannot parse with
 * `TypeError: Invalid URL: '<input>'` from `fetch()`, `new URL()` (adding
 * ` with base '<base>'`) and `new Request()`; Bun gives three other texts
 * without the input. The fetch wrapper checks the URL first (stringifying a
 * non-URL object, as Deno does), and `installDenoGlobal({ patchUrl: true })`
 * replaces `globalThis.URL` and `globalThis.Request` with function wrappers
 * that construct the native classes and only rewrite that error. The
 * prototype, statics, `instanceof`, `.constructor` and subclassing stay
 * native. (A `Proxy` would do the same at about 3 times the cost per
 * `new URL()`.)
 *
 * Known difference: `URL` from `node:url` stays Bun's (message
 * `Invalid URL`), and is not `===` to the global one. buno loads node:url
 * before the polyfill runs, and Bun fixes a builtin's ESM exports when it
 * first loads. `instanceof` works across the two, which share a prototype.
 */

import { checkSupported, clientSettings, type HttpClient } from "../http/client.ts";

type Fetch = typeof globalThis.fetch;
type AnyCtor = abstract new (...args: never[]) => object;

const NativeURL = globalThis.URL;
const NativeRequest = globalThis.Request;

/** Deno's error for a URL it cannot parse: no `code`, the input quoted, and the base when not empty. */
export function invalidUrl(input: unknown, base?: unknown): TypeError {
  const baseText = base === undefined ? "" : String(base);
  return new TypeError(`Invalid URL: '${String(input)}'${baseText === "" ? "" : ` with base '${baseText}'`}`);
}

function hasCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}

/** Rejects with Deno's error for a request that failed with `err`. */
function rejectMapped(err: unknown, input: string | URL | Request, init: RequestInit | undefined): never {
  const { fetchError } = require("../http/network_errors.ts") as typeof import("../http/network_errors.ts");
  throw fetchError(err, input, init);
}

let installed: { native: Fetch; previous: PropertyDescriptor | undefined; patched: Fetch } | undefined;

function makeFetch(native: Fetch): Fetch {
  const patched = function fetch(input: string | URL | Request, init?: RequestInit & { client?: HttpClient }) {
    if (!(input instanceof NativeRequest) && !(input instanceof NativeURL)) {
      let href: string;
      try {
        // A template literal, not `String()`: a Symbol throws, as in Deno.
        href = `${input}`;
      } catch (err) {
        return Promise.reject(err);
      }
      const base = (globalThis as { location?: { href: string } }).location?.href;
      if (!NativeURL.canParse(href, base)) return Promise.reject(invalidUrl(href));
      input = href;
    }
    // The URL an error names: the caller may change a `URL` object meanwhile.
    const requested = input instanceof NativeURL ? input.href : input;
    const client = init?.client;
    if (client === undefined || client === null) {
      return native(input, init).catch((err) => rejectMapped(err, requested, init));
    }
    try {
      const settings = clientSettings(client);
      checkSupported(settings);
      const { client: _client, ...rest } = init as RequestInit & { client?: HttpClient } & Record<string, unknown>;
      if (settings.direct) {
        const { directFetch } = require("../http/direct_tcp.ts") as typeof import("../http/direct_tcp.ts");
        return directFetch(native as never, input, rest, settings);
      }
      return native(input, { ...rest, session: settings.session } as RequestInit)
        .catch((err) => rejectMapped(err, requested, settings.unix === undefined ? init : { ...init, unix: settings.unix } as RequestInit));
    } catch (err) {
      return Promise.reject(err);
    }
  } as Fetch;
  // Keep Bun's extras (`fetch.preconnect`) and the native `length`.
  for (const key of Reflect.ownKeys(native)) {
    if (key === "name" || key === "prototype") continue;
    const desc = Object.getOwnPropertyDescriptor(native, key);
    if (desc) Object.defineProperty(patched, key, desc);
  }
  return patched;
}

export function installFetchPatch(): void {
  if (installed) return;
  const g = globalThis as { fetch: Fetch };
  const previous = Object.getOwnPropertyDescriptor(g, "fetch");
  const native = g.fetch;
  const patched = makeFetch(native);
  Object.defineProperty(g, "fetch", {
    value: patched,
    writable: true,
    enumerable: previous?.enumerable ?? true,
    configurable: true,
  });
  installed = { native, previous, patched };
}

export function uninstallFetchPatch(): void {
  if (!installed) return;
  const g = globalThis as { fetch: Fetch };
  if (g.fetch === installed.patched) {
    if (installed.previous) Object.defineProperty(g, "fetch", installed.previous);
    else delete (g as Partial<typeof g>).fetch;
  }
  installed = undefined;
}

/**
 * A function that constructs `native` (and its subclasses) and passes errors
 * through `mapError`. It takes over `native`'s own properties (`prototype`,
 * `name`, `length` and the statics).
 */
function wrapConstructor<T extends AnyCtor>(native: T, mapError: (err: unknown, args: IArguments) => unknown): T {
  const wrapper = function (this: unknown) {
    // Called without `new`: the native constructor throws its own TypeError.
    if (new.target === undefined) return (native as unknown as (...args: unknown[]) => unknown)(...arguments);
    try {
      return Reflect.construct(native as unknown as Function, arguments, new.target === wrapper ? native : new.target);
    } catch (err) {
      throw mapError(err, arguments);
    }
  };
  for (const key of Reflect.ownKeys(native)) {
    const desc = Object.getOwnPropertyDescriptor(native, key);
    if (desc) Object.defineProperty(wrapper, key, desc);
  }
  return wrapper as unknown as T;
}

interface Replaced {
  name: "URL" | "Request";
  native: AnyCtor;
  wrapper: AnyCtor;
  previous: PropertyDescriptor | undefined;
  constructorDesc: PropertyDescriptor | undefined;
}

let urlInstalled: Replaced[] | undefined;

export function installUrlPatch(): void {
  if (urlInstalled) return;
  const g = globalThis as unknown as Record<string, AnyCtor>;
  const url = wrapConstructor(NativeURL, (err, args) =>
    hasCode(err, "ERR_INVALID_URL") ? invalidUrl(args[0], args.length > 1 ? args[1] : undefined) : err
  );
  const request = wrapConstructor(NativeRequest, (err, args) => {
    if (args[0] instanceof NativeRequest) return err;
    // Bun: `Failed to construct 'Request': Invalid URL "…"`, or for "" a plain
    // `Error` ("…url is required.").
    const invalid = hasCode(err, "ERR_INVALID_URL") ||
      (err instanceof Error && err.message === "Failed to construct 'Request': url is required.");
    return invalid ? invalidUrl(args[0]) : err;
  });
  urlInstalled = [];
  for (const [name, native, wrapper] of [["URL", NativeURL, url], ["Request", NativeRequest, request]] as const) {
    const previous = Object.getOwnPropertyDescriptor(g, name);
    const constructorDesc = Object.getOwnPropertyDescriptor(native.prototype, "constructor");
    Object.defineProperty(g, name, {
      value: wrapper,
      writable: true,
      enumerable: previous?.enumerable ?? false,
      configurable: true,
    });
    // `new URL(x).constructor === URL`, as before.
    Object.defineProperty(native.prototype, "constructor", {
      value: wrapper,
      writable: constructorDesc?.writable ?? true,
      enumerable: constructorDesc?.enumerable ?? false,
      configurable: true,
    });
    urlInstalled.push({ name, native, wrapper, previous, constructorDesc });
  }
}

export function uninstallUrlPatch(): void {
  if (!urlInstalled) return;
  const g = globalThis as unknown as Record<string, AnyCtor>;
  for (const { name, native, wrapper, previous, constructorDesc } of urlInstalled) {
    if (g[name] === wrapper) {
      if (previous) Object.defineProperty(g, name, previous);
      else delete g[name];
    }
    if (native.prototype.constructor === wrapper) {
      if (constructorDesc) Object.defineProperty(native.prototype, "constructor", constructorDesc);
      else delete (native.prototype as { constructor?: unknown }).constructor;
    }
  }
  urlInstalled = undefined;
}
