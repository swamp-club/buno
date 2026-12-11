import { expect, test } from "bun:test";
import { newestPerKey, parseTags } from "./tags.ts";

test("tags come newest first, once each, from the catalog projection", () => {
  const tags = parseTags({
    shape: "map",
    columns: ["tag", "at"],
    rows: [
      { tag: "c683631a729b", at: "2026-12-11T00:06:28.791Z" },
      { tag: "c683631a729b", at: "2026-12-11T00:06:57.830Z" },
      { tag: "12880cafd1cb", at: "2026-12-11T01:10:24.943Z" },
      { tag: null, at: "2026-12-11T02:00:00.000Z" },
    ],
  });
  expect(tags).toEqual([
    { tag: "12880cafd1cb", listedAt: "2026-12-11T01:10:24.943Z" },
    { tag: "c683631a729b", listedAt: "2026-12-11T00:06:57.830Z" },
  ]);
  expect(parseTags(undefined)).toEqual([]);
  expect(parseTags({ shape: "scalar", values: [] })).toEqual([]);
});

test("the newest result per key wins", () => {
  const out = newestPerKey(
    [
      { k: "a", checkedAt: "2026-12-11T01:00:00Z", v: 1 },
      { k: "a", checkedAt: "2026-12-11T02:00:00Z", v: 2 },
      { k: "b", checkedAt: "2026-12-11T01:00:00Z", v: 3 },
    ],
    (x) => x.k,
  );
  expect(out.map((x) => x.v).sort()).toEqual([2, 3]);
});
