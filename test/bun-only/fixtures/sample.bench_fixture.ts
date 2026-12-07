// Run by test/bun-only/bench.test.ts under `deno bench --json` and
// `bun scripts/bench.ts --json`; selection, order, results and failure
// messages are compared. Several benches fail on purpose.

const spin = (us: number) => {
  const end = performance.now() + us / 1000;
  while (performance.now() < end) { /* busy */ }
};

let saved: Deno.BenchContext | undefined;
let slowCalls = 0;

Deno.bench("plain", { n: 1 }, () => {});
Deno.bench({ name: "grouped baseline", group: "g1", baseline: true, n: 1, fn() {} });
Deno.bench({ name: "grouped other", group: "g1", n: 1, fn() {} });
Deno.bench({ name: "second group", group: "g2", n: 1, fn() {} });
Deno.bench("ungrouped after groups", { n: 1 }, () => {});
Deno.bench("ignored", { ignore: true }, () => {
  throw new Error("ignored bench ran");
});
Deno.bench("explicit timers in a slow bench", { n: 5 }, (b) => {
  spin(5);
  b.start();
  spin(20);
  b.end();
  slowCalls++;
});
Deno.bench("saves its context", { n: 1 }, (b) => {
  saved = b;
  spin(20);
});
Deno.bench("start() on another bench's context", { n: 1 }, () => {
  spin(20);
  saved!.start();
});
Deno.bench("start twice", (b) => {
  b.start();
  b.start();
});
Deno.bench("end twice", (b) => {
  b.end();
  b.end();
});
Deno.bench("throws", () => {
  throw new RangeError("bench boom");
});
Deno.bench("async throws", async () => {
  await Promise.resolve();
  throw new Error("async boom");
});
Deno.bench("exits", () => {
  Deno.exit(3);
});
Deno.bench("async", { n: 1 }, async () => {
  await Promise.resolve();
});
Deno.bench("name\twith control", { n: 1 }, () => {});
Deno.bench(function namedFunction() {});
Deno.bench("n is a minimum", { n: 1 }, () => {
  if (slowCalls < 5) throw new Error(`slow bench measured ${slowCalls} times`);
});
// What a bench prints goes to the console report, never into `--json` output.
Deno.bench("prints", { n: 1 }, () => {
  spin(20);
  console.log("bench output");
});
