// The same describe name in two files: their steps share a root.
import { describe, it } from "@std/testing/bdd";

describe("same root", () => {
  it("only in b", () => {});
  it("in both", () => {});
});
