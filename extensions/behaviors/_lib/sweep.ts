/**
 * Helpers shared by the sweep behaviors (swamp skips `_`-prefixed paths, so
 * this file is never loaded as an extension of its own).
 */

export const truncate = (s: string, n = 4000): string =>
  s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s;

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
}

/** `cmd` to completion; `aborted` when `signal` fired first. */
export async function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; env?: Record<string, string> },
): Promise<ProcessResult> {
  try {
    const out = await new Deno.Command(cmd, {
      args,
      cwd: opts.cwd,
      env: opts.env,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: opts.signal,
    }).output();
    const dec = new TextDecoder();
    return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr), aborted: opts.signal.aborted };
  } catch (err) {
    if (opts.signal.aborted) return { code: null, stdout: "", stderr: String(err), aborted: true };
    throw err;
  }
}

/**
 * `cmd` in its own process group (via setsid on Linux). When `signal` aborts,
 * and again once `cmd` exits, the whole group is killed, so nothing it started
 * outlives it.
 */
export async function runGroup(
  cmd: string,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; env?: Record<string, string> },
): Promise<ProcessResult> {
  const setsid = Deno.build.os === "linux";
  const child = new Deno.Command(setsid ? "setsid" : cmd, {
    args: setsid ? [cmd, ...args] : args,
    cwd: opts.cwd,
    env: opts.env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const killGroup = () => {
    try {
      if (setsid) Deno.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };
  if (opts.signal.aborted) killGroup();
  opts.signal.addEventListener("abort", killGroup, { once: true });
  try {
    const out = await child.output();
    const dec = new TextDecoder();
    return {
      code: opts.signal.aborted ? null : out.code,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
      aborted: opts.signal.aborted,
    };
  } finally {
    opts.signal.removeEventListener("abort", killGroup);
    killGroup();
  }
}

/**
 * A tag for the code that produced a result: the last commit touching
 * `paths`, plus `-dirty-<hash>` over their uncommitted changes and untracked
 * files, so two different working-tree states never share a tag.
 */
export async function codeTag(repoDir: string, paths: string[], signal: AbortSignal): Promise<string> {
  const r = await run("git", ["log", "-1", "--format=%h", "--abbrev=12", "--", ...paths], { cwd: repoDir, signal });
  const head = r.stdout.trim() || "unknown";
  const diff = await run("git", ["diff", "HEAD", "--binary", "--", ...paths], { cwd: repoDir, signal });
  const untracked = await run("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths], {
    cwd: repoDir,
    signal,
  });
  const newFiles = untracked.stdout.split("\0").filter(Boolean).sort();
  if (!diff.stdout && newFiles.length === 0) return head;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [enc.encode(diff.stdout)];
  for (const f of newFiles) {
    parts.push(enc.encode(`\0${f}\0`));
    try {
      parts.push(await Deno.readFile(`${repoDir}/${f}`));
    } catch {
      // Removed since listing: the name alone still marks the state.
    }
  }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  const hex = [...digest.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${head}-dirty-${hex}`;
}

/** Every page of `swamp extension search --json` on `channel`, sorted by name. */
export async function searchRegistry(
  channel: string,
  opts: { cwd: string; signal: AbortSignal },
): Promise<Record<string, unknown>[]> {
  const perPage = 100;
  const out: Record<string, unknown>[] = [];
  for (let page = 1;; page++) {
    const r = await run(
      "swamp",
      ["extension", "search", "--json", "--sort", "name", "--per-page", String(perPage), "--page", String(page), "--channel", channel],
      opts,
    );
    if (r.code !== 0) throw new Error(`swamp extension search page ${page} failed (exit ${r.code}): ${truncate(r.stderr)}`);
    const body = JSON.parse(r.stdout) as { extensions: Record<string, unknown>[]; meta: { total: number } };
    out.push(...body.extensions);
    if (body.extensions.length < perPage || out.length >= body.meta.total) break;
  }
  return out;
}

/** `fn` over `items`, at most `limit` at a time, results in input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Swamp's limit and alphabet for behavior (definition) names. */
const INSTANCE_MAX = 64;

/**
 * A valid behavior instance name, `<prefix><slug>`: lowercase `[a-z0-9_-]`, at
 * most 64 characters (a longer one, or one whose slug had to be folded, keeps
 * its start and gets a hash of the whole slug, so distinct slugs stay distinct).
 */
export function instanceName(prefix: string, slug: string): string {
  const clean = slug.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const name = `${prefix}${clean}`;
  // Folding case or characters can make two slugs equal: those get the hash too.
  if (clean === slug && name.length <= INSTANCE_MAX) return name;
  return `${name.slice(0, INSTANCE_MAX - 9)}-${shortHash(slug)}`;
}

/** An 8-hex-digit FNV-1a hash of `s`, to keep names distinct after lossy folding. */
export function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (const ch of s) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** First line of an error with volatile parts masked, so similar failures group together. */
export function errorPattern(error: string): string {
  return (error.split("\n").find((l) => l.trim()) ?? "").trim()
    .replace(/"[^"]*"/g, '"…"')
    .replace(/'[^']*'/g, "'…'")
    .replace(/(?:\/[\w.@+-]+)+/g, "<path>")
    .replace(/\d+/g, "N")
    .slice(0, 300);
}

/** Where `Deno.makeTempDir` puts directories (the per-item work directories). */
export function tempRoot(): string {
  return Deno.env.get("TMPDIR") || Deno.env.get("TMP") || Deno.env.get("TEMP") || "/tmp";
}

/**
 * Removes every directory in the temp root whose name starts with one of
 * `prefixes` and that was last modified more than `minAgeMs` ago: work
 * directories a killed step never got to remove. Younger ones may belong to a
 * step still running, so they stay, and so do the shared caches in `dirs`
 * while any do (another run may still be using them); with none left, `dirs`
 * are removed too.
 */
export async function cleanup(
  dirs: string[],
  prefixes: string[],
  minAgeMs: number,
): Promise<{ removed: string[]; kept: number }> {
  const removed: string[] = [];
  let kept = 0;
  const root = tempRoot();
  const now = Date.now();
  for await (const e of Deno.readDir(root)) {
    if (!e.isDirectory || !prefixes.some((p) => e.name.startsWith(p))) continue;
    const path = `${root}/${e.name}`;
    try {
      const st = await Deno.lstat(path);
      if (now - (st.mtime?.getTime() ?? now) < minAgeMs) {
        kept++;
        continue;
      }
      await Deno.remove(path, { recursive: true });
      removed.push(path);
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  if (kept > 0) return { removed, kept };
  for (const d of dirs) {
    try {
      await Deno.remove(d, { recursive: true });
      removed.push(d);
    } catch {
      // Not there.
    }
  }
  return { removed, kept };
}

/** A data-name-safe slug for an extension name: `@scope/name/sub` → `scope--name--sub`. */
export function extensionSlug(name: string): string {
  return name.replace(/^@/, "").replace(/\//g, "--").replace(/[^A-Za-z0-9._-]/g, "_");
}

export interface CatalogEntry {
  name: string;
  slug: string;
  /** The behavior instance its step runs on (one per extension: an instance's runs take turns on its lock). */
  instance: string;
  version: string;
  contentTypes: string[];
}

/**
 * Every extension published on `channel`, sorted by name and deduplicated,
 * each with its version on that channel and a behavior instance name
 * `<prefix><slug>`; `keep` filters (by content type, say) before `limit`.
 */
export async function listCatalog(
  args: { channel: string; limit?: number },
  prefix: string,
  opts: { cwd: string; signal: AbortSignal; keep?: (e: CatalogEntry) => boolean },
): Promise<{ total: number; extensions: CatalogEntry[] }> {
  const listed = await searchRegistry(args.channel, opts) as {
    name: string;
    latestVersion: string | null;
    latestRc?: string | null;
    latestBeta?: string | null;
    contentTypes?: string[];
  }[];
  const seen = new Set<string>();
  const extensions = listed
    .map((e) => {
      const version = (args.channel === "rc" ? e.latestRc : args.channel === "beta" ? e.latestBeta : null) ??
        e.latestVersion ?? "";
      const slug = extensionSlug(e.name);
      return { name: e.name, slug, instance: instanceName(prefix, slug), version, contentTypes: e.contentTypes ?? [] };
    })
    .filter((e) => !seen.has(e.name) && seen.add(e.name))
    .filter((e) => !opts.keep || opts.keep(e));
  return { total: listed.length, extensions: args.limit === undefined ? extensions : extensions.slice(0, args.limit) };
}

/**
 * Pulls `name@version` and installs its dependencies into `<work>/deps` and
 * its http(s) modules, with network (no extension code runs): the step before
 * any sandboxed, offline run on `<work>/runner/swamp-repo`. Returns the
 * runner's exit and parsed report.
 */
export async function prepareExtension(
  context: { repoDir: string },
  work: string,
  spec: { name: string; version: string; channel: string },
  signal: AbortSignal,
): Promise<{ exit: ProcessResult; report?: { ok?: boolean; error?: { stage?: string; message?: string } } }> {
  const env = { TMPDIR: work, TMP: work, TEMP: work, BUN_INSTALL_CACHE_DIR: `${work}/bun-cache` };
  const exit = await runGroup(
    "bun",
    [
      "scripts/run-swamp-extension.ts",
      spec.version ? `${spec.name}@${spec.version}` : spec.name,
      "--json",
      "--prepare-only",
      "--work-dir",
      `${work}/runner`,
      "--channel",
      spec.channel,
      "--cache-dir",
      `${work}/deps`,
    ],
    { cwd: context.repoDir, signal, env },
  );
  let report: { ok?: boolean; error?: { stage?: string; message?: string } } | undefined;
  try {
    report = exit.stdout.trim() ? JSON.parse(exit.stdout) : undefined;
  } catch {
    report = undefined;
  }
  return { exit, report };
}

/** Bubblewrap could not start (no bwrap, user namespaces blocked): says nothing about the extension. */
export const SANDBOX_FAILED = /^bwrap: |sandbox: bwrap|bwrap \(bubblewrap\) is not installed/m;

/** Counts of `key(item)` over `items`, most common first, with up to `examples` example names each. */
export function tally<T>(
  items: readonly T[],
  key: (item: T) => string | string[] | undefined,
  name: (item: T) => string,
  examples = 5,
): { key: string; count: number; examples: string[] }[] {
  const m = new Map<string, { count: number; examples: string[] }>();
  for (const item of items) {
    const k = key(item);
    for (const one of k === undefined ? [] : Array.isArray(k) ? k : [k]) {
      const e = m.get(one) ?? { count: 0, examples: [] };
      e.count++;
      if (e.examples.length < examples) e.examples.push(name(item));
      m.set(one, e);
    }
  }
  return [...m].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}
