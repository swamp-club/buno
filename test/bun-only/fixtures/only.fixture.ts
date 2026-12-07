// `only`: only the `only` tests run (each cases included), and the run fails.
Deno.test("not only", () => {
  console.log("NOT-ONLY BODY");
});
Deno.test.only("the only test", () => {});
// deno-lint-ignore no-explicit-any
(Deno.test as any).only.each([1, 2])("only each %s", () => {});
