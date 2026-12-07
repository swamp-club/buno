// Deno.test hooks and extras parity: beforeAll/beforeEach/afterEach/afterAll
// ordering, retry/repeats/timeout semantics, Deno.test.each naming and
// arguments, Deno.test.sanitizer, nested Deno.test, and their validation.
// Order matters: the tests run in registration order and the last one
// checks the log the hooks and earlier tests wrote.

import { assert, assertEquals, assertStrictEquals, assertThrows } from "./_assert.ts";

// deno-lint-ignore no-explicit-any
const test = Deno.test as any;
const log: string[] = [];

Deno.test("hooks: first test runs after every beforeAll", () => {
  log.push("T:first");
  assertEquals(log, ["BA1", "BA2", "BE1:0:undefined", "BE2", "T:first"]);
});

// Hooks registered after a test still apply to it (Deno takes the lists
// when the file's tests start).
Deno.test.beforeAll(() => {
  log.push("BA1");
});
Deno.test.beforeAll(async () => {
  await Promise.resolve();
  log.push("BA2");
});
Deno.test.beforeEach(function (this: unknown, ...args: unknown[]) {
  log.push(`BE1:${args.length}:${typeof this}`);
});
Deno.test.beforeEach(() => {
  log.push("BE2");
});
Deno.test.afterEach(() => {
  log.push("AE1");
});
Deno.test.afterEach(async () => {
  await Promise.resolve();
  log.push("AE2");
});

Deno.test.ignore("hooks: an ignored test runs no hooks", () => {
  log.push("T:ignored");
});

let retryCalls = 0;
Deno.test({
  name: "retry: passes on the third attempt, hooks run around every attempt",
  retry: 2,
  fn() {
    log.push(`T:retry${retryCalls}`);
    if (retryCalls++ < 2) throw new Error(`attempt ${retryCalls}`);
  },
});

let repeatCalls = 0;
Deno.test({
  name: "repeats: runs 1 + repeats times",
  repeats: 2,
  fn() {
    log.push(`T:repeat${repeatCalls++}`);
  },
});

let retryRepeatCalls = 0;
Deno.test({
  name: "retry and repeats: every repetition gets 1 + retry attempts",
  repeats: 1,
  retry: 1,
  fn() {
    // Fails on the first attempt of each repetition.
    if (retryRepeatCalls++ % 2 === 0) throw new Error("first attempt");
  },
});

let timeoutCalls = 0;
Deno.test({
  name: "timeout applies to each attempt: a hung first attempt is retried",
  timeout: 100,
  retry: 1,
  async fn() {
    timeoutCalls++;
    if (timeoutCalls === 1) await new Promise((resolve) => setTimeout(resolve, 400));
  },
});

Deno.test({
  name: "timeout does not fail a test that finishes in time",
  timeout: 2_000,
  async fn() {
    await new Promise((resolve) => setTimeout(resolve, 10));
  },
});

Deno.test({ name: "retry 0 and repeats 0 are accepted", retry: 0, repeats: 0, fn() {} });

Deno.test({
  name: "hooks, timeout and retry survive a test that pollutes Promise.prototype.then and the array iterator",
  timeout: 5_000,
  retry: 1,
  async fn() {
    const originalThen = Promise.prototype.then;
    const originalIterator = Array.prototype[Symbol.iterator];
    try {
      Promise.prototype.then = Array.prototype[Symbol.iterator] = () => {
        throw new Error("polluted");
      };
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      Promise.prototype.then = originalThen;
      Array.prototype[Symbol.iterator] = originalIterator;
    }
  },
});

Deno.test("timeout, retry and repeats validation", () => {
  assertThrows(
    () => test({ name: "x", timeout: -1, fn() {} }),
    TypeError,
    "Test timeout must be a non-negative integer number of milliseconds",
  );
  assertThrows(
    () => test({ name: "x", timeout: 1.5, fn() {} }),
    TypeError,
    "Test timeout must be a non-negative integer number of milliseconds",
  );
  assertThrows(
    () => test({ name: "x", timeout: 2 ** 31, fn() {} }),
    TypeError,
    "Test timeout out of range (must be between 1 and 2147483647 ms)",
  );
  assertThrows(
    () => test({ name: "x", retry: -1, fn() {} }),
    TypeError,
    "Test retry must be a non-negative integer",
  );
  assertThrows(
    () => test({ name: "x", repeats: "2", fn() {} }),
    TypeError,
    "Test repeats must be a non-negative integer",
  );
  assertThrows(
    () => test({ name: "x", repeats: 2 ** 31, fn() {} }),
    TypeError,
    "Test repeats out of range (must be between 0 and 2147483647)",
  );
});

Deno.test("nested Deno.test throws, after validating its arguments", () => {
  assertThrows(
    () => Deno.test("inner", () => {}),
    TypeError,
    "Nested Deno.test() calls are not supported. Use t.step() for nested tests.",
  );
  assertThrows(() => test(""), TypeError, "The test name can't be empty");
  assertThrows(() => test.ignore("inner", () => {}), TypeError, "Nested Deno.test() calls are not supported");
  assertThrows(() => test.each([1])("inner %s", () => {}), TypeError, "Nested Deno.test() calls are not supported");
});

Deno.test("hooks registered while tests run are accepted and never run", () => {
  Deno.test.beforeEach(() => {
    log.push("LATE");
  });
  Deno.test.afterAll(() => {
    log.push("LATE-AA");
  });
});

Deno.test("hook validation", () => {
  for (const kind of ["beforeAll", "beforeEach", "afterEach", "afterAll"]) {
    assertThrows(() => test[kind](123), TypeError, `Expected a function for ${kind} hook`);
    assertThrows(() => test[kind](), TypeError, `Expected a function for ${kind} hook`);
  }
  assertStrictEquals(test.beforeEach(() => {}), undefined);
});

Deno.test("Deno.test.sanitizer validation", () => {
  assertThrows(() => test.sanitizer(null), TypeError, "Deno.test.sanitizer: options must be an object");
  assertThrows(() => test.sanitizer("ops"), TypeError, "Deno.test.sanitizer: options must be an object");
  assertThrows(() => test.sanitizer(), TypeError, "Deno.test.sanitizer: options must be an object");
  assertStrictEquals(test.sanitizer({}), undefined);
  assertStrictEquals(test.sanitizer({ ops: false, resources: false }), undefined);
});

Deno.test("Deno.test statics and their shape", () => {
  const keys = Reflect.ownKeys(Deno.test).filter((k) => !["length", "name", "prototype"].includes(String(k)));
  assertEquals(keys, ["ignore", "only", "beforeAll", "beforeEach", "afterEach", "afterAll", "sanitizer", "each"]);
  assertStrictEquals(typeof test.only.each, "function");
  assertStrictEquals(typeof test.ignore.each, "function");
});

Deno.test("Deno.test.each validation", () => {
  assertThrows(() => test.each("x"), TypeError, "Deno.test.each: expected an array of test cases");
  assertThrows(() => test.each({ length: 1 }), TypeError, "Deno.test.each: expected an array of test cases");
  assertThrows(() => test.each([1])("n"), TypeError, "Deno.test.each: missing test function");
  assertThrows(() => test.each([1])("n", {}), TypeError, "Deno.test.each: missing test function");
  assertThrows(() => test.only.each(null), TypeError, "Deno.test.each: expected an array of test cases");
  assertStrictEquals(typeof test.each([]), "function");
  assertStrictEquals(test.each([]).length, 3);
});

// Registered during module evaluation, so these are real tests: their names
// (compared in JUnit by the differential runner) come from the templates.
const eachArgs: unknown[] = [];
test.each([[1, "a"], [2, "b"]])("each array row %s %d %# %% $0 $1 %x", (...args: unknown[]) => {
  const t = args.at(-1) as Deno.TestContext;
  eachArgs.push([args.length, args.slice(0, -1), t.name]);
});
test.each([{ a: 1, b: { c: "x" } }, { a: "s", b: null }])(
  "each object row $a $b.c $b $missing %s %#",
  (...args: unknown[]) => {
    eachArgs.push([args.length, args[0]]);
  },
);
test.each([1.7, -2.3, "abc", null, 42])("each scalar %d|%i|%f|%j", (...args: unknown[]) => {
  eachArgs.push([args.length, args[0]]);
});
test.each([[3, [4]]])("each formats %i %f %j %o %O", () => {});
test.each(["x"])("each with options %s", { sanitizeOps: false }, (value: string, t: Deno.TestContext) => {
  eachArgs.push([value, t.name]);
});
test.ignore.each([1, 2])("each ignored %s", () => {
  log.push("T:each-ignored");
});
test.each([["\n\t"]])("each escapes control characters %s", () => {});

Deno.test("Deno.test.each passes the row and the context", () => {
  assertEquals(eachArgs, [
    [3, [1, "a"], "each array row 1 NaN 0 % 1 a %x"],
    [3, [2, "b"], "each array row 2 NaN 1 % 2 b %x"],
    [2, { a: 1, b: { c: "x" } }],
    [2, { a: "s", b: null }],
    [2, 1.7],
    [2, -2.3],
    [2, "abc"],
    [2, null],
    [2, 42],
    ["x", "each with options x"],
  ]);
});

Deno.test("hooks: the log shows Deno's order", () => {
  const each = ["BE1:0:undefined", "BE2"];
  const after = ["AE2", "AE1"];
  const around = (t: string) => [...each, t, ...after];
  const expected = [
    "BA1",
    "BA2",
    ...around("T:first"),
    ...around("T:retry0"),
    ...around("T:retry1"),
    ...around("T:retry2"),
    ...around("T:repeat0"),
    ...around("T:repeat1"),
    ...around("T:repeat2"),
  ];
  assertEquals(log.slice(0, expected.length), expected);
  assert(!log.includes("T:ignored"), "the ignored test did not run");
  assert(!log.includes("T:each-ignored"), "ignored each cases did not run");
  assert(!log.includes("LATE"), "a hook registered while tests run never runs");
  assertStrictEquals(retryCalls, 3);
  assertStrictEquals(repeatCalls, 3);
  assertStrictEquals(retryRepeatCalls, 4);
  assertStrictEquals(timeoutCalls, 2);
  // Every test so far ran beforeEach once per attempt.
  assert(log.filter((e) => e === "BE2").length >= 20, "beforeEach ran per attempt");
});

Deno.test.afterAll(() => {
  // afterAll runs once, after the last test; LIFO with any other afterAll.
  if (log.includes("LATE-AA")) throw new Error("a late afterAll ran");
});
