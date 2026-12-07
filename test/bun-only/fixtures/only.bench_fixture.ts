// `only`: only the `only` benches run and the run fails.
Deno.bench("not only", () => {
  throw new Error("must not run");
});
Deno.bench({ name: "the only", only: true, n: 1, fn() {} });
Deno.bench({ name: "ignored only", only: true, ignore: true, fn() {} });
Deno.bench("also only", { only: true, n: 1 }, () => {});
