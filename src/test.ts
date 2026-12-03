/**
 * Core `Deno.test` bridge over `bun:test` (item 46 §3.10).
 *
 * - All overloads: `(name, fn)`, `(fn)`, `(def)`, `(name, opts, fn)`,
 *   `(opts, fn)`, plus `Deno.test.ignore` / `Deno.test.only`, with Deno
 *   2.9.8's validation messages (cli/js/40_test.js). Names are escaped like
 *   Deno's, and `only` fails the run after the `only` tests pass.
 * - `bun:test` is loaded lazily on the first call. Outside `bun test`, and
 *   while preloads run, it is unavailable; `Deno.test` is then a silent
 *   no-op, as it is on Deno outside `deno test`.
 * - Deno has no default per-test timeout, `bun test` has 5 s, so every test
 *   is registered with timeout `0` (disabled, measured in B7) unless the
 *   definition sets `timeout`.
 * - `bun:test` cannot register a test from inside a running test, so
 *   `t.step()` runs the step inline and resolves to `boolean`. A failed or
 *   incomplete step fails the parent with Deno's messages.
 * - `sanitizeOps`, `sanitizeResources`, `sanitizeExit`, and `permissions`
 *   are accepted and ignored (Tier 3).
 */

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export type TestStepFn = (t: TestContext) => void | Promise<void>;

export interface TestStepDefinition {
  fn: TestStepFn;
  name: string;
  ignore?: boolean;
  sanitizeOps?: boolean;
  sanitizeResources?: boolean;
  sanitizeExit?: boolean;
}

export interface TestDefinition {
  fn: (t: TestContext) => void | Promise<void>;
  name: string;
  ignore?: boolean;
  only?: boolean;
  sanitizeOps?: boolean;
  sanitizeResources?: boolean;
  sanitizeExit?: boolean;
  permissions?: unknown;
  timeout?: number;
  retry?: number;
  repeats?: number;
}

export interface TestContext {
  readonly name: string;
  readonly origin: string;
  readonly parent?: TestContext;
  step(definition: TestStepDefinition): Promise<boolean>;
  step(name: string, fn: TestStepFn): Promise<boolean>;
  step(fn: TestStepFn): Promise<boolean>;
}

type TestFn = TestDefinition["fn"];

export interface DenoTest {
  (t: TestDefinition): void;
  (fn: TestFn): void;
  (name: string, fn: TestFn): void;
  (options: Omit<TestDefinition, "fn">, fn: TestFn): void;
  (options: Omit<TestDefinition, "fn" | "name">, fn: TestFn): void;
  (name: string, options: Omit<TestDefinition, "fn" | "name">, fn: TestFn): void;
  ignore: DenoTestVariant;
  only: DenoTestVariant;
}

export interface DenoTestVariant {
  (t: Omit<TestDefinition, "ignore" | "only">): void;
  (fn: TestFn): void;
  (name: string, fn: TestFn): void;
  (options: Omit<TestDefinition, "fn" | "ignore" | "only">, fn: TestFn): void;
  (name: string, options: Omit<TestDefinition, "fn" | "name" | "ignore" | "only">, fn: TestFn): void;
}

/** A fully normalized test registration, as passed to the registration hook. */
export interface NormalizedTest {
  name: string;
  fn: TestFn;
  ignore: boolean;
  only: boolean;
  /** Milliseconds, or `undefined` for no timeout. The hook may change it. */
  timeout: number | undefined;
  retry: number | undefined;
  repeats: number | undefined;
  origin: string;
}

/**
 * How a registration is handed to `bun:test`:
 * - `"run"`: as declared (`test`, `test.skip` if ignored, `test.only` if only).
 * - `"skip"`: never executed (`test.skip`).
 * - `"failing"`: executed with the result inverted (`test.failing`).
 * - `"drop"`: not registered at all.
 */
export type RegistrationMode = "run" | "skip" | "failing" | "drop";

/**
 * Internal hook used by the conformance preload to apply its manifest. It
 * returns the registration mode and may set `timeout` on the descriptor.
 */
export type RegistrationHook = (test: NormalizedTest) => RegistrationMode;

let registrationHook: RegistrationHook | undefined;

/** Installs (or with `undefined`, removes) the registration hook. Not part of `Deno`. */
export function setTestRegistrationHook(hook: RegistrationHook | undefined): void {
  registrationHook = hook;
}

const TIMEOUT_MAX = 0x7fffffff;

function encodeTimeout(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < 0
  ) {
    throw new TypeError(
      "Test timeout must be a non-negative integer number of milliseconds",
    );
  }
  if (value === 0) return undefined;
  if (value > TIMEOUT_MAX) {
    throw new TypeError(
      "Test timeout out of range (must be between 1 and 2147483647 ms)",
    );
  }
  return value;
}

function encodeCount(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`Test ${label} must be a non-negative integer`);
  }
  if (value > TIMEOUT_MAX) {
    throw new TypeError(
      `Test ${label} out of range (must be between 0 and 2147483647)`,
    );
  }
  return value;
}

// deno-lint-ignore no-explicit-any
type AnyRecord = Record<string, any>;

function normalize(
  nameOrFnOrOptions: unknown,
  optionsOrFn: unknown,
  maybeFn: unknown,
): { name: string; fn: TestFn; opts: AnyRecord } {
  if (typeof nameOrFnOrOptions === "string") {
    if (!nameOrFnOrOptions) {
      throw new TypeError("The test name can't be empty");
    }
    if (typeof optionsOrFn === "function") {
      return { name: nameOrFnOrOptions, fn: optionsOrFn as TestFn, opts: {} };
    }
    if (!maybeFn || typeof maybeFn !== "function") {
      throw new TypeError("Missing test function");
    }
    const opts = (optionsOrFn ?? {}) as AnyRecord;
    if (opts.fn != undefined) {
      throw new TypeError(
        "Unexpected 'fn' field in options, test function is already provided as the third argument",
      );
    }
    if (opts.name != undefined) {
      throw new TypeError(
        "Unexpected 'name' field in options, test name is already provided as the first argument",
      );
    }
    return { name: nameOrFnOrOptions, fn: maybeFn as TestFn, opts };
  }
  if (typeof nameOrFnOrOptions === "function") {
    if (!nameOrFnOrOptions.name) {
      throw new TypeError("The test function must have a name");
    }
    if (optionsOrFn != undefined) {
      throw new TypeError("Unexpected second argument to Deno.test()");
    }
    if (maybeFn != undefined) {
      throw new TypeError("Unexpected third argument to Deno.test()");
    }
    return {
      name: nameOrFnOrOptions.name,
      fn: nameOrFnOrOptions as TestFn,
      opts: {},
    };
  }
  const def = (nameOrFnOrOptions ?? {}) as AnyRecord;
  let fn: TestFn;
  if (typeof optionsOrFn === "function") {
    fn = optionsOrFn as TestFn;
    if (def.fn != undefined) {
      throw new TypeError(
        "Unexpected 'fn' field in options, test function is already provided as the second argument",
      );
    }
  } else {
    if (!def.fn || typeof def.fn !== "function") {
      throw new TypeError(
        "Expected 'fn' field in the first argument to be a test function",
      );
    }
    fn = def.fn;
  }
  const name = def.name ?? fn.name;
  if (!name) {
    throw new TypeError("The test name can't be empty");
  }
  return { name, fn, opts: def };
}

interface BunTestFn {
  (name: string, fn: () => unknown, options?: AnyRecord): void;
  skip: BunTestFn;
  only: BunTestFn;
  failing: BunTestFn;
}

let bunTest: BunTestFn | null | undefined;
let bunAfterAll: ((fn: () => unknown) => void) | undefined;

function loadBunTest(): BunTestFn | null {
  if (bunTest !== undefined) return bunTest;
  try {
    const require = createRequire(import.meta.url);
    const mod = require("bun:test") as {
      test: BunTestFn;
      afterAll: (fn: () => unknown) => void;
    };
    bunTest = mod.test;
    bunAfterAll = mod.afterAll;
  } catch {
    // Not running under `bun test`, or still inside a preload. Do not cache
    // the failure: a preload that calls Deno.test early must not disable the
    // bridge for the test file that loads after it.
    return null;
  }
  return bunTest;
}

const thisFile = import.meta.path;

/**
 * File URL of the test module. Deno reports the module being tested, not the
 * module that called `Deno.test` (a shared helper, `@std/testing/bdd`), and
 * `@std/testing/snapshot` locates `__snapshots__/` from it. Under `bun test`,
 * `Bun.main` is the test file being loaded; the first stack frame outside
 * this module is the fallback.
 */
function callerOrigin(): string {
  if (typeof Bun !== "undefined" && /^(?:\/|[A-Za-z]:[\\/])/.test(Bun.main ?? "")) {
    return pathToFileURL(Bun.main).href;
  }
  const stack = new Error().stack ?? "";
  for (const line of stack.split("\n").slice(1)) {
    const m = /\(?((?:file:\/\/)?(?:[A-Za-z]:)?[^():]+):\d+:\d+\)?\s*$/.exec(line);
    const file = m?.[1]?.trim();
    if (!file || file === thisFile || file.startsWith("native")) continue;
    if (file.startsWith("file://")) return file;
    if (file.startsWith("/") || /^[A-Za-z]:/.test(file)) {
      return pathToFileURL(file).href;
    }
  }
  return typeof Bun !== "undefined" ? pathToFileURL(Bun.main).href : "";
}

interface StepState {
  completed: boolean;
  failed: boolean;
  children: StepState[];
}

function createContext(
  name: string,
  origin: string,
  parent: TestContext | undefined,
  state: StepState,
): TestContext {
  const ctx = {
    [Symbol.toStringTag]: "TestContext",
    name,
    parent,
    origin,
    async step(
      nameOrFnOrOptions: string | TestStepFn | TestStepDefinition,
      maybeFn?: TestStepFn,
    ): Promise<boolean> {
      if (state.completed) {
        throw new Error(
          "Cannot run test step after parent scope has finished execution. " +
            "Ensure any `.step(...)` calls are executed before their parent scope completes execution.",
        );
      }
      let def: TestStepDefinition;
      if (typeof nameOrFnOrOptions === "string") {
        if (typeof maybeFn !== "function") {
          throw new TypeError("Expected function for second argument");
        }
        def = { name: nameOrFnOrOptions, fn: maybeFn };
      } else if (typeof nameOrFnOrOptions === "function") {
        if (!nameOrFnOrOptions.name) {
          throw new TypeError("The step function must have a name");
        }
        if (maybeFn != undefined) {
          throw new TypeError(
            "Unexpected second argument to TestContext.step()",
          );
        }
        def = { name: nameOrFnOrOptions.name, fn: nameOrFnOrOptions };
      } else if (typeof nameOrFnOrOptions === "object" && nameOrFnOrOptions !== null) {
        def = nameOrFnOrOptions;
      } else {
        throw new TypeError("Expected a test definition or name and function");
      }

      const child: StepState = { completed: false, failed: false, children: [] };
      state.children.push(child);
      if (def.ignore) {
        child.completed = true;
        return false;
      }
      const childCtx = createContext(escapeName(def.name), origin, ctx, child);
      try {
        await def.fn(childCtx);
        assertStepsSettled(child);
      } catch (err) {
        child.failed = true;
        reportStepFailure(childCtx, err);
      } finally {
        child.completed = true;
      }
      return !child.failed;
    },
  };
  return ctx as TestContext;
}

/** Deno's `escapeName` (cli/js/40_test_common.js): control characters in test and step names are escaped. */
function escapeName(name: string): string {
  if (typeof name !== "string") return name;
  let escaped = "";
  let last = 0;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      escaped += name.slice(last, i) + escapeControlChar(code);
      last = i + 1;
    }
  }
  return last === 0 ? name : escaped + name.slice(last);
}

function escapeControlChar(code: number): string {
  switch (code) {
    case 0x08:
      return "\\b";
    case 0x09:
      return "\\t";
    case 0x0a:
      return "\\n";
    case 0x0b:
      return "\\v";
    case 0x0c:
      return "\\f";
    case 0x0d:
      return "\\r";
  }
  return `\\x${code.toString(16).padStart(2, "0")}`;
}

function fullName(ctx: TestContext): string {
  return ctx.parent ? `${fullName(ctx.parent)} ... ${ctx.name}` : ctx.name;
}

function reportStepFailure(ctx: TestContext, err: unknown): void {
  const detail = err instanceof Error ? (err.stack ?? String(err)) : String(err);
  console.error(`${fullName(ctx)} ... FAILED\n${detail}`);
}

/** Throws Deno's parent-failure error if a step is still running or failed. */
function assertStepsSettled(state: StepState): void {
  if (state.children.some((c) => !c.completed)) {
    throw new Error(
      "Completed while steps were still running. Ensure all steps are awaited with `await t.step(...)`.",
    );
  }
  const failed = state.children.filter((c) => c.failed).length;
  if (failed > 0) {
    throw new Error(
      failed === 1 ? "1 test step failed." : `${failed} test steps failed.`,
    );
  }
}

function register(
  args: [unknown, unknown, unknown],
  overrides: { ignore?: boolean; only?: boolean },
): void {
  const test = loadBunTest();
  if (!test) return;

  const { name, fn, opts } = normalize(...args);
  const normalized: NormalizedTest = {
    name: escapeName(name),
    fn,
    ignore: !!(overrides.ignore ?? opts.ignore),
    only: !!(overrides.only ?? opts.only),
    timeout: encodeTimeout(opts.timeout),
    retry: encodeCount(opts.retry, "retry"),
    repeats: encodeCount(opts.repeats, "repeats"),
    origin: callerOrigin(),
  };

  const mode = registrationHook ? registrationHook(normalized) : "run";
  if (mode === "drop") return;

  const run = async () => {
    const state: StepState = { completed: false, failed: false, children: [] };
    const ctx = createContext(normalized.name, normalized.origin, undefined, state);
    try {
      // `bun:test` treats a function that declares a parameter as
      // callback-style (`done`), so the user function is always called
      // from this zero-arity wrapper.
      await normalized.fn(ctx);
      assertStepsSettled(state);
    } finally {
      state.completed = true;
    }
  };

  const bunOptions: AnyRecord = { timeout: normalized.timeout ?? 0 };
  if (normalized.retry !== undefined) bunOptions.retry = normalized.retry;
  if (normalized.repeats !== undefined) bunOptions.repeats = normalized.repeats;

  let registerFn: BunTestFn;
  if (mode === "skip" || normalized.ignore) registerFn = test.skip;
  else if (mode === "failing") registerFn = test.failing;
  else if (normalized.only) registerFn = test.only;
  else registerFn = test;

  try {
    registerFn(normalized.name, run, bunOptions);
  } catch (err) {
    // `bun:test` throws when `test()` is called during preload or outside
    // the runner; Deno.test is a silent no-op there.
    if (isOutsideRunnerError(err)) return;
    throw err;
  }
  if (normalized.only) failRunForOnly(normalized.origin);
}

const onlyReported = new Set<string>();

/**
 * Deno runs only the `only` tests and then fails the run with
 * `Test failed because the "only" option was used`, so a stray `.only`
 * cannot leave CI green. `bun:test` filters the same way but passes; a
 * file-level `afterAll` that throws restores the failure.
 */
function failRunForOnly(origin: string): void {
  if (!bunAfterAll || onlyReported.has(origin)) return;
  onlyReported.add(origin);
  bunAfterAll(() => {
    throw new Error('Test failed because the "only" option was used');
  });
}

function isOutsideRunnerError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Bun 1.4.5: "Cannot use test outside of the test runner. Run \"bun test\"
  // to run tests." and "Cannot use test during preload."
  return /^Cannot use \w+ (?:outside of the test runner|during preload)/.test(msg);
}

function makeTest(): DenoTest {
  const test = function test(
    nameOrFnOrOptions: unknown,
    optionsOrFn?: unknown,
    maybeFn?: unknown,
  ): void {
    register([nameOrFnOrOptions, optionsOrFn, maybeFn], {});
  } as DenoTest;
  test.ignore = function (
    nameOrFnOrOptions: unknown,
    optionsOrFn?: unknown,
    maybeFn?: unknown,
  ): void {
    register([nameOrFnOrOptions, optionsOrFn, maybeFn], { ignore: true });
  } as DenoTestVariant;
  test.only = function (
    nameOrFnOrOptions: unknown,
    optionsOrFn?: unknown,
    maybeFn?: unknown,
  ): void {
    register([nameOrFnOrOptions, optionsOrFn, maybeFn], { only: true });
  } as DenoTestVariant;
  return test;
}

/** `Deno.test`. */
export const test: DenoTest = makeTest();
