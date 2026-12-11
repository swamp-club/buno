// `deno run` / `deno eval` children of Deno.execPath() (src/deno_cli.ts)
// resolve jsr:, npm: and import-map specifiers through buno's import plugin,
// as Deno's children do. Same fixtures as runtime.test.ts.

import { afterEach, describe, expect, test } from "bun:test";
import { relative } from "node:path";
import { Command } from "../../../src/command.ts";
import { cache, project, projectOutput, versions, versionsOutput } from "./_fixtures.ts";

const dec = new TextDecoder();

function denoChild(args: string[], options: ConstructorParameters<typeof Command>[1] = {}) {
  const out = new Command(process.execPath, { args, ...options }).outputSync();
  return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
}

const saved = process.env.BUNO_IMPORTS_CACHE_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.BUNO_IMPORTS_CACHE_DIR;
  else process.env.BUNO_IMPORTS_CACHE_DIR = saved;
});

describe("Deno.execPath() children resolve Deno imports", () => {
  test("run: the project fixture (deno.jsonc, jsr:, npm:, workspace members)", () => {
    const r = denoChild(["run", "-A", "src/main.ts"], { cwd: project });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(projectOutput);
  });

  test("eval: jsr: and import-map specifiers from the cwd's deno.jsonc", () => {
    const code = 'import { id } from "jsr:@fix/tool@1/extra";\nimport { greet } from "greet";\n' +
      "console.log(JSON.stringify([id, greet]));";
    const r = denoChild(["eval", code], { cwd: project });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([projectOutput.jsrTool, projectOutput.greet]);
  });

  test("--no-config, and a clearEnv child keeps BUNO_IMPORTS_CACHE_DIR (made absolute)", () => {
    // Relative to our working directory, not the child's.
    process.env.BUNO_IMPORTS_CACHE_DIR = relative(process.cwd(), cache);
    const r = denoChild(["run", "--no-config", "main.ts"], { cwd: versions, clearEnv: true });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(versionsOutput);
  });

  test("an explicit env value wins over ours", () => {
    process.env.BUNO_IMPORTS_CACHE_DIR = cache;
    const r = denoChild(["run", "--no-config", "main.ts"], {
      cwd: versions,
      clearEnv: true,
      env: { BUNO_IMPORTS_CACHE_DIR: "/nonexistent-buno-cache" },
    });
    expect(r.code).not.toBe(0);
  });
});
