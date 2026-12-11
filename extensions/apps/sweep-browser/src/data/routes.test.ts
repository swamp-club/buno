import { expect, test } from "bun:test";
import { href, parseRoute, type Route, section, slugOf } from "./routes.ts";

const routes: Route[] = [
  { view: "overview" },
  { view: "extensions" },
  { view: "extension", name: "swamp--aws--datasync" },
  { view: "repos" },
  { view: "repo", name: "github_com--a--b" },
  { view: "tests", name: "github_com--a--b" },
  { view: "skips" },
  { view: "compare", workflow: "registry", a: "c683631a729b", b: "12880cafd1cb" },
  { view: "compare", workflow: "repos" },
  { view: "runs" },
  { view: "runs", runId: "f8ce12c8-d430-4ea0-9ec3-45d27ed5a8ab" },
];

test("every route survives a round trip through its path", () => {
  for (const r of routes) {
    const back = parseRoute(href(r));
    expect(back).toMatchObject(r as Record<string, unknown>);
  }
});

test("unknown paths fall back to the overview", () => {
  expect(parseRoute("/nope/x")).toEqual({ view: "overview" });
  expect(parseRoute("")).toEqual({ view: "overview" });
});

test("detail views belong to their list's tab", () => {
  expect(section({ view: "tests", name: "x" })).toBe("repos");
  expect(section({ view: "extension", name: "x" })).toBe("extensions");
});

test("slugOf matches the data names registry-sweep writes", () => {
  expect(slugOf("@swamp/aws/datasync")).toBe("swamp--aws--datasync");
  expect(slugOf("@4chems/chemonym")).toBe("4chems--chemonym");
  expect(slugOf("@a/b c")).toBe("a--b_c");
});
