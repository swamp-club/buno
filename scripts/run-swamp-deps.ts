#!/usr/bin/env bun
/**
 * Swamp dependency sweep (PLAN.md §4.1.4, B15).
 *
 * Swamp's dependencies sniff `globalThis.Deno`: chalk's vendored
 * supports-color reads `Deno.args`, environment reads `Deno.version.deno`,
 * croner calls `Deno.unrefTimer`, logtape disposes sinks on `unload` and
 * formats with `Deno.inspect`, cliffy calls `Deno.consoleSize()` and
 * `Deno.exit`. Under buno they all see a Deno global, so each one takes its
 * Deno path on Bun. This sweep runs those paths for real, against the
 * versions Swamp locks.
 *
 * 1. Install: test/swamp-compat/deps/swamp_deps.json is a pinned snapshot of
 *    Swamp's deno.json and deno.lock (JSR packages through npm.jsr.io, and
 *    `overrides` pinning every transitive package that the lock resolves to
 *    one version, since npm.jsr.io would otherwise pick newer @std/internal
 *    and @std/text; a package the lock resolves to several versions is pinned
 *    per parent with a nested override, as deno.lock records it). It is
 *    written to .cache/swamp-deps/package.json next to the committed
 *    test/swamp-compat/deps/bun.lock and installed with
 *    `bun install --frozen-lockfile`, so every OS and every CI cache miss
 *    installs the same tree. No Swamp checkout is needed. Without the network
 *    the sweep is skipped, unless --require is passed; a lockfile that no
 *    longer matches swamp_deps.json always fails.
 * 2. Probes: every package in the snapshot has at least one probe in
 *    test/swamp-compat/deps/probes.ts, and every probe's package is in the
 *    snapshot.
 * 3. Runs: each probe runs in a fresh process (probe_child.ts, copied into
 *    the install directory so bare specifiers resolve from it)
 *      - under `bun --preload <buno>/src/polyfill.ts` (buno),
 *      - under bare `bun` (no Deno global, for diagnosis),
 *      - under `deno run` (the reference, unless --no-deno),
 *      - on Linux and macOS, probes marked `pty` also run under a
 *        pseudo-terminal (Bun.spawn's `terminal` option), buno and Deno,
 *        because color and width detection only diverge on a TTY.
 *    A run fails when the import or smoke throws under buno, when it times
 *    out, or when its exit code is not the expected one. buno and Deno must
 *    agree on the smoke's value, stdout, stderr (a PTY merges both) and exit
 *    code; every case that differs must be listed in KNOWN_DIFFERENCES with
 *    a reason, and an entry that no longer differs fails the run.
 * 4. Coverage guard (with a Swamp checkout: --swamp, or ../swamp): every
 *    import in Swamp's deno.json and in its workspace members' deno.json and
 *    package.json must be in the snapshot or excluded with a reason, so a new
 *    Swamp dependency cannot go unswept. Versions that drift from deno.lock
 *    are reported as warnings; --update-snapshot regenerates the snapshot and
 *    the lockfile. Every package@version in bun.lock must be one deno.lock
 *    resolves (apart from LOCK_EXCEPTIONS), or the run warns.
 * 5. Report: .cache/swamp-deps/report.json lists the Deno members each probe
 *    touched (a recording run, one level deep) and every difference. It is
 *    informational and never part of the verdict.
 *
 * Children run without NO_COLOR, FORCE_COLOR, CI and CI_* (CI sets NO_COLOR
 * globally, and is-in-ci and supports-color read the CI variables); a probe
 * sets what it needs. Each probe's temporary directory is replaced by `<tmp>`
 * before comparing (os.tmpdir() is not /tmp on macOS or Windows).
 *
 * Usage: bun scripts/run-swamp-deps.ts [--swamp <dir>] [--deno <bin>] [--no-deno]
 *          [--only <probe,probe>] [--update-snapshot] [--require] [--jobs <n>]
 *   --swamp            Swamp checkout for the coverage guard; it must exist when given
 *                      (default: ../swamp when present, else the guard is skipped)
 *   --no-deno          skip the Deno reference runs (buno failures still fail)
 *   --only             run only these probes (comma-separated)
 *   --update-snapshot  regenerate swamp_deps.json from the checkout and bun.lock from a
 *                      fresh `bun install`, then sweep
 *   --require          fail, instead of skipping, when the install fails (no network)
 *   --jobs             probes run in parallel (default: 4)
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { removeBestEffort } from "./lib/fs_retry.ts";

const repo = resolve(import.meta.dir, "..");
const depsSrc = join(repo, "test", "swamp-compat", "deps");
const snapshotPath = join(depsSrc, "swamp_deps.json");
const lockSrc = join(depsSrc, "bun.lock");
const work = join(repo, ".cache", "swamp-deps");
const sweepDir = join(work, "_sweep");
const polyfill = join(repo, "src", "polyfill.ts");

const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const swampOption = option("--swamp");
const swamp = resolve(repo, swampOption ?? "../swamp");
const denoBin = option("--deno") ?? "deno";
const withDeno = !argv.includes("--no-deno");
const requireInstall = argv.includes("--require");
const updateSnapshot = argv.includes("--update-snapshot");
const only = option("--only")?.split(",").filter(Boolean);
const jobsOption = option("--jobs");
const jobs = jobsOption === undefined ? 4 : Number(jobsOption);
if (!Number.isInteger(jobs) || jobs < 1) {
  // NaN would start no pool worker at all: zero probes run, and the sweep would still print OK.
  console.error(`--jobs needs a positive integer, got ${jobsOption}`);
  process.exit(2);
}
const os = process.platform === "win32" ? "windows" : process.platform;
const ptySupported = process.platform !== "win32";
const TIMEOUT_MS = 60_000;

const problems: string[] = [];
const warnings: string[] = [];

/** `probe` or `probe:pty` → why buno and Deno differ there. `os` limits the entry to those platforms. */
const KNOWN_DIFFERENCES: Record<string, { reason: string; os?: string[] }> = {
  environment: {
    reason: "environment's isBun reads globalThis.Bun, which is true under buno (isDeno is true on both, as Swamp needs)",
  },
  "aws-cloudcontrol": {
    reason: "the AWS SDK's user agent names the runtime from process.versions (md/bun instead of md/deno); not a Deno API",
  },
  "fast-json-patch": {
    reason: "Bun resolves the package's ESM `module` build and Deno its CommonJS `main`, whose named exports Deno " +
      "does not detect, so the import fails on Deno; a resolver difference, and Swamp never imports the package",
  },
  "ink-exit-on-mount": {
    reason: "F2: Bun runs process.stdout.write(chunk, cb) callbacks synchronously (Node and Deno run them " +
      "asynchronously), and ink resolves waitUntilExit() from such a callback, so an app that exits during its first " +
      "render loses the exit and waitUntilExit() never settles (also on bare Bun). Not a Deno API: documented, not patched",
  },
  "cliffy-error-exit:pty": {
    reason: "F1: on a TTY Bun's console.error wraps its output in red (\\x1b[31m…\\x1b[0m) unless NO_COLOR is set; " +
      "Deno does not. Not a Deno API: documented, not patched",
  },
  "logtape-console-error:pty": {
    reason: "F1: logtape's console sink sends error records to console.error, which Bun colors red on a TTY",
  },
};

/**
 * bun.lock packages that deno.lock does not resolve, with the reason. Checked
 * by lockDrift(); an entry that no longer applies is reported as stale.
 */
const LOCK_EXCEPTIONS: Record<string, string> = {
  "@jsr/std__regexp": "npm.jsr.io's package.json for @std/text lists the imports of every module (@std/text 1.0.18 " +
    "-> @std/regexp ^1.0.2), while Deno resolves only the modules Swamp imports, so deno.lock has no @std/regexp",
};

// --- Snapshot -------------------------------------------------------------

interface Snapshot {
  $comment?: string[];
  swamp: { commit: string; generated: string };
  dependencies: Record<string, string>;
  transitive: Record<string, { version: string; reason: string }>;
  /** name → version, or (nested) name / name@version → { ".": own version, dependency: version }. */
  overrides: Record<string, string | Record<string, string>>;
  excluded: Record<string, string>;
  excludedMembers: Record<string, string>;
}

interface Probe {
  spec: string;
  smoke?: unknown;
  env?: Record<string, string>;
  args?: string[];
  pty?: boolean;
  exits?: number;
  liveness?: boolean;
  note?: string;
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

/** Strips // and /* comments and trailing commas (deno.json may be JSONC). */
function parseJsonc(text: string): any {
  let out = "";
  // Index in `out` of a comma followed only by whitespace and comments so
  // far: dropped if a `}` or `]` comes next. Tracked here, outside strings,
  // so a string value holding ",]" is left alone.
  let comma = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
      comma = -1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new SyntaxError("JSONC: unterminated /* comment");
      i = end + 1;
    } else if (c === ",") {
      comma = out.length;
      out += c;
    } else if (c === "}" || c === "]") {
      if (comma >= 0) out = out.slice(0, comma) + out.slice(comma + 1);
      comma = -1;
      out += c;
    } else {
      if (!/\s/.test(c)) comma = -1;
      out += c;
    }
  }
  return JSON.parse(out);
}

/** The package a bare specifier belongs to (`@scope/name/sub` → `@scope/name`). */
function packageOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** `jsr:@std/fs@^1.0.23/sub` → { proto, name, range }. */
function parseSpec(spec: string): { proto: "jsr" | "npm"; name: string; range: string } | undefined {
  const m = /^(jsr|npm):((?:@[^/@]+\/)?[^/@]+)(?:@([^/]*))?(?:\/.*)?$/.exec(spec);
  return m ? { proto: m[1] as "jsr" | "npm", name: m[2]!, range: m[3] ?? "" } : undefined;
}

const jsrToNpm = (name: string) => `@jsr/${name.slice(1).replace("/", "__")}`;

/** The checkout's HEAD commit, read from .git directly (copies without git, like the Windows VM's, say "unknown"). */
function swampCommit(dir: string): string {
  try {
    let gitDir = join(dir, ".git");
    if (!existsSync(join(gitDir, "HEAD"))) {
      // A worktree: .git is a file holding `gitdir: <path>`.
      gitDir = resolve(dir, readFileSync(gitDir, "utf8").replace(/^gitdir:\s*/, "").trim());
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) return head;
    const ref = head.slice(5);
    const common = existsSync(join(gitDir, "commondir"))
      ? resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())
      : gitDir;
    for (const d of [gitDir, common]) if (existsSync(join(d, ref))) return readFileSync(join(d, ref), "utf8").trim();
    const packed = readFileSync(join(common, "packed-refs"), "utf8");
    return packed.split("\n").find((l) => l.endsWith(` ${ref}`))?.split(" ")[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}

interface SwampImport {
  key: string;
  spec: string;
  from: string;
}

/** Every import of Swamp's root deno.json and of its workspace members' deno.json and package.json. */
function swampImports(dir: string): SwampImport[] {
  const root = parseJsonc(readFileSync(join(dir, "deno.json"), "utf8"));
  const out: SwampImport[] = Object.entries(root.imports ?? {}).map(([key, spec]) => ({
    key,
    spec: String(spec),
    from: "deno.json",
  }));
  for (const member of root.workspace ?? []) {
    const denoJson = join(dir, member, "deno.json");
    if (existsSync(denoJson)) {
      for (const [key, spec] of Object.entries(parseJsonc(readFileSync(denoJson, "utf8")).imports ?? {})) {
        out.push({ key, spec: String(spec), from: `${member}/deno.json` });
      }
    }
    const pkgJson = join(dir, member, "package.json");
    if (existsSync(pkgJson)) {
      const pkg = readJson(pkgJson);
      for (const [key, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        out.push({ key, spec: `npm:${key}@${range}`, from: `${member}/package.json` });
      }
    }
  }
  return out;
}

interface Lock {
  specifiers: Record<string, string>;
  jsr: Record<string, { dependencies?: string[] }>;
  npm: Record<string, { dependencies?: string[]; optionalDependencies?: string[] }>;
}

/** Resolves a jsr:/npm: specifier through deno.lock's `specifiers` (the lock may normalize the range). */
function lockVersion(lock: Lock, spec: string): string | undefined {
  const p = parseSpec(spec);
  if (!p) return undefined;
  const strip = (v: string) => v.split("_")[0]!;
  const exact = lock.specifiers[`${p.proto}:${p.name}@${p.range}`];
  if (exact) return strip(exact);
  const versions = new Set(
    Object.entries(lock.specifiers).filter(([k]) => k.startsWith(`${p.proto}:${p.name}@`)).map(([, v]) => strip(v)),
  );
  return versions.size === 1 ? [...versions][0] : undefined;
}

interface PinnedEdge {
  parent: string;
  parentVersion: string;
  dep: string;
  version: string;
}

/**
 * All (registry, name, version) packages reachable from `roots` in deno.lock,
 * and the npm dependency edges the lock pins to one of several versions
 * (`"ink@6.8.0_…": { dependencies: ["string-width@8.2.0"] }`).
 */
function lockClosure(lock: Lock, roots: string[]): { found: Map<string, Set<string>>; pinned: PinnedEdge[] } {
  const found = new Map<string, Set<string>>(); // "jsr:@std/fs" | "npm:chalk" → versions
  const pinned: PinnedEdge[] = [];
  const npmKeys = Object.keys(lock.npm);
  const seen = new Set<string>();
  const nameOfNpmKey = (k: string) => k.slice(0, k.indexOf("@", 1));
  const visit = (kind: "jsr" | "npm", key: string) => {
    if (seen.has(`${kind}:${key}`)) return;
    seen.add(`${kind}:${key}`);
    if (kind === "jsr") {
      const at = key.lastIndexOf("@");
      const name = key.slice(0, at);
      if (!found.has(`jsr:${name}`)) found.set(`jsr:${name}`, new Set());
      found.get(`jsr:${name}`)!.add(key.slice(at + 1));
      for (const dep of lock.jsr[key]?.dependencies ?? []) {
        const v = lockVersion(lock, dep) ?? lockVersionBare(dep);
        const p = parseSpec(dep);
        if (p && v) visit(p.proto, p.proto === "jsr" ? `${p.name}@${v}` : npmKeyFor(p.name, v));
      }
    } else {
      const name = nameOfNpmKey(key);
      if (!found.has(`npm:${name}`)) found.set(`npm:${name}`, new Set());
      found.get(`npm:${name}`)!.add(key.slice(name.length + 1).split("_")[0]!);
      const entry = lock.npm[key];
      for (const dep of [...(entry?.dependencies ?? []), ...(entry?.optionalDependencies ?? [])]) {
        // "name" (the only version in the lock) or "name@version[_peers]".
        const at = dep.indexOf("@", 1);
        const k = at > 0 ? dep : npmKeys.find((n) => nameOfNpmKey(n) === dep);
        if (at > 0) {
          pinned.push({
            parent: name,
            parentVersion: key.slice(name.length + 1).split("_")[0]!,
            dep: dep.slice(0, at),
            version: dep.slice(at + 1).split("_")[0]!,
          });
        }
        if (k && lock.npm[k]) visit("npm", k);
      }
    }
  };
  // A bare `jsr:@std/text` dependency means the only version in the lock.
  const lockVersionBare = (dep: string) => {
    const p = parseSpec(dep);
    if (!p || p.proto !== "jsr") return undefined;
    const keys = Object.keys(lock.jsr).filter((k) => k.slice(0, k.lastIndexOf("@")) === p.name);
    return keys.length === 1 ? keys[0]!.slice(keys[0]!.lastIndexOf("@") + 1) : undefined;
  };
  const npmKeyFor = (name: string, version: string) =>
    npmKeys.find((k) => nameOfNpmKey(k) === name && k.slice(name.length + 1).split("_")[0] === version) ??
      `${name}@${version}`;
  for (const r of roots) {
    const p = parseSpec(r);
    const v = lockVersion(lock, r);
    if (p && v) visit(p.proto, p.proto === "jsr" ? `${p.name}@${v}` : npmKeyFor(p.name, v));
  }
  return { found, pinned };
}

/** Recomputes the snapshot from a checkout, keeping the hand-written parts of `prev`. */
function buildSnapshot(dir: string, prev: Snapshot): Snapshot {
  const lock: Lock = readJson(join(dir, "deno.lock"));
  const dependencies: Record<string, string> = {};
  const roots: string[] = [];
  for (const imp of swampImports(dir)) {
    const name = packageOf(imp.key);
    if (name in prev.excluded) continue;
    if (Object.keys(prev.excludedMembers).some((m) => imp.from.startsWith(`${m}/`))) continue;
    const p = parseSpec(imp.spec);
    const version = lockVersion(lock, imp.spec);
    if (!p || !version) {
      warnings.push(`snapshot: cannot resolve ${imp.key} (${imp.spec}, ${imp.from}) through deno.lock`);
      continue;
    }
    const spec = p.proto === "jsr" ? `npm:${jsrToNpm(p.name)}@${version}` : p.name === name ? version : `npm:${p.name}@${version}`;
    if (dependencies[name] && dependencies[name] !== spec) {
      warnings.push(`snapshot: ${name} is ${dependencies[name]} and ${spec} (${imp.from}); keeping the first`);
      continue;
    }
    dependencies[name] = spec;
    roots.push(`${p.proto}:${p.name}@${version}`);
  }
  const transitive: Snapshot["transitive"] = {};
  for (const [name, t] of Object.entries(prev.transitive)) {
    const versions = Object.keys(lock.npm).filter((k) => k.startsWith(`${name}@`)).map((k) => k.slice(name.length + 1).split("_")[0]!);
    if (!versions.includes(t.version)) {
      warnings.push(`snapshot: transitive ${name}@${t.version} is not in deno.lock (has ${versions.join(", ") || "none"})`);
    }
    transitive[name] = t;
  }
  const overrides: Snapshot["overrides"] = {};
  const { found, pinned } = lockClosure(lock, roots);
  for (const [key, versions] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    if (versions.size !== 1) continue;
    const [proto, name] = [key.slice(0, 3), key.slice(4)];
    overrides[proto === "jsr" ? jsrToNpm(name) : name] = [...versions][0]!;
  }
  // A package the lock resolves to several versions cannot take a top-level
  // override (string-width is 8.2.0 under ink, 7.2.0 under wrap-ansi 9 and
  // 4.2.3 under cliui), and left to its range Bun picks the newest release
  // (string-width 8.3.0, ansi-regex 6.6.0, @smithy/util-utf8 4.5.2, none in
  // deno.lock). Bun 1.4.5 honours npm's nested form instead (measured:
  // `"cli-truncate": { "string-width": "8.2.0" }` installs 8.2.0 there and
  // keeps wrap-ansi's 7.2.0), so each such edge of deno.lock becomes one: on
  // the parent's name, with "." keeping its own pin, or on `name@version`
  // when the parent has several versions too. lockDrift() checks the result.
  for (const e of pinned) {
    const key = found.get(`npm:${e.parent}`)!.size > 1 ? `${e.parent}@${e.parentVersion}` : e.parent;
    const own = overrides[key];
    const nested = typeof own === "object" ? own : (overrides[key] = own === undefined ? {} : { ".": own });
    nested[e.dep] = e.version;
  }
  const sortKeys = <T>(o: Record<string, T>) =>
    Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b))));
  for (const [k, v] of Object.entries(overrides)) if (typeof v === "object") overrides[k] = sortKeys(v);
  return {
    $comment: prev.$comment,
    swamp: { commit: swampCommit(dir), generated: "bun scripts/run-swamp-deps.ts --update-snapshot --swamp <dir>" },
    dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b))),
    transitive,
    overrides: sortKeys(overrides),
    excluded: prev.excluded,
    excludedMembers: prev.excludedMembers,
  };
}

/** Coverage guard: every Swamp import is swept or excluded; drift from deno.lock is a warning. */
function coverageGuard(dir: string, snapshot: Snapshot): void {
  let fresh: Snapshot;
  try {
    for (const imp of swampImports(dir)) {
      const name = packageOf(imp.key);
      if (Object.keys(snapshot.excludedMembers).some((m) => imp.from.startsWith(`${m}/`))) continue;
      if (!(name in snapshot.dependencies) && !(name in snapshot.excluded)) {
        problems.push(
          `coverage: ${imp.key} (${imp.spec}, ${imp.from}) is neither in swamp_deps.json nor excluded ` +
            `(add it with --update-snapshot and give it a probe, or exclude it with a reason)`,
        );
      }
    }
    fresh = buildSnapshot(dir, snapshot);
  } catch (e) {
    problems.push(`coverage: cannot read Swamp's deno.json/deno.lock in ${dir}: ${(e as Error).message}`);
    return;
  }
  for (const name of Object.keys(snapshot.excluded)) {
    if (!swampImports(dir).some((i) => packageOf(i.key) === name)) {
      warnings.push(`coverage: excluded ${name} is no longer imported by Swamp`);
    }
  }
  const drift: string[] = [];
  for (const [k, v] of Object.entries(fresh.dependencies)) {
    if (snapshot.dependencies[k] !== v) drift.push(`${k}: snapshot ${snapshot.dependencies[k] ?? "-"}, lock ${v}`);
  }
  for (const k of Object.keys(snapshot.dependencies)) if (!(k in fresh.dependencies)) drift.push(`${k}: no longer in Swamp`);
  const text = (v: unknown) => (v === undefined ? "-" : typeof v === "string" ? v : JSON.stringify(v));
  for (const [k, v] of Object.entries(fresh.overrides)) {
    if (text(snapshot.overrides[k]) !== text(v)) drift.push(`override ${k}: snapshot ${text(snapshot.overrides[k])}, lock ${text(v)}`);
  }
  for (const k of Object.keys(snapshot.overrides)) if (!(k in fresh.overrides)) drift.push(`override ${k}: no longer in deno.lock`);
  if (drift.length > 0) {
    warnings.push(
      `snapshot drift from ${dir} (${fresh.swamp.commit.slice(0, 9)}; snapshot from ${snapshot.swamp.commit.slice(0, 9)}), ` +
        `run --update-snapshot:\n    ${drift.join("\n    ")}`,
    );
  }
  console.log(`coverage: ${swampImports(dir).length} Swamp imports checked against the snapshot`);
}

/**
 * Lock drift: every package@version in the committed bun.lock must be one
 * that deno.lock resolves (JSR packages as @jsr/<scope>__<name>), apart from
 * LOCK_EXCEPTIONS. A warning, like the snapshot drift above: the nested
 * overrides should make it hold, and this is what notices when they do not.
 */
function lockDrift(dir: string): void {
  let bunLock: { packages?: Record<string, unknown[]> };
  const locked = new Map<string, Set<string>>();
  try {
    bunLock = parseJsonc(readFileSync(lockSrc, "utf8"));
    const lock: Lock = readJson(join(dir, "deno.lock"));
    const add = (name: string, version: string) => {
      if (!locked.has(name)) locked.set(name, new Set());
      locked.get(name)!.add(version);
    };
    for (const k of Object.keys(lock.npm)) {
      const at = k.indexOf("@", 1);
      add(k.slice(0, at), k.slice(at + 1).split("_")[0]!);
    }
    for (const k of Object.keys(lock.jsr)) add(jsrToNpm(k.slice(0, k.lastIndexOf("@"))), k.slice(k.lastIndexOf("@") + 1));
  } catch (e) {
    warnings.push(`lock: cannot compare ${lockSrc} with ${dir}/deno.lock: ${(e as Error).message}`);
    return;
  }
  const drift: string[] = [];
  const excepted = new Set<string>();
  const entries = Object.entries(bunLock.packages ?? {});
  for (const [path, entry] of entries) {
    // "path": ["name@version", tarball, { dependencies }, integrity]; an alias's path is the alias.
    const id = String(entry[0]);
    const at = id.lastIndexOf("@");
    const [name, version] = [id.slice(0, at), id.slice(at + 1)];
    if (locked.get(name)?.has(version)) continue;
    if (name in LOCK_EXCEPTIONS) {
      excepted.add(name);
      continue;
    }
    drift.push(`${path}: ${id} (deno.lock has ${[...(locked.get(name) ?? [])].join(", ") || "none"})`);
  }
  for (const name of Object.keys(LOCK_EXCEPTIONS)) {
    if (!excepted.has(name)) warnings.push(`lock: stale LOCK_EXCEPTIONS entry ${name} (no bun.lock package needs it)`);
  }
  if (drift.length > 0) {
    warnings.push(
      `lock: ${drift.length} package(s) in ${lockSrc} at a version deno.lock does not resolve ` +
        `(fix the nested overrides and run --update-snapshot, or add a LOCK_EXCEPTIONS entry):\n    ${drift.join("\n    ")}`,
    );
  }
  console.log(`lock: ${entries.length} bun.lock packages checked against deno.lock (${excepted.size} excepted)`);
}

// --- Install --------------------------------------------------------------

/**
 * Installs the snapshot into `work` from the committed lockfile, or, with
 * `regenerateLock` (--update-snapshot), resolves it afresh and writes the
 * new lockfile back next to swamp_deps.json.
 */
function install(snapshot: Snapshot, regenerateLock: boolean): boolean {
  mkdirSync(work, { recursive: true });
  const pkg = {
    name: "buno-swamp-deps",
    private: true,
    type: "module",
    dependencies: {
      ...snapshot.dependencies,
      ...Object.fromEntries(Object.entries(snapshot.transitive).map(([k, t]) => [k, t.version])),
    },
    overrides: snapshot.overrides,
  };
  const text = `${JSON.stringify(pkg, null, 2)}\n`;
  const pkgPath = join(work, "package.json");
  const lockPath = join(work, "bun.lock");
  const marker = join(work, "node_modules", ".buno-installed");
  const bunfig = '[install.scopes]\n"@jsr" = "https://npm.jsr.io"\n';
  const lockText = existsSync(lockSrc) ? readFileSync(lockSrc, "utf8") : undefined;
  if (lockText === undefined && !regenerateLock) {
    problems.push(`install: ${lockSrc} is missing; generate it with --update-snapshot --swamp <dir>`);
    return false;
  }
  // The lock is part of the marker, so a lock change reinstalls (and CI keys its cache on both files).
  const markerText = (lock: string) => `${text}\n${lock}`;
  const upToDate = !regenerateLock && existsSync(marker) && readFileSync(marker, "utf8") === markerText(lockText!);
  if (!upToDate) {
    // A failed install leaves package.json (which Deno resolves through) and
    // the tree changed: drop the marker first so the next run reinstalls.
    rmSync(marker, { force: true });
    writeFileSync(pkgPath, text);
    writeFileSync(join(work, "bunfig.toml"), bunfig);
    if (regenerateLock) {
      // Resolve from scratch: neither an old lock nor an old tree may carry versions over.
      rmSync(lockPath, { force: true });
      rmSync(join(work, "node_modules"), { recursive: true, force: true });
    } else writeFileSync(lockPath, lockText!);
    const args = regenerateLock ? ["install"] : ["install", "--frozen-lockfile"];
    console.log(`install: bun ${args.join(" ")} in ${work}`);
    const p = Bun.spawnSync([process.execPath, ...args], {
      cwd: work,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
      timeout: 600_000,
    });
    if (p.exitCode !== 0) {
      const out = `${p.stdout.toString().slice(-2000)}${p.stderr.toString().slice(-2000)}`;
      const msg = `install: bun ${args.join(" ")} failed (exit ${p.exitCode}):\n${out}`;
      // "error: lockfile had changes, but lockfile is frozen" is a stale
      // committed lock, not a missing network: it fails without --require too.
      if (!regenerateLock && /lockfile is frozen/.test(out)) {
        problems.push(`${msg}\n    ${lockSrc} does not match swamp_deps.json; regenerate both with --update-snapshot --swamp <dir>`);
      } else if (requireInstall) problems.push(msg);
      else console.log(`swamp-deps: skipping the sweep (no network?): ${msg}`);
      return false;
    }
    let installed = lockText!;
    if (regenerateLock) {
      installed = readFileSync(lockPath, "utf8");
      writeFileSync(lockSrc, installed);
      console.log(`lock: wrote ${lockSrc}`);
    }
    writeFileSync(marker, markerText(installed));
  } else {
    console.log(`install: ${work} is up to date`);
  }
  // Deno writes nothing into the install dir (--no-lock) and resolves from its package.json.
  rmSync(sweepDir, { recursive: true, force: true });
  mkdirSync(sweepDir, { recursive: true });
  for (const f of ["probes.ts", "probe_child.ts"]) cpSync(join(depsSrc, f), join(sweepDir, f));
  return true;
}

// --- Runs -----------------------------------------------------------------

type Mode = "buno" | "bare" | "deno" | "record" | "buno:pty" | "deno:pty";

interface RunResult {
  exit: number | null;
  timedOut: boolean;
  started: boolean;
  result?: { imported?: boolean; importError?: string; smoke?: string; value?: unknown; stack?: string };
  touched?: Record<string, { kinds: string[]; missing: boolean }>;
  stdout: string;
  stderr: string;
  ms: number;
}

const childEnv = (() => {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) {
    if (["NO_COLOR", "FORCE_COLOR", "CI", "CONTINUOUS_INTEGRATION"].includes(k.toUpperCase()) || /^CI_/i.test(k)) {
      delete env[k];
    }
  }
  return { ...env, DENO_NO_UPDATE_CHECK: "1", DENO_NO_PROMPT: "1" };
})();

function command(mode: Mode, name: string, probe: Probe): string[] {
  const child = join(sweepDir, "probe_child.ts");
  const args = [name, ...(probe.args ?? [])];
  if (mode.startsWith("deno")) {
    return [denoBin, "run", "-A", "--quiet", "--node-modules-dir=manual", "--no-lock", child, ...args];
  }
  if (mode === "bare") return [process.execPath, child, ...args];
  return [process.execPath, "--preload", polyfill, child, ...args];
}

/** Splits the child's output into protocol lines and the rest, with temp paths replaced. */
function parseOutput(stdout: string, stderr: string, exit: number | null, timedOut: boolean, ms: number): RunResult {
  const lines = stdout.replaceAll("\r\n", "\n").split("\n");
  let start: { tmp: string; tmpReal: string } | undefined;
  let result: RunResult["result"];
  let touched: RunResult["touched"];
  const rest: string[] = [];
  for (const line of lines) {
    // A protocol line can follow output that did not end in a newline (ink's cursor codes).
    const m = /(SWEEP|SWEEP-START|SWEEP-TOUCHED) (\{.*\})$/.exec(line);
    if (!m) {
      rest.push(line);
      continue;
    }
    if (m.index > 0) rest.push(line.slice(0, m.index));
    try {
      const v = JSON.parse(m[2]!);
      if (m[1] === "SWEEP-START") start = v;
      else if (m[1] === "SWEEP") result = v;
      else touched = v;
    } catch {
      rest.push(line);
    }
  }
  // The child removes its temp dir itself unless it was killed or exited
  // inside the smoke. Windows can keep such a dir locked for a moment, and a
  // failed cleanup must not abort the sweep (it only warns).
  if (start && typeof start.tmp === "string") removeBestEffort(start.tmp, { attempts: 5, delayMs: 100 });
  const norm = (s: string) => {
    let out = s.replaceAll("\r\n", "\n");
    for (const p of start ? [start.tmpReal, start.tmp] : []) {
      for (const v of new Set([p, p.replaceAll("\\", "/"), p.replaceAll("\\", "\\\\")])) out = out.replaceAll(v, "<tmp>");
    }
    return out;
  };
  if (result?.value !== undefined) result.value = JSON.parse(norm(JSON.stringify(result.value)));
  return { exit, timedOut, started: !!start, result, touched, stdout: norm(rest.join("\n")), stderr: norm(stderr), ms };
}

async function runPiped(mode: Mode, name: string, probe: Probe): Promise<RunResult> {
  const t0 = performance.now();
  const p = Bun.spawn(command(mode, name, probe), {
    cwd: work,
    env: { ...childEnv, ...probe.env, ...(mode === "record" ? { SWEEP_RECORD: "1" } : {}) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  const ms = Math.round(performance.now() - t0);
  return parseOutput(stdout, stderr, p.exitCode, killedByTimeout(p, ms), ms);
}

/**
 * Whether Bun's `timeout` killed the child: SIGKILL at the deadline. A
 * SIGKILL well before it came from elsewhere (the OOM killer, an operator)
 * and is a crash, not a timeout.
 */
function killedByTimeout(p: { signalCode: string | number | null }, elapsedMs: number): boolean {
  return p.signalCode === "SIGKILL" && elapsedMs >= TIMEOUT_MS - 1000;
}

/** Runs under a pseudo-terminal: stdout and stderr arrive merged, with \r\n line ends. */
async function runPty(mode: Mode, name: string, probe: Probe): Promise<RunResult> {
  const t0 = performance.now();
  const chunks: Uint8Array[] = [];
  let eof!: () => void;
  const closed = new Promise<void>((r) => (eof = r));
  const p = Bun.spawn(command(mode, name, probe), {
    cwd: work,
    env: { ...childEnv, TERM: "xterm-256color", ...probe.env },
    terminal: {
      cols: 100,
      rows: 30,
      data: (_t, d) => void chunks.push(d.slice()),
      exit: () => eof(),
    },
    timeout: TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  await p.exited;
  const timedOut = killedByTimeout(p, Math.round(performance.now() - t0));
  await Promise.race([closed, Bun.sleep(2000)]);
  p.terminal?.close();
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  return parseOutput(text, "", p.exitCode, timedOut, Math.round(performance.now() - t0));
}

/** Why a buno run failed, or undefined when it passed. */
function failure(r: RunResult, probe: Probe): string | undefined {
  if (r.timedOut) return `timed out after ${TIMEOUT_MS / 1000}s${probe.liveness ? " (the process did not end on its own)" : ""}`;
  if (!r.started) return `no output (exit ${r.exit})`;
  if (r.result && !r.result.imported) return `import failed: ${r.result.importError}`;
  if (r.result?.smoke && r.result.smoke !== "ok") return `smoke failed: ${r.result.smoke}\n${r.result.stack ?? ""}`;
  if (probe.exits !== undefined) {
    if (r.result) return `expected the smoke to exit with ${probe.exits}, it returned ${JSON.stringify(r.result.value)}`;
    if (r.exit !== probe.exits) return `exit ${r.exit}, expected ${probe.exits}`;
    return undefined;
  }
  if (!r.result) return `exited (${r.exit}) before reporting`;
  if (r.exit !== 0) return `exit ${r.exit}`;
  return undefined;
}

/** Fields on which two runs differ. */
function differences(a: RunResult, b: RunResult): string[] {
  const out: string[] = [];
  const status = (r: RunResult) =>
    r.timedOut ? "timeout" : !r.result ? "no-result" : !r.result.imported ? "import-failed" : r.result.smoke ?? "imported";
  if (status(a) !== status(b)) out.push("status");
  if (JSON.stringify(a.result?.value) !== JSON.stringify(b.result?.value)) out.push("value");
  if (a.exit !== b.exit) out.push("exit");
  if (a.stdout !== b.stdout) out.push("stdout");
  if (a.stderr !== b.stderr) out.push("stderr");
  return out;
}

const show = (r: RunResult) => ({
  exit: r.exit,
  status: r.timedOut ? "timeout" : r.result?.importError ?? r.result?.smoke ?? (r.result ? "imported" : "no result"),
  value: r.result?.value,
  stdout: r.stdout.slice(0, 1500),
  stderr: r.stderr.slice(0, 1500),
});

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

// --- Main -----------------------------------------------------------------

const snapshot: Snapshot = readJson(snapshotPath);
const haveSwamp = existsSync(join(swamp, "deno.json")) && existsSync(join(swamp, "deno.lock"));
if (updateSnapshot) {
  if (!haveSwamp) {
    console.error(`--update-snapshot needs a Swamp checkout (no deno.json/deno.lock in ${swamp})`);
    process.exit(1);
  }
  const fresh = buildSnapshot(swamp, snapshot);
  writeFileSync(snapshotPath, `${JSON.stringify(fresh, null, 2)}\n`);
  Object.assign(snapshot, fresh);
  console.log(`snapshot: wrote ${snapshotPath} from ${swamp} (${fresh.swamp.commit.slice(0, 9)})`);
}
if (haveSwamp) coverageGuard(swamp, snapshot);
else if (swampOption) problems.push(`coverage: no Swamp checkout at ${swamp} (pass --swamp <dir>)`);
else console.log(`coverage: skipped, no Swamp checkout at ${swamp} (pass --swamp <dir>)`);

const PROBES: Record<string, Probe> = (await import(pathToFileURL(join(depsSrc, "probes.ts")).href)).PROBES;
const swept = new Set([...Object.keys(snapshot.dependencies), ...Object.keys(snapshot.transitive)]);
const probed = new Set(Object.values(PROBES).map((p) => packageOf(p.spec)));
for (const name of swept) if (!probed.has(name)) problems.push(`probes: ${name} is in swamp_deps.json but has no probe`);
for (const [n, p] of Object.entries(PROBES)) {
  if (!swept.has(packageOf(p.spec))) problems.push(`probes: ${n} imports ${p.spec}, which is not in swamp_deps.json`);
}
for (const n of only ?? []) if (!(n in PROBES)) problems.push(`--only: no probe named ${n}`);
for (const key of Object.keys(KNOWN_DIFFERENCES)) {
  if (!(key.replace(/:pty$/, "") in PROBES)) problems.push(`KNOWN_DIFFERENCES: ${key} names no probe`);
}
if (withDeno && !Bun.which(denoBin)) problems.push(`deno not found (${denoBin}); pass --deno <bin> or --no-deno`);

const report: Record<string, unknown> = {};
const touchedByPackage = new Map<string, Set<string>>();
const differing = new Set<string>();
let ran = 0;

// --update-snapshot regenerates the lock even when the sweep cannot run (a new
// dependency without a probe yet), so the two files never go out of step.
const installed = (problems.length === 0 || updateSnapshot) && install(snapshot, updateSnapshot);
if (haveSwamp && existsSync(lockSrc)) lockDrift(swamp);
if (installed && problems.length === 0) {
  const names = Object.keys(PROBES).filter((n) => !only || only.includes(n));
  console.log(
    `sweep: ${names.length} probes x (buno, bare bun${withDeno ? ", deno" : ""}, recorder)` +
      `${ptySupported ? ` + ${names.filter((n) => PROBES[n]!.pty).length} under a PTY` : " (no PTY runs on Windows)"}, ${jobs} at a time`,
  );
  await pool(names, jobs, async (name) => {
    const probe = PROBES[name]!;
    const [buno, bare, deno, record] = await Promise.all([
      runPiped("buno", name, probe),
      runPiped("bare", name, probe),
      withDeno ? runPiped("deno", name, probe) : Promise.resolve(undefined),
      runPiped("record", name, probe),
    ]);
    const pty = ptySupported && probe.pty
      ? { buno: await runPty("buno:pty", name, probe), deno: withDeno ? await runPty("deno:pty", name, probe) : undefined }
      : undefined;
    ran++;
    const entry: Record<string, unknown> = { spec: probe.spec, ms: { buno: buno.ms, bare: bare.ms, deno: deno?.ms } };
    const lines: string[] = [];
    const check = (key: string, b: RunResult, d: RunResult | undefined) => {
      const fail = failure(b, probe);
      if (fail) {
        // There is no bare-Bun PTY run: a PTY failure is compared with Deno only.
        const pty = key.endsWith(":pty");
        const bareFail = pty ? undefined : failure(bare, probe);
        const denoFail = d ? failure(d, probe) : undefined;
        const bareText = pty ? "not run under a PTY" : bareFail ?? "ok";
        const where = !pty && !bareFail && (d ? !denoFail : true)
          ? "fails only under buno (passes on bare Bun" + (d ? " and Deno)" : ")")
          : `bare Bun: ${bareText}${d ? `; Deno: ${denoFail ?? "ok"}` : ""}`;
        problems.push(`${key}: ${fail.trim()}\n    ${where}`);
        lines.push("FAIL");
      }
      if (!d) return;
      const diff = differences(b, d);
      const known = KNOWN_DIFFERENCES[key];
      const applies = known && (!known.os || known.os.includes(os));
      if (diff.length > 0) {
        differing.add(key);
        (entry.differences ??= {} as Record<string, unknown>);
        (entry.differences as Record<string, unknown>)[key] = { fields: diff, buno: show(b), deno: show(d) };
        if (fail) {
          // Already reported as a failure; the difference goes to the report only.
        } else if (!applies) {
          problems.push(
            `${key}: buno and Deno differ in ${diff.join(", ")}:\n    buno: ${JSON.stringify(show(b))}\n    deno: ${JSON.stringify(show(d))}`,
          );
          lines.push(`differs (${diff.join(", ")})`);
        } else lines.push(`known difference (${diff.join(", ")})`);
      }
    };
    check(name, buno, deno);
    if (pty) check(`${name}:pty`, pty.buno, pty.deno);
    const bareDiff = differences(buno, bare);
    if (bareDiff.length > 0) entry.vsBareBun = { fields: bareDiff, bare: show(bare) };
    // Every record run that got as far as its SWEEP line (or, for an `exits`
    // probe, its expected exit) must have reported: the line comes from an
    // unload listener and a flush before the child's own exit, and nothing
    // else would notice it going missing.
    const recordFinished = record.started && !record.timedOut &&
      (probe.exits !== undefined ? record.exit === probe.exits : record.result !== undefined);
    if (recordFinished && !record.touched) {
      const msg = `${name}: the recording run printed no SWEEP-TOUCHED line (exit ${record.exit})`;
      if (requireInstall) problems.push(msg);
      else warnings.push(msg);
    }
    if (record.touched) {
      entry.touched = Object.entries(record.touched).map(([k, v]) => k + (v.missing ? " (MISSING)" : ""));
      const pkg = packageOf(probe.spec);
      if (!touchedByPackage.has(pkg)) touchedByPackage.set(pkg, new Set());
      for (const [k, v] of Object.entries(record.touched)) {
        touchedByPackage.get(pkg)!.add(k);
        if (v.missing) warnings.push(`${name}: touched Deno.${k}, which buno does not define`);
      }
    }
    report[name] = entry;
    console.log(`${name}: ${lines.length > 0 ? lines.join(", ") : "ok"}`);
  });
  if (withDeno) {
    for (const [key, known] of Object.entries(KNOWN_DIFFERENCES)) {
      const probeName = key.replace(/:pty$/, "");
      if (only && !only.includes(probeName)) continue;
      if (known.os && !known.os.includes(os)) continue;
      if (key.endsWith(":pty") && (!ptySupported || !PROBES[probeName]?.pty)) continue;
      if (!differing.has(key)) problems.push(`KNOWN_DIFFERENCES: stale entry (buno and Deno now agree): ${key}`);
    }
  }
  writeFileSync(
    join(work, "report.json"),
    `${JSON.stringify({
      platform: `${process.platform}-${process.arch}`,
      bun: Bun.version,
      swamp: snapshot.swamp.commit,
      touchedByPackage: Object.fromEntries([...touchedByPackage].sort().map(([k, v]) => [k, [...v].sort()])),
      probes: Object.fromEntries(Object.entries(report).sort(([a], [b]) => a.localeCompare(b))),
    }, null, 2)}\n`,
  );
  console.log(`sweep: ${ran} probes run; report in ${join(work, "report.json")}`);
}

for (const w of warnings) console.log(`warning: ${w}`);
if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log(`- ${p}`);
  console.log("swamp-deps: FAILED");
  process.exit(1);
}
console.log("swamp-deps: OK");
