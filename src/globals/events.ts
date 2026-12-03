/**
 * Global lifecycle events (item 46 §4.1 item 3, B10): `error`,
 * `unhandledrejection`, `beforeunload`, `unload` dispatched on `globalThis`
 * as Deno does. Bun 1.4.5 dispatches none of them and lacks
 * `PromiseRejectionEvent`.
 *
 * - `PromiseRejectionEvent` is defined on `globalThis` when missing.
 * - `error` / `unhandledrejection`: a `process` listener is attached only
 *   while `globalThis` has a listener (or `on…` handler) for that type, so a
 *   program that does not listen keeps Bun's own reporting (including
 *   `bun test`'s). Each failure becomes a cancelable `ErrorEvent` /
 *   `PromiseRejectionEvent`; `preventDefault()` keeps the process alive. An
 *   event that is not prevented is re-raised with the bridge detached, so
 *   Bun's default (report once, exit 1) applies unchanged.
 * - `beforeunload` from `process.on("beforeExit")`; `unload` from
 *   `process.on("exit")` and from `Deno.exit()`, dispatched once.
 *
 * Known difference (B10): Deno reports a top-level module throw without
 * consulting `error` listeners; here a listener can prevent it.
 */

type Listener = ((ev: Event) => unknown) | { handleEvent(ev: Event): unknown };

interface PromiseRejectionEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
  promise: Promise<unknown>;
  reason?: unknown;
}

/** Minimal `PromiseRejectionEvent` (HTML spec shape). */
export class PromiseRejectionEventPolyfill extends Event {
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
}

const g = globalThis as unknown as Record<string, unknown> & {
  addEventListener: EventTarget["addEventListener"];
  removeEventListener: EventTarget["removeEventListener"];
  dispatchEvent: EventTarget["dispatchEvent"];
};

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
// Bridge state

interface BridgeState {
  installed: boolean;
  definedPromiseRejectionEvent: boolean;
  originalAdd?: EventTarget["addEventListener"];
  originalRemove?: EventTarget["removeEventListener"];
  definedHandlers: string[];
  listeners: Map<string, Set<string | Listener>>;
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

/** Re-raises an error with the bridge detached so Bun's default handling applies. */
function reraiseUncaught(error: unknown): void {
  detachError();
  setTimeout(() => {
    throw error;
  }, 0);
  setTimeout(() => syncAttachments(), 0);
}

function reraiseRejection(reason: unknown): void {
  detachRejection();
  setTimeout(() => {
    void Promise.reject(reason);
    setTimeout(() => syncAttachments(), 0);
  }, 0);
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

function onUnhandledRejection(reason: unknown, promise: Promise<unknown>): void {
  const Ctor = (g.PromiseRejectionEvent as typeof PromiseRejectionEventPolyfill | undefined) ??
    PromiseRejectionEventPolyfill;
  const ev = new Ctor("unhandledrejection", { reason, promise, cancelable: true });
  let notPrevented: boolean;
  try {
    notPrevented = dispatch(ev);
  } catch {
    notPrevented = true;
  }
  if (notPrevented) reraiseRejection(reason);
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
  if (hasListeners("unhandledrejection")) attachRejection();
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

/** Installs the bridges (idempotent). */
export function installGlobalEvents(): void {
  if (state.installed) return;
  state.installed = true;

  if (typeof g.PromiseRejectionEvent !== "function") {
    Object.defineProperty(globalThis, "PromiseRejectionEvent", {
      value: PromiseRejectionEventPolyfill,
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
      state.listeners.get(type)!.add(listenerKey(listener, options));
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
      state.listeners.get(type)!.delete(listenerKey(listener, options));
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
  for (const type of ["error", "unhandledrejection", "unload", "beforeunload", "load"]) {
    const prop = `on${type}`;
    if (Object.getOwnPropertyDescriptor(globalThis, prop)) continue;
    let wrapper: ((ev: Event) => unknown) | undefined;
    Object.defineProperty(globalThis, prop, {
      get: () => state.handlerValues.get(type) ?? null,
      set: (fn: unknown) => {
        if (wrapper) originalRemove.call(globalThis, type, wrapper);
        wrapper = undefined;
        state.handlerValues.set(type, typeof fn === "function" ? fn : null);
        if (typeof fn === "function") {
          wrapper = function (this: unknown, ev: Event) {
            const r = (fn as (e: Event) => unknown).call(globalThis, ev);
            // HTML: an `onerror` handler returning true cancels the event.
            if (type === "error" ? r === true : r === false) ev.preventDefault();
            return r;
          };
          originalAdd.call(globalThis, type, wrapper);
        }
        syncAttachments();
      },
      enumerable: true,
      configurable: true,
    });
    state.definedHandlers.push(prop);
  }

  process.on("beforeExit", onBeforeExit);
  process.on("exit", onExit);
}

/** Removes every bridge installed by installGlobalEvents(). */
export function uninstallGlobalEvents(): void {
  if (!state.installed) return;
  state.installed = false;
  detachError();
  detachRejection();
  process.off("beforeExit", onBeforeExit);
  process.off("exit", onExit);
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
  for (const prop of state.definedHandlers) {
    const type = prop.slice(2);
    (globalThis as Record<string, unknown>)[prop] = null;
    delete (globalThis as Record<string, unknown>)[prop];
    state.handlerValues.delete(type);
  }
  state.definedHandlers = [];
  for (const set of state.listeners.values()) set.clear();
  if (state.definedPromiseRejectionEvent) {
    delete g.PromiseRejectionEvent;
    state.definedPromiseRejectionEvent = false;
  }
}

/** True while the bridges are installed (for tests). */
export function globalEventsInstalled(): boolean {
  return state.installed;
}
