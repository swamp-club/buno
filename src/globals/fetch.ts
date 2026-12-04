/**
 * `fetch(input, { client })` (item 46 §4.1 item 1): `installDenoGlobal({
 * patchFetch: true })` wraps `globalThis.fetch`. Without `init.client` the
 * wrapper calls the native `fetch` unchanged; with a `Deno.HttpClient` it
 * applies the client's settings (`http/client.ts`).
 */

import { checkSupported, clientSettings, type HttpClient } from "../http/client.ts";

type Fetch = typeof globalThis.fetch;

let installed: { native: Fetch; previous: PropertyDescriptor | undefined; patched: Fetch } | undefined;

function makeFetch(native: Fetch): Fetch {
  const patched = function fetch(input: string | URL | Request, init?: RequestInit & { client?: HttpClient }) {
    const client = init?.client;
    if (client === undefined || client === null) return native(input, init);
    try {
      const settings = clientSettings(client);
      checkSupported(settings);
      const { client: _client, ...rest } = init as RequestInit & { client?: HttpClient } & Record<string, unknown>;
      if (settings.direct) {
        const { directFetch } = require("../http/direct_tcp.ts") as typeof import("../http/direct_tcp.ts");
        return directFetch(native as never, input, rest, settings);
      }
      return native(input, { ...rest, session: settings.session } as RequestInit);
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
