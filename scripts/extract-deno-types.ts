#!/usr/bin/env bun
/**
 * Extracts the ambient `Deno` types for `buno/types` from `deno types`.
 *
 * `deno types` (Deno 2.9.8) prints one 23,336-line script: Deno's whole
 * global environment (lib.deno.ns, deno.console, deno.url, deno.web,
 * deno.fetch, deno.webgpu, deno.websocket, ..., deno.net, deno.shared_globals,
 * Temporal, deno.window, deno.unstable). Next to `@types/bun` most of that
 * redeclares web globals Bun already types (`var Request`, `var WebSocket`,
 * `WebAssembly`, `ImportMeta.filename`, ...): measured with tsc 5.9.3 and
 * bun-types 1.4.5, the whole output gives 97 errors (TS2403, TS2430, TS6200,
 * TS2687, ...) before tsc stops reporting. So this keeps only:
 *
 *   - every top-level `declare namespace Deno` (three in 2.9.8: lib.deno.ns,
 *     deno.net and deno.unstable). Unstable and not-yet-implemented members
 *     stay in, so code type-checks exactly as under `deno check`;
 *   - the global declarations that add Deno members to web APIs (three in
 *     2.9.8):
 *       `interface WebSocketOptions` (with `client?: Deno.HttpClient`),
 *       the `fetch(input, init?: RequestInit & { client?: Deno.HttpClient })`
 *       overload (Deno has no `RequestInit.client`), and
 *       the unstable `interface WorkerOptions { deno?: ... }`, emitted as a
 *       `declare module "bun"` augmentation because Bun's `Worker`
 *       constructor takes `Bun.WorkerOptions` (the global `WorkerOptions`
 *       extends it, so both see `deno`).
 *     deno.window's `interface Window { Deno: typeof Deno }` is the one
 *     declaration mentioning Deno that is left out (SKIPPED). Any other
 *     top-level statement that mentions `Deno` fails the run, so a new
 *     augmentation in a later Deno is noticed, not dropped silently.
 *
 * Web type names the kept declarations use but bun-types does not declare
 * globally are rewritten in the AST (type references only, never JSDoc text);
 * see REWRITES. The result is then type-checked on its own with
 * `types: ["bun"]` and `skipLibCheck: false`; any diagnostic fails the run,
 * so a new unresolved name after a pin bump is caught here.
 *
 * Output is deterministic: `deno types` output is normalised to LF (measured
 * LF already on Deno 2.9.8 Linux x64, macOS arm64 and Windows 11 x64, sha256
 * d474c143…b25a on all three; normalised anyway in case a later Deno or a
 * console layer adds CR), the header holds no timestamp and no absolute path,
 * and the file is written with LF. `--check` compares instead of writing (both
 * sides LF-normalised, so an autocrlf checkout passes) and exits 1 on drift.
 * The generated file is byte-identical on all three platforms.
 *
 * The Deno version must equal REFERENCE_VERSION.deno from src/process.ts.
 *
 * Usage: bun scripts/extract-deno-types.ts [--check] [--deno <bin>] [--out <file>]
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { REFERENCE_VERSION } from "../src/process.ts";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const denoBin = option("--deno") ?? "deno";
const outPath = resolve(option("--out") ?? join(repo, "src", "types", "deno.d.ts"));
const check = argv.includes("--check");

/**
 * Type names used by the kept declarations that bun-types 1.4.5 does not
 * declare as globals, with the replacement written in their place. Where
 * Deno's own definition resolves under bun-types it is inlined verbatim;
 * otherwise the narrowest type that does is used.
 */
const REWRITES: Record<string, { to: string; why: string }> = {
  // deno.shared_globals: `type AllowSharedBufferSource = ArrayBufferView | ArrayBufferLike`.
  // @types/node only has it as NodeJS.AllowSharedBufferSource.
  AllowSharedBufferSource: { to: "(ArrayBufferView | ArrayBufferLike)", why: "Deno's definition, inlined" },
  // deno.web: `EventListener | EventListenerObject`; bun-types only has Bun.EventListenerOrEventListenerObject.
  EventListenerOrEventListenerObject: {
    to: "(EventListener | EventListenerObject)",
    why: "Deno's definition, inlined",
  },
  // deno.fetch: `type RequestInfo = Request | string`; bun-types has no global RequestInfo.
  RequestInfo: { to: "(Request | string)", why: "Deno's definition, inlined" },
  // deno.fetch: `Iterable<string[]> | Record<string, string>`, which is not
  // assignable to Bun's WebSocket `headers` (`OutgoingHttpHeaders | Headers |
  // [string, string][]`), so a `WebSocketOptions` value could not be passed to
  // `new WebSocket()`. Narrowed to what both runtimes accept.
  HeadersInit: {
    to: "([string, string][] | Record<string, string> | Headers)",
    why: "narrowed so WebSocketOptions is assignable to Bun's WebSocket options",
  },
  // deno.canvas: `"bitmaprenderer" | "webgpu"`.
  OffscreenRenderingContextId: { to: '("bitmaprenderer" | "webgpu")', why: "Deno's definition, inlined" },
  // Bun has no WebGPU, WebTransport or OffscreenCanvas types.
  OffscreenRenderingContext: { to: "unknown", why: "Bun has no OffscreenCanvas/WebGPU types" },
  GPUDevice: { to: "unknown", why: "Bun has no WebGPU types" },
  WebTransport: { to: "unknown", why: "Bun has no WebTransport types" },
};

/** Expected number of kept statements per kind; a change means Deno's layout moved. */
const EXPECTED_COUNTS: Record<string, number> = {
  "namespace Deno": 3,
  "interface WebSocketOptions": 1,
  "interface WorkerOptions": 1,
  "function fetch": 1,
};

/**
 * Top-level declarations that mention `Deno` but are left out on purpose.
 * deno.window's `interface Window { Deno: typeof Deno; ... }` types `window`,
 * which Bun does not have; `globalThis.Deno` is typed by the namespace.
 */
const SKIPPED: Record<string, string> = {
  "interface Window": "Bun has no `window` global",
};

/** Deno's LICENSE.md, minus the copyright line (taken from `deno types` itself). */
const MIT_PERMISSION = `Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const lf = (s: string) => s.replace(/\r\n?/g, "\n");

function fail(message: string): never {
  console.error(`extract-deno-types: ${message}`);
  process.exit(1);
}

function runDeno(args: string[]): string {
  let p;
  try {
    p = Bun.spawnSync([denoBin, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    });
  } catch (e) {
    fail(`cannot run ${denoBin}: ${(e as Error).message}`);
  }
  if (p.exitCode !== 0) fail(`${denoBin} ${args.join(" ")} failed (${p.exitCode}):\n${p.stderr.toString()}`);
  return lf(p.stdout.toString());
}

// ---------------------------------------------------------------------------
// 1. Pinned Deno version and its `deno types` output.

const versionLine = runDeno(["--version"]).split("\n")[0] ?? "";
const denoVersion = /^deno (\S+)/.exec(versionLine)?.[1];
if (denoVersion !== REFERENCE_VERSION.deno) {
  fail(`need Deno ${REFERENCE_VERSION.deno} (REFERENCE_VERSION in src/process.ts), got "${versionLine}"`);
}
const source = runDeno(["types"]);
const copyright = /^\/\/ (Copyright \d{4}(?:-\d{4})? the Deno authors)\. MIT license\.$/m.exec(source)?.[1];
if (!copyright) fail("no `Copyright ... the Deno authors. MIT license.` line in `deno types` output");

// ---------------------------------------------------------------------------
// 2. Select the statements to keep.

const sf = ts.createSourceFile("deno-types.d.ts", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

/** True if any identifier `Deno` occurs in the node (types or values; JSDoc is not visited). */
function mentionsDeno(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === "Deno") found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function statementName(st: ts.Statement): string | undefined {
  const name = (st as { name?: ts.Node }).name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

type Kind = keyof typeof EXPECTED_COUNTS;
const skipped = new Set<string>();
function classify(st: ts.Statement): Kind | undefined {
  const name = statementName(st);
  if (ts.isModuleDeclaration(st) && name === "Deno" && ts.isIdentifier(st.name)) return "namespace Deno";
  if (!mentionsDeno(st)) return undefined;
  if (ts.isInterfaceDeclaration(st) && name === "WebSocketOptions") return "interface WebSocketOptions";
  if (ts.isInterfaceDeclaration(st) && name === "WorkerOptions") return "interface WorkerOptions";
  if (ts.isFunctionDeclaration(st) && name === "fetch") return "function fetch";
  if (ts.isInterfaceDeclaration(st) && Object.hasOwn(SKIPPED, `interface ${name}`)) {
    skipped.add(`interface ${name}`);
    return undefined;
  }
  const { line } = sf.getLineAndCharacterOfPosition(st.getStart());
  fail(`unhandled top-level declaration mentioning Deno at line ${line + 1}: ${st.getText().split("\n")[0]}`);
}

const used = new Map<string, number>();
/** The statement's text from its first JSDoc, with REWRITES applied to type references. */
function render(node: ts.Statement): string {
  const edits: { start: number; end: number; text: string }[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
      const name = n.typeName.text;
      const rule = Object.hasOwn(REWRITES, name) ? REWRITES[name] : undefined;
      if (rule) {
        edits.push({ start: n.typeName.getStart(), end: n.typeName.end, text: rule.to });
        used.set(name, (used.get(name) ?? 0) + 1);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  const jsDoc = (node as { jsDoc?: ts.Node[] }).jsDoc;
  const start = jsDoc?.length ? jsDoc[0]!.getStart() : node.getStart();
  let text = source.slice(start, node.end);
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, e.start - start) + e.text + text.slice(e.end - start);
  }
  return text;
}

const counts: Record<string, number> = {};
const chunks: string[] = [];
for (const st of sf.statements) {
  const kind = classify(st);
  if (!kind) continue;
  counts[kind] = (counts[kind] ?? 0) + 1;
  const text = render(st);
  if (kind === "interface WorkerOptions") {
    const indented = text
      .split("\n")
      .map((l) => (l ? `  ${l}` : l))
      .join("\n");
    chunks.push(`declare module "bun" {\n${indented}\n}`);
  } else {
    chunks.push(text);
  }
}
for (const [kind, n] of Object.entries(EXPECTED_COUNTS)) {
  if (counts[kind] !== n) fail(`expected ${n} × ${kind} in \`deno types\`, found ${counts[kind] ?? 0}`);
}
for (const key of Object.keys(SKIPPED)) {
  if (!skipped.has(key)) console.warn(`extract-deno-types: warning: ${key} no longer mentions Deno; drop it from SKIPPED`);
}
const unused = Object.keys(REWRITES).filter((k) => !used.has(k));
if (unused.length) console.warn(`extract-deno-types: warning: unused rewrites: ${unused.join(", ")}`);

// ---------------------------------------------------------------------------
// 3. Assemble with a deterministic header.

const rewriteLines = Object.entries(REWRITES)
  .filter(([name]) => used.has(name))
  .map(([name, r]) => `//   ${name} -> ${r.to}\n//     (${r.why})`);

const header = `// This file is generated by scripts/extract-deno-types.ts from the output of
// \`deno types\` (Deno ${denoVersion}). Do not edit it by hand: run
// \`bun run types:extract\`, and \`bun run types:check\` to verify it.
//
// It declares the global \`Deno\` namespace for code running on Bun under
// buno, next to @types/bun. It contains every top-level \`declare namespace
// Deno\` of Deno ${denoVersion} (stable and unstable, including members buno does
// not implement, which are types only), plus the global declarations that
// mention Deno: \`WebSocketOptions\`, the \`fetch(input, { client })\`
// overload, and \`WorkerOptions.deno\` (as an augmentation of module "bun").
// Web globals are left to @types/bun.
//
// Type names @types/bun does not declare globally were rewritten:
${rewriteLines.join("\n")}
//
// The declarations below are from Deno's type definitions:
//
// MIT License
//
// ${copyright}
//
${MIT_PERMISSION.split("\n")
  .map((l) => (l ? `// ${l}` : "//"))
  .join("\n")}
`;

const output = `${header}\n${chunks.join("\n\n")}\n`;

// ---------------------------------------------------------------------------
// 4. Self-validate: the output alone, with @types/bun, skipLibCheck off.

function validate(text: string): void {
  // A virtual file under src/types so `types: ["bun"]` resolves from the repo.
  const virtual = join(repo, "src", "types", "__extract_check__.d.ts").replaceAll("\\", "/");
  const options: ts.CompilerOptions = {
    lib: ["lib.esnext.d.ts"],
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: ["bun"],
    strict: true,
    exactOptionalPropertyTypes: true,
    noImplicitOverride: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: false,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, ...rest) =>
    name.replaceAll("\\", "/") === virtual
      ? ts.createSourceFile(name, text, lang, true)
      : getSourceFile(name, lang, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => name.replaceAll("\\", "/") === virtual || fileExists(name);
  host.getCurrentDirectory = () => repo;
  const program = ts.createProgram({ rootNames: [virtual], options, host });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) {
    const formatted = ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (f) => f,
      getCurrentDirectory: () => repo,
      getNewLine: () => "\n",
    });
    fail(`generated types do not type-check with @types/bun (${diagnostics.length} diagnostics):\n${formatted}`);
  }
}
validate(output);

// ---------------------------------------------------------------------------
// 5. Write or compare.

const rel = relative(repo, outPath).replaceAll("\\", "/");
const shown = rel && !rel.startsWith("../") ? rel : outPath;
if (check) {
  if (!existsSync(outPath)) fail(`${shown} does not exist; run \`bun run types:extract\``);
  const committed = lf(readFileSync(outPath, "utf8"));
  if (committed !== output) {
    const a = committed.split("\n");
    const b = output.split("\n");
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    fail(
      `${shown} is out of date (first difference at line ${i + 1}):\n` +
        `  committed: ${JSON.stringify(a[i])}\n  generated: ${JSON.stringify(b[i])}\n` +
        "run `bun run types:extract`",
    );
  }
  console.log(`${shown} is up to date (Deno ${denoVersion}, ${output.split("\n").length - 1} lines)`);
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, output);
  console.log(`wrote ${shown} (Deno ${denoVersion}, ${output.split("\n").length - 1} lines)`);
}
