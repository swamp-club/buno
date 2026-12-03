// Deno.test bridge parity: overloads, TestContext, steps, validation, and
// the absence of a default per-test timeout.

import { assert, assertStrictEquals, assertThrows } from "./_assert.ts";

Deno.test("overload: (name, fn)", () => {});

Deno.test(function overloadNamedFunction() {});

Deno.test({
  name: "overload: (def)",
  fn() {},
});

Deno.test("overload: (name, opts, fn)", { permissions: { read: true } }, () => {});

Deno.test({ name: "overload: (opts with name, fn)" }, () => {});

Deno.test({ sanitizeOps: false, sanitizeResources: false }, function overloadOptsFn() {});

Deno.test({
  name: "sanitizer and permission options are accepted",
  sanitizeOps: true,
  sanitizeResources: true,
  sanitizeExit: true,
  permissions: { read: true, write: false },
  fn() {},
});

Deno.test({ name: "ignored via definition field", ignore: true, fn() {} });

Deno.test.ignore("ignored via Deno.test.ignore", () => {
  throw new Error("must not run");
});

Deno.test.ignore(function ignoredNamedFunction() {
  throw new Error("must not run");
});

Deno.test("Deno.test returns undefined and has ignore/only", () => {
  assertStrictEquals(typeof Deno.test, "function");
  assertStrictEquals(typeof Deno.test.ignore, "function");
  assertStrictEquals(typeof Deno.test.only, "function");
});

Deno.test("TestContext fields", (t) => {
  assertStrictEquals(t.name, "TestContext fields");
  assertStrictEquals(t.parent, undefined);
  assert(t.origin.startsWith("file://"), `origin is a file URL: ${t.origin}`);
  assert(t.origin.endsWith("/test_api_test.ts"), `origin names this file: ${t.origin}`);
  assertStrictEquals(Object.prototype.toString.call(t), "[object TestContext]");
  assertStrictEquals(typeof t.step, "function");
});

Deno.test("t.step resolves true and nests contexts", async (t) => {
  const order: string[] = [];
  const ok = await t.step("outer", async (t2) => {
    order.push("outer");
    assertStrictEquals(t2.name, "outer");
    assertStrictEquals(t2.parent, t);
    assertStrictEquals(t2.origin, t.origin);
    const inner = await t2.step(function inner(t3) {
      order.push("inner");
      assertStrictEquals(t3.parent, t2);
    });
    assertStrictEquals(inner, true);
  });
  assertStrictEquals(ok, true);
  assertStrictEquals(order.join(","), "outer,inner");
});

Deno.test("t.step definition form and ignore", async (t) => {
  let ran = false;
  const ignored = await t.step({
    name: "ignored step",
    ignore: true,
    fn() {
      ran = true;
    },
  });
  assertStrictEquals(ignored, false);
  assertStrictEquals(ran, false);
  const ok = await t.step({ name: "def step", fn() {} });
  assertStrictEquals(ok, true);
});

Deno.test("t.step validation", async (t) => {
  // deno-lint-ignore no-explicit-any
  const step = t.step as any;
  await rejects(() => step("no fn"), TypeError, "Expected function for second argument");
  await rejects(() => step(() => {}), TypeError, "The step function must have a name");
  await rejects(
    () => step(function named() {}, () => {}),
    TypeError,
    "Unexpected second argument to TestContext.step()",
  );
  await rejects(() => step(42), TypeError, "Expected a test definition or name and function");
});

let finishedContext: Deno.TestContext | undefined;
Deno.test("captures its context", (t) => {
  finishedContext = t;
});
Deno.test("t.step after the parent finished rejects", async () => {
  assert(finishedContext, "previous test ran");
  await rejects(
    () => finishedContext!.step("late", () => {}),
    Error,
    "Cannot run test step after parent scope has finished execution.",
  );
});

Deno.test("Deno.test argument validation", () => {
  // deno-lint-ignore no-explicit-any
  const test = Deno.test as any;
  assertThrows(() => test("", () => {}), TypeError, "The test name can't be empty");
  assertThrows(() => test("x"), TypeError, "Missing test function");
  assertThrows(() => test("x", {}), TypeError, "Missing test function");
  assertThrows(
    () => test("x", { fn() {} }, () => {}),
    TypeError,
    "Unexpected 'fn' field in options, test function is already provided as the third argument",
  );
  assertThrows(
    () => test("x", { name: "y" }, () => {}),
    TypeError,
    "Unexpected 'name' field in options, test name is already provided as the first argument",
  );
  assertThrows(() => test(() => {}), TypeError, "The test function must have a name");
  assertThrows(
    () => test(function named() {}, {}),
    TypeError,
    "Unexpected second argument to Deno.test()",
  );
  assertThrows(
    () => test(function named() {}, undefined, () => {}),
    TypeError,
    "Unexpected third argument to Deno.test()",
  );
  assertThrows(
    () => test({ fn() {} }, () => {}),
    TypeError,
    "Unexpected 'fn' field in options, test function is already provided as the second argument",
  );
  assertThrows(
    () => test({ name: "x" }),
    TypeError,
    "Expected 'fn' field in the first argument to be a test function",
  );
  assertThrows(() => test({}, () => {}), TypeError, "The test name can't be empty");
});

Deno.test("no default per-test timeout (runs past bun's 5 s default)", async () => {
  await new Promise((resolve) => setTimeout(resolve, 5500));
});

Deno.test({
  name: "explicit timeout option is accepted",
  timeout: 60_000,
  async fn() {
    await new Promise((resolve) => setTimeout(resolve, 10));
  },
});

async function rejects(
  fn: () => Promise<unknown>,
  // deno-lint-ignore no-explicit-any
  ctor: new (...args: any[]) => Error,
  msgIncludes: string,
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    assert(err instanceof ctor, `expected ${ctor.name}, got ${String(err)}`);
    assert(
      (err as Error).message.includes(msgIncludes),
      `expected message to include ${JSON.stringify(msgIncludes)}, got ${JSON.stringify((err as Error).message)}`,
    );
    return;
  }
  throw new Error("expected rejection");
}
