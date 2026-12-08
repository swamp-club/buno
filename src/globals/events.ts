/**
 * Global lifecycle events (B10): `error`,
 * `unhandledrejection`, `load`, `beforeunload`, `unload` dispatched on
 * `globalThis` as Deno does. Bun 1.4.5 dispatches none of them and lacks
 * `PromiseRejectionEvent`.
 *
 * - `PromiseRejectionEvent` is defined on `globalThis` when missing.
 * - `error` / `unhandledrejection`: a `process` listener is attached only
 *   while `globalThis` has a listener (or `on…` handler) for that type, so a
 *   program that does not listen keeps Bun's own reporting (including
 *   `bun test`'s). Each failure becomes a cancelable `ErrorEvent` /
 *   `PromiseRejectionEvent`; `preventDefault()` keeps the process alive. An
 *   `error` that is not prevented is reported with its own stack and exits 1
 *   (under `bun test` it is re-raised with the bridge detached so the runner
 *   fails the test); an `unhandledrejection` is re-raised the same way, so
 *   Bun's default (report once, exit 1) applies, unless another `process`
 *   listener saw it (Bun and Deno then keep running).
 * - `load` once the main module has finished evaluating (top-level await
 *   included): after its microtasks, before its timers; never if it throws.
 *   Bun has no such hook, so a timer set at install calls `import(Bun.main)`,
 *   which joins the entry module's evaluation (the same module record, never
 *   a second evaluation) and settles when it does. Main thread only, not
 *   under `bun test`, and only when `Bun.main` is a real file (not `-e`).
 * - `beforeunload` from `process.on("beforeExit")`; `unload` from
 *   `process.on("exit")` and from `Deno.exit()`, dispatched once. As in Deno,
 *   a process ending on an uncaught error or rejection does not dispatch
 *   `unload`. Bun ends the process on an unhandled rejection without any
 *   observable hook (its `exit` event even reports code 0), so outside
 *   `bun test` the `unhandledRejection` bridge stays attached even with no
 *   `globalThis` listener: when nothing else handles the rejection it marks
 *   `unload` done and re-raises it to Bun's default.
 * - `on…` handler properties receive the event; their return value is
 *   ignored, as on Deno's main thread.
 *
 * Known difference (B10): Deno reports a top-level module throw without
 * consulting `error` listeners; here a listener can prevent it.
 */

import { existsSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { formatFatalReport } from "./fatal_report.ts";

type Listener = ((ev: Event) => unknown) | { handleEvent(ev: Event): unknown };

interface PromiseRejectionEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
  promise: Promise<unknown>;
  reason?: unknown;
}

/**
 * Minimal `PromiseRejectionEvent` (HTML spec shape). Named like the real
 * class so `constructor.name`, `Deno.inspect`, and `String(ev)` match Deno.
 */
class PromiseRejectionEvent extends Event {
  #promise: Promise<unknown>;
  #reason: unknown;
  constructor(type: string, init: PromiseRejectionEventInit) {
    if (arguments.length < 2) {
      throw new TypeError(
        `Failed to construct 'PromiseRejectionEvent': 2 arguments required, but only ${arguments.length} present.`,
      );
    }
    super(type, init);
    this.#promise = init.promise;
    this.#reason = init.reason;
  }
  get promise(): Promise<unknown> {
    return this.#promise;
  }
  get reason(): unknown {
    return this.#reason;
  }
  get [Symbol.toStringTag](): string {
    return "PromiseRejectionEvent";
  }
}

export { PromiseRejectionEvent as PromiseRejectionEventPolyfill };

const g = globalThis as unknown as Record<string, unknown> & {
  addEventListener: EventTarget["addEventListener"];
  removeEventListener: EventTarget["removeEventListener"];
  dispatchEvent: EventTarget["dispatchEvent"];
};

/**
 * The runtime's own `setTimeout`, captured at load: the re-raise paths must
 * still run when a test replaces the global one (`@std/testing` FakeTime).
 */
const nativeSetTimeout: typeof setTimeout = globalThis.setTimeout;

function dispatch(ev: Event): boolean {
  if (typeof g.dispatchEvent !== "function") return true;
  return g.dispatchEvent(ev);
}

// ---------------------------------------------------------------------------
// unload (shared with Deno.exit, which dispatches it even without the patch)

const UNLOAD_FLAG = Symbol.for("Deno.isUnloadDispatched");

/** Dispatches `unload` on globalThis unless it has already been dispatched. */
export function dispatchUnloadOnce(): void {
  if (g[UNLOAD_FLAG as unknown as string]) return;
  g[UNLOAD_FLAG as unknown as string] = true;
  dispatch(new Event("unload"));
}

// ---------------------------------------------------------------------------
// load

let loadScheduled = false;

/** Dispatches `load` once the main module has finished evaluating (see the header). */
function scheduleLoad(): void {
  if (loadScheduled) return;
  loadScheduled = true;
  let main: string;
  try {
    main = Bun.main;
    if (!Bun.isMainThread || !existsSync(main)) return;
  } catch {
    return;
  }
  // Not unref'd: Deno dispatches `load` even when the module leaves nothing pending.
  nativeSetTimeout(() => {
    if (isUnderBunTest()) return;
    import(main).then(
      () => {
        if (state.installed) dispatch(new Event("load"));
      },
      // The entry module threw; Bun reports that itself, and Deno skips `load`.
      () => {},
    );
  }, 0);
}

/**
 * Deno does not dispatch `unload` when the process dies of an uncaught error
 * or rejection; marking it dispatched keeps the `exit` bridge from firing it.
 */
function suppressUnload(): void {
  g[UNLOAD_FLAG as unknown as string] = true;
}

// ---------------------------------------------------------------------------
// Bridge state

interface BridgeState {
  installed: boolean;
  definedPromiseRejectionEvent: boolean;
  originalAdd?: EventTarget["addEventListener"];
  originalRemove?: EventTarget["removeEventListener"];
  /** `on…` properties defined by the bridge, with the descriptor each replaced (if any). */
  definedHandlers: [string, PropertyDescriptor | undefined][];
  listeners: Map<string, Set<string | Listener>>;
  /**
   * Per tracked key registered with `once` or `signal`: detaches the
   * companion listeners that forget the key when the target drops it.
   */
  forgetters: Map<string, Map<string | Listener, () => void>>;
  handlerValues: Map<string, unknown>;
  errorAttached: boolean;
  rejectionAttached: boolean;
}

const state: BridgeState = {
  installed: false,
  definedPromiseRejectionEvent: false,
  definedHandlers: [],
  listeners: new Map([
    ["error", new Set()],
    ["unhandledrejection", new Set()],
  ]),
  forgetters: new Map([
    ["error", new Map()],
    ["unhandledrejection", new Map()],
  ]),
  handlerValues: new Map(),
  errorAttached: false,
  rejectionAttached: false,
};

function hasListeners(type: string): boolean {
  return (state.listeners.get(type)?.size ?? 0) > 0 || typeof state.handlerValues.get(type) === "function";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return `Uncaught ${error.name}${error.message ? `: ${error.message}` : ""}`;
  }
  try {
    return `Uncaught ${String(error)}`;
  } catch {
    return "Uncaught";
  }
}

function errorLocation(error: unknown): { filename: string; lineno: number; colno: number } {
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  const m = /\(?((?:file:\/\/|\/|[A-Za-z]:[\\/])[^():]*):(\d+):(\d+)\)?/.exec(stack.split("\n").slice(1).join("\n"));
  if (!m) return { filename: "", lineno: 0, colno: 0 };
  return { filename: m[1]!, lineno: Number(m[2]), colno: Number(m[3]) };
}

let underBunTest: boolean | undefined;

/**
 * Whether the process is `bun test`. `onTestFinished` throws "outside of the
 * test runner" only in a plain `bun` process (Bun 1.4.5); inside the runner it
 * succeeds (registering a no-op) or throws a different message. Any other
 * outcome counts as the runner, which keeps the re-raise path.
 */
export function isUnderBunTest(): boolean {
  if (underBunTest !== undefined) return underBunTest;
  try {
    const mod = createRequire(import.meta.url)("bun:test") as { onTestFinished(fn: () => void): void };
    mod.onTestFinished(() => {});
    underBunTest = true;
  } catch (e) {
    underBunTest = !/outside of the test runner/.test(String((e as Error | undefined)?.message));
  }
  return underBunTest;
}

/**
 * Whether the bridge itself reports an unhandled failure and exits. Not
 * under `bun test` (exiting would end the whole run), and not in a Worker,
 * which preloads the polyfill too (./worker.ts): `process.exit()` there ends
 * only the thread, without the `error` event the parent's Worker gets when
 * the failure reaches Bun (and gets on Deno), so it is re-raised instead.
 */
function endsProcessOnFailure(): boolean {
  return Bun.isMainThread && !isUnderBunTest();
}

/** Prints Bun's own report of `error` (./fatal_report.ts) to stderr. */
function reportUncaught(error: unknown): void {
  let text: string;
  try {
    text = formatFatalReport(error);
  } catch {
    text = "error: Uncaught\n";
  }
  try {
    writeSync(2, text);
  } catch {
    // stderr is gone; the exit code still reports the failure.
  }
}

/**
 * Handles an error no `error` listener prevented. In a plain process it is
 * reported with its own stack and the process exits 1, as Bun does natively
 * (re-throwing would make Bun report the re-throw site instead). Under
 * `bun test`, exiting would end the whole run, so the error is re-thrown with
 * the bridge detached and the runner fails the current test.
 */
function reraiseUncaught(error: unknown): void {
  if (endsProcessOnFailure()) {
    reportUncaught(error);
    suppressUnload();
    process.exit(1);
  }
  detachError();
  // Bun dispatches `error` on a Worker's own global scope (never on the main
  // thread's): its listeners have just seen this error, so the repeat that
  // the re-throw causes is kept from them.
  const showAgain = Bun.isMainThread ? undefined : hideRepeat(error);
  nativeSetTimeout(() => {
    throw error;
  }, 0);
  nativeSetTimeout(() => {
    showAgain?.();
    syncAttachments();
  }, 0);
}

/**
 * Stops the next `error` event carrying `error` before any other listener
 * (a capturing listener runs first at the target); returns the undo.
 */
function hideRepeat(error: unknown): () => void {
  const add = state.originalAdd;
  const remove = state.originalRemove;
  if (!add || !remove) return () => {};
  const hide = (ev: Event) => {
    if ((ev as ErrorEvent).error === error) ev.stopImmediatePropagation();
  };
  add.call(globalThis, "error", hide, { capture: true });
  return () => remove.call(globalThis, "error", hide, { capture: true });
}

/**
 * Handles a rejection nothing else handled. When it is fatal (a plain
 * process, no other `unhandledRejection` listener, no
 * `--unhandled-rejections=warn|none`), it is reported in Bun's format and the
 * process exits 1 right away without dispatching `unload`. That way only the
 * first rejection is reported, as in Deno. Re-raising instead would make Bun
 * report later rejections from the same pass before the re-raised one,
 * because the bridge has already seen them.
 *
 * Otherwise it is re-raised with the bridge detached, synchronously, so Bun
 * handles it in the same pass as the original, before timers that are already
 * due, exactly as without the bridge.
 */
function reraiseRejection(reason: unknown): void {
  detachRejection();
  if (endsProcessOnFailure() && process.listenerCount("unhandledRejection") === 0 && rejectionsAreFatal()) {
    reportUncaught(reason);
    suppressUnload();
    process.exit(1);
  }
  void Promise.reject(reason);
  nativeSetTimeout(() => syncAttachments(), 0);
}

/**
 * False under `--unhandled-rejections=warn|none|warn-with-error-code`, where
 * Bun keeps running. Only the command line counts: Bun 1.4.5 ignores the
 * flag in `NODE_OPTIONS` (the rejection still ends the process).
 */
let fatalRejections: boolean | undefined;
function rejectionsAreFatal(): boolean {
  if (fatalRejections !== undefined) return fatalRejections;
  const args = process.execArgv;
  let mode: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--unhandled-rejections=")) mode = a.slice("--unhandled-rejections=".length);
    else if (a === "--unhandled-rejections") mode = args[i + 1];
  }
  return (fatalRejections = mode === undefined || mode === "throw" || mode === "strict");
}

/**
 * Outside `bun test`, the rejection bridge stays attached without a
 * `globalThis` listener so a fatal rejection can suppress `unload`.
 */
function watchFatalRejections(): boolean {
  return state.installed && endsProcessOnFailure() && rejectionsAreFatal();
}

/**
 * Runs before Bun's own handling of an uncaught exception. With no
 * `uncaughtException` listener at all (the bridge detaches when `globalThis`
 * has no `error` listener), the process is about to die.
 */
function onUncaughtExceptionMonitor(): void {
  if (process.listenerCount("uncaughtException") === 0 && !isUnderBunTest()) suppressUnload();
}

function onUncaughtException(error: unknown): void {
  const ev = new ErrorEvent("error", {
    error,
    message: errorMessage(error),
    ...errorLocation(error),
    cancelable: true,
  });
  let notPrevented: boolean;
  try {
    notPrevented = dispatch(ev);
  } catch {
    notPrevented = true;
  }
  if (notPrevented) reraiseUncaught(error);
}

/**
 * Whether a `process` listener besides the bridge saw the rejection: Bun then
 * keeps running (as Deno does), and re-raising would deliver it to that
 * listener a second time.
 */
function otherRejectionListeners(): boolean {
  return process.listenerCount("unhandledRejection") > 1;
}

function onUnhandledRejection(reason: unknown, promise: Promise<unknown>): void {
  if (!hasListeners("unhandledrejection")) {
    // Attached only to watch for a fatal rejection (watchFatalRejections).
    if (!otherRejectionListeners()) reraiseRejection(reason);
    return;
  }
  const Ctor = (g.PromiseRejectionEvent as typeof PromiseRejectionEvent | undefined) ??
    PromiseRejectionEvent;
  const ev = new Ctor("unhandledrejection", { reason, promise, cancelable: true });
  let notPrevented: boolean;
  try {
    notPrevented = dispatch(ev);
  } catch {
    notPrevented = true;
  }
  if (notPrevented && !otherRejectionListeners()) reraiseRejection(reason);
}

function onBeforeExit(): void {
  if (g[UNLOAD_FLAG as unknown as string]) return;
  dispatch(new Event("beforeunload", { cancelable: true }));
}

function onExit(): void {
  dispatchUnloadOnce();
}

function attachError(): void {
  if (state.errorAttached) return;
  state.errorAttached = true;
  process.on("uncaughtException", onUncaughtException);
}

function detachError(): void {
  if (!state.errorAttached) return;
  state.errorAttached = false;
  process.off("uncaughtException", onUncaughtException);
}

function attachRejection(): void {
  if (state.rejectionAttached) return;
  state.rejectionAttached = true;
  process.on("unhandledRejection", onUnhandledRejection);
}

function detachRejection(): void {
  if (!state.rejectionAttached) return;
  state.rejectionAttached = false;
  process.off("unhandledRejection", onUnhandledRejection);
}

function syncAttachments(): void {
  if (!state.installed) {
    detachError();
    detachRejection();
    return;
  }
  if (hasListeners("error")) attachError();
  else detachError();
  if (hasListeners("unhandledrejection") || watchFatalRejections()) attachRejection();
  else detachRejection();
}

function listenerKey(listener: Listener, options: boolean | AddEventListenerOptions | undefined): Listener | string {
  const capture = typeof options === "boolean" ? options : !!options?.capture;
  return capture ? (`capture:${idOf(listener)}` as string) : listener;
}

const ids = new WeakMap<object, number>();
let nextId = 1;
function idOf(o: object): number {
  let id = ids.get(o);
  if (id === undefined) {
    id = nextId++;
    ids.set(o, id);
  }
  return id;
}

/** Stops tracking a listener key, detaching its `once`/`signal` companions. */
function untrack(type: string, key: string | Listener): void {
  state.listeners.get(type)!.delete(key);
  const forgetters = state.forgetters.get(type)!;
  const detach = forgetters.get(key);
  if (detach) {
    forgetters.delete(key);
    detach();
  }
}

/**
 * `once` and `signal` remove a listener without calling removeEventListener,
 * so companion listeners forget its key then and the bridge can detach.
 */
function trackRemovalOptions(type: string, key: string | Listener, options: AddEventListenerOptions): void {
  const signal = options.signal;
  if (!options.once && !signal) return;
  const capture = !!options.capture;
  const forget = () => {
    untrack(type, key);
    syncAttachments();
  };
  // Registered after the user's listener, so it runs later in the same dispatch.
  if (options.once) state.originalAdd!.call(globalThis, type, forget, { once: true, capture });
  signal?.addEventListener("abort", forget, { once: true });
  state.forgetters.get(type)!.set(key, () => {
    if (options.once) state.originalRemove!.call(globalThis, type, forget, { capture });
    signal?.removeEventListener("abort", forget);
  });
}

/** Installs the bridges (idempotent). */
export function installGlobalEvents(): void {
  if (state.installed) return;
  state.installed = true;

  if (typeof g.PromiseRejectionEvent !== "function") {
    Object.defineProperty(globalThis, "PromiseRejectionEvent", {
      value: PromiseRejectionEvent,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    state.definedPromiseRejectionEvent = true;
  }

  const originalAdd = g.addEventListener;
  const originalRemove = g.removeEventListener;
  state.originalAdd = originalAdd;
  state.originalRemove = originalRemove;
  const add = function addEventListener(
    this: unknown,
    type: string,
    listener: Listener | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    originalAdd.call(this ?? globalThis, type, listener as EventListener, options);
    if ((this === globalThis || this === undefined) && listener && state.listeners.has(type)) {
      const opts = typeof options === "object" && options !== null ? options : undefined;
      // An already-aborted signal means the target did not add the listener.
      if (opts?.signal?.aborted) return;
      const key = listenerKey(listener, options);
      const set = state.listeners.get(type)!;
      // A duplicate registration is ignored by the target, options included.
      if (!set.has(key)) {
        set.add(key);
        if (opts) trackRemovalOptions(type, key, opts);
      }
      syncAttachments();
    }
  };
  const remove = function removeEventListener(
    this: unknown,
    type: string,
    listener: Listener | null,
    options?: boolean | EventListenerOptions,
  ): void {
    originalRemove.call(this ?? globalThis, type, listener as EventListener, options);
    if ((this === globalThis || this === undefined) && listener && state.listeners.has(type)) {
      untrack(type, listenerKey(listener, options));
      syncAttachments();
    }
  };
  Object.defineProperty(globalThis, "addEventListener", {
    value: add,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, "removeEventListener", {
    value: remove,
    writable: true,
    enumerable: true,
    configurable: true,
  });

  // Event handler attributes (`globalThis.onunload = …`), as in Deno.
  // Bun 1.4.5 predefines `onerror` as an inert data property (`null`), which
  // is replaced like a missing one; an accessor someone else defined is kept.
  for (const type of ["error", "unhandledrejection", "unload", "beforeunload", "load"]) {
    const prop = `on${type}`;
    const previous = Object.getOwnPropertyDescriptor(globalThis, prop);
    if (previous && (!("value" in previous) || !previous.configurable)) continue;
    let wrapper: ((ev: Event) => unknown) | undefined;
    Object.defineProperty(globalThis, prop, {
      get: () => state.handlerValues.get(type) ?? null,
      set: (fn: unknown) => {
        if (wrapper) originalRemove.call(globalThis, type, wrapper);
        wrapper = undefined;
        state.handlerValues.set(type, typeof fn === "function" ? fn : null);
        if (typeof fn === "function") {
          // Deno's main-thread handlers get the event and their return value
          // is ignored: unlike HTML, `onerror` returning true (or another
          // handler returning false) does not cancel the event.
          wrapper = function (this: unknown, ev: Event) {
            return (fn as (e: Event) => unknown).call(globalThis, ev);
          };
          originalAdd.call(globalThis, type, wrapper);
        }
        syncAttachments();
      },
      enumerable: true,
      configurable: true,
    });
    state.definedHandlers.push([prop, previous]);
    // A handler assigned before the bridge was installed carries over.
    if (typeof previous?.value === "function") (globalThis as Record<string, unknown>)[prop] = previous.value;
  }

  process.on("beforeExit", onBeforeExit);
  process.on("exit", onExit);
  process.on("uncaughtExceptionMonitor", onUncaughtExceptionMonitor);
  scheduleLoad();
  // Listeners tracked before an uninstall are still registered on globalThis.
  syncAttachments();
}

/** Removes every bridge installed by installGlobalEvents(). */
export function uninstallGlobalEvents(): void {
  if (!state.installed) return;
  state.installed = false;
  detachError();
  detachRejection();
  process.off("beforeExit", onBeforeExit);
  process.off("exit", onExit);
  process.off("uncaughtExceptionMonitor", onUncaughtExceptionMonitor);
  if (state.originalAdd) {
    Object.defineProperty(globalThis, "addEventListener", {
      value: state.originalAdd,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (state.originalRemove) {
    Object.defineProperty(globalThis, "removeEventListener", {
      value: state.originalRemove,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  for (const [prop, previous] of state.definedHandlers) {
    const type = prop.slice(2);
    const handler = state.handlerValues.get(type) ?? null;
    (globalThis as Record<string, unknown>)[prop] = null;
    delete (globalThis as Record<string, unknown>)[prop];
    if (previous) Object.defineProperty(globalThis, prop, { ...previous, value: handler });
    state.handlerValues.delete(type);
  }
  state.definedHandlers = [];
  // Tracked listeners stay tracked: they remain registered on globalThis, and
  // a later install (e.g. `installDenoGlobal({ force: true })`) must bridge
  // events to them again.
  if (state.definedPromiseRejectionEvent) {
    delete g.PromiseRejectionEvent;
    state.definedPromiseRejectionEvent = false;
  }
}

/** True while the bridges are installed (for tests). */
export function globalEventsInstalled(): boolean {
  return state.installed;
}
