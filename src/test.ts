/**
 * Core `Deno.test` bridge over `bun:test`.
 *
 * - All overloads: `(name, fn)`, `(fn)`, `(def)`, `(name, opts, fn)`,
 *   `(opts, fn)`, plus `Deno.test.ignore` / `Deno.test.only`, with Deno
 *   2.9.8's validation messages (cli/js/40_test.js). Names are escaped like
 *   Deno's, and `only` fails the run after the `only` tests pass.
 * - `bun:test` is loaded lazily on the first call. Outside `bun test`, and
 *   while preloads run, it is unavailable; `Deno.test` and every static
 *   (`beforeAll`…`afterAll`, `sanitizer`, `each`) are then silent no-ops
 *   without validation, like Deno's `noopTest` outside `deno test`. Their
 *   shape (`length` 0, statics in Deno's order) is `noopTest`'s, which is
 *   what `deno run`/`deno eval` expose (`deno test` reports length 3).
 * - Hooks are per test file, as in Deno (cli/tools/test/mod.rs):
 *   `beforeAll` FIFO before the first test, `afterAll` LIFO after the last,
 *   `beforeEach` FIFO / `afterEach` LIFO around every attempt of every
 *   non-ignored test. The first error in a hook list stops that list. A
 *   `beforeEach` error fails the test without running it (after running
 *   `afterEach`) and is not retried; an `afterEach` error fails a test that
 *   passed and is not retried; a `beforeAll` error runs no test. Hooks
 *   registered once tests have started are accepted and never run. Hooks
 *   are called with no arguments and have no timeout.
 * - `timeout`, `retry`, `repeats` follow Deno: the timeout applies to each
 *   attempt of the test function (not to hooks) and fails it with "Test
 *   timed out after Nms."; each of the `1 + repeats` repetitions must pass
 *   and gets up to `1 + retry` attempts. `bun:test`'s own timeout, retry
 *   and repeats are not used (every test is registered with timeout `0`,
 *   disabled, measured in B7).
 * - `Deno.test()` once the file's tests are running throws Deno's "Nested
 *   Deno.test() calls are not supported" `TypeError`.
 * - `bun:test` cannot register a test from inside a running test, so
 *   `t.step()` runs the step inline and resolves to `boolean`. A failed or
 *   incomplete step fails the parent with Deno's messages.
 * - Bun's reporters list only the top-level test. With `BUNO_STEP_REPORT`
 *   set to a file path, every step of every attempt is appended to it as a
 *   JSON line `{file, name, outcome, message?}` in the form Deno's JUnit
 *   report gives step cases: `name` is `test > step > leaf`, `outcome`
 *   `passed`/`failed`/`skipped` (ignored), `message` Deno's failure overview
 *   (`Uncaught Error: x`, `1 test step failed`), in the order the steps
 *   started (a step still running when its attempt timed out is appended
 *   when it ends). A test harness merges these with Bun's JUnit cases.
 * - `sanitizeOps`, `sanitizeResources`, `sanitizeExit`, `permissions`, and
 *   `Deno.test.sanitizer()` are validated as Deno does and otherwise ignored.
 * - `Deno.bench` is a no-op unless the opt-in bench runner
 *   (`scripts/bench.ts`, src/bench.ts) has enabled registration, as it is
 *   outside `deno bench`.
 */

import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "./inspect.ts";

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

export type TestHookFn = () => void | Promise<void>;

/** `Deno.test.each(cases)`: registers one test per case. */
export type TestEach = <T>(cases: readonly T[]) => (
  name: string,
  optionsOrFn: Omit<TestDefinition, "fn" | "name"> | ((...args: unknown[]) => void | Promise<void>),
  maybeFn?: (...args: unknown[]) => void | Promise<void>,
) => void;

export interface DenoTest {
  (t: TestDefinition): void;
  (fn: TestFn): void;
  (name: string, fn: TestFn): void;
  (options: Omit<TestDefinition, "fn">, fn: TestFn): void;
  (options: Omit<TestDefinition, "fn" | "name">, fn: TestFn): void;
  (name: string, options: Omit<TestDefinition, "fn" | "name">, fn: TestFn): void;
  ignore: DenoTestVariant;
  only: DenoTestVariant;
  beforeAll(fn: TestHookFn): void;
  beforeEach(fn: TestHookFn): void;
  afterEach(fn: TestHookFn): void;
  afterAll(fn: TestHookFn): void;
  sanitizer(options: { ops?: boolean; resources?: boolean }): void;
  each: TestEach;
}

export interface DenoTestVariant {
  (t: Omit<TestDefinition, "ignore" | "only">): void;
  (fn: TestFn): void;
  (name: string, fn: TestFn): void;
  (options: Omit<TestDefinition, "fn" | "ignore" | "only">, fn: TestFn): void;
  (name: string, options: Omit<TestDefinition, "fn" | "name" | "ignore" | "only">, fn: TestFn): void;
  each: TestEach;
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
  each(table: readonly unknown[]): (name: string, fn: () => unknown) => void;
}

type BunHook = (fn: () => unknown, timeout?: number) => void;

interface BunTestModule {
  test: BunTestFn;
  beforeAll: BunHook;
  afterAll: BunHook;
}

let bunModule: BunTestModule | undefined;

function loadBunTest(): BunTestModule | null {
  if (bunModule) return bunModule;
  try {
    const require = createRequire(import.meta.url);
    bunModule = require("bun:test") as BunTestModule;
  } catch {
    // Not running under Bun. Do not cache the failure.
    return null;
  }
  return bunModule;
}

type HookFn = () => unknown;

/** Per test file state (Deno keeps hooks per test module). */
interface FileState {
  beforeAll: HookFn[];
  beforeEach: HookFn[];
  afterEach: HookFn[];
  afterAll: HookFn[];
  /** The file's tests have started: Deno's registration phase has ended. */
  started: boolean;
  onlyReported: boolean;
}

const fileStates = new Map<string, FileState>();

/**
 * Calls hooks in order (or in reverse) until the first error, which is
 * returned: Deno's `call_hooks`. Index loops, not iterators: a test may have
 * replaced `Array.prototype[Symbol.iterator]` (upstream's prototype
 * pollution tests), and Deno's runner uses primordials.
 */
async function callHooks(hooks: readonly HookFn[], reverse = false): Promise<{ error: unknown } | undefined> {
  const n = hooks.length;
  for (let i = 0; i < n; i++) {
    const hook = hooks[reverse ? n - 1 - i : i]!;
    try {
      await hook(); // no receiver: Deno calls hooks with `this` undefined
    } catch (error) {
      return { error };
    }
  }
  return undefined;
}

/**
 * The calling test file's state, or `null` outside the test runner (and
 * during preloads), where `Deno.test` and its statics are no-ops. The first
 * call for a file registers one `bun:test` `beforeAll`/`afterAll` pair that
 * runs the file's Deno hooks. The runner is detected by registering: requiring
 * `bun:test` succeeds everywhere under Bun, and `beforeAll` alone would not
 * tell a preload from a test file (a preload may call it, to add hooks for
 * every file), so an empty `test.each` table, which registers nothing but
 * throws during preloads too, goes first.
 *
 * The state lasts until the file's `afterAll` has run, so a later load of
 * the same file in this process (`bun test --rerun-each`) starts over.
 */
function currentFile(): FileState | null {
  const mod = loadBunTest();
  if (!mod) return null;
  const origin = callerOrigin();
  const existing = fileStates.get(origin);
  if (existing) return existing;
  const state: FileState = {
    beforeAll: [],
    beforeEach: [],
    afterEach: [],
    afterAll: [],
    started: false,
    onlyReported: false,
  };
  try {
    mod.test.each([])("buno runner probe", () => {});
    mod.beforeAll(async () => {
      state.started = true;
      const failure = await callHooks(state.beforeAll);
      if (failure) throw failure.error;
    }, 0);
  } catch (err) {
    // "Cannot use test.each() during preload" / "Cannot use beforeAll()
    // outside of the test runner". Not cached: a preload that calls
    // Deno.test early must not disable the bridge for the test file that
    // loads after it.
    if (isOutsideRunnerError(err)) return null;
    throw err;
  }
  mod.afterAll(async () => {
    try {
      const failure = await callHooks(state.afterAll, true);
      if (failure) throw failure.error;
    } finally {
      if (fileStates.get(origin) === state) fileStates.delete(origin);
    }
  }, 0);
  fileStates.set(origin, state);
  return state;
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
  /** This step's record in the step report (steps only, when reporting). */
  record?: StepRecord;
  /** The current attempt's step report buffer (when reporting). */
  report?: StepRecord[];
}

/** A step case, as Deno's JUnit report gives it: one line of `BUNO_STEP_REPORT`. */
interface StepRecord {
  file: string;
  name: string;
  /** Unset while the step runs. */
  outcome?: "passed" | "failed" | "skipped";
  message?: string;
  /** Set once the record has been appended to the file. */
  written?: boolean;
}

/**
 * The step report file (absolute, so a test that changes the working
 * directory does not move it), and the functions that write it, taken at
 * load: a test may change the environment or replace `node:fs` or `JSON`
 * functions.
 */
const stepReportPath = process.env.BUNO_STEP_REPORT ? resolvePath(process.env.BUNO_STEP_REPORT) : undefined;
const appendStepReport = appendFileSync;
const stringify = JSON.stringify;
let stepReportFailed = false;
/** Attempt buffers already flushed: a record that settles later is appended on its own. */
const flushedReports = new WeakSet<StepRecord[]>();

/**
 * Appends an attempt's finished step records not yet written. A step still
 * running (the attempt timed out) has no outcome yet: it is appended when it
 * ends, as Deno's report lists it with the outcome it ends with.
 */
function flushStepReport(records: StepRecord[] | undefined): void {
  if (!stepReportPath || !records || stepReportFailed) return;
  flushedReports.add(records);
  let lines = "";
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.outcome === undefined || r.written) continue;
    r.written = true;
    lines += stringify(r.message === undefined
      ? { file: r.file, name: r.name, outcome: r.outcome }
      : { file: r.file, name: r.name, outcome: r.outcome, message: r.message }) + "\n";
  }
  if (!lines) return;
  try {
    appendStepReport(stepReportPath, lines);
  } catch (err) {
    // The tests still run; the harness sees only top-level results.
    stepReportFailed = true;
    process.stderr.write(`buno: cannot write BUNO_STEP_REPORT ${stepReportPath}: ${err}\n`);
  }
}

/**
 * Deno fails a step left running when its parent finishes with "Didn't
 * complete before parent", and so every step still running below it; the
 * step's own outcome, when it ends, no longer counts.
 */
function settleChildRecords(state: StepState): void {
  // Index loop: a test may have replaced the array iterator (see callHooks).
  for (let i = 0; i < state.children.length; i++) {
    const c = state.children[i]!;
    if (c.completed) continue;
    if (c.record && c.record.outcome === undefined) {
      c.record.outcome = "failed";
      c.record.message = "Didn't complete before parent";
    }
    settleChildRecords(c);
  }
}

/** Appends `report`'s records that settled after the attempt was flushed (a timed-out attempt's). */
function flushLateRecords(report: StepRecord[] | undefined): void {
  if (report && flushedReports.has(report)) flushStepReport(report);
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

      const child: StepState = { completed: false, failed: false, children: [], report: state.report };
      const stepName = escapeName(def.name);
      if (state.report) {
        child.record = { file: origin, name: `${junitName(ctx as TestContext)} > ${stepName}` };
        state.report.push(child.record);
      }
      state.children.push(child);
      if (def.ignore) {
        child.completed = true;
        if (child.record) child.record.outcome = "skipped";
        flushLateRecords(child.report);
        return false;
      }
      const childCtx = createContext(stepName, origin, ctx, child);
      let failure: unknown;
      try {
        // No receiver: Deno calls the step function with `this` undefined.
        const fn = def.fn;
        await fn(childCtx);
        assertStepsSettled(child);
      } catch (err) {
        child.failed = true;
        failure = err;
        reportStepFailure(childCtx, err);
      } finally {
        settleChildRecords(child);
        if (child.record && child.record.outcome === undefined) {
          child.record.outcome = child.failed ? "failed" : "passed";
          if (child.failed) child.record.message = failureOverview(failure);
        }
        child.completed = true;
        flushLateRecords(child.report);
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

/** The name Deno's JUnit report gives a step: `test > step > leaf`. */
function junitName(ctx: TestContext): string {
  return ctx.parent ? `${junitName(ctx.parent)} > ${ctx.name}` : ctx.name;
}

function reportStepFailure(ctx: TestContext, err: unknown): void {
  const detail = err instanceof Error ? (err.stack ?? String(err)) : String(err);
  console.error(`${fullName(ctx)} ... FAILED\n${detail}`);
}

/**
 * Deno's failure overviews (`TestFailure::overview`) for the errors this
 * bridge makes, where it is not `Uncaught <error>`.
 */
const overviews = new WeakMap<object, string>();

function stepsError(message: string, overview: string): Error {
  const error = new Error(message);
  overviews.set(error, overview);
  return error;
}

/** Throws Deno's parent-failure error if a step is still running or failed. */
function assertStepsSettled(state: StepState): void {
  if (state.children.some((c) => !c.completed)) {
    throw stepsError(
      "Completed while steps were still running. Ensure all steps are awaited with `await t.step(...)`.",
      "Completed while steps were still running",
    );
  }
  const failed = state.children.filter((c) => c.failed).length;
  if (failed > 0) {
    const overview = failed === 1 ? "1 test step failed" : `${failed} test steps failed`;
    throw stepsError(`${overview}.`, overview);
  }
}

function register(
  args: [unknown, unknown, unknown],
  overrides: { ignore?: boolean; only?: boolean },
): void {
  const file = currentFile();
  if (!file) return;
  const test = bunModule!.test;

  const { name, fn, opts } = normalize(args[0], args[1], args[2]);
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
  if (file.started) {
    throw new TypeError(
      "Nested Deno.test() calls are not supported. Use t.step() for nested tests.",
    );
  }

  const mode = registrationHook ? registrationHook(normalized) : "run";
  if (mode === "drop") return;

  // One context per test, as in Deno; its step state is reset per attempt.
  const state: StepState = { completed: false, failed: false, children: [] };
  const ctx = createContext(normalized.name, normalized.origin, undefined, state);
  const attempt = async () => {
    // This attempt's steps: a timed-out attempt that ends during a retry must
    // settle its own steps' records, not the retry's.
    const children: StepState[] = state.children = [];
    state.completed = false;
    // A new buffer per attempt: a step an earlier, timed-out attempt left
    // running keeps writing to its own.
    const report = state.report = stepReportPath ? [] : undefined;
    try {
      // No receiver: Deno calls the test function with `this` undefined.
      const fn = normalized.fn;
      await fn(ctx);
      assertStepsSettled(state);
    } finally {
      settleChildRecords({ completed: false, failed: false, children });
      state.completed = true;
      flushLateRecords(report);
    }
  };

  // `bun:test` treats a function that declares a parameter as callback-style
  // (`done`), so the user function is always called from this zero-arity
  // wrapper. The loop is Deno's `run_tests_for_worker_inner`.
  const run = async () => {
    const retry = normalized.retry ?? 0;
    const repeats = normalized.repeats ?? 0;
    for (let repetition = 0; repetition <= repeats; repetition++) {
      for (let tries = 0;; tries++) {
        const beforeEachFailure = await callHooks(file.beforeEach);
        if (beforeEachFailure) {
          // afterEach still runs for cleanup; its errors are ignored.
          await callHooks(file.afterEach, true);
          throw beforeEachFailure.error;
        }
        let failure: { error: unknown } | undefined;
        try {
          await withTimeout(attempt, normalized.timeout);
        } catch (error) {
          failure = { error };
        }
        // Deno's JUnit report lists the steps of every attempt and repetition.
        flushStepReport(state.report);
        const afterEachFailure = await callHooks(file.afterEach, true);
        if (!failure) {
          if (afterEachFailure) throw afterEachFailure.error;
          break;
        }
        if (tries < retry) {
          reportRetry(normalized.name, tries + 1, failure.error);
          continue;
        }
        throw failure.error;
      }
    }
  };

  let registerFn: BunTestFn;
  if (mode === "skip" || normalized.ignore) registerFn = test.skip;
  else if (mode === "failing") registerFn = test.failing;
  else if (normalized.only) registerFn = test.only;
  else registerFn = test;

  registerFn(normalized.name, run, { timeout: 0 });
  if (normalized.only) failRunForOnly(file);
}

/**
 * The runtime's own timers, captured at load: Deno's timeout does not go
 * through the global `setTimeout`, which a test may replace
 * (`@std/testing` FakeTime) and then advance past the timeout.
 */
const nativeSetTimeout: typeof setTimeout = globalThis.setTimeout;
const nativeClearTimeout: typeof clearTimeout = globalThis.clearTimeout;

/** The timeout errors `withTimeout` made, with their limit (for the retry line). */
const timeouts = new WeakMap<object, number>();

/**
 * Deno's per-attempt timeout: fails the attempt, does not stop the function.
 * The timer is armed before the attempt starts. No `Promise.race` or
 * `.then()`: the test body may have replaced `Promise.prototype.then` or the
 * array iterator while it awaits, and `await` on a native promise uses
 * neither.
 */
function withTimeout(start: () => Promise<void>, ms: number | undefined): Promise<void> {
  if (ms === undefined) return start();
  return new Promise<void>((resolve, reject) => {
    const timer = nativeSetTimeout(() => {
      const error = new Error(`Test timed out after ${ms}ms.`);
      timeouts.set(error, ms);
      reject(error);
    }, ms);
    (async () => {
      try {
        await start();
        resolve();
      } catch (error) {
        reject(error);
      } finally {
        nativeClearTimeout(timer);
      }
    })();
  });
}

/**
 * Deno's one-line description of a failure (`TestFailure::overview`), as its
 * retry lines and JUnit `message` attributes give it: `Uncaught Error: x`,
 * `Uncaught "thrown value"`, `Timed out after Nms`, `1 test step failed`.
 */
function failureOverview(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const timedOut = timeouts.get(error);
    if (timedOut !== undefined) return `Timed out after ${timedOut}ms`;
    const overview = overviews.get(error);
    if (overview !== undefined) return overview;
  }
  if (error instanceof Error) {
    // As V8 words it (Error.prototype.toString): no `: ` when either part is empty.
    const name = String(error.name ?? "");
    const message = String(error.message ?? "");
    const text = name && message ? `${name}: ${message}` : name || message;
    return text ? `Uncaught ${text}` : "Uncaught";
  }
  try {
    return `Uncaught ${inspect(error)}`;
  } catch {
    return "Uncaught";
  }
}

/** Deno's reporter line for a failed attempt that will be retried. */
function reportRetry(name: string, attempt: number, error: unknown): void {
  process.stderr.write(`${name} ... retrying (attempt ${attempt} failed) (${failureOverview(error)})\n`);
}

/**
 * Deno runs only the `only` tests and then fails the run with
 * `Test failed because the "only" option was used`, so a stray `.only`
 * cannot leave CI green. `bun:test` filters the same way but passes; a
 * file-level `afterAll` that throws restores the failure.
 */
function failRunForOnly(file: FileState): void {
  if (file.onlyReported) return;
  file.onlyReported = true;
  bunModule!.afterAll(() => {
    throw new Error('Test failed because the "only" option was used');
  });
}

function isOutsideRunnerError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Bun 1.4.5: "Cannot use test outside of the test runner. Run \"bun test\"
  // to run tests.", "Cannot use beforeAll() outside of the test runner. …",
  // "Cannot use test during preload." and "Cannot use test.each() during
  // preload."
  return /^Cannot use [\w.]+(?:\(\))? (?:outside of the test runner|during preload)/.test(msg);
}

function registerHook(kind: "beforeAll" | "beforeEach" | "afterEach" | "afterAll", fn: unknown): void {
  const file = currentFile();
  if (!file) return;
  if (typeof fn !== "function") {
    throw new TypeError(`Expected a function for ${kind} hook`);
  }
  // Deno takes the hook lists when the file's tests start; later
  // registrations are accepted and never run.
  if (file.started) return;
  file[kind].push(fn as HookFn);
}

/**
 * Module-level sanitizer settings from `Deno.test.sanitizer()`. Validated
 * and kept like Deno's; buno has no sanitizers, so they have no effect.
 */
let moduleSanitizeOps: unknown;
let moduleSanitizeResources: unknown;

function sanitizer(options: unknown): void {
  if (!currentFile()) return;
  if (typeof options !== "object" || options === null) {
    throw new TypeError("Deno.test.sanitizer: options must be an object");
  }
  const o = options as { ops?: unknown; resources?: unknown };
  if (o.ops !== undefined) moduleSanitizeOps = o.ops;
  if (o.resources !== undefined) moduleSanitizeResources = o.resources;
}

/** The module-level sanitizer settings (for tests; they change nothing). */
export function getModuleSanitizers(): { ops: unknown; resources: unknown } {
  return { ops: moduleSanitizeOps, resources: moduleSanitizeResources };
}

// Deno.test.each name templates (cli/js/40_test.js): printf-style tokens and
// `$`-prefixed object paths.
const EACH_NAME_TOKEN = /%[sdifjoO#%]|\$[\w$]+(?:\.[\w$]+)*/g;

function eachStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function eachResolvePath(row: unknown, path: string): unknown {
  let current = row as AnyRecord | null | undefined;
  for (const part of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    current = current[part];
  }
  return current;
}

function formatEachName(template: unknown, row: unknown, index: number): string {
  if (typeof template !== "string") {
    throw new TypeError("Deno.test.each: test name must be a string");
  }
  const positional = Array.isArray(row) ? row : [row];
  let argIndex = 0;
  return template.replace(EACH_NAME_TOKEN, (token) => {
    if (token === "%%") return "%";
    if (token === "%#") return String(index);
    if (token[0] === "$") return eachStringify(eachResolvePath(row, token.slice(1)));
    const value = positional[argIndex++];
    switch (token) {
      case "%s":
        return String(value);
      case "%d":
      case "%i": {
        const n = Number(value);
        return Number.isNaN(n) ? "NaN" : String(Math.trunc(n));
      }
      case "%f":
        return String(Number(value));
      default: // %j %o %O
        return eachStringify(value);
    }
  });
}

/** `Deno.test.each` (and `.only.each` / `.ignore.each`) bound to `overrides`. */
function createEach(overrides: { ignore?: boolean; only?: boolean }): TestEach {
  return function each(...args: unknown[]) {
    // Outside the runner Deno's `noopTestEach` validates nothing.
    if (!currentFile()) return () => {};
    const cases = args[0];
    if (!Array.isArray(cases)) {
      throw new TypeError("Deno.test.each: expected an array of test cases");
    }
    return function (name: unknown, optionsOrFn?: unknown, maybeFn?: unknown): void {
      let options: unknown;
      let fn: unknown;
      if (typeof optionsOrFn === "function") {
        fn = optionsOrFn;
      } else {
        options = optionsOrFn;
        fn = maybeFn;
      }
      if (typeof fn !== "function") {
        throw new TypeError("Deno.test.each: missing test function");
      }
      for (let index = 0; index < cases.length; index++) {
        const row: unknown = cases[index];
        const caseName = formatEachName(name, row, index);
        const rowArgs: unknown[] = Array.isArray(row) ? row : [row];
        const caseFn = (t: TestContext) =>
          Reflect.apply(fn as (...a: unknown[]) => unknown, undefined, rowArgs.concat([t])) as void;
        if (options === undefined) register([caseName, caseFn, undefined], overrides);
        else register([caseName, options, caseFn], overrides);
      }
    };
  } as TestEach;
}

function makeTest(): DenoTest {
  // Rest parameters keep every `length` at 0, as on Deno's `noopTest`.
  const test = function test(...args: unknown[]): void {
    register([args[0], args[1], args[2]], {});
  } as DenoTest;
  test.ignore = function (...args: unknown[]): void {
    register([args[0], args[1], args[2]], { ignore: true });
  } as DenoTestVariant;
  test.only = function (...args: unknown[]): void {
    register([args[0], args[1], args[2]], { only: true });
  } as DenoTestVariant;
  test.beforeAll = (...args: unknown[]) => registerHook("beforeAll", args[0]);
  test.beforeEach = (...args: unknown[]) => registerHook("beforeEach", args[0]);
  test.afterEach = (...args: unknown[]) => registerHook("afterEach", args[0]);
  test.afterAll = (...args: unknown[]) => registerHook("afterAll", args[0]);
  test.sanitizer = (...args: unknown[]) => sanitizer(args[0]);
  test.each = createEach({});
  test.only.each = createEach({ only: true });
  test.ignore.each = createEach({ ignore: true });
  return test;
}

/** `Deno.test`. */
export const test: DenoTest = makeTest();

/**
 * Global slot through which the opt-in bench runner (src/bench.ts) receives
 * `Deno.bench` registrations. Unset, `Deno.bench` is a no-op, as it is
 * outside `deno bench`: it validates nothing and never runs the function.
 */
export const BENCH_REGISTRY: unique symbol = Symbol.for("buno.bench.registry") as never;

/** `Deno.bench`. */
export function bench(...args: unknown[]): void {
  const registry = (globalThis as Record<symbol, unknown>)[BENCH_REGISTRY];
  if (typeof registry === "function") registry(args);
}
