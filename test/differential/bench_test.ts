// Deno.bench under the test runner: a silent no-op that validates nothing
// and never runs the function (Deno only registers benches under
// `deno bench`; buno only under scripts/bench.ts).

import { assertStrictEquals } from "./_assert.ts";

// deno-lint-ignore no-explicit-any
const bench = Deno.bench as any;
let ran = false;

// Module-level registrations, as a bench file would make them.
Deno.bench("module level bench", () => {
  ran = true;
});
Deno.bench({ name: "definition form", group: "g", baseline: true, n: 5, warmup: 1, fn: () => {} });

Deno.test("Deno.bench is a no-op under the test runner", () => {
  assertStrictEquals(typeof Deno.bench, "function");
  assertStrictEquals(Deno.bench.name, "bench");
  assertStrictEquals(bench("x", () => {}), undefined);
  assertStrictEquals(ran, false);
});

Deno.test("Deno.bench validates nothing outside a bench runner", () => {
  // Each of these throws a TypeError under `deno bench`.
  assertStrictEquals(bench(""), undefined);
  assertStrictEquals(bench(), undefined);
  assertStrictEquals(bench("x"), undefined);
  assertStrictEquals(bench(() => {}), undefined);
  assertStrictEquals(bench({}), undefined);
  assertStrictEquals(bench("x", { fn() {} }, () => {}), undefined);
});

Deno.test("Deno.bench never runs the function", async () => {
  let called = false;
  bench("never", () => {
    called = true;
  });
  bench("never async", async () => {
    called = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assertStrictEquals(called, false);
  assertStrictEquals(ran, false);
});
