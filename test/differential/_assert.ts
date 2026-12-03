// Runtime-neutral assertions for test/differential/.
//
// Differential tests run unchanged under `deno test` and under
// `bun test --isolate --preload ./src/polyfill.ts`, so this file imports
// nothing: no `@std/*`, no `bun:test`, no `node:*`.

export class AssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssertionError";
  }
}

function show(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "function") return `[function ${value.name || "anonymous"}]`;
  if (typeof value === "symbol" || typeof value === "bigint") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function prefix(msg?: string): string {
  return msg ? `${msg}: ` : "";
}

export function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new AssertionError(msg);
}

export function assertStrictEquals<T>(actual: unknown, expected: T, msg?: string): asserts actual is T {
  if (!Object.is(actual, expected)) {
    throw new AssertionError(`${prefix(msg)}expected ${show(expected)}, got ${show(actual)}`);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => deepEqual(v, bb[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) =>
    Object.prototype.hasOwnProperty.call(b, k) &&
    deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
  );
}

export function assertEquals(actual: unknown, expected: unknown, msg?: string): void {
  if (!deepEqual(actual, expected)) {
    throw new AssertionError(`${prefix(msg)}expected ${show(expected)}, got ${show(actual)}`);
  }
}

export function assertInstanceOf(
  value: unknown,
  // deno-lint-ignore no-explicit-any
  ctor: abstract new (...args: any[]) => unknown,
  msg?: string,
): void {
  if (!(value instanceof ctor)) {
    throw new AssertionError(`${prefix(msg)}expected instance of ${ctor.name}, got ${show(value)}`);
  }
}

export function assertThrows(
  fn: () => unknown,
  // deno-lint-ignore no-explicit-any
  ctor?: abstract new (...args: any[]) => unknown,
  msgIncludes?: string,
): unknown {
  try {
    fn();
  } catch (err) {
    if (ctor && !(err instanceof ctor)) {
      throw new AssertionError(`expected ${ctor.name} to be thrown, got ${show(err)} (${String(err)})`);
    }
    if (msgIncludes !== undefined) {
      const m = err instanceof Error ? err.message : String(err);
      if (!m.includes(msgIncludes)) {
        throw new AssertionError(`expected error message to include ${show(msgIncludes)}, got ${show(m)}`);
      }
    }
    return err;
  }
  throw new AssertionError("expected function to throw");
}

export async function assertRejects(
  fn: () => Promise<unknown>,
  // deno-lint-ignore no-explicit-any
  ctor?: abstract new (...args: any[]) => unknown,
  msgIncludes?: string,
): Promise<unknown> {
  let promise: Promise<unknown>;
  try {
    promise = fn();
  } catch (err) {
    throw new AssertionError(`expected a rejection, but the function threw synchronously: ${String(err)}`);
  }
  try {
    await promise;
  } catch (err) {
    if (ctor && !(err instanceof ctor)) {
      throw new AssertionError(`expected ${ctor.name} to be rejected, got ${show(err)} (${String(err)})`);
    }
    if (msgIncludes !== undefined) {
      const m = err instanceof Error ? err.message : String(err);
      if (!m.includes(msgIncludes)) {
        throw new AssertionError(`expected error message to include ${show(msgIncludes)}, got ${show(m)}`);
      }
    }
    return err;
  }
  throw new AssertionError("expected promise to reject");
}

/** The thrown error's class name and message, for exact comparisons. */
export function errorShape(fn: () => unknown): [string, string] {
  try {
    fn();
  } catch (err) {
    const e = err as Error;
    return [e?.constructor?.name ?? typeof err, e?.message ?? String(err)];
  }
  throw new AssertionError("expected function to throw");
}
