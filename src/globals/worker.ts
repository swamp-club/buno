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
 * override, patch flags) do not carry over. What Deno does carry over is
 * the process's state: a Worker's `Deno.args` are the command-line
 * arguments and `Deno.build.standalone` the process's (measured on Deno
 * 2.9.8, from source and `deno compile`). Bun starts a Worker as
 * `[bun, <worker URL>]`, so for Workers created through `globalThis.Worker`
 * the patch first preloads a small `data:` module holding that state
 * (`WorkerLaunchState` in src/process.ts). Measured on Bun 1.4.5: base64
 * `data:` preloads run, in order, from source and inside `--compile`
 * executables; a `blob:` preload fails with "preload not found".
 *
 * node:worker_threads Workers are not wrapped: Bun snapshots the ESM
 * bindings of `node:worker_threads` when a graph importing it is linked, so
 * a wrapper would miss `import { Worker }` in the program that imports
 * `buno/polyfill`. They get no `Deno` from buno (Deno gives them one), and a
 * thread that imports `buno/polyfill` itself inherits no launch state:
 * there `Deno.args` is `[]`, where Deno 2.9.8 gives the process's arguments.
 * Bun would copy node:worker_threads environment data into such threads,
 * but setting it means loading node:worker_threads on every startup, about
 * 1 ms (median of 200 paired `bun --preload ./src/polyfill.ts -e 0` runs on
 * an M1 Max, measured), too much for a case Swamp and its dependencies do
 * not have. Documented in the README's known differences instead.
 *
 * Inside a `bun build` bundle or `--compile` executable the polyfill is
 * bundled rather than a file Bun can preload (Bun throws when constructing a
 * Worker with a missing preload), so there Workers get `Deno` only when the
 * caller names an on-disk polyfill (`installDenoGlobal({ workerPreload })`);
 * otherwise a Worker that needs `Deno` imports `buno/polyfill` itself, and
 * the patch still hands it the launch state.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { launchState, WORKER_STATE_KEY } from "../process.ts";

/** Bun's own Worker, captured before any patch (buno's FFI pool uses it directly). */
export const BunWorker: typeof Worker = globalThis.Worker;

type WorkerOptionsWithPreload = WorkerOptions & { preload?: string | string[] };

let installed:
  | {
    previous: PropertyDescriptor | undefined;
    patched: typeof Worker;
  }
  | undefined;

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

let statePreload: string | undefined;

/** The `data:` module that defines this thread's launch state in a new Worker. */
function launchStatePreload(): string {
  if (statePreload) return statePreload;
  const source = `Object.defineProperty(globalThis, Symbol.for(${JSON.stringify(WORKER_STATE_KEY)}), ` +
    `{ value: Object.freeze(${JSON.stringify(launchState())}), configurable: true });`;
  return (statePreload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

function makeWorker(native: typeof Worker, polyfill: string | undefined): typeof Worker {
  const ours = polyfill === undefined ? [launchStatePreload()] : [launchStatePreload(), polyfill];
  const withPreload = (options: unknown): WorkerOptionsWithPreload => {
    const opts = (options && typeof options === "object" ? options : {}) as WorkerOptionsWithPreload;
    const given = opts.preload === undefined ? [] : Array.isArray(opts.preload) ? opts.preload : [opts.preload];
    return { ...opts, preload: [...ours, ...given.filter((p) => !ours.includes(p))] };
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
 * Wraps `Worker`; `true` once installed. `preload` replaces the polyfill's
 * own file, which a compiled executable does not have; without either,
 * Workers get only the launch state, not `Deno`.
 */
export function installWorkerPatch(preload: string | undefined = polyfillPath()): boolean {
  if (installed) return true;
  const g = globalThis as { Worker?: typeof Worker };
  if (typeof g.Worker !== "function") return false;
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
