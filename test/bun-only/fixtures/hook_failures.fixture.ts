// Run by test/bun-only/test_hooks.test.ts under `deno test` and `bun test`;
// the outcomes and failure messages are compared. Several tests fail on
// purpose. Not matched by bun's test file patterns.

const counts: Record<string, number> = {};
const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
let mode = "";

Deno.test.beforeEach(() => {
  bump("beforeEach");
  if (mode === "beforeEach") {
    mode = "";
    throw new Error("beforeEach failed");
  }
});
Deno.test.afterEach(() => {
  bump("afterEach2");
});
Deno.test.afterEach(() => {
  bump("afterEach1");
  if (mode === "afterEach") {
    mode = "";
    throw new Error("afterEach failed");
  }
});

Deno.test("arms a beforeEach failure", () => {
  mode = "beforeEach";
});
Deno.test({
  name: "beforeEach failure fails the test without running it and is not retried",
  retry: 3,
  fn() {
    bump("body:beforeEach");
  },
});
Deno.test({
  name: "afterEach failure fails a passing test and is not retried",
  retry: 3,
  fn() {
    bump("body:afterEach");
    mode = "afterEach";
  },
});
Deno.test("a test failure wins over an afterEach failure", () => {
  mode = "afterEach";
  throw new Error("test body failed");
});
Deno.test({
  name: "timeout fails the attempt",
  timeout: 50,
  async fn() {
    await new Promise((resolve) => setTimeout(resolve, 500));
  },
});
Deno.test({
  name: "retry exhausted reports the last failure",
  retry: 2,
  fn() {
    throw new Error(`attempt ${bump("body:retry")}`);
  },
});
Deno.test({
  name: "a failing repetition fails the test",
  repeats: 3,
  fn() {
    if (bump("body:repeats") === 2) throw new Error("repetition 2 failed");
  },
});
Deno.test({
  name: "flaky test passes on retry",
  retry: 1,
  fn() {
    if (bump("body:flaky") === 1) throw new Error("first attempt");
  },
});
Deno.test("counts", () => {
  const expected = {
    beforeEach: 13,
    afterEach1: 12,
    afterEach2: 10,
    "body:afterEach": 1,
    "body:retry": 3,
    "body:repeats": 2,
    "body:flaky": 2,
  };
  const actual = JSON.stringify(counts, Object.keys(expected).sort());
  const want = JSON.stringify(expected, Object.keys(expected).sort());
  if (actual !== want) throw new Error(`counts ${actual}, expected ${want}`);
  if (counts["body:beforeEach"]) throw new Error("the beforeEach-failed body ran");
});
