/**
 * Guards for the generated global `Deno` types (src/types/deno.d.ts).
 *
 * 1. No src/ module other than src/types/ relies on the GLOBAL `Deno`
 *    declarations. The root tsconfig includes src/types/deno.d.ts and
 *    src/polyfill.ts references it, so every src file sees a global `Deno`
 *    type; a module that used `Deno.x` without importing it would type-check
 *    yet break (or lose its types) for `import { Deno } from "buno"` users,
 *    who get no global. Every identifier `Deno` in src/ is resolved with the
 *    type checker and must not land in src/types/. A probe file that uses the
 *    global is added in memory as a positive control.
 * 2. The generated file's shape: the full MIT notice for Deno's
 *    types, the pinned Deno version, no absolute paths, no triple-slash
 *    references. Whether it matches `deno types` is checked by
 *    `bun scripts/extract-deno-types.ts --check`, which needs Deno.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { REFERENCE_VERSION } from "../../src/process.ts";

const repo = resolve(import.meta.dir, "..", "..");
const srcDir = join(repo, "src");
const typesDir = join(srcDir, "types");
const generated = join(typesDir, "deno.d.ts");
const slash = (p: string) => p.replaceAll("\\", "/");

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...srcFiles(path));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

/** `file:line` of every identifier `Deno` in src/ (outside src/types) that resolves to src/types. */
function globalDenoUses(extra?: { path: string; text: string }): { violations: string[]; sawTypes: boolean } {
  const config = ts.getParsedCommandLineOfConfigFile(join(repo, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  });
  if (!config) throw new Error("cannot read tsconfig.json");
  const options = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options, true);
  if (extra) {
    const getSourceFile = host.getSourceFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    const wanted = slash(extra.path);
    host.getSourceFile = (name, lang, ...rest) =>
      slash(name) === wanted ? ts.createSourceFile(name, extra.text, lang, true) : getSourceFile(name, lang, ...rest);
    host.fileExists = (name) => slash(name) === wanted || fileExists(name);
  }
  const rootNames = [...srcFiles(srcDir), ...(extra ? [extra.path] : [])];
  const program = ts.createProgram({ rootNames, options, host });
  const checker = program.getTypeChecker();
  const typesPrefix = `${slash(typesDir)}/`;
  const sawTypes = program.getSourceFiles().some((sf) => slash(sf.fileName) === slash(generated));
  const violations: string[] = [];
  for (const sf of program.getSourceFiles()) {
    const file = slash(sf.fileName);
    if (!file.startsWith(`${slash(srcDir)}/`) || file.startsWith(typesPrefix)) continue;
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node.text === "Deno") {
        const symbol = checker.getSymbolAtLocation(node);
        const fromTypes = symbol?.declarations?.some((d) => slash(d.getSourceFile().fileName).startsWith(typesPrefix));
        if (fromTypes) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
          violations.push(`${slash(relative(repo, sf.fileName))}:${line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { violations, sawTypes };
}

describe("global Deno types", () => {
  test(
    "src/ modules import Deno instead of using the global declarations",
    () => {
      const probe = {
        path: join(srcDir, "__global_deno_probe__.ts"),
        text: "export const probe: Deno.HttpClient | undefined = undefined;\nexport const cwd = Deno.cwd;\n",
      };
      const { violations, sawTypes } = globalDenoUses(probe);
      // The check is meaningful only if the global declarations are in the program.
      expect(sawTypes).toBe(true);
      // Positive control: both uses in the probe are found.
      expect(violations.filter((v) => v.startsWith("src/__global_deno_probe__.ts"))).toEqual([
        "src/__global_deno_probe__.ts:1",
        "src/__global_deno_probe__.ts:2",
      ]);
      expect(violations.filter((v) => !v.startsWith("src/__global_deno_probe__.ts"))).toEqual([]);
    },
    60_000,
  );

  test("src/types/deno.d.ts has the generated header and license", () => {
    // Generated with LF (.gitattributes keeps it so); normalised here so an
    // autocrlf checkout, as on GitHub's Windows runners, still passes.
    const text = readFileSync(generated, "utf8").replace(/\r\n/g, "\n");
    expect(text.startsWith("// This file is generated by scripts/extract-deno-types.ts")).toBe(true);
    expect(text).toContain(`(Deno ${REFERENCE_VERSION.deno})`);
    expect(text).toMatch(/^\/\/ Copyright \d{4}(-\d{4})? the Deno authors$/m);
    expect(text).toContain("// MIT License");
    expect(text).toContain("// Permission is hereby granted, free of charge,");
    expect(text).toContain("// The above copyright notice and this permission notice shall be included in all");
    expect(text).toContain('// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND');
    expect(text).not.toMatch(/^\/\/\/ <reference/m);
    // The generated header holds no absolute path of the generating machine
    // (Deno's own JSDoc examples further down do mention /home/... paths).
    const header = text.slice(0, text.indexOf("\n/** "));
    expect(header).toContain("CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.");
    expect(header).not.toMatch(/(\/home\/|\/Users\/|\/tmp\/|[A-Za-z]:[\\/])/);
    expect(header).not.toContain(slash(repo));
    expect(text).toContain("declare namespace Deno {");
    expect(text).toContain('declare module "bun" {');
  });
});
