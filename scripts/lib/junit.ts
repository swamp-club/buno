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
