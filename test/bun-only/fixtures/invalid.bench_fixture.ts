// A validation error while the module loads is an uncaught error that fails the run.
Deno.bench("fine", { n: 1 }, () => {});
// deno-lint-ignore no-explicit-any
(Deno.bench as any)("", () => {});
