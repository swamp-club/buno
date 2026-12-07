/**
 * `Deno` inside Workers.
 *
 * Deno gives every Worker the `Deno` namespace. Bun's `--preload` (and an
 * `import "buno/polyfill"` in the main module) runs only on the main thread,
 * so a Worker started by a program under buno has no `Deno` and fails on
 * its first `Deno.*` call. The patch wraps `globalThis.Worker` so each new
 * Worker preloads buno's polyfill through Bun's per-worker `preload`
 * option, ahead of any preload the caller passes. The polyfill installs the
 * patch in the Worker as well, so nested Workers get `Deno` too.
 *
 * Workers get the default installation: options given to
 * `installDenoGlobal()` on the main thread (a version or permissions
 * override, patch flags) do not carry over.
 *
 * Inside a `bun build` bundle or `--compile` executable the polyfill is
 * bundled rather than a file Bun can preload (Bun throws when constructing a
 * Worker with a missing preload), so there the patch is installed only when
 * the caller names an on-disk polyfill
 * (`installDenoGlobal({ workerPreload })`); otherwise a Worker that needs
 * `Deno` imports `buno/polyfill` itself.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Bun's own Worker, captured before any patch (buno's FFI pool uses it directly). */
export const BunWorker: typeof Worker = globalThis.Worker;

type WorkerOptionsWithPreload = WorkerOptions & { preload?: string | string[] };

let installed: { previous: PropertyDescriptor | undefined; patched: typeof Worker } | undefined;

function polyfillPath(): string | undefined {
  try {
    // Only when this module runs from its own file: in a `bun build` bundle
    // `import.meta.url` is the bundle's, and `../polyfill.ts` would name
    // whatever file happens to sit above the output directory.
    if (!/\/globals\/worker\.ts$/.test(new URL(import.meta.url).pathname)) return undefined;
    const url = new URL("../polyfill.ts", import.meta.url);
    if (url.protocol !== "file:") return undefined;
    const path = fileURLToPath(url);
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function makeWorker(native: typeof Worker, preload: string): typeof Worker {
  const withPreload = (options: unknown): WorkerOptionsWithPreload => {
    const opts = (options && typeof options === "object" ? options : {}) as WorkerOptionsWithPreload;
    const given = opts.preload === undefined ? [] : Array.isArray(opts.preload) ? opts.preload : [opts.preload];
    return { ...opts, preload: [preload, ...given.filter((p) => p !== preload)] };
  };
  // A subclass keeps `instanceof Worker`, the prototype's methods and events.
  const Patched = class Worker extends native {
    constructor(specifier: string | URL, options?: WorkerOptions) {
      super(specifier, withPreload(options));
    }
  };
  return Patched;
}

/**
 * `true` if Workers created from now on get `Deno`. `preload` replaces the
 * polyfill's own file, which a compiled executable does not have.
 */
export function installWorkerPatch(preload: string | undefined = polyfillPath()): boolean {
  if (installed) return true;
  const g = globalThis as { Worker?: typeof Worker };
  if (typeof g.Worker !== "function") return false;
  if (!preload) return false;
  const previous = Object.getOwnPropertyDescriptor(g, "Worker");
  const patched = makeWorker(g.Worker, preload);
  Object.defineProperty(g, "Worker", {
    value: patched,
    writable: previous?.writable ?? true,
    enumerable: previous?.enumerable ?? false,
    configurable: true,
  });
  installed = { previous, patched };
  return true;
}

export function uninstallWorkerPatch(): void {
  if (!installed) return;
  const g = globalThis as { Worker?: typeof Worker };
  if (g.Worker === installed.patched) {
    if (installed.previous) Object.defineProperty(g, "Worker", installed.previous);
    else delete g.Worker;
  }
  installed = undefined;
}

export function workerPatchInstalled(): boolean {
  return installed !== undefined;
}
