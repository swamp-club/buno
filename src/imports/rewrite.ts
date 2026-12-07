/**
 * Source rewriting for runtime mode. Bun's runtime plugins never see import
 * specifiers in onResolve (only the entry path), so the runtime plugin
 * rewrites them in onLoad: each string literal in an import position whose
 * value the module really imports (per `Bun.Transpiler#scanImports`) is
 * replaced by the resolved absolute path. Only those literals change, so
 * line structure is preserved and identical strings elsewhere (comments,
 * template literals, ordinary strings, JSX text) are left alone.
 */

import type { MaybePromise } from "./resolver.ts";

export type ScriptLoader = "ts" | "tsx" | "js" | "jsx";

/** The loader for a module path, or undefined when it is not a script buno rewrites. */
export function loaderFor(path: string): ScriptLoader | undefined {
  const dot = path.lastIndexOf(".");
  switch (dot < 0 ? "" : path.slice(dot + 1).toLowerCase()) {
    case "ts":
    case "mts":
    case "cts":
      return "ts";
    case "tsx":
      return "tsx";
    case "js":
    case "mjs":
    case "cjs":
      return "js";
    case "jsx":
      return "jsx";
    default:
      return undefined;
  }
}

export interface ImportLiteral {
  /** Offset of the opening quote (or backtick). */
  start: number;
  /** Offset just past the closing quote (or backtick). */
  end: number;
  /** The literal's value; undefined when it has escapes (left alone). */
  value: string | undefined;
  /** `import("…")` rather than a static import/export/side-effect import. */
  dynamic: boolean;
}

/** An `import(…)` call. */
export interface DynamicImportCall {
  /** Offset of `import`. */
  start: number;
  /** Offset just past the `(`. */
  end: number;
  /** Whether its argument is a single string literal (or a template literal without substitutions). */
  literal: boolean;
}

export interface LexOptions {
  /** Parse JSX (for `.tsx` / `.jsx` modules), so JSX text is never mistaken for code. */
  jsx?: boolean;
}

interface Token {
  type: "id" | "punct" | "str" | "num" | "tmpl" | "regex";
  value: string;
  start: number;
}

const REGEX_AFTER_KEYWORD = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
  "extends",
]);

/** True when a `/` (or a JSX `<`) after `prev` starts an expression rather than being an operator. */
function expressionAllowed(prev: Token | undefined): boolean {
  if (!prev) return true;
  switch (prev.type) {
    case "id":
      return REGEX_AFTER_KEYWORD.has(prev.value);
    case "punct":
      return prev.value !== ")" && prev.value !== "]" && prev.value !== "}";
    default:
      return false;
  }
}

function isIdStart(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 36 || c === 95 || c === 92 || c > 127;
}

function isIdPart(c: number): boolean {
  return isIdStart(c) || (c >= 48 && c <= 57);
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff || c === 0xa0 || c === 0x2028 ||
    c === 0x2029;
}

/**
 * A small tolerant lexer that finds string literals in import positions
 * (`from "x"`, `import "x"`, `import("x"…)`, and ``import(`x`)``) and every
 * `import(` call. It skips comments, strings, template literals (with nested
 * `${}`), regular expression literals, and with `jsx` JSX elements' text and
 * attributes (their `{}` expressions are code). An unterminated string stops
 * at the end of its line. Something that starts like JSX but never closes
 * (a TypeScript generic) is lexed again as code.
 */
class ImportLexer {
  readonly literals: ImportLiteral[] = [];
  readonly calls: DynamicImportCall[] = [];
  #i = 0;
  readonly #n: number;
  // Last three significant tokens, most recent first.
  #t1: Token | undefined;
  #t2: Token | undefined;
  #t3: Token | undefined;

  constructor(private readonly src: string, private readonly jsx: boolean) {
    this.#n = src.length;
  }

  run(): this {
    this.#code(false);
    return this;
  }

  #push(tok: Token): void {
    this.#t3 = this.#t2;
    this.#t2 = this.#t1;
    this.#t1 = tok;
  }

  /** Whether the next literal is the argument of an `import(` call; `undefined` when it is in no import position. */
  #importPosition(): boolean | undefined {
    const t1 = this.#t1;
    const t2 = this.#t2;
    if (t1?.type === "id" && (t1.value === "from" || t1.value === "import") && t2?.value !== ".") return false;
    if (t1?.value === "(" && t2?.type === "id" && t2.value === "import" && this.#t3?.value !== ".") return true;
    return undefined;
  }

  #record(start: number, end: number, value: string | undefined, dynamic: boolean): void {
    this.literals.push({ start, end, value, dynamic });
    if (dynamic) {
      const call = this.calls.at(-1);
      if (call) call.literal = true;
    }
  }

  /** Code up to the end, or (`nested`) through the `}` that closes the enclosing `${` / JSX `{`. */
  #code(nested: boolean): void {
    const src = this.src;
    const n = this.#n;
    let depth = 0;
    while (this.#i < n) {
      const i = this.#i;
      const c = src.charCodeAt(i);
      if (isSpace(c)) {
        this.#i++;
      } else if (c === 47 /* / */ && src.charCodeAt(i + 1) === 47) {
        const nl = src.indexOf("\n", i + 2);
        this.#i = nl < 0 ? n : nl + 1;
      } else if (c === 47 && src.charCodeAt(i + 1) === 42 /* * */) {
        const end = src.indexOf("*/", i + 2);
        this.#i = end < 0 ? n : end + 2;
      } else if (c === 34 /* " */ || c === 39 /* ' */) {
        this.#string(c);
      } else if (c === 96 /* ` */) {
        this.#template();
      } else if (isIdStart(c)) {
        let j = i + 1;
        while (j < n && isIdPart(src.charCodeAt(j))) j++;
        this.#i = j;
        this.#push({ type: "id", value: src.slice(i, j), start: i });
      } else if ((c >= 48 && c <= 57) || (c === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
        let j = i + 1;
        while (j < n) {
          const ch = src.charCodeAt(j);
          if (isIdPart(ch) || ch === 46) j++;
          else if ((ch === 43 || ch === 45) && /[eE]/.test(src[j - 1]!) && !/^0[xX]/.test(src.slice(i, j))) j++;
          else break;
        }
        this.#i = j;
        this.#push({ type: "num", value: src.slice(i, j), start: i });
      } else if (c === 47 && expressionAllowed(this.#t1)) {
        this.#regex();
      } else if (
        c === 60 /* < */ && this.jsx && expressionAllowed(this.#t1) &&
        (isIdStart(src.charCodeAt(i + 1)) || src.charCodeAt(i + 1) === 62 /* > */)
      ) {
        if (!this.#tryJsx()) {
          this.#push({ type: "punct", value: "<", start: i });
          this.#i = i + 1;
        }
      } else if (c === 123 /* { */) {
        depth++;
        this.#push({ type: "punct", value: "{", start: i });
        this.#i++;
      } else if (c === 125 /* } */) {
        this.#i++;
        if (depth === 0 && nested) return;
        if (depth > 0) depth--;
        this.#push({ type: "punct", value: "}", start: i });
      } else {
        const t1 = this.#t1;
        if (c === 40 /* ( */ && t1?.type === "id" && t1.value === "import" && this.#t2?.value !== ".") {
          this.calls.push({ start: t1.start, end: i + 1, literal: false });
        }
        this.#push({ type: "punct", value: src[i]!, start: i });
        this.#i++;
      }
    }
  }

  #string(quote: number): void {
    const src = this.src;
    const start = this.#i;
    let j = start + 1;
    let escaped = false;
    for (; j < this.#n; j++) {
      const ch = src.charCodeAt(j);
      if (ch === 92) {
        escaped = true;
        j++;
      } else if (ch === quote) {
        j++;
        break;
      } else if (ch === 10) {
        break;
      }
    }
    this.#i = j;
    const raw = src.slice(start, j);
    const closed = raw.length >= 2 && raw.charCodeAt(raw.length - 1) === quote;
    const dynamic = this.#importPosition();
    if (dynamic !== undefined && closed) this.#record(start, j, escaped ? undefined : raw.slice(1, -1), dynamic);
    this.#push({ type: "str", value: raw, start });
  }

  /** A template literal from its opening backtick; `${…}` substitutions are lexed as code. */
  #template(): void {
    const src = this.src;
    const start = this.#i;
    const dynamic = this.#importPosition() === true;
    let substitutions = false;
    let escaped = false;
    let closed = false;
    this.#i++;
    while (this.#i < this.#n) {
      const ch = src.charCodeAt(this.#i);
      if (ch === 92 /* \ */) {
        escaped = true;
        this.#i += 2;
      } else if (ch === 96 /* ` */) {
        this.#i++;
        closed = true;
        break;
      } else if (ch === 36 /* $ */ && src.charCodeAt(this.#i + 1) === 123 /* { */) {
        substitutions = true;
        this.#i += 2;
        this.#push({ type: "punct", value: "${", start: this.#i - 2 });
        this.#code(true);
      } else {
        this.#i++;
      }
    }
    // ``import(`x`)`` imports "x" statically, as Deno and Bun's scanImports see it.
    if (dynamic && closed && !substitutions) {
      this.#record(start, this.#i, escaped ? undefined : src.slice(start + 1, this.#i - 1), true);
    }
    this.#push({ type: "tmpl", value: "`", start });
  }

  #regex(): void {
    const src = this.src;
    const start = this.#i;
    let j = start + 1;
    let inClass = false;
    for (; j < this.#n; j++) {
      const ch = src.charCodeAt(j);
      if (ch === 92) j++;
      else if (ch === 91 /* [ */) inClass = true;
      else if (ch === 93 /* ] */) inClass = false;
      else if (ch === 47 && !inClass) {
        j++;
        break;
      } else if (ch === 10) break;
    }
    while (j < this.#n && isIdPart(src.charCodeAt(j))) j++;
    this.#i = j;
    this.#push({ type: "regex", value: src.slice(start, j), start });
  }

  /** A JSX element at `<`; on failure, everything it consumed or recorded is undone. */
  #tryJsx(): boolean {
    const save = {
      i: this.#i,
      t1: this.#t1,
      t2: this.#t2,
      t3: this.#t3,
      literals: this.literals.length,
      calls: this.calls.length,
    };
    if (this.#jsxElement()) {
      this.#push({ type: "str", value: "<jsx>", start: save.i });
      return true;
    }
    this.#i = save.i;
    this.#t1 = save.t1;
    this.#t2 = save.t2;
    this.#t3 = save.t3;
    this.literals.length = save.literals;
    this.calls.length = save.calls;
    return false;
  }

  #skipSpace(): void {
    while (this.#i < this.#n && isSpace(this.src.charCodeAt(this.#i))) this.#i++;
  }

  /** An element or fragment from `<` through its closing tag. */
  #jsxElement(): boolean {
    const open = this.#jsxOpeningTag();
    if (open !== "open") return open === "self";
    const src = this.src;
    while (this.#i < this.#n) {
      const c = src.charCodeAt(this.#i);
      if (c === 123 /* { */) {
        this.#i++;
        this.#code(true);
      } else if (c === 60 /* < */) {
        if (src.charCodeAt(this.#i + 1) === 47 /* / */) {
          const end = src.indexOf(">", this.#i);
          if (end < 0) return false;
          this.#i = end + 1;
          return true;
        }
        if (!this.#jsxElement()) return false;
      } else {
        this.#i++; // JSX text
      }
    }
    return false;
  }

  /** `<name attrs…>` (`"open"`), `<name attrs…/>` (`"self"`), or `<>`; undefined when it is not JSX. */
  #jsxOpeningTag(): "open" | "self" | undefined {
    const src = this.src;
    this.#i++; // <
    this.#skipSpace();
    if (src.charCodeAt(this.#i) === 62 /* > */) {
      this.#i++;
      return "open";
    }
    const nameChar = (c: number) => isIdPart(c) || c === 46 /* . */ || c === 58 /* : */ || c === 45 /* - */;
    if (!isIdStart(src.charCodeAt(this.#i))) return undefined;
    while (this.#i < this.#n && nameChar(src.charCodeAt(this.#i))) this.#i++;
    this.#skipSpace();
    // `<T,>(…) =>` and `<T extends U>(…) =>` are TypeScript generics, not JSX.
    if (src.charCodeAt(this.#i) === 44 /* , */ || /^extends\b/.test(src.slice(this.#i, this.#i + 8))) {
      return undefined;
    }
    while (this.#i < this.#n) {
      this.#skipSpace();
      const c = src.charCodeAt(this.#i);
      if (c === 47 /* / */ && src.charCodeAt(this.#i + 1) === 62) {
        this.#i += 2;
        return "self";
      } else if (c === 62 /* > */) {
        this.#i++;
        return "open";
      } else if (c === 123 /* { */) {
        this.#i++;
        this.#code(true);
      } else if (c === 34 || c === 39) {
        // Attribute strings have no escapes in JSX.
        const end = src.indexOf(src[this.#i]!, this.#i + 1);
        if (end < 0) return undefined;
        this.#i = end + 1;
      } else if (c === 60 /* < */) {
        if (!this.#jsxElement()) return undefined;
      } else if (nameChar(c) || c === 61 /* = */) {
        this.#i++;
      } else {
        return undefined;
      }
    }
    return undefined;
  }
}

/**
 * String literals in import positions: `from "x"`, `import "x"`,
 * `import("x"…)` and ``import(`x`)``. See `ImportLexer`.
 */
export function findImportLiterals(src: string, options: LexOptions = {}): ImportLiteral[] {
  return new ImportLexer(src, options.jsx ?? false).run().literals;
}

/** Every `import(…)` call, and whether its argument is a single literal. */
export function findDynamicImportCalls(src: string, options: LexOptions = {}): DynamicImportCall[] {
  return new ImportLexer(src, options.jsx ?? false).run().calls;
}

const transpilers = new Map<ScriptLoader, Bun.Transpiler>();

/** The specifiers `source` really imports (static, dynamic with a literal, re-exports). */
export function scanImportedSpecifiers(source: string, loader: ScriptLoader): Set<string> {
  let t = transpilers.get(loader);
  if (!t) {
    t = new Bun.Transpiler({ loader });
    transpilers.set(loader, t);
  }
  return new Set(t.scanImports(source).map((imp) => imp.path));
}

export interface RewriteOptions {
  /**
   * Replacement for the `import(` of each dynamic import whose argument is
   * not a literal (which cannot be resolved ahead of time), e.g. a call of a
   * resolving helper: `helper("/importer.ts", `. Left alone when unset.
   */
  dynamicImport?: string;
}

/**
 * Rewrites `source`'s import specifiers through `resolve` (specifier →
 * replacement specifier, or undefined to keep it). Returns undefined when
 * nothing changes, including when `source` does not parse (Bun reports the
 * error when it loads the original). Synchronous unless `resolve` returns a
 * promise.
 */
export function rewriteImports(
  source: string,
  loader: ScriptLoader,
  resolve: (specifier: string) => MaybePromise<string | undefined>,
  options: RewriteOptions = {},
): MaybePromise<string | undefined> {
  let imported: Set<string>;
  try {
    imported = scanImportedSpecifiers(source, loader);
  } catch {
    return undefined;
  }
  const lexer = new ImportLexer(source, loader === "tsx" || loader === "jsx").run();
  const literals = lexer.literals.filter((l) => l.value !== undefined && imported.has(l.value));
  const calls = options.dynamicImport === undefined ? [] : lexer.calls.filter((c) => !c.literal);
  if (literals.length === 0 && calls.length === 0) return undefined;

  const resolved = new Map<string, MaybePromise<string | undefined>>();
  let pending = false;
  for (const l of literals) {
    const spec = l.value!;
    if (resolved.has(spec)) continue;
    const r = resolve(spec);
    if (r instanceof Promise) pending = true;
    resolved.set(spec, r);
  }

  const apply = (map: Map<string, string | undefined>): string | undefined => {
    const edits: { start: number; end: number; text: string }[] = [];
    for (const l of literals) {
      const to = map.get(l.value!);
      if (to !== undefined && to !== l.value) edits.push({ start: l.start, end: l.end, text: JSON.stringify(to) });
    }
    for (const c of calls) edits.push({ start: c.start, end: c.end, text: options.dynamicImport! });
    if (edits.length === 0) return undefined;
    edits.sort((a, b) => a.start - b.start);
    let out = "";
    let last = 0;
    for (const e of edits) {
      // A replaced span with line breaks (continuations, comments) keeps its line count.
      const newlines = source.slice(e.start, e.end).split("\n").length - 1;
      out += source.slice(last, e.start) + e.text + "\n".repeat(newlines);
      last = e.end;
    }
    return out + source.slice(last);
  };

  if (!pending) return apply(resolved as Map<string, string | undefined>);
  const keys = [...resolved.keys()];
  return Promise.all(resolved.values()).then((vals) => apply(new Map(keys.map((k, i) => [k, vals[i]]))));
}
