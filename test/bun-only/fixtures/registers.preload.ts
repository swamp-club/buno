// A preload that uses Deno.test and its statics: while preloads run they are
// silent no-ops (bun:test accepts hooks there, for every file, but no tests).
// deno-lint-ignore no-explicit-any
const T = Deno.test as any;
T("registered from a preload", () => {
  throw new Error("a preload's test ran");
});
T.beforeAll(() => {
  console.log("PRELOAD-HOOK");
});
T.each([1])("each from a preload %s", () => {});
T.sanitizer({});
console.log("PRELOAD-DONE");
