/**
 * Static triage for upstream test files (item 46 §7.1, "Permission-denial
 * tests"). With no sandbox under buno, a test whose options deny a
 * capability would perform for real the write, removal, or signal it expects
 * to be refused, and a test asserting `Deno.errors.NotCapable` cannot pass.
 * Before a file is enabled, every such test is listed here so it can be
 * given a `skip` / `permission-model` manifest entry without being run.
 */

export interface TriageHit {
  name: string;
  line: number;
  reasons: string[];
}

const REGEX_KEYWORDS = /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;

/**
 * True if the `/` at `i` (not `//` or `/*`) starts a regular expression
 * literal rather than a division, judged from the previous significant
 * character. Regex literals must be skipped like strings: a quote, `//`, or
 * `/*` inside one (`/can't/`, `/\/*\/`) would otherwise desynchronize the
 * scan and hide later tests' `permissions:` options.
 */
function isRegexStart(src: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j]!)) j--;
  if (j < 0) return true;
  const prev = src[j]!;
  if (/[(,=:[!&|?{};+\-*%<>~^]/.test(prev)) return true;
  if (/[\w$]/.test(prev)) {
    let k = j;
    while (k >= 0 && /[\w$]/.test(src[k]!)) k--;
    return REGEX_KEYWORDS.test(src.slice(k + 1, j + 1));
  }
  return false;
}

/** Index just past the regular expression literal starting at `i` (stops at a line end). */
function skipRegex(src: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src[j]!;
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "\n") return j;
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") {
      inClass = true;
    } else if (c === "/") {
      j++;
      while (j < src.length && /[A-Za-z]/.test(src[j]!)) j++;
      return j;
    }
    j++;
  }
  return j;
}

/** Index just past the closing bracket matching `open` at `start`, skipping strings, regexes, and comments. */
function matchBracket(src: string, start: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  let i = start;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) return src.length;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = src.indexOf("*/", i + 2);
      if (i < 0) return src.length;
      i += 2;
      continue;
    }
    if (ch === "/" && isRegexStart(src, i)) {
      i = skipRegex(src, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i++;
      while (i < src.length && src[i] !== ch) i += src[i] === "\\" ? 2 : 1;
      i++;
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < src.length && src[i] !== "`") {
        if (src[i] === "\\") i += 2;
        else if (src[i] === "$" && src[i + 1] === "{") i = matchBracket(src, i + 1);
        else i++;
      }
      i++;
      continue;
    }
    if (pairs[ch]) stack.push(pairs[ch]!);
    else if (ch === ")" || ch === "}" || ch === "]") {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
    i++;
  }
  return src.length;
}

function stringLiteralAt(s: string): string | undefined {
  const m = /^\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(s);
  return m ? m[2] : undefined;
}

/** Best-effort test name of a `Deno.test(...)` call's argument text. */
export function testName(args: string): string | undefined {
  const lit = stringLiteralAt(args);
  if (lit !== undefined) return lit;
  const fn = /^\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(args);
  if (fn) return fn[1];
  if (/^\s*\{/.test(args)) {
    const objEnd = matchBracket(args, args.indexOf("{"));
    const obj = args.slice(0, objEnd);
    // Top-level `name:` inside the options object.
    const nm = /(?:^|[,{]\s*)name\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(obj);
    if (nm) return nm[2];
    const after = args.slice(objEnd).replace(/^\s*,/, "");
    const fn2 = /^\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(after);
    if (fn2) return fn2[1];
    const fnField = /(?:^|[,{]\s*)(?:async\s+)?fn\s*\(|fn\s*:\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(obj);
    if (fnField?.[1]) return fnField[1];
  }
  return undefined;
}

/** The text of the `permissions:` value in a call's options, if any. */
function permissionsValue(args: string): string | undefined {
  const m = /\bpermissions\s*:\s*/.exec(args);
  if (!m) return undefined;
  const at = m.index + m[0].length;
  const rest = args.slice(at);
  const lit = stringLiteralAt(rest);
  if (lit !== undefined) return JSON.stringify(lit);
  if (rest.startsWith("{")) return rest.slice(0, matchBracket(rest, 0));
  return /^[^,}\n]*/.exec(rest)?.[0];
}

/** Replaces comments with spaces (keeping newlines and string contents) so offsets and line numbers survive. */
export function blankComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? src.length : end;
      out += " ".repeat(stop - i);
      i = stop;
    } else if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (ch === "/" && isRegexStart(out, i)) {
      // `out` has the same offsets as `src`, with earlier comments blanked.
      const stop = skipRegex(src, i);
      out += src.slice(i, stop);
      i = stop;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export function triageFile(source: string): TriageHit[] {
  const src = blankComments(source);
  const hits: TriageHit[] = [];
  const re = /\bDeno\.test(?:\.(?:ignore|only))?\s*\(/g;
  for (const m of src.matchAll(re)) {
    const open = m.index! + m[0].length - 1;
    const close = matchBracket(src, open);
    const args = src.slice(open + 1, close - 1);
    const reasons: string[] = [];
    const perms = permissionsValue(args);
    if (perms !== undefined) {
      if (perms === '"none"') reasons.push(`permissions: "none"`);
      const denied = [...perms.matchAll(/([A-Za-z]+)\s*:\s*false/g)].map((d) => d[1]);
      if (denied.length) reasons.push(`denies ${denied.join(", ")}`);
    }
    if (/\bNotCapable\b/.test(args)) reasons.push("mentions NotCapable");
    if (reasons.length) {
      hits.push({
        name: testName(args) ?? "<unnamed>",
        line: src.slice(0, m.index).split("\n").length,
        reasons,
      });
    }
  }
  return hits;
}
