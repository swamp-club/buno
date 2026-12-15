// Step cases whose JUnit form buno's BUNO_STEP_REPORT must match: thrown
// non-errors, parents of failed steps, an unawaited step, an escaped name.
Deno.test("throws a string", async (t) => {
  await t.step("str", () => {
    throw "x";
  });
});
Deno.test("nested failures", async (t) => {
  await t.step("one bad child", async (t) => {
    await t.step("bad", () => {
      throw new TypeError("nope");
    });
  });
  await t.step("two bad children", async (t) => {
    await t.step("bad 1", () => {
      throw new Error("1");
    });
    await t.step("bad 2", () => {
      throw new Error("2");
    });
  });
});
Deno.test("unawaited", async (t) => {
  await t.step("outer", (t) => {
    t.step("late", () => new Promise((r) => setTimeout(r, 20)));
  });
  await new Promise((r) => setTimeout(r, 50));
});
Deno.test("nested unawaited", async (t) => {
  await t.step("outer", (t) => {
    t.step("mid", async (t) => {
      await t.step("inner", () => new Promise((r) => setTimeout(r, 20)));
    });
  });
  await new Promise((r) => setTimeout(r, 60));
});
Deno.test("empty message", async (t) => {
  await t.step("bare", () => {
    throw new Error();
  });
});
Deno.test("escaped", async (t) => {
  await t.step("tab\there", () => {});
});
// A step still running when its test times out is listed with the outcome it
// ends with (here, while the next test runs).
Deno.test({
  name: "timed out",
  timeout: 50,
  fn: async (t) => {
    await t.step("slow", () => new Promise((r) => setTimeout(r, 150)));
  },
});
Deno.test("outlives the timed-out step", () => new Promise<void>((r) => setTimeout(r, 300)));
