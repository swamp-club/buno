/**
 * Small file helpers shared by the installer and `buno sync`: atomic
 * writes, stable JSON, and spawning `bun` (also from a `bun build --compile`
 * binary). Also reading a WebAssembly binary's imports, shared by the
 * plugin and the scanner.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The WebAssembly module in the binary at `path`; throws, naming it, when it is not one. */
export function compileWasmFile(path: string): WebAssembly.Module {
  try {
    return new WebAssembly.Module(readFileSync(path));
  } catch (e) {
    throw new Error(`${path} is not a valid WebAssembly module: ${(e as Error).message}`);
  }
}

/** The distinct module names `module` imports from, in order (a module imported as JS, as in Deno). */
export function wasmImportModules(module: WebAssembly.Module): string[] {
  return [...new Set(WebAssembly.Module.imports(module).map((i) => i.module))];
}

/** The file's text, or undefined when it does not exist. */
export function readTextIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Writes through a temporary file in the same directory and renames it into place. */
export function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** `writeFileAtomic` unless the file already holds `content`. True when it wrote. */
export function writeIfChanged(path: string, content: string): boolean {
  if (readTextIfExists(path) === content) return false;
  writeFileAtomic(path, content);
  return true;
}

/** Indented JSON (two spaces unless `indent` says otherwise) with a trailing newline. */
export function stableJson(value: unknown, indent: string | number = 2): string {
  return `${JSON.stringify(value, null, indent)}\n`;
}

/**
 * The indentation a JSON document uses, for rewriting it in kind: that of
 * the first line after an opening `{` or `[` (so not of a JSONC comment
 * block above the document), else of its first indented line. Default two
 * spaces.
 */
export function jsonIndent(text: string | undefined): string {
  if (text === undefined) return "  ";
  return (/[{[][ \t]*\r?\n(?:[ \t]*\r?\n)*([ \t]+)\S/.exec(text) ?? /\n([ \t]+)\S/.exec(text))?.[1] ?? "  ";
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Structural equality for JSON values (object key order ignored). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}

export interface BunRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs `bun <args>` with the current executable. `BUN_BE_BUN=1` makes a
 * `bun build --compile` binary behave as the bun CLI; plain bun ignores it.
 * Asynchronous on purpose: a registry served from this process keeps
 * answering while the child runs.
 */
export async function runBun(
  args: string[],
  cwd: string,
  options: { bunPath?: string; env?: Record<string, string | undefined> } = {},
): Promise<BunRunResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, BUN_BE_BUN: "1", ...options.env })) {
    if (v !== undefined) env[k] = v;
  }
  const child = Bun.spawn([options.bunPath ?? process.execPath, ...args], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}
