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

/**
 * A WebAssembly binary shaped like wasm-bindgen's output, built by hand. It
 * imports a `() -> ()` function per `[module, name]` of `imports`, and
 * exports `memory`, a `__wbindgen_start` that calls the first import (when
 * there is one), and `add(i32, i32)`, also as `add-alias` (not an identifier).
 */
export function wasmBindgenLike(imports: [module: string, name: string][] = [["./glue.internal.js", "hello"]]): Uint8Array {
  const enc = new TextEncoder();
  const str = (s: string) => [enc.encode(s).length, ...enc.encode(s)]; // Every length and count here is < 128.
  const vec = (items: number[][]) => [items.length, ...items.flat()];
  const section = (id: number, body: number[]) => [id, body.length, ...body];
  const start = imports.length; // Imported functions come first in the function index space.
  return new Uint8Array([
    ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    ...section(1, vec([[0x60, 0, 0], [0x60, 2, 0x7f, 0x7f, 1, 0x7f]])), // () -> (), (i32, i32) -> i32
    ...(imports.length > 0 ? section(2, vec(imports.map(([m, n]) => [...str(m), ...str(n), 0x00, 0]))) : []),
    ...section(3, vec([[0], [1]])),
    ...section(5, vec([[0x00, 1]])), // One page of memory.
    ...section(7, vec([
      [...str("__wbindgen_start"), 0x00, start],
      [...str("add"), 0x00, start + 1],
      [...str("add-alias"), 0x00, start + 1],
      [...str("memory"), 0x02, 0],
    ])),
    ...section(10, vec([
      imports.length > 0 ? [4, 0x00, 0x10, 0, 0x0b] : [2, 0x00, 0x0b], // call the first import
      [7, 0x00, 0x20, 0, 0x20, 1, 0x6a, 0x0b], // local.get 0, local.get 1, i32.add
    ])),
  ]);
}
