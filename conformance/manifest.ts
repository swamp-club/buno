/** Types for conformance/deno-unit-manifest.json (item 46 §7.1). */

export type SkipTag =
  | "permission-model"
  | "rust-test-server"
  | "deno-cli"
  | "deno-internal"
  | "sanitizer"
  | "hang";

export type ExpectedFailTag =
  | "inspect-format"
  | "error-wording"
  | "not-supported"
  | "bun-runtime";

export const SKIP_TAGS: readonly SkipTag[] = [
  "permission-model",
  "rust-test-server",
  "deno-cli",
  "deno-internal",
  "sanitizer",
  "hang",
];

export const EXPECTED_FAIL_TAGS: readonly ExpectedFailTag[] = [
  "inspect-format",
  "error-wording",
  "not-supported",
  "bun-runtime",
];

export type Platform = "linux" | "darwin" | "win32";

export const PLATFORMS: readonly Platform[] = ["linux", "darwin", "win32"];

/** `platforms` limits a rule to those `process.platform` values (default: all). */
export type TestRule =
  | { status: "skip"; tag: SkipTag; reason?: string; platforms?: Platform[] }
  | { status: "expected-fail"; tag: ExpectedFailTag; reason?: string; platforms?: Platform[] };

export interface FileEntry {
  subsystem: string;
  phase: number;
  /** Regular expression; only matching test names are registered and counted. */
  filter?: string;
  tests: Record<string, TestRule>;
}

export interface Manifest {
  deno: string;
  repository: string;
  fixtures: string[];
  files: Record<string, FileEntry>;
}

/**
 * The manifest rule for a test name. Own keys only: `tests` is parsed JSON,
 * so a test named "constructor" or "toString" would otherwise find an
 * `Object.prototype` member and be treated as a skip entry.
 */
export function ruleFor(entry: FileEntry, name: string): TestRule | undefined {
  const rule = Object.hasOwn(entry.tests, name) ? entry.tests[name] : undefined;
  if (rule?.platforms && !rule.platforms.includes(process.platform as Platform)) return undefined;
  return rule;
}

/** Returns a list of schema problems (empty when valid). */
export function validateManifest(m: Manifest): string[] {
  const problems: string[] = [];
  if (!/^v\d+\.\d+\.\d+$/.test(m.deno)) problems.push(`deno: bad tag ${m.deno}`);
  for (const [file, e] of Object.entries(m.files)) {
    if (!/_test\.ts$/.test(file)) problems.push(`${file}: not a *_test.ts file`);
    if (typeof e.subsystem !== "string" || !e.subsystem) problems.push(`${file}: missing subsystem`);
    if (!Number.isInteger(e.phase)) problems.push(`${file}: missing phase`);
    if (e.filter !== undefined) {
      try {
        new RegExp(e.filter);
      } catch {
        problems.push(`${file}: invalid filter ${e.filter}`);
      }
    }
    for (const [name, rule] of Object.entries(e.tests ?? {})) {
      if (rule.platforms !== undefined) {
        if (!Array.isArray(rule.platforms) || rule.platforms.length === 0) {
          problems.push(`${file} › ${name}: platforms must be a non-empty array`);
        } else {
          for (const p of rule.platforms) {
            if (!PLATFORMS.includes(p)) problems.push(`${file} › ${name}: bad platform ${p}`);
          }
        }
      }
      if (rule.status === "skip") {
        if (!SKIP_TAGS.includes(rule.tag)) problems.push(`${file} › ${name}: bad skip tag ${rule.tag}`);
      } else if (rule.status === "expected-fail") {
        if (!EXPECTED_FAIL_TAGS.includes(rule.tag)) {
          problems.push(`${file} › ${name}: bad expected-fail tag ${rule.tag}`);
        }
      } else {
        problems.push(`${file} › ${name}: bad status ${(rule as { status: string }).status}`);
      }
    }
  }
  return problems;
}
