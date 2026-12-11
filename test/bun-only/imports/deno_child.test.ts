// `deno run` / `deno eval` children of Deno.execPath() (src/deno_cli.ts)
// resolve jsr:, npm: and import-map specifiers through buno's import plugin,
// as Deno's children do. Same fixtures as runtime.test.ts.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Command } from "../../../src/command.ts";
import { cache, project, projectOutput, versions, versionsOutput } from "./_fixtures.ts";

const dec = new TextDecoder();

function denoChild(args: string[], options: ConstructorParameters<typeof Command>[1] = {}) {
  const out = new Command(process.execPath, { args, ...options }).outputSync();
  return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
}

const SAVED_KEYS = ["BUNO_IMPORTS_CACHE_DIR", "BUNO_DENO_CONFIG"] as const;
const saved = SAVED_KEYS.map((k) => process.env[k]);
afterEach(() => {
  SAVED_KEYS.forEach((k, i) => {
    if (saved[i] === undefined) delete process.env[k];
    else process.env[k] = saved[i];
  });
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

  test("our BUNO_DENO_CONFIG is not the child's: it finds its own deno.jsonc", () => {
    process.env.BUNO_DENO_CONFIG = "none";
    const r = denoChild(["run", "-A", "src/main.ts"], { cwd: project });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(projectOutput);
  });

  test("a bare `bun` found on PATH keeps bun's own `run`", () => {
    if (Bun.which("bun") === null) return;
    const dir = mkdtempSync(join(tmpdir(), "buno-bare-bun-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { hi: "echo from-the-script" } }));
      const out = new Command("bun", { args: ["run", "--silent", "hi"], cwd: dir }).outputSync();
      expect(dec.decode(out.stdout).trim()).toBe("from-the-script");
      expect(out.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unref'd eval child still runs after its parent exits, and removes its file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "buno-eval-detached-"));
    try {
      const marker = join(dir, "marker.txt");
      writeFileSync(
        join(dir, "parent.ts"),
        `const code = \`await Deno.writeTextFile(${JSON.stringify(marker)}, "ran");\`;\n` +
          'const child = new Deno.Command(Deno.execPath(), { args: ["eval", code], detached: true, stdin: "null", stdout: "null", stderr: "null" }).spawn();\n' +
          "child.unref();\n",
      );
      const polyfill = resolve(import.meta.dir, "../../../src/polyfill.ts");
      const parent = Bun.spawnSync([process.execPath, "--preload", polyfill, "parent.ts"], { cwd: dir });
      expect(parent.exitCode).toBe(0);
      for (let i = 0; i < 100 && !existsSync(marker); i++) await Bun.sleep(50);
      expect(readFileSync(marker, "utf8")).toBe("ran");
      for (let i = 0; i < 40 && readdirSync(dir).some((f) => f.startsWith("$deno$eval")); i++) await Bun.sleep(50);
      expect(readdirSync(dir).filter((f) => f.startsWith("$deno$eval"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
