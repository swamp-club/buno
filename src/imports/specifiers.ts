/**
 * `npm:` / `jsr:` specifier parsing and the names buno derives from them.
 *
 * The alias map that ties the resolver to the installer is keyed by
 * `canonicalKey()` and points at `aliasName()` packages installed under
 * `<cacheDir>/node_modules`, each installed from `npmInstallTarget()`.
 */

import { createHash } from "node:crypto";

export interface PackageSpecifier {
  kind: "npm" | "jsr";
  /** Package name: `zod`, `@scope/name`. jsr names are always `@scope/name`. */
  name: string;
  /** Version or range as written (`4`, `^1.1.4`), or undefined when absent. */
  version: string | undefined;
  /** `""` or a subpath starting with `/` (`/jsx-runtime`, `/posix/mod`). */
  subpath: string;
}

const SCOPED = /^(@[^/@\s]+\/[^/@\s]+)(?:@([^/]*))?(\/.*)?$/;
const UNSCOPED = /^([^/@\s]+)(?:@([^/]*))?(\/.*)?$/;

/**
 * Parses `npm:name[@version][/subpath]` and `jsr:@scope/name[@version][/subpath]`
 * (also the `npm:/…` and `jsr:/…` leading-slash forms). Anything else,
 * including an unscoped jsr name, returns undefined.
 */
export function parsePackageSpecifier(spec: string): PackageSpecifier | undefined {
  let kind: "npm" | "jsr";
  if (spec.startsWith("npm:")) kind = "npm";
  else if (spec.startsWith("jsr:")) kind = "jsr";
  else return undefined;
  let rest = spec.slice(4);
  if (rest.startsWith("/")) rest = rest.slice(1);
  const m = (rest.startsWith("@") ? SCOPED : kind === "npm" ? UNSCOPED : undefined)?.exec(rest);
  if (!m) return undefined;
  const name = m[1]!;
  const version = m[2] ? m[2] : undefined;
  let subpath = m[3] ?? "";
  if (subpath === "/") subpath = "";
  return { kind, name, version, subpath };
}

/** `npm:zod@4`, `jsr:@std/path@1.1.4`, `npm:zod` (no subpath). The alias-map key. */
export function canonicalKey(p: PackageSpecifier): string {
  return `${p.kind}:${p.name}${p.version ? `@${p.version}` : ""}`;
}

/**
 * The version-isolated install alias for `p`: a valid npm package name,
 * deterministic and injective over canonical keys.
 *
 * `__buno_<kind>_<name>_<version>` with the name's `@` dropped, `/` → `__`,
 * lowercased, and every version character outside `[a-z0-9]` → `_`
 * (`latest` without a version). When that could collide — the version has a
 * character outside `[0-9.]`, the name contains `_` or an uppercase letter,
 * or the version's last dot-separated part is exactly 8 digits (so the tail
 * could pass for a hash suffix) — `_` and the first 8 hex digits of
 * `sha256(canonicalKey(p))` are appended. Without the last rule
 * `npm:JSONStream@1.140` (hashed) and `npm:jsonstream@1.140.58144428` could
 * share an alias.
 *
 * `npm:foo@1` → `__buno_npm_foo_1`; `jsr:@std/path@1.1.4` → `__buno_jsr_std__path_1_1_4`.
 */
export function aliasName(p: PackageSpecifier): string {
  const namePart = p.name.replace(/^@/, "").replace("/", "__").toLowerCase();
  const versionPart = p.version === undefined ? "latest" : p.version.replace(/[^a-z0-9]/g, "_");
  let alias = `__buno_${p.kind}_${namePart}_${versionPart}`;
  const lossy = (p.version !== undefined && (/[^0-9.]/.test(p.version) || /(?:^|\.)\d{8}$/.test(p.version))) ||
    /[_A-Z]/.test(p.name);
  if (lossy) alias += `_${createHash("sha256").update(canonicalKey(p)).digest("hex").slice(0, 8)}`;
  return alias;
}

/** `@std/path` → `@jsr/std__path`: the jsr package's name on https://npm.jsr.io. */
export function jsrNpmName(name: string): string {
  return `@jsr/${name.replace(/^@/, "").replace("/", "__")}`;
}

/** The `package.json` dependency value that installs `p` (jsr through the `@jsr` scope). */
export function npmInstallTarget(p: PackageSpecifier): string {
  return `npm:${installName(p)}@${p.version ?? "latest"}`;
}

/** The npm name `p` installs as: its own name, or `@jsr/scope__name` for jsr. */
export function installName(p: PackageSpecifier): string {
  return p.kind === "jsr" ? jsrNpmName(p.name) : p.name;
}

/**
 * Matcher for `external` entries, with `Bun.build({ external })`'s rules: an
 * entry containing `*` is a wildcard (`npm:zod*`, `@scope/*`); any other
 * entry matches the specifier exactly or as its root, so `zod` also covers
 * `zod/v4`. Specifiers are compared as written, before any import map.
 */
export function externalMatcher(entries: readonly string[]): (specifier: string) => boolean {
  const exact = new Set<string>();
  const wildcards: [string, string][] = [];
  for (const e of entries) {
    const star = e.indexOf("*");
    if (star < 0) exact.add(e);
    else wildcards.push([e.slice(0, star), e.slice(star + 1)]);
  }
  return (spec) => {
    if (exact.has(spec)) return true;
    for (let i = spec.indexOf("/"); i > 0; i = spec.indexOf("/", i + 1)) {
      if (exact.has(spec.slice(0, i))) return true;
    }
    return wildcards.some(([pre, post]) =>
      spec.length >= pre.length + post.length && spec.startsWith(pre) && spec.endsWith(post)
    );
  };
}
