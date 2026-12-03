/**
 * `Deno.refTimer(id)` / `Deno.unrefTimer(id)` (item 46 §3.8).
 *
 * Bun's `setTimeout`/`setInterval` return a `Timer` object with `ref()`,
 * `unref()`, and `[Symbol.toPrimitive]`, as Deno 2.9.8 does; given that
 * object (every Swamp call site), its method is called directly. A bare
 * number is resolved only when `installDenoGlobal({ patchTimers: true })`
 * wrapped the global timer functions to keep an id → timer registry;
 * otherwise, and for unknown ids or invalid values, the call does nothing
 * (as Deno does for invalid ids).
 */

interface RefCountable {
  ref(): unknown;
  unref(): unknown;
}

const registry = new Map<number, RefCountable>();
let patched: { setTimeout: typeof setTimeout; setInterval: typeof setInterval; clearTimeout: typeof clearTimeout; clearInterval: typeof clearInterval } | undefined;

function resolve(id: unknown): RefCountable | undefined {
  if (id !== null && typeof id === "object" && typeof (id as RefCountable).ref === "function" &&
    typeof (id as RefCountable).unref === "function") {
    return id as RefCountable;
  }
  if (typeof id === "number" && Number.isFinite(id)) return registry.get(id);
  return undefined;
}

export function refTimer(id: number): void {
  resolve(id)?.ref();
}

export function unrefTimer(id: number): void {
  resolve(id)?.unref();
}

/**
 * Copies the original's own properties (`util.promisify.custom`, `name`,
 * `length`, …) so `util.promisify(setTimeout)` and friends keep working.
 */
function withOwnProperties<T extends object>(wrapper: T, original: object): T {
  for (const key of Reflect.ownKeys(original)) {
    if (key === "prototype") continue;
    const d = Object.getOwnPropertyDescriptor(original, key);
    if (d) Object.defineProperty(wrapper, key, d);
  }
  return wrapper;
}

function track<T extends (...args: never[]) => unknown>(original: T, once: boolean): T {
  return withOwnProperties(function (this: unknown, ...args: Parameters<T>) {
    let n = Number.NaN;
    const callback = args[0] as unknown;
    if (once && typeof callback === "function") {
      // A one-shot timer leaves the registry when it fires.
      (args as unknown[])[0] = function (this: unknown, ...cbArgs: unknown[]) {
        registry.delete(n);
        return (callback as (...a: unknown[]) => unknown).apply(this, cbArgs);
      };
    }
    const timer = original.apply(this, args) as unknown as RefCountable & { [Symbol.toPrimitive]?: () => number };
    n = Number(timer);
    if (Number.isFinite(n)) registry.set(n, timer);
    return timer;
  }, original) as unknown as T;
}

function untrack<T extends (...args: never[]) => unknown>(original: T): T {
  return withOwnProperties(function (this: unknown, ...args: Parameters<T>) {
    const id = args[0] as unknown;
    if (id !== undefined && id !== null) registry.delete(Number(id));
    return original.apply(this, args);
  }, original) as unknown as T;
}

/** Wraps the global timer functions so numeric ids can be resolved (InstallOptions.patchTimers). */
export function installTimerRegistry(): void {
  if (patched) return;
  patched = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    clearTimeout: globalThis.clearTimeout,
    clearInterval: globalThis.clearInterval,
  };
  globalThis.setTimeout = track(patched.setTimeout, true);
  globalThis.setInterval = track(patched.setInterval, false);
  globalThis.clearTimeout = untrack(patched.clearTimeout);
  globalThis.clearInterval = untrack(patched.clearInterval);
}

/** Number of tracked timers (for tests). */
export function trackedTimerCount(): number {
  return registry.size;
}

export function uninstallTimerRegistry(): void {
  if (!patched) return;
  globalThis.setTimeout = patched.setTimeout;
  globalThis.setInterval = patched.setInterval;
  globalThis.clearTimeout = patched.clearTimeout;
  globalThis.clearInterval = patched.clearInterval;
  patched = undefined;
  registry.clear();
}
