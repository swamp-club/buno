// src/deno_cli.ts: `deno run` / `deno eval` arguments to `Deno.execPath()`
// turned into bun's. The end-to-end behavior (on both runtimes) is in
// test/differential/command_test.ts; jsr:/npm: resolution in such a child
// in test/bun-only/imports/runtime.test.ts.

import { describe, expect, test } from "bun:test";
import { translateDenoCli } from "../../src/deno_cli.ts";
import { NotSupported } from "../../src/errors.ts";

const preloads = { imports: "/buno/src/imports.ts", polyfill: "/buno/src/polyfill.ts" };
const ours = ["--preload", preloads.imports, "--preload", preloads.polyfill];
const cwd = "/work";
const t = (args: string[]) => translateDenoCli(args, cwd, preloads);

function notSupported(args: string[]): string {
  try {
    t(args);
  } catch (err) {
    expect(err).toBeInstanceOf(NotSupported);
    return (err as Error).message;
  }
  throw new Error(`no error for ${JSON.stringify(args)}`);
}

describe("translateDenoCli", () => {
  test("leaves anything but run and eval alone", () => {
    for (
      const args of [[], ["fmt", "--check"], ["test", "-A"], ["--preload", "/x/polyfill.ts", "s.ts"], ["s.ts", "run"], [
        "--version",
      ]]
    ) {
      expect(t(args)).toBeUndefined();
    }
  });

  test("run: preloads buno, resolves the script against the cwd, keeps its arguments", () => {
    expect(t(["run", "-A", "--quiet", "dir/s.ts", "a", "--allow-all", "-A"])).toEqual({
      bunArgs: ours,
      script: { kind: "file", path: "/work/dir/s.ts" },
      scriptArgs: ["a", "--allow-all", "-A"],
      env: {},
    });
    expect(t(["run", "/abs/s.ts"])!.script).toEqual({ kind: "file", path: "/abs/s.ts" });
    expect(t(["run", "file:///abs/my%20s.ts"])!.script).toEqual({ kind: "file", path: "/abs/my s.ts" });
  });

  test("drops permission, type-check, cache and other flags Bun has no use for", () => {
    const r = t([
      "run",
      "--allow-read=/tmp",
      "--allow-net",
      "--deny-env=HOME",
      "--ignore-env",
      "-RWN",
      "-R=/tmp",
      "-P",
      "--no-prompt",
      "--unstable-kv",
      "--unstable",
      "--no-check",
      "--check=all",
      "--no-lock",
      "--lock",
      "deno.lock",
      "--lock=x.lock",
      "--frozen",
      "-r",
      "--reload=jsr:@std",
      "--node-modules-dir=auto",
      "--vendor",
      "--inspect-brk=127.0.0.1:9229",
      "--v8-flags=--max-old-space-size=100",
      "--seed",
      "1",
      "--location=http://x/",
      "--cert",
      "ca.pem",
      "-L",
      "debug",
      "--log-level=info",
      "--ext",
      "ts",
      "s.ts",
    ]);
    expect(r).toEqual({ bunArgs: ours, script: { kind: "file", path: "/work/s.ts" }, scriptArgs: [], env: {} });
  });

  test("--lock takes the next argument as its file whatever its name, as Deno does", () => {
    expect(t(["run", "--lock", "lock.json", "s.ts", "a"])).toEqual({
      bunArgs: ours,
      script: { kind: "file", path: "/work/s.ts" },
      scriptArgs: ["a"],
      env: {},
    });
    expect(t(["run", "--lock", "-A", "s.ts"])!.script).toEqual({ kind: "file", path: "/work/s.ts" });
    expect(notSupported(["run", "--lock", "s.ts"])).toContain("no script");
  });

  test("-q groups with the short permission flags, as Deno takes it", () => {
    expect(t(["run", "-qA", "s.ts"])!.script).toEqual({ kind: "file", path: "/work/s.ts" });
    expect(t(["run", "-Aq", "s.ts"])!.bunArgs).toEqual(ours);
  });

  test("maps --config, --no-config, --env-file and --preload", () => {
    expect(t(["run", "-c", "cfg/deno.json", "s.ts"])!.env).toEqual({ BUNO_DENO_CONFIG: "/work/cfg/deno.json" });
    expect(t(["run", "--config=/abs/deno.jsonc", "s.ts"])!.env).toEqual({ BUNO_DENO_CONFIG: "/abs/deno.jsonc" });
    expect(t(["run", "--no-config", "s.ts"])!.env).toEqual({ BUNO_DENO_CONFIG: "none" });
    expect(t(["run", "--env-file", "--env-file=x.env", "--preload", "p.ts", "--require=r.cjs", "s.ts"])!.bunArgs).toEqual([
      ...ours,
      "--env-file=.env",
      "--env-file=x.env",
      "--preload",
      "/work/p.ts",
      "--preload",
      "/work/r.cjs",
    ]);
  });

  test("maps --cached-only and --no-remote to BUNO_ALLOW_REMOTE (--no-remote wins)", () => {
    expect(t(["run", "--cached-only", "s.ts"])!.env).toEqual({ BUNO_ALLOW_REMOTE: "cache-only" });
    expect(t(["run", "--no-remote", "s.ts"])!.env).toEqual({ BUNO_ALLOW_REMOTE: "0" });
    expect(t(["run", "--no-remote", "--cached-only", "s.ts"])!.env).toEqual({ BUNO_ALLOW_REMOTE: "0" });
    expect(t(["eval", "--cached-only", "--no-remote", "1"])!.env).toEqual({ BUNO_ALLOW_REMOTE: "0" });
  });

  test("-- ends the flags", () => {
    expect(t(["run", "-A", "--", "-weird.ts", "x"])).toMatchObject({
      script: { kind: "file", path: "/work/-weird.ts" },
      scriptArgs: ["x"],
    });
  });

  test("eval: the code becomes a TypeScript module; --print wraps it; --ext picks the extension", () => {
    expect(t(["eval", "-A", "console.log(1)", "a", "b"])).toEqual({
      bunArgs: ours,
      script: { kind: "eval", source: "console.log(1)", extension: ".mts" },
      scriptArgs: ["a", "b"],
      env: {},
    });
    expect(t(["eval", "-p", "1+1"])!.script).toEqual({ kind: "eval", source: "console.log(1+1)\n", extension: ".mts" });
    expect(t(["eval", "--print", "--ext=js", "2"])!.script).toEqual({
      kind: "eval",
      source: "console.log(2)\n",
      extension: ".mjs",
    });
    expect(t(["eval", "--ext", "tsx", "x"])!.script).toMatchObject({ extension: ".tsx" });
    // -p is an eval flag; `deno run -p` is an error in Deno too.
    expect(notSupported(["run", "-p", "s.ts"])).toContain("'-p'");
  });

  test("throws NotSupported for what bun cannot do", () => {
    expect(notSupported(["run", "--watch", "s.ts"])).toBe(
      "buno cannot run 'deno run' with the flag '--watch': Deno.execPath() is the bun executable under buno",
    );
    expect(notSupported(["run", "--hmr", "s.ts"])).toContain("'--hmr'");
    expect(notSupported(["run", "--import-map=m.json", "s.ts"])).toContain("'--import-map=m.json'");
    expect(notSupported(["run", "-"])).toContain("stdin");
    expect(notSupported(["run", "https://example.com/s.ts"])).toContain("'https://example.com/s.ts'");
    expect(notSupported(["run", "jsr:@std/http/file-server"])).toContain("jsr:");
    expect(notSupported(["run", "-A"])).toContain("no script");
    expect(notSupported(["eval"])).toContain("no code");
    expect(notSupported(["eval", "--ext=py", "x"])).toContain("--ext py");
    expect(notSupported(["run", "--config"])).toContain("'--config' without a value");
  });
});
