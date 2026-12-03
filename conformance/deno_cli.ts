/**
 * Minimal `deno` launcher for upstream conformance tests (item 46 §7.1).
 *
 * Upstream tests spawn the runtime under test as
 * `new Deno.Command(Deno.execPath(), { args: ["eval", code] })` or
 * `["run", ..., file]`. scripts/run-deno-conformance.ts compiles this file
 * with `bun build --compile` to `<cache>/bin/deno` (a real executable on every
 * platform, B8), and conformance/preload.ts points `Deno.execPath()` at it.
 *
 * Supported:
 *   deno eval [flags] <code> [args...]
 *   deno run  [flags] <file> [args...]
 * Ignored flags: -A, --allow-*, --deny-*, -R/-W/-N/-E/-S, --unstable*,
 *   --no-config, --no-prompt, -q/--quiet.
 * Anything else (another subcommand, --watch, --print, …) exits with code
 * UNSUPPORTED_EXIT and a "buno deno_cli: unsupported" message, so tests that
 * depend on it are recognizable and carry the `deno-cli` tag.
 */

import "../src/polyfill.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function denoGlobal(): Record<string, unknown> {
  return (globalThis as unknown as { Deno: Record<string, unknown> }).Deno;
}

export const UNSUPPORTED_EXIT = 87;

function unsupported(what: string): never {
  console.error(`buno deno_cli: unsupported ${what} (buno conformance launcher)`);
  process.exit(UNSUPPORTED_EXIT);
}

const IGNORED_SHORT = new Set(["-A", "-R", "-W", "-N", "-E", "-S", "-q"]);

function isIgnoredFlag(arg: string): boolean {
  if (IGNORED_SHORT.has(arg)) return true;
  const name = arg.split("=")[0]!;
  return (
    name.startsWith("--allow-") ||
    name.startsWith("--deny-") ||
    name.startsWith("--unstable") ||
    name === "--no-config" ||
    name === "--no-prompt" ||
    name === "--quiet" ||
    /^-[RWNES]$/.test(name)
  );
}

function setArgs(args: string[]): void {
  Object.defineProperty(denoGlobal(), "args", {
    get: () => args,
    set(v) {
      Object.defineProperty(denoGlobal(), "args", {
        value: v,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
    enumerable: true,
    configurable: true,
  });
}

async function main(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub !== "eval" && sub !== "run") unsupported(`subcommand '${sub ?? ""}'`);

  let i = 0;
  for (; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("-")) break;
    if (!isIgnoredFlag(a)) unsupported(`flag '${a}' for 'deno ${sub}'`);
  }
  const target = rest[i];
  if (target === undefined) unsupported(`'deno ${sub}' without ${sub === "eval" ? "code" : "a file"}`);
  setArgs(rest.slice(i + 1));

  if (sub === "run") {
    const url = /^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[A-Za-z]:[\\/]/.test(target)
      ? target
      : pathToFileURL(resolve(target)).href;
    await import(url);
    return;
  }

  // eval: write the code next to the cache so bare specifiers (@std/*)
  // resolve through buno's node_modules, then import it as a module.
  const evalDir = join(dirname(process.execPath), "..", ".eval");
  mkdirSync(evalDir, { recursive: true });
  const file = join(evalDir, `$deno$eval-${process.pid}-${Date.now()}.ts`);
  writeFileSync(file, target);
  // Code that ends with Deno.exit()/process.exit() never reaches `finally`.
  process.on("exit", () => rmSync(file, { force: true }));
  try {
    await import(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
}

await main(process.argv.slice(2));
