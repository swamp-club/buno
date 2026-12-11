import { expect, test } from "bun:test";
import { orderedCounts, outcomeStyle, REGISTRY_OUTCOMES, tally } from "./outcomes.ts";

test("counts follow the defined order and keep unknown outcomes", () => {
  const counts = tally([{ outcome: "load-failed" }, { outcome: "ok" }, { outcome: "ok" }, { outcome: "mystery" }]);
  expect(orderedCounts(REGISTRY_OUTCOMES, counts).map((o) => [o.outcome, o.count])).toEqual([
    ["ok", 2],
    ["load-failed", 1],
    ["mystery", 1],
  ]);
});

test("every colour is a theme variable", () => {
  for (const o of ["ok", "regressions", "mystery"]) expect(outcomeStyle(o).color).toStartWith("var(--swamp-");
});
