/**
 * `Deno.inspect(value, options?)` (item 46 §3.4, §8.3 decision 6).
 *
 * Maps onto `node:util.inspect`, which is far closer to Deno's formatter
 * than `Bun.inspect` (`{ a: 1 }` on one line, `Map(1) { 1 => … }`, class
 * labels). Adjustments toward Deno 2.9.8's output:
 * - Deno's defaults: `depth: 4`, `breakLength: 80`, `iterableLimit: 100`.
 * - Strings: Node's literal (single quotes, uppercase `\xNN`) is decoded in
 *   the `stylize` hook (with `colors`, which bypasses that hook, from the
 *   colored output) and re-quoted with Deno's rules (`quoteString`).
 * - `Symbol.for("Deno.customInspect")` is honored at any depth, called as
 *   `value[customInspect](inspect, options)`; `Symbol.for("nodejs.util.
 *   inspect.custom")` is honored natively.
 * Formatting is otherwise Node's (Tier 3): upstream `console_test.ts`
 * exact-string cases are `inspect-format` expected failures.
 */

import util from "node:util";

export interface InspectOptions {
  colors?: boolean;
  compact?: boolean | number;
  depth?: number;
  breakLength?: number;
  escapeSequences?: boolean;
  iterableLimit?: number;
  showProxy?: boolean;
  sorted?: boolean;
  trailingComma?: boolean;
  getters?: boolean;
  showHidden?: boolean;
  strAbbreviateSize?: number;
  /** Internal Deno option: the quote characters to try, in order. */
  quotes?: string[];
}

const denoCustomInspect = Symbol.for("Deno.customInspect");
const nodeCustomInspect = Symbol.for("nodejs.util.inspect.custom");

const SIMPLE_UNESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

function isHex(c: string | undefined): boolean {
  return c !== undefined && ((c >= "0" && c <= "9") || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));
}

/**
 * Decodes a string literal produced by Node's `strEscape` (any quote).
 * Written without regular expressions: `Deno.inspect` must survive a
 * replaced `RegExp.prototype.exec` (upstream inspectWithPrototypePollution).
 */
function decodeNodeString(lit: string): string | undefined {
  const q = lit[0];
  if (lit.length < 2 || (q !== "'" && q !== '"' && q !== "`") || lit[lit.length - 1] !== q) return undefined;
  const end = lit.length - 1;
  let out = "";
  for (let i = 1; i < end; i++) {
    const c = lit[i]!;
    if (c !== "\\" || i + 1 >= end) {
      out += c;
      continue;
    }
    const e = lit[++i]!;
    if (e === "x" && isHex(lit[i + 1]) && isHex(lit[i + 2])) {
      out += String.fromCharCode(parseInt(lit.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (e === "u" && lit[i + 1] === "{") {
      const close = lit.indexOf("}", i);
      out += String.fromCodePoint(parseInt(lit.slice(i + 2, close), 16));
      i = close;
    } else if (e === "u" && isHex(lit[i + 1]) && isHex(lit[i + 2]) && isHex(lit[i + 3]) && isHex(lit[i + 4])) {
      out += String.fromCharCode(parseInt(lit.slice(i + 1, i + 5), 16));
      i += 4;
    } else {
      out += SIMPLE_UNESCAPES[e] ?? e;
    }
  }
  return out;
}

const NAMED_ESCAPES: Record<string, string> = {
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
};

function isControl(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

const DEFAULT_QUOTES = ['"', "'", "`"];

/**
 * Deno's `quoteString` (measured on 2.9.8): the first quote not in the
 * string (else the first one), with that quote and `\` backslash-escaped;
 * with `escapeSequences` (default), `\b\f\n\r\t\v` by name and other C0/C1
 * controls as lowercase `\xNN`.
 */
function quoteString(str: string, quotes: readonly string[], escapeSequences: boolean): string {
  const quote = quotes.find((c) => !str.includes(c)) ?? quotes[0] ?? '"';
  let out = "";
  for (const ch of str) {
    if (ch === quote || ch === "\\") out += "\\" + ch;
    else if (escapeSequences && NAMED_ESCAPES[ch]) out += NAMED_ESCAPES[ch];
    else if (escapeSequences && isControl(ch.charCodeAt(0))) {
      out += "\\x" + ch.charCodeAt(0).toString(16).padStart(2, "0");
    } else out += ch;
  }
  return quote + out + quote;
}

function makeStylize(o: InspectOptions): (s: string, style: string) => string {
  const quotes = Array.isArray(o.quotes) && o.quotes.length > 0 ? o.quotes.map(String) : DEFAULT_QUOTES;
  const escapeSequences = o.escapeSequences ?? true;
  return (s: string, style: string): string => {
    if (style !== "string") return s;
    const decoded = decodeNodeString(s);
    return decoded === undefined ? s : quoteString(decoded, quotes, escapeSequences);
  };
}

/**
 * With `colors`, `util.inspect` replaces the `stylize` hook with its own
 * colorizer, so string literals come out Node-quoted. They are re-quoted
 * here: each run wrapped in the string style's color codes is one literal
 * (a literal cannot contain a raw ESC; Node escapes it). Index loops, no
 * regular expressions (upstream inspectWithPrototypePollution).
 */
function restyleColoredStrings(text: string, o: InspectOptions): string {
  const styleName = (util.inspect.styles as unknown as Record<string, string | undefined>).string;
  const color = styleName ? (util.inspect.colors as Record<string, [number, number] | undefined>)[styleName] : undefined;
  if (!color) return text;
  const open = `\u001b[${color[0]}m`;
  const close = `\u001b[${color[1]}m`;
  const restyle = makeStylize(o);
  let out = "";
  let i = 0;
  for (;;) {
    const start = text.indexOf(open, i);
    if (start < 0) break;
    const bodyStart = start + open.length;
    const end = text.indexOf(close, bodyStart);
    if (end < 0) break;
    out += text.slice(i, bodyStart) + restyle(text.slice(bodyStart, end), "string") + close;
    i = end + close.length;
  }
  return out + text.slice(i);
}

function format(value: unknown, o: InspectOptions, nodeOptions: Record<string, unknown>): string {
  const text = util.inspect(value, nodeOptions);
  return o.colors ? restyleColoredStrings(text, o) : text;
}

function toNodeOptions(o: InspectOptions): Record<string, unknown> {
  const colors = !!o.colors;
  return {
    colors,
    depth: o.depth ?? 4,
    breakLength: o.breakLength ?? 80,
    compact: o.compact ?? 3,
    maxArrayLength: o.iterableLimit ?? 100,
    maxStringLength: o.strAbbreviateSize ?? 10_000,
    showProxy: !!o.showProxy,
    sorted: !!o.sorted,
    getters: !!o.getters,
    showHidden: !!o.showHidden,
    stylize: makeStylize(o),
  };
}

let depthOfCalls = 0;
/** The options of the innermost `Deno.inspect` call, passed to nested custom inspectors. */
let activeOptions: InspectOptions = {};

/**
 * While formatting, an `Object.prototype` getter for Node's custom-inspect
 * symbol forwards to `Symbol.for("Deno.customInspect")` when an object has
 * one, so nested values are covered too. It is removed afterwards.
 */
function withDenoCustomInspect<T>(options: InspectOptions, fn: () => T): T {
  const outerOptions = activeOptions;
  activeOptions = options;
  try {
    return withPrototypeGetter(fn);
  } finally {
    activeOptions = outerOptions;
  }
}

function withPrototypeGetter<T>(fn: () => T): T {
  const proto = Object.prototype as Record<symbol, unknown>;
  const existing = Object.getOwnPropertyDescriptor(proto, nodeCustomInspect);
  if (existing || depthOfCalls > 0) {
    depthOfCalls++;
    try {
      return fn();
    } finally {
      depthOfCalls--;
    }
  }
  Object.defineProperty(proto, nodeCustomInspect, {
    configurable: true,
    enumerable: false,
    get(this: unknown) {
      if (this === null || (typeof this !== "object" && typeof this !== "function")) return undefined;
      let custom: unknown;
      try {
        custom = (this as Record<symbol, unknown>)[denoCustomInspect];
      } catch {
        return undefined;
      }
      if (typeof custom !== "function") return undefined;
      const self = this;
      const options = activeOptions;
      return () => (custom as (i: typeof inspect, o: InspectOptions) => unknown).call(self, inspect, options);
    },
  });
  depthOfCalls++;
  try {
    return fn();
  } finally {
    depthOfCalls--;
    delete proto[nodeCustomInspect];
  }
}

export function inspect(value: unknown, options: InspectOptions = {}): string {
  const nodeOptions = toNodeOptions(options ?? {});
  return withDenoCustomInspect(options ?? {}, () => {
    // A top-level object whose Deno custom inspect returns a string prints
    // that string. Proxies are not probed: reading the symbol would run their
    // traps (upstream inspectProxyDoesNotTriggerGetTrap).
    if (value !== null && (typeof value === "object" || typeof value === "function") && !util.types.isProxy(value)) {
      let custom: unknown;
      try {
        custom = (value as Record<symbol, unknown>)[denoCustomInspect];
      } catch {
        custom = undefined;
      }
      if (typeof custom === "function") {
        const r = (custom as (i: typeof inspect, o: InspectOptions) => unknown).call(value, inspect, options ?? {});
        return typeof r === "string" ? r : format(r, options ?? {}, nodeOptions);
      }
    }
    return format(value, options ?? {}, nodeOptions);
  });
}
