/**
 * `deno run` and `deno eval` children of `Deno.execPath()`.
 *
 * Under buno `Deno.execPath()` is the bun executable (it never pretends to be
 * `deno`), so `new Deno.Command(Deno.execPath(), { args: ["run", "-A",
 * "fake.ts"] })` would start plain Bun: no `Deno`, no `jsr:`/`npm:`
 * resolution, and no `eval` subcommand at all. src/command.ts hands such
 * arguments to `translateDenoCli`, which turns them into a bun command line
 * that preloads buno's import plugin and polyfill:
 *
 *   deno run [flags] <script> [args...]   bun --preload imports --preload polyfill <script> [args...]
 *   deno eval [flags] <code> [args...]    the same, with <script> a temporary file holding <code>
 *
 * `eval` runs from a file, not `bun -e`: under `-e` `Deno.args` loses its
 * first element (`Bun.argv` has no script entry), and the import plugin
 * rewrites the imports of files only (src/imports/plugin.ts), so `jsr:` and
 * import-map specifiers in `-e` code do not resolve (measured on Bun 1.4.5).
 * src/command.ts writes the file into the child's working directory, where
 * Deno resolves eval code's relative imports, deno.json and node_modules from
 * (Deno names the module `$deno$eval.mts` there), and removes it when the
 * child exits. Like Deno, the code is TypeScript unless `--ext` says
 * otherwise, and `--print` wraps it in `console.log(...)`.
 *
 * Flags (Deno 2.9):
 * - Ignored: permissions (`-A`, `--allow-*`, `--deny-*`, `--ignore-*`,
 *   `-RWNESIP` groups, `--permission-set`, `--no-prompt`), `--unstable*`,
 *   `-q`/`--quiet`, type checking, lock files, caching and reload,
 *   `--node-modules-dir`, `--vendor`, inspector, coverage, `--v8-flags`,
 *   `--seed`, `--location`, `--cert`, `--log-level`, `--conditions`, and
 *   `--ext` for `run` (Bun goes by the file's extension).
 * - Mapped: `-c`/`--config` and `--no-config` to `BUNO_DENO_CONFIG` for the
 *   child's import plugin, `--env-file` to Bun's `--env-file`,
 *   `--preload`/`--require` to Bun's `--preload` (after buno's own).
 * - Anything else (`--watch`, `--hmr`, `--import-map`, an unknown flag), a
 *   script read from stdin (`-`), or a remote, `jsr:` or `npm:` script throws
 *   `NotSupported` from the spawning call rather than running the child with
 *   another meaning.
 *
 * Other subcommands (`fmt`, `check`, `test`, `lint`, ...) and arguments that
 * do not start with `run` or `eval` (buno's own tests start
 * `[execPath, "--preload", ...]`) are passed through unchanged.
 *
 * Known differences: an eval child's `Deno.mainModule` is its temporary file
 * (`$deno$eval-<pid>-<n>.mts`), not `$deno$eval.mts`; Bun itself loads a
 * `.env` file from the working directory, which Deno does only with
 * `--env-file`.
 */

import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NotSupported } from "./errors.ts";

export interface DenoCliPreloads {
  /** src/imports.ts: preloaded first, so the plugin is in place before the polyfill's `load` timer imports the main module. */
  imports: string;
  /** src/polyfill.ts */
  polyfill: string;
}

export type DenoCliScript =
  | { kind: "file"; path: string }
  | { kind: "eval"; source: string; extension: string };

export interface DenoCliTranslation {
  /** Bun's arguments before the script. */
  bunArgs: string[];
  script: DenoCliScript;
  /** The script's arguments (`Deno.args`). */
  scriptArgs: string[];
  /** Environment variables to set for the child. */
  env: Record<string, string>;
}

const EVAL_EXTENSIONS: Record<string, string> = { ts: ".mts", tsx: ".tsx", js: ".mjs", jsx: ".jsx" };

/**
 * A set of `items` built without the array iterator: this module loads with
 * src/command.ts, whose output path must survive user code that replaces
 * `Array.prototype[Symbol.iterator]` (upstream commandWithPrototypePollution).
 */
function setOf(items: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < items.length; i++) set.add(items[i]!);
  return set;
}

/** Flags that take no value (or only an `=value`) and are dropped. */
const IGNORED = setOf([
  "-A",
  "-q",
  "--quiet",
  "--no-prompt",
  "--no-check",
  "--check",
  "--no-npm",
  "--no-lock",
  "--lock",
  "--frozen",
  "--frozen-lockfile",
  "-r",
  "--reload",
  "--node-modules-dir",
  "--vendor",
  "--unsafely-ignore-certificate-errors",
  "--v8-flags",
  "--coverage",
  "--no-code-cache",
  "--use-env-proxy",
  "--no-clear-screen",
  "-P",
  "--permission-set",
]);

/** Prefixes of dropped flag families (`--allow-read=/tmp`, `--unstable-kv`, `--inspect-brk`...). */
const IGNORED_PREFIXES = ["--allow-", "--deny-", "--ignore-", "--unstable", "--inspect"];

/** Flags whose value (`--seed 1` or `--seed=1`) is dropped with them. */
const IGNORED_WITH_VALUE: readonly string[] = [
  "--seed",
  "--location",
  "--cert",
  "-L",
  "--log-level",
  "--conditions",
  "--node-modules-linker",
  "--min-dep-age",
  "--inspect-publish-uid",
];

function unsupported(sub: string, what: string): never {
  throw new NotSupported(
    `buno cannot run 'deno ${sub}' with ${what}: Deno.execPath() is the bun executable under buno`,
  );
}

/** `--name value` or `--name=value`; `undefined` when `arg` is not `name`. */
function valueOf(args: readonly string[], i: number, name: string, sub: string): [value: string, next: number] | undefined {
  const arg = args[i]!;
  if (arg.startsWith(`${name}=`)) return [arg.slice(name.length + 1), i];
  if (arg !== name) return undefined;
  if (i + 1 >= args.length) unsupported(sub, `'${name}' without a value`);
  return [args[i + 1]!, i + 1];
}

function isIgnored(arg: string): boolean {
  const name = arg.split("=", 1)[0]!;
  if (IGNORED.has(name)) return true;
  if (IGNORED_PREFIXES.some((p) => name.startsWith(p))) return true;
  // Short permission flags and `-q`, alone or grouped as Deno takes them
  // (`-R`, `-RWN`, `-R=/tmp`, `-qA`).
  return /^-[ARWNESIPq]+$/.test(name);
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

function scriptPath(target: string, cwd: string, sub: string): string {
  if (target === "-") unsupported(sub, "a script read from stdin");
  if (/^file:/i.test(target)) return fileURLToPath(target);
  if (SCHEME.test(target) && !WINDOWS_DRIVE.test(target)) unsupported(sub, `the script '${target}'`);
  return isAbsolute(target) ? target : resolve(cwd, target);
}

/**
 * Bun arguments for `args` given to `Deno.execPath()`, or `undefined` when
 * they are not `run` / `eval` (left to bun as they are). `cwd` is the
 * child's working directory. Throws `NotSupported` for what bun cannot do.
 */
export function translateDenoCli(
  args: readonly string[],
  cwd: string,
  preloads: DenoCliPreloads,
): DenoCliTranslation | undefined {
  const sub = args[0];
  if (sub !== "run" && sub !== "eval") return undefined;

  const env: Record<string, string> = {};
  const envFiles: string[] = [];
  const userPreloads: string[] = [];
  let print = false;
  let extension = EVAL_EXTENSIONS.ts!;

  let i = 1;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      i++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;

    if (sub === "eval" && (arg === "-p" || arg === "--print")) {
      print = true;
      continue;
    }
    if (arg === "--no-config") {
      env.BUNO_DENO_CONFIG = "none";
      continue;
    }
    // Remote modules are on by default (as in Deno); these keep the child's
    // own choice. `--no-remote` wins over `--cached-only`, in either order.
    if (arg === "--no-remote") {
      env.BUNO_ALLOW_REMOTE = "0";
      continue;
    }
    if (arg === "--cached-only") {
      if (env.BUNO_ALLOW_REMOTE !== "0") env.BUNO_ALLOW_REMOTE = "cache-only";
      continue;
    }
    if (arg === "--env-file" || arg.startsWith("--env-file=")) {
      // Deno takes the file only after `=`: a bare `--env-file` is `.env`.
      envFiles.push(arg === "--env-file" ? ".env" : arg.slice("--env-file=".length));
      continue;
    }
    let v = valueOf(args, i, "-c", sub) ?? valueOf(args, i, "--config", sub);
    if (v) {
      env.BUNO_DENO_CONFIG = resolve(cwd, v[0]);
      i = v[1];
      continue;
    }
    v = valueOf(args, i, "--preload", sub) ?? valueOf(args, i, "--require", sub);
    if (v) {
      userPreloads.push(SCHEME.test(v[0]) && !WINDOWS_DRIVE.test(v[0]) ? v[0] : resolve(cwd, v[0]));
      i = v[1];
      continue;
    }
    v = valueOf(args, i, "--ext", sub);
    if (v) {
      if (sub === "eval") {
        const ext = EVAL_EXTENSIONS[v[0]];
        if (!ext) unsupported(sub, `'--ext ${v[0]}'`);
        extension = ext;
      }
      i = v[1];
      continue;
    }
    let dropped: [string, number] | undefined;
    for (let k = 0; k < IGNORED_WITH_VALUE.length && !dropped; k++) dropped = valueOf(args, i, IGNORED_WITH_VALUE[k]!, sub);
    if (dropped) {
      i = dropped[1];
      continue;
    }
    if (isIgnored(arg)) {
      // Deno 2.9's `--lock [<VALUE>]` also takes a separate file name: the
      // next argument that is not a flag, whatever its name (`--lock a.json
      // main.ts` runs main.ts, `--lock main.ts` has no script).
      if (arg === "--lock" && i + 1 < args.length && !args[i + 1]!.startsWith("-")) i++;
      continue;
    }
    unsupported(sub, `the flag '${arg}'`);
  }

  const target = args[i];
  if (target === undefined) unsupported(sub, sub === "eval" ? "no code" : "no script");
  const script: DenoCliScript = sub === "eval"
    ? { kind: "eval", source: print ? `console.log(${target})\n` : target, extension }
    : { kind: "file", path: scriptPath(target, cwd, sub) };

  const bunArgs = ["--preload", preloads.imports, "--preload", preloads.polyfill];
  // Index loops: see `setOf`.
  for (let k = 0; k < envFiles.length; k++) bunArgs.push(`--env-file=${envFiles[k]}`);
  for (let k = 0; k < userPreloads.length; k++) bunArgs.push("--preload", userPreloads[k]!);
  return { bunArgs, script, scriptArgs: args.slice(i + 1), env };
}
