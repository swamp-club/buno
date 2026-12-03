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
 * Deno puts it in `classname`, Bun in `file`. The `<testsuite>` element's
 * `file`/`name` is the fallback.
 */
export function parseJUnit(xml: string, fileAttr: "classname" | "file"): JUnitCase[] {
  const cases: JUnitCase[] = [];
  const suiteRe = /<testsuite\b([^>]*)>([\s\S]*?)<\/testsuite>/g;
  for (const suite of xml.matchAll(suiteRe)) {
    const suiteTag = suite[1]!;
    const suiteFile = attr(suiteTag, "file") ?? attr(suiteTag, "name") ?? "";
    const caseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
    for (const tc of suite[2]!.matchAll(caseRe)) {
      const tag = tc[1]!;
      const body = tc[2] ?? "";
      let outcome: JUnitOutcome = "passed";
      let message: string | undefined;
      if (/<skipped\b/.test(body)) outcome = "skipped";
      const fail = /<(failure|error)\b([^>]*)>/.exec(body);
      if (fail) {
        outcome = "failed";
        message = attr(fail[2]!, "message");
      }
      cases.push({
        file: normalizeFile(attr(tag, fileAttr) || suiteFile),
        name: attr(tag, "name") ?? "",
        outcome,
        message,
      });
    }
  }
  return cases;
}
