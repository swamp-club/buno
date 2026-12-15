// A test whose first attempt fails in a step and whose retry passes, and a
// repeated test: only the final attempt of each repetition reports its steps.
let attempts = 0;
Deno.test({
  name: "flaky",
  retry: 1,
  fn: async (t) => {
    attempts++;
    await t.step(`attempt ${attempts}`, () => {});
    await t.step("check", () => {
      if (attempts === 1) throw new Error("first attempt");
    });
  },
});
let runs = 0;
Deno.test({
  name: "repeated",
  repeats: 1,
  fn: async (t) => {
    runs++;
    await t.step(`run ${runs}`, () => {});
  },
});
