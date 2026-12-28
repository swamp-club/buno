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
 * Methods Bun does not know (`LIST`) are kept, and checked and upper-cased as
 * Deno does it, by both wrappers: see http/methods.ts. Both also give a string
 * body the content type Bun (1.4) leaves out of a request.
 *
 * `file:` URLs: Bun's `fetch` answers 200 whatever the method and the file,
 * and only reading the body fails. Those Deno refuses are refused here. So is
 * a scheme Deno does not fetch: Bun takes `localhost:80/x` for `http:`.
 *
 * `init.body: null` leaves a `Request` its own body, as in Deno (Bun drops it).
 * A fragment is neither part of what a `data:` or `blob:` URL names nor of a
 * response's `url`. `blob:` URLs are for `GET` only, and an aborted signal
 * counts for both kinds.
 *
 * Known difference: `URL` from `node:url` stays Bun's (message
 * `Invalid URL`), and is not `===` to the global one. buno loads node:url
 * before the polyfill runs, and Bun fixes a builtin's ESM exports when it
 * first loads. `instanceof` works across the two, which share a prototype.
 */

import { abortReason } from "../errors.ts";
import { checkSupported, type ClientSettings, clientSettings, type HttpClient } from "../http/client.ts";

type Fetch = typeof globalThis.fetch;
type AnyCtor = abstract new (...args: never[]) => object;

const NativeURL = globalThis.URL;
const NativeRequest = globalThis.Request;

type Methods = typeof import("../http/methods.ts");
const COMMON_METHODS: ReadonlySet<unknown> = new Set(["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"]);

/**
 * http/methods.ts, when a request made from `input` and `init` may have a
 * method Bun does not handle as Deno does: an unusual one in `init`, or a
 * `Request` that has a `method` of its own. Loaded only then.
 */
function methodsFor(input: unknown, init: { method?: unknown } | null | undefined): Methods | undefined {
  const method = init?.method;
  const usual = method === undefined
    ? typeof input !== "object" || input === null || !Object.hasOwn(input, "method")
    : COMMON_METHODS.has(method);
  return usual ? undefined : require("../http/methods.ts") as Methods;
}

type Changes = Record<string, unknown>;

/**
 * `init` with `changes`. The rest is read from `init` itself, not copied, so
 * inherited options and accessors (which may use private fields) count, and
 * `instanceof Request` holds for a `Request` given as `init`. The own keys are
 * listed for a `fetch` patched before this one, which may copy its `init`.
 */
function withChanges(init: object | null | undefined, changes: Changes): RequestInit & Record<string, unknown> {
  const own = (key: PropertyKey) => Object.hasOwn(changes, key);
  return new Proxy({}, {
    get: (_, key) => own(key) ? changes[key as string] : (init as Record<PropertyKey, unknown> | null | undefined)?.[key],
    has: (_, key) => own(key) || (init !== null && init !== undefined && key in init),
    ownKeys: () => [...new Set([...Reflect.ownKeys(init ?? {}), ...Reflect.ownKeys(changes)])],
    getOwnPropertyDescriptor: (_, key) => {
      const from = own(key) ? changes : init ?? {};
      const enumerable = Object.getOwnPropertyDescriptor(from, key)?.enumerable;
      // Of a key the target lacks a proxy may only say that it is configurable.
      return enumerable === undefined
        ? undefined
        : { value: (from as Record<PropertyKey, unknown>)[key], writable: true, enumerable, configurable: true };
    },
    getPrototypeOf: () => init === null || init === undefined ? null : Reflect.getPrototypeOf(init),
  });
}

/** Whether `body` is a string, or another primitive, which is sent as one. (An object that is no body type stays Bun's.) */
function isText(body: unknown): boolean {
  return body !== null && body !== undefined && typeof body !== "object" && typeof body !== "function";
}

/** Gives `headers` without a type that of a body sent as text, which Bun leaves out. */
function addTextType(headers: Headers): void {
  if (!headers.has("content-type")) headers.set("content-type", "text/plain;charset=UTF-8");
}

/** Deno's error for a URL it cannot parse: no `code`, the input quoted, and the base when not empty. */
export function invalidUrl(input: unknown, base?: unknown): TypeError {
  const baseText = base === undefined ? "" : String(base);
  return new TypeError(`Invalid URL: '${String(input)}'${baseText === "" ? "" : ` with base '${baseText}'`}`);
}

function hasCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}

/** `res` without the fragment that Bun leaves in its `url`: the requested one, or that of a redirect. */
function withoutFragment(res: Response): Response {
  // (A `fetch` patched before this one may give anything.)
  const end = (res as Response | undefined)?.url?.indexOf("#") ?? -1;
  if (end === -1) return res;
  const { show } = require("../http/direct_tcp.ts") as typeof import("../http/direct_tcp.ts");
  return show(res, { url: res.url.slice(0, end) });
}

/** Rejects with Deno's error for a request that failed with `err`. */
function rejectMapped(err: unknown, input: URL | Request, init: RequestInit | undefined): never {
  const { fetchError } = require("../http/network_errors.ts") as typeof import("../http/network_errors.ts");
  throw fetchError(err, input, init);
}

let installed: { native: Fetch; previous: PropertyDescriptor | undefined; patched: Fetch } | undefined;

/** What Deno fetches, and Bun's own `s3:`. */
const FETCHED_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "file:", "data:", "blob:", "s3:"]);

function makeFetch(native: Fetch): Fetch {
  const patched = function fetch(input: string | URL | Request, init?: RequestInit & { client?: HttpClient }) {
    try {
      const request = input instanceof NativeRequest ? input : undefined;
      // A template literal, not `String()`: a Symbol throws, as in Deno.
      const href = request ? request.url : `${input}`;
      // Not the caller's own `URL` object, which may change meanwhile.
      const url = NativeURL.parse(href, (globalThis as { location?: { href: string } }).location?.href);
      if (url === null) return Promise.reject(invalidUrl(href));
      url.hash = "";
      const inMemory = url.protocol === "data:" || url.protocol === "blob:";
      const target = inMemory ? url.href : request ?? url.href;
      const methods = methodsFor(input, init);
      const method = methods?.methodOf(input, init) ?? init?.method ?? request?.method ?? "GET";
      const custom = methods !== undefined && methods.isCustomMethod(method);
      const client = init?.client;
      let settings: ClientSettings | undefined;
      if (client !== undefined && client !== null) checkSupported(settings = clientSettings(client));
      if (url.protocol === "file:" || !FETCHED_SCHEMES.has(url.protocol)) {
        const { fetchFile, schemeError } = require("../http/network_errors.ts") as typeof import("../http/network_errors.ts");
        if (url.protocol !== "file:") return Promise.reject(schemeError(url));
        return fetchFile(native, url, method, init?.signal ?? request?.signal);
      }
      if (inMemory) {
        const signal = init?.signal ?? request?.signal;
        if (signal?.aborted) return Promise.reject(abortReason(signal));
        if (url.protocol === "blob:" && method !== "GET") return Promise.reject(new TypeError("Blob URL fetch only supports GET method"));
      }
      // Bun requests `/a` for `//a`. (In an `s3:` URL that is the key.)
      const direct = custom || settings?.direct !== undefined || settings?.unix !== undefined ||
        (url.pathname.startsWith("//") && url.protocol !== "s3:");
      const changes: Changes = {};
      if (isText(init?.body)) {
        changes.body = `${init!.body}`;
        // Always these: `init.headers` may be an iterator, which gives its entries only once.
        const headers = changes.headers = new Headers(init!.headers ?? request?.headers);
        addTextType(headers);
      }
      if (request && init?.body === null) changes.body = undefined;
      if (settings && !direct) changes.session = settings.session;
      // Bun tees the body of a `Request` it copies, and then a cancel does not reach the stream behind it, which
      // piles up in the other branch. One given in `init` is moved.
      const carried = init?.body === undefined || init.body === null ? request : init instanceof NativeRequest ? init : undefined;
      if (direct && carried?.body) Object.assign(changes, { body: carried.body, duplex: "half" });
      // With any change the method is one too: Bun's `Request` takes a proxy that has none for a `GET`.
      const options = methods || Object.keys(changes).length > 0
        ? withChanges(init, { ...changes, method: custom ? methods!.CARRIER_METHOD : method })
        : init as (RequestInit & Record<string, unknown>) | undefined;
      if (direct) {
        const { directFetch } = require("../http/direct_tcp.ts") as typeof import("../http/direct_tcp.ts");
        return directFetch(native as never, target, options ?? {}, settings, custom ? method : undefined);
      }
      return native(target, options).then(withoutFragment, (err) => rejectMapped(err, request ?? url, init));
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
function wrapConstructor<T extends AnyCtor>(
  native: T,
  mapError: (err: unknown, args: IArguments) => unknown,
  construct: (args: IArguments, newTarget: Function) => object = (args, newTarget) =>
    Reflect.construct(native as unknown as Function, args, newTarget),
): T {
  const wrapper = function (this: unknown) {
    // Called without `new`: the native constructor throws its own TypeError.
    if (new.target === undefined) return (native as unknown as (...args: unknown[]) => unknown)(...arguments);
    try {
      return construct(arguments, new.target === wrapper ? native : new.target);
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
  }, (args, newTarget) => {
    const [input, init] = args;
    // An `init` that is itself a `Request` with a custom method has it as `init.method`.
    const methods = methodsFor(input, init);
    const method = methods?.methodOf(input, init);
    const custom = method !== undefined && methods!.isCustomMethod(method);
    const keepsBody = init?.body === null && input instanceof NativeRequest;
    const given = method === undefined && !keepsBody
      ? args
      : [input, withChanges(init, {
        method: custom ? methods!.CARRIER_METHOD : method ?? init.method ?? input.method,
        ...(keepsBody ? { body: undefined } : undefined),
      })];
    const made = Reflect.construct(NativeRequest, given, newTarget) as Request;
    if (isText(init?.body)) addTextType(made.headers);
    return custom ? methods!.withMethod(made, method) : made;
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
