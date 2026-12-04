/**
 * Bun's own report of an uncaught exception or unhandled rejection, minus the
 * version footer (Bun 1.4.5). The lifecycle bridges print it themselves when
 * they end the process (see `reportUncaught` in ./events.ts), so it must read
 * exactly as Bun's would.
 *
 * - An Error prints its source excerpt, message and stack (`Bun.inspect`).
 *   Any other object prints "error" over its inspection; a primitive prints
 *   "error: <value>" over its inspection, with strings unquoted.
 * - A non-empty AggregateError prints each member as its own report, as Bun
 *   does (so a string member is unquoted, unlike `Bun.inspect`).
 * - On GitHub Actions, Bun follows each report with a workflow annotation per
 *   Error in its cause chain, innermost first (`print_github_annotation` in
 *   Bun's src/jsc/VirtualMachine.rs). The escaping, the frame text, and the
 *   quirks (the message's second line is dropped from the body; the
 *   annotation is skipped when Bun thinks an AI agent runs it) follow that
 *   code.
 */

import { isAbsolute, relative } from "node:path";

/** Bun reads these once at startup (src/bun_core/env_var.rs); so do we. */
const env = { ...process.env };
/** `undefined` when the working directory was removed: `process.cwd()` throws then. */
const startCwd = (() => {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
})();

/** Bun's boolean env parsing: anything but "", 0, false, no, off (any case). */
function truthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  return !["", "0", "false", "no", "off"].includes(value.toLowerCase());
}

/** `Output::is_ai_agent` in Bun's src/bun_core/output.rs. */
function isAiAgent(): boolean {
  if (env.AGENT !== undefined) return env.AGENT === "1";
  if (truthy(env.RUNNER_DEBUG)) return false;
  return truthy(env.CLAUDECODE) || truthy(env.REPL_ID);
}

let githubActions: boolean | undefined;
/** `Output::is_github_action`. */
function isGithubAction(): boolean {
  return (githubActions ??= truthy(env.GITHUB_ACTIONS) && !isAiAgent());
}

/** Drops an ANSI `ESC [` sequence at `i`; returns the number of chars it spans. */
function ansiLength(s: string, i: number): number {
  let n = 2;
  const m = s.slice(i + 2, i + 5).indexOf("m");
  if (m !== -1) n += m + 1;
  return n;
}

/** `fmt::github_action_property`: a workflow-command property value. */
export function escapeProperty(s: string): string {
  let out = "";
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === "\x1b" && s[i + 1] === "[") {
      i += ansiLength(s, i);
      continue;
    }
    out += c === "%" ? "%25" : c === "\r" ? "%0D" : c === "\n" ? "%0A" : c === ":" ? "%3A" : c === "," ? "%2C" : c;
    i++;
  }
  return out;
}

/**
 * `fmt::github_action`: a workflow-command message. Newlines (LF or CRLF)
 * become `%0A`; a lone CR, a lone ESC, and ANSI `ESC [` sequences are dropped.
 */
export function escapeMessage(s: string): string {
  let out = "";
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === "\n") {
      out += "%0A";
      i++;
    } else if (c === "\r") {
      if (s[i + 1] === "\n") {
        out += "%0A";
        i += 2;
      } else i++;
    } else if (c === "\x1b") {
      i += s[i + 1] === "[" ? ansiLength(s, i) : 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const FRAME = /^ {6}at /;

/** The runs of stack-frame lines in an inspection, in order. */
function frameRuns(text: string): string[][] {
  const runs: string[][] = [];
  let run: string[] | undefined;
  for (const line of text.split("\n")) {
    if (!FRAME.test(line)) {
      run = undefined;
      continue;
    }
    if (!run) runs.push((run = []));
    run.push(line);
  }
  return runs;
}

/** An Error and the Errors in its cause chain, outermost first. */
function causeChain(error: Error): Error[] {
  const chain: Error[] = [];
  const seen = new Set<unknown>();
  let e: unknown = error;
  while (e instanceof Error && !seen.has(e)) {
    seen.add(e);
    chain.push(e);
    try {
      e = e.cause;
    } catch {
      break;
    }
  }
  return chain;
}

/**
 * `error`'s own stack-frame lines as `Bun.inspect` prints them. Its block
 * comes first in its inspection, so its frames are the first run, unless it
 * has none: then the inspection has fewer runs than Errors in the chain.
 */
function ownFrames(error: Error): string[] {
  const runs = frameRuns(Bun.inspect(error));
  return runs.length >= causeChain(error).length ? runs[0]! : [];
}

/** The `url:line:column` of a frame line, if it has a position. */
function frameLocation(line: string): { file: string; line: string; col: string } | undefined {
  let loc = line.replace(FRAME, "");
  const paren = loc.indexOf(" (");
  if (loc.endsWith(")") && paren !== -1) loc = loc.slice(paren + 2, -1);
  const m = /^(.*):(\d+):(\d+)$/.exec(loc);
  if (!m) return undefined;
  return { file: m[1]!, line: m[2]!, col: m[3]! };
}

function str(value: unknown): string {
  try {
    return typeof value === "symbol" ? (value.description ?? "") : String(value);
  } catch {
    return "";
  }
}

/** `str` of an Error's `name` or `message`; a throwing getter reads as "" (Bun prints "error"). */
function prop(error: Error, key: "name" | "message"): string {
  try {
    return str(error[key]);
  } catch {
    return "";
  }
}

/** One `::error` annotation, with the leading newline Bun prints. */
function annotation(name: string, message: string, frames: string[]): string {
  let out = "\n::error ";
  const top = frames.length > 0 ? frameLocation(frames[0]!) : undefined;
  if (top) {
    const dir = env.GITHUB_WORKSPACE ?? startCwd;
    const file = dir !== undefined && isAbsolute(top.file) ? relative(dir, top.file) : top.file;
    out += `file=${escapeProperty(file)},line=${top.line},col=${top.col},`;
  }
  out += "title=";
  out += name === "" || name === "Error" ? "error" : escapeProperty(name);
  if (message !== "") {
    let cursor = 0;
    const nl = message.indexOf("\n");
    if (nl !== -1) {
      cursor = nl + 1;
      out += `: ${escapeProperty(message.slice(0, nl))}::`;
    } else {
      out += `: ${escapeProperty(message)}::`;
    }
    // Bun skips past one more newline, dropping the message's second line.
    const next = message.indexOf("\n", cursor);
    if (next !== -1) cursor = next + 1;
    if (cursor > 0) out += escapeMessage(message.slice(cursor));
  } else {
    out += "::";
  }
  for (const f of frames) out += `%0A${escapeMessage(f)}`;
  return `${out}\n`;
}

/** The annotations Bun prints after one report: innermost cause first. */
function annotations(error: unknown): string {
  if (!(error instanceof Error)) {
    const isObject = (typeof error === "object" && error !== null) || typeof error === "function";
    return annotation("", isObject ? "" : str(error), []);
  }
  return causeChain(error)
    .reverse()
    .map((e) => annotation(prop(e, "name"), prop(e, "message"), ownFrames(e)))
    .join("");
}

function formatOne(error: unknown): string {
  if (error instanceof Error) return Bun.inspect(error);
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    return `error\n${Bun.inspect(error)}`;
  }
  const head = typeof error === "symbol" ? (error.description ?? "") : String(error);
  return `error: ${head}\n${typeof error === "string" ? error : Bun.inspect(error)}`;
}

function aggregateMembers(error: unknown): unknown[] | undefined {
  if (!(error instanceof AggregateError)) return undefined;
  try {
    const members: unknown = error.errors;
    return Array.isArray(members) && members.length > 0 ? members : undefined;
  } catch {
    return undefined;
  }
}

/** Bun's full report for `error`, ending in a newline, without the footer. */
export function formatFatalReport(error: unknown, seen = new Set<unknown>()): string {
  const members = seen.has(error) ? undefined : aggregateMembers(error);
  if (members) {
    seen.add(error);
    return members.map((m) => formatFatalReport(m, seen)).join("");
  }
  const text = formatOne(error);
  const report = text.endsWith("\n") ? text : `${text}\n`;
  return isGithubAction() ? report + annotations(error) : report;
}
