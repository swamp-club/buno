// Paths and expected outputs shared by the build and runtime tests.

import { join, resolve } from "node:path";

export const repo = resolve(import.meta.dir, "../../..");
export const fixtures = join(repo, "test/bun-only/fixtures/imports");
export const project = join(fixtures, "project");
export const versions = join(fixtures, "versions");
export const cache = join(versions, "cache");

/** What fixtures/imports/project/src/main.ts prints once every import resolves. */
export const projectOutput = {
  cel: "fixture:@marcbachmann/cel-js@7.6.1",
  react: "fixture:react",
  jsxRuntime: "fixture:react/jsx-runtime",
  stdPath: "fixture:@jsr/std__path",
  stdPosix: "fixture:@jsr/std__path/posix",
  greet: "root",
  a: "scoped",
  b: "deeper",
  plain: "prefix:plain",
  special: "exact:override",
  thing: "long-prefix",
  fsAlias: "function",
  lib: "fixture:lib (greet=member)",
  libAlias: "fixture:lib (greet=member)",
  scoring: "fixture:scoring",
  source: "fixture:scoring/source (greet=root)",
  fallbackNpm: "fixture:fallback-npm/sub",
  jsrTool: "fixture:@jsr/fix__tool/extra",
  tsx: "tsx",
  mts: "mts (fixture:react)",
  legacy: "fixture:cjs",
  strings: {
    plain: "cel-js",
    template: 'import x from "cel-js"',
    regex: 'from "cel-js"',
    id: "fixture:@marcbachmann/cel-js@7.6.1",
  },
  dynamic: "fixture:scoring/source (greet=root)",
  dynamicNpm: "fixture:fallback-npm",
};

/** What fixtures/imports/versions/main.ts prints: two versions of each package side by side. */
export const versionsOutput = {
  a: { version: "isodep@1", extra: "isodep@1/extra", dual: "@fix/dual@1", sub: "@fix/dual@1/sub" },
  b: { version: "isodep@2", extra: "isodep@2/extra", dual: "@fix/dual@2", sub: "@fix/dual@2/sub" },
  untouched: "npm:isodep@1",
};

export async function run(
  args: string[],
  cwd: string,
  env: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn([process.execPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}
