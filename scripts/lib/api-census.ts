/**
 * Static API census of Swamp extension code: which `Deno.*` members, Node
 * builtins and import forms a piece of code uses, read from its text (no code
 * runs). scripts/run-api-census.ts scans an extension's own sources (what its
 * author wrote: "direct") and the `Bun.build()` bundle of each entry point
 * (everything that ships, dependencies included: "transitive"), then joins
 * the members with the README matrix's statuses (scripts/lib/compat-areas.ts),
 * so a member buno lacks or implements with a difference shows up even when
 * the extension loads and validates fine.
 *
 * The scan works on `Bun.Transpiler` output (types and comments gone) with
 * string literal contents blanked, so `"Deno.env"` in a message is not a use.
 * Template literals are kept (they can hold code in `${}`), and a member
 * reached only through a computed key (`Deno[name]`) or an alias
 * (`const d = Deno`) is counted as dynamic, not by name.
 */

import { builtinModules } from "node:module";
import { MEMBERS, type Status } from "./compat-areas.ts";

export interface ScanResult {
  /** `Deno.<member>` uses, by member. */
  deno: Record<string, number>;
  /** `Deno.<member>.<key>` uses (`env.get`, `errors.NotFound`, `build.os`), by path. */
  denoPaths: Record<string, number>;
  /** `Deno[expr]` and `Deno` used as a value (aliased, passed along, spread). */
  dynamicDeno: number;
  /** Node builtins imported (`node:fs` and bare `fs` both as `node:fs`). */
  nodeBuiltins: string[];
  /** `npm:` packages (name only, no version). */
  npm: string[];
  /** `jsr:` packages (name only, no version). */
  jsr: string[];
  /** Hosts of http(s) imports. */
  remoteHosts: string[];
  /** Bare specifiers that are not Node builtins (import-map or package.json names). */
  bare: string[];
}

const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));
const IDENT = "[A-Za-z_$][\\w$]*";

/** Blanks the contents of '…' and "…" literals, keeping the quotes (and line breaks). */
export function blankStrings(code: string): string {
  return code.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (m) => m.charAt(0) + m.charAt(0));
}

/** A package name from an `npm:` / `jsr:` specifier body: `@scope/name@1/sub` → `@scope/name`. */
export function packageName(body: string): string {
  const parts = body.replace(/^\//, "").split("/");
  const first = parts[0] ?? "";
  return first.startsWith("@") ? `${first}/${(parts[1] ?? "").split("@")[0] ?? ""}` : (first.split("@")[0] ?? "");
}

function bump(map: Record<string, number>, key: string, n = 1) {
  map[key] = (map[key] ?? 0) + n;
}

/** Scans JavaScript or TypeScript source text. `loader` picks the transpiler mode. */
export function scanCode(code: string, loader: "ts" | "tsx" | "js" | "jsx" = "ts"): ScanResult {
  const transpiler = new Bun.Transpiler({ loader, trimUnusedImports: false });
  let js: string;
  let imports: { path: string; kind: string }[];
  try {
    js = transpiler.transformSync(code);
    imports = transpiler.scanImports(code);
  } catch {
    // Not parseable as `loader` (a .js file with JSX, a syntax error): scan the raw text.
    js = code;
    imports = [...code.matchAll(/(?:from\s*|import\s*\(?\s*)["']([^"']+)["']/g)].map((m) => ({ path: m[1]!, kind: "unknown" }));
  }
  const text = blankStrings(js);

  const deno: Record<string, number> = {};
  const denoPaths: Record<string, number> = {};
  let dynamicDeno = 0;

  // Deno.member, Deno?.member, globalThis.Deno.member, and one more key below it.
  const memberRe = new RegExp(
    `(?<![\\w$.])(?:(?:globalThis|window|self)\\??\\.)?Deno\\??\\.(${IDENT})(?:\\??\\.(${IDENT}))?`,
    "g",
  );
  for (const m of text.matchAll(memberRe)) {
    bump(deno, m[1]!);
    if (m[2]) bump(denoPaths, `${m[1]}.${m[2]}`);
  }
  // const { a, b: c, ...rest } = Deno
  const destructureRe = new RegExp(`\\{([^{}]*)\\}\\s*=\\s*(?:(?:globalThis|window|self)\\??\\.)?Deno\\b(?!\\s*\\??[.\\[])`, "g");
  let destructured = 0;
  for (const m of text.matchAll(destructureRe)) {
    destructured++;
    for (const part of m[1]!.split(",")) {
      const p = part.trim();
      if (!p) continue;
      if (p.startsWith("...")) {
        dynamicDeno++;
        continue;
      }
      const name = p.split(/[:=]/)[0]!.trim();
      if (new RegExp(`^${IDENT}$`).test(name)) bump(deno, name);
    }
  }
  // Deno[expr], and Deno as a value: neither followed by `.` nor in a
  // destructuring (counted above) nor `typeof Deno`.
  const bareRe = /(?<![\w$.])(typeof\s+)?(?:(?:globalThis|window|self)\??\.)?Deno\b(?!\s*\??\.)/g;
  let bare = 0;
  for (const m of text.matchAll(bareRe)) {
    if (m[1]) continue;
    bare++;
  }
  dynamicDeno += Math.max(0, bare - destructured);

  const nodeBuiltins = new Set<string>();
  const npm = new Set<string>();
  const jsr = new Set<string>();
  const remoteHosts = new Set<string>();
  const bareSpecs = new Set<string>();
  for (const { path } of imports) {
    if (path.startsWith("node:")) nodeBuiltins.add(`node:${path.slice(5).split("/")[0]}`);
    else if (path.startsWith("npm:")) npm.add(packageName(path.slice(4)));
    else if (path.startsWith("jsr:")) jsr.add(packageName(path.slice(4)));
    else if (/^https?:\/\//.test(path)) {
      try {
        remoteHosts.add(new URL(path).host);
      } catch {
        remoteHosts.add("(invalid url)");
      }
    } else if (path.startsWith(".") || path.startsWith("/") || path.startsWith("file:")) continue;
    else if (NODE_BUILTINS.has(path) || NODE_BUILTINS.has(path.split("/")[0]!)) {
      nodeBuiltins.add(`node:${path.split("/")[0]}`);
    } else bareSpecs.add(packageName(path));
  }

  const sorted = (s: Set<string>) => [...s].sort();
  return {
    deno,
    denoPaths,
    dynamicDeno,
    nodeBuiltins: sorted(nodeBuiltins),
    npm: sorted(npm),
    jsr: sorted(jsr),
    remoteHosts: sorted(remoteHosts),
    bare: sorted(bareSpecs),
  };
}

export function emptyScan(): ScanResult {
  return { deno: {}, denoPaths: {}, dynamicDeno: 0, nodeBuiltins: [], npm: [], jsr: [], remoteHosts: [], bare: [] };
}

/** Sums scans: counts add up, lists are unioned. */
export function mergeScans(scans: readonly ScanResult[]): ScanResult {
  const out = emptyScan();
  const sets = { nodeBuiltins: new Set<string>(), npm: new Set<string>(), jsr: new Set<string>(), remoteHosts: new Set<string>(), bare: new Set<string>() };
  for (const s of scans) {
    for (const [k, n] of Object.entries(s.deno)) bump(out.deno, k, n);
    for (const [k, n] of Object.entries(s.denoPaths)) bump(out.denoPaths, k, n);
    out.dynamicDeno += s.dynamicDeno;
    for (const key of Object.keys(sets) as (keyof typeof sets)[]) for (const v of s[key]) sets[key].add(v);
  }
  for (const key of Object.keys(sets) as (keyof typeof sets)[]) out[key] = [...sets[key]].sort();
  return out;
}

/** How buno stands on one `Deno` member: the README matrix's status, or `not-in-deno` for a name Deno 2.9.8 lacks. */
export type MemberStatus = Status | "not-in-deno";

export function memberStatus(member: string): { status: MemberStatus; area?: string; note?: string } {
  const e = Object.hasOwn(MEMBERS, member) ? MEMBERS[member] : undefined;
  return e ? { status: e.status, area: e.area, ...(e.note ? { note: e.note } : {}) } : { status: "not-in-deno" };
}

export interface Gap {
  member: string;
  status: MemberStatus;
  note?: string;
  /** `direct` when the extension's own code uses it (it may also be transitive). */
  where: "direct" | "transitive";
  uses: number;
}

/**
 * The members of `direct` and `transitive` that buno does not fully cover:
 * every status but `yes` (`internal` included: code reaching for Deno
 * internals is worth knowing about).
 */
export function gapsOf(direct: ScanResult, transitive: ScanResult): Gap[] {
  const gaps: Gap[] = [];
  const names = new Set([...Object.keys(direct.deno), ...Object.keys(transitive.deno)]);
  for (const member of [...names].sort()) {
    const s = memberStatus(member);
    if (s.status === "yes") continue;
    const inDirect = direct.deno[member] ?? 0;
    gaps.push({
      member,
      status: s.status,
      ...(s.note ? { note: s.note } : {}),
      where: inDirect > 0 ? "direct" : "transitive",
      // The bundles hold the extension's own code too: the larger count, not the sum.
      uses: Math.max(inDirect, transitive.deno[member] ?? 0),
    });
  }
  return gaps;
}
