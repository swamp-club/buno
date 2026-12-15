/** Minimal JUnit XML reader for `deno test --junit-path` and `bun test --reporter=junit`. */

export type JUnitOutcome = "passed" | "failed" | "skipped";

export interface JUnitCase {
  /** Test file, normalized to forward slashes without a leading `./`. */
  file: string;
  name: string;
  outcome: JUnitOutcome;
  message?: string;
}

export function decodeXml(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1]!) : undefined;
}

export function normalizeFile(f: string): string {
  return f.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Parses test cases. `fileAttr` names the attribute that carries the file:
 * Deno puts it in `classname`, Bun in `file`. The enclosing `<testsuite>`
 * element's `file` (or, for a top-level suite, its `name`) is the fallback.
 * Deno's `classname` (and its suite name, which is the same) is the module
 * that called `Deno.test` or `t.step`, which is not always the test file: see
 * `assignDenoOrigins`.
 * Bun nests a `<testsuite>` per `describe` block, so elements are scanned in
 * document order with a stack of open suites rather than matched as
 * suite/body pairs (a lazy body match would end at the first nested
 * `</testsuite>` and drop every case after it).
 */
export function parseJUnit(xml: string, fileAttr: "classname" | "file"): JUnitCase[] {
  const cases: JUnitCase[] = [];
  const suiteFiles: string[] = [];
  const tokenRe =
    /<testsuite\b([^>]*?)(\/?)>|<\/testsuite\s*>|<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(tokenRe)) {
    if (m[0].startsWith("</")) {
      suiteFiles.pop();
      continue;
    }
    if (m[3] === undefined) {
      if (m[2] === "/") continue; // empty self-closing suite
      const suiteTag = m[1]!;
      const parent = suiteFiles.at(-1);
      suiteFiles.push(attr(suiteTag, "file") ?? parent ?? attr(suiteTag, "name") ?? "");
      continue;
    }
    const tag = m[3];
    const body = m[4] ?? "";
    let outcome: JUnitOutcome = "passed";
    let message: string | undefined;
    if (/<skipped\b/.test(body)) outcome = "skipped";
    const fail = /<(failure|error)\b([^>]*)>/.exec(body);
    if (fail) {
      outcome = "failed";
      message = attr(fail[2]!, "message");
    }
    cases.push({
      file: normalizeFile(attr(tag, fileAttr) || suiteFiles.at(-1) || ""),
      name: attr(tag, "name") ?? "",
      outcome,
      message,
    });
  }
  return cases;
}

/**
 * Reads buno's `BUNO_STEP_REPORT` file (src/test.ts): one JSON line per
 * `t.step` case, `{file, name, outcome, message?}`, in the form Deno's JUnit
 * report gives step cases. `file` is the test file's URL. Lines that are not
 * such a record (a write cut short by a killed run) are skipped.
 */
export function parseStepReport(text: string): JUnitCase[] {
  const cases: JUnitCase[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof r !== "object" || r === null) continue;
    const { file, name, outcome, message } = r;
    if (typeof file !== "string" || typeof name !== "string") continue;
    if (outcome !== "passed" && outcome !== "failed" && outcome !== "skipped") continue;
    cases.push({ file: normalizeFile(file), name, outcome, message: typeof message === "string" ? message : undefined });
  }
  return cases;
}

/** A step of a `deno test --reporter=tap` test: its own name (not the full `a > b` path) and outcome. */
export interface DenoTapStep {
  name: string;
  outcome: JUnitOutcome;
}

/** A top-level test from `deno test --reporter=tap`: the test file it ran for, its outcome and its steps. */
export interface DenoTapTest {
  /** The test module, as Deno's `# <module>` line names it (`./a_test.ts`). */
  origin: string;
  name: string;
  outcome: JUnitOutcome;
  /** Every step, all depths, in the order TAP lists them. */
  steps: DenoTapStep[];
}

const TAP_RESULT = /^(not )?ok (\d+) - (.*)$/;

/**
 * A TAP result line: its number, and its description without the ` # SKIP`
 * directive, with Deno's `\#` and `\\` escapes undone.
 */
function tapResult(line: string): { n: number; name: string; outcome: JUnitOutcome } | undefined {
  const m = TAP_RESULT.exec(line);
  if (!m) return undefined;
  const s = m[3]!;
  let name = "";
  let skip = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && i + 1 < s.length) {
      name += s[++i];
      continue;
    }
    if (ch === " " && s.startsWith(" # ", i)) {
      // An unescaped `#` starts a directive.
      skip = /^ # SKIP\b/i.test(s.slice(i));
      break;
    }
    name += ch;
  }
  return { n: Number(m[2]), name, outcome: m[1] ? "failed" : skip ? "skipped" : "passed" };
}

/**
 * Reads `deno test --reporter=tap` output: each top-level test with the test
 * module it ran for. Deno's JUnit file does not have that module: it files a
 * case under the module that called `Deno.test` or `t.step` (a helper module,
 * `@std/testing`'s `_test_suite.ts`, `ext:cli/40_test.js`). The TAP stream
 * heads each module's tests with `# <module>`, and lists a test's steps,
 * flattened, under `# Subtest: <name>` before the test's own line.
 *
 * `isOrigin` accepts or rejects a `# <module>` line, so that a stray comment
 * cannot pass for one. Top-level result lines must be numbered in sequence.
 */
export function parseDenoTap(tap: string, isOrigin: (module: string) => boolean = () => true): DenoTapTest[] {
  const tests: DenoTapTest[] = [];
  let origin: string | undefined;
  let steps: DenoTapStep[] = [];
  let inYaml = false;
  for (const line of tap.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (inYaml) {
      if (trimmed === "...") inYaml = false;
      continue;
    }
    if (trimmed === "---") {
      inYaml = true;
      continue;
    }
    if (/^\s/.test(line)) {
      const step = tapResult(trimmed);
      if (step) steps.push({ name: step.name, outcome: step.outcome });
      continue;
    }
    if (line.startsWith("# Subtest: ")) {
      steps = [];
      continue;
    }
    if (line.startsWith("# ")) {
      const module = line.slice(2);
      if (isOrigin(module)) origin = module;
      continue;
    }
    const result = tapResult(line);
    if (result && origin !== undefined && result.n === tests.length + 1) {
      tests.push({ origin, name: result.name, outcome: result.outcome, steps });
      steps = [];
    }
  }
  return tests;
}

/**
 * Files each Deno JUnit case under the test file it ran for. A case whose
 * file is one of `testFiles` keeps it (plain `t.step` steps are filed under
 * their test file). For the rest, `tap` (`parseDenoTap`, with `origin` in the
 * same form as the cases' `file`) decides:
 *
 * - A case named like a top-level test was registered by a helper module: it
 *   takes the next origin with that name that no case already filed under its
 *   own test file has claimed, and whose TAP outcome is the case's if one is.
 *   Deno runs test modules one after another, so TAP order and the order
 *   within a JUnit suite agree; across suites (two helper modules registering
 *   one name) only the outcome tells the runs apart.
 * - Any other case is a step (`root > … > leaf`): it takes the origin of its
 *   root, the longest ` > `-bounded prefix of its name that is a top-level
 *   test. When that root ran from more than one file (the same `describe` name
 *   in two files), it takes an unclaimed step whose name ends the case's name,
 *   preferring a root that also has every step between the root and the leaf,
 *   then a step with the case's outcome, then TAP order. (Deno files a
 *   top-level `describe`'s first step under `ext:cli/40_test.js` and its other
 *   steps under `_test_suite.ts`, so the JUnit order of those steps is not TAP
 *   order.)
 *
 * A case none of this places keeps its file.
 */
export function assignDenoOrigins(cases: JUnitCase[], tap: DenoTapTest[], testFiles: ReadonlySet<string>): JUnitCase[] {
  if (tap.length === 0) return cases;
  interface Entry {
    origin: string;
    outcome: JUnitOutcome;
    claimed: boolean;
    steps: (DenoTapStep & { claimed: boolean })[];
  }
  const byName = new Map<string, Entry[]>();
  for (const t of tap) {
    const entry: Entry = { origin: t.origin, outcome: t.outcome, claimed: false, steps: t.steps.map((s) => ({ ...s, claimed: false })) };
    byName.set(t.name, [...(byName.get(t.name) ?? []), entry]);
  }
  /** The first unclaimed entry `fits`, preferring one with `outcome`. */
  const claim = (c: JUnitCase, fits: (e: Entry) => boolean): Entry | undefined => {
    const open = byName.get(c.name)?.filter((e) => !e.claimed && fits(e)) ?? [];
    const e = open.find((e) => e.outcome === c.outcome) ?? open[0];
    if (e) e.claimed = true;
    return e;
  };
  for (const c of cases) {
    if (testFiles.has(c.file)) claim(c, (e) => e.origin === c.file);
  }
  const originOf = (c: JUnitCase): string | undefined => {
    const registered = claim(c, () => true);
    if (registered) return registered.origin;
    const parts = c.name.split(" > ");
    for (let i = parts.length - 1; i >= 1; i--) {
      const roots = byName.get(parts.slice(0, i).join(" > "));
      if (!roots) continue;
      if (roots.every((e) => e.origin === roots[0]!.origin)) return roots[0]!.origin;
      const between = parts.slice(i, -1);
      let best: { origin: string; step: { claimed: boolean }; score: number } | undefined;
      for (const e of roots) {
        const hasPath = between.every((name) => e.steps.some((s) => s.name === name));
        for (const s of e.steps) {
          if (s.claimed || !c.name.endsWith(` > ${s.name}`)) continue;
          const score = (hasPath ? 2 : 0) + (s.outcome === c.outcome ? 1 : 0);
          if (!best || score > best.score) best = { origin: e.origin, step: s, score };
        }
      }
      if (!best) return undefined;
      best.step.claimed = true;
      return best.origin;
    }
    return undefined;
  };
  return cases.map((c) => {
    if (testFiles.has(c.file)) return c;
    const origin = originOf(c);
    return origin === undefined ? c : { ...c, file: origin };
  });
}
