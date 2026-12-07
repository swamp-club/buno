// beforeAll error: no test runs, afterAll still runs (LIFO, stops at the first error).
Deno.test.beforeAll(() => {
  console.log("BEFOREALL1");
  throw new Error("beforeAll failed");
});
Deno.test.beforeAll(() => {
  console.log("BEFOREALL2");
});
Deno.test.afterAll(() => {
  console.log("AFTERALL1");
});
Deno.test.afterAll(() => {
  console.log("AFTERALL2");
});
Deno.test("never runs a", () => {
  console.log("BODY");
});
Deno.test("never runs b", () => {
  console.log("BODY");
});
