// Nested t.step, an ignored step and a failing step. Deno files these steps
// under this file already.
Deno.test("parent", async (t) => {
  await t.step("a", () => {});
  await t.step("b", async (t) => {
    await t.step("c", () => {});
  });
  await t.step({ name: "ign", ignore: true, fn: () => {} });
});
Deno.test("failing parent", async (t) => {
  await t.step("ok", () => {});
  await t.step("bad", () => {
    throw new Error("boom");
  });
});
