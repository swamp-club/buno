// Six cases under Deno: one Deno.test, a describe with an it and a nested
// describe, and a top-level it. Deno's JUnit files the steps under
// @std/testing and ext:cli/40_test.js, not this file.
import { describe, it } from "@std/testing/bdd";

Deno.test("top deno test", () => {});
describe("outer", () => {
  it("one", () => {});
  describe("inner", () => {
    it("two", () => {});
  });
});
it("lonely it", () => {});
