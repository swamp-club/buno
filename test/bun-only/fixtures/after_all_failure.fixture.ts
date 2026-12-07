// afterAll error: the tests pass, the run fails; afterAll hooks registered
// earlier (run later, LIFO) do not run.
Deno.test.afterAll(() => {
  console.log("AFTERALL1");
});
Deno.test.afterAll(() => {
  console.log("AFTERALL2");
  throw new Error("afterAll failed");
});
Deno.test("passes a", () => {});
Deno.test("passes b", () => {});
