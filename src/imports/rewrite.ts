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
  /** The literal's value; undefined when it has escapes (left alone, unless `RewriteOptions.escapes`). */
  value: string | undefined;
  /** `import("…")` rather than a static import/export/side-effect import. */
  dynamic: boolean;
  /**
   * The import's `type` attribute, when it is written out with a string value:
   * `… from "x" with { type: "text" }`, `import("x", { with: { type: "text" } })`.
   */
  type?: string;
}

/** An `import(…)` call (never a method that is merely named `import`). */
export interface DynamicImportCall {
  /** Offset of `import`. */
  start: number;
  /** Offset just past the `(`. */
  end: number;
  /**
   * Whether its specifier is a single string literal (or a template literal
   * without substitutions): `import("a")`, `import("a", options)`, but not
   * `import("a" + b)`.
   */
  literal: boolean;
}

export interface LexOptions {
  /** Parse JSX (for `.tsx` / `.jsx` modules), so JSX text is never mistaken for code. */
  jsx?: boolean;
  /** Also record the literal of each `require("x")` call, as a dynamic import's. */
  require?: boolean;
}

interface Token {
  type: "id" | "punct" | "str" | "num" | "tmpl" | "regex";
  value: string;
  start: number;
  /** A `)` that closes the head of `if (…)`, `while (…)`, `for (…)` or `with (…)`: a statement, not an operand, follows. */
  statementHead?: boolean;
}

/** A literal just recorded in an import position. */
interface RecordedLiteral {
  literal: ImportLiteral;
  /** The `import(` call a dynamic literal is the first argument of. */
  call: DynamicImportCall | undefined;
}

/**
 * Progress through the import attributes after a literal: `with { key: "value" }`
 * (or the older `assert`), and in a call `, { with: { key: "value" } }`.
 * `expect` is what the next token must be for them to go on.
 */
interface AttributeScan {
  literal: ImportLiteral;
  expect: "clause" | "options" | "with" | "with:" | "{" | "key" | ":" | "value" | ",";
  /** The attribute whose value comes next. */
  key?: string;
}

/** The value of a closed string literal token without escapes. */
function stringValue(tok: Token): string | undefined {
  const raw = tok.value;
  const quote = raw[0];
  if (tok.type !== "str" || (quote !== '"' && quote !== "'")) return undefined;
  return raw.length < 2 || !raw.endsWith(quote) || raw.includes("\\") ? undefined : raw.slice(1, -1);
}

/** `scan` after `tok`: undefined once the attributes end or stop looking like attributes. */
function scanAttribute(scan: AttributeScan, tok: Token): AttributeScan | undefined {
  const { literal } = scan;
  const punct = tok.type === "punct" ? tok.value : undefined;
  const name = tok.type === "id" ? tok.value : stringValue(tok);
  const to = (expect: AttributeScan["expect"], key?: string): AttributeScan => ({ literal, expect, key });
  switch (scan.expect) {
    case "clause":
      if (literal.dynamic) return punct === "," ? to("options") : undefined;
      return tok.type === "id" && (name === "with" || name === "assert") ? to("{") : undefined;
    case "options":
      return punct === "{" ? to("with") : undefined;
    case "with":
      // Bun ignores `{ assert: … }` in a call.
      return name === "with" ? to("with:") : undefined;
    case "with:":
      return punct === ":" ? to("{") : undefined;
    case "{":
      return punct === "{" ? to("key") : undefined;
    case "key":
      return name === undefined ? undefined : to(":", name);
    case ":":
      return punct === ":" ? to("value", scan.key) : undefined;
    case "value": {
      const value = stringValue(tok);
      if (value === undefined) return undefined;
      if (scan.key === "type") literal.type = value;
      return to(",");
    }
    case ",":
      return punct === "," ? to("key") : undefined;
  }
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

/** Keywords whose parenthesized head is followed by a statement, so a `/` after its `)` starts a regex. */
const STATEMENT_HEADS = new Set(["if", "while", "for", "with"]);

/** Words that, right before `import(`, make it the definition of a method named `import`. */
const METHOD_MODIFIERS = new Set([
  "async",
  "static",
  "get",
  "set",
  "public",
  "private",
  "protected",
  "readonly",
  "override",
  "abstract",
  "declare",
  "accessor",
]);

/** `.` or the `#` of a private name: the `import` after it is a property (`a.import(x)`, `this.#import(x)`). */
function isMemberAccess(tok: Token | undefined): boolean {
  return tok?.type === "punct" && (tok.value === "." || tok.value === "#");
}

/** True when a `/` (or a JSX `<`) after `prev` starts an expression rather than being an operator. */
function expressionAllowed(prev: Token | undefined): boolean {
  if (!prev) return true;
  switch (prev.type) {
    case "id":
      return REGEX_AFTER_KEYWORD.has(prev.value);
    case "punct":
      if (prev.value === ")") return prev.statementHead === true;
      return prev.value !== "]" && prev.value !== "}";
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
 *
 * Two things that only look like a literal dynamic import are told apart by
 * the token that follows: `import("a" + b)` (the literal is part of a
 * computed specifier) and `import(a) { … }` / `import(a: string): T;` (a
 * method named `import`, in a class, object literal or interface).
 *
 * The tokens after a literal also give its `type` import attribute, when one
 * is written out (see `AttributeScan`).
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
  /** Open `(`s, innermost last: the `import(` call each one starts, if any. */
  #parens: (DynamicImportCall | undefined)[] = [];
  /** Open `(`s, innermost last: whether each one starts the head of `if` / `while` / `for` / `with`. */
  #heads: boolean[] = [];
  /** The token before each call's `import`. */
  readonly #before = new Map<DynamicImportCall, Token | undefined>();
  /** The `import(…)` whose `)` was the last token; the next token tells a call from a method definition. */
  #closed: DynamicImportCall | undefined;
  /**
   * The literal recorded by the last token. The next token tells whether an
   * `import(` argument is the whole specifier, and starts the attributes.
   */
  #recorded: RecordedLiteral | undefined;
  #attributes: AttributeScan | undefined;

  constructor(private readonly src: string, private readonly jsx: boolean, private readonly require = false) {
    this.#n = src.length;
  }

  run(): this {
    // A `#!` line is not code.
    if (this.src.startsWith("#!")) {
      const nl = this.src.indexOf("\n");
      this.#i = nl < 0 ? this.#n : nl;
    }
    this.#code(false);
    return this;
  }

  #push(tok: Token): void {
    const recorded = this.#recorded;
    if (recorded) {
      this.#recorded = undefined;
      const { literal, call } = recorded;
      // `import("a" + b)`, `import("a".concat(b))`: the literal is not the specifier.
      // A TypeScript cast (`"a" as string`, `"a"!`) leaves it one, as Bun's scanImports sees it.
      const whole = !literal.dynamic || (tok.type === "punct"
        ? tok.value === ")" || tok.value === "," || tok.value === "!"
        : tok.type === "id" && (tok.value === "as" || tok.value === "satisfies"));
      if (whole) {
        this.#attributes = { literal, expect: "clause" };
      } else {
        const at = this.literals.lastIndexOf(literal);
        if (at >= 0) this.literals.splice(at, 1);
        if (call) call.literal = false;
      }
    }
    if (this.#attributes) this.#attributes = scanAttribute(this.#attributes, tok);
    const closed = this.#closed;
    if (closed) {
      this.#closed = undefined;
      if (this.#isMethod(closed, tok)) {
        const at = this.calls.lastIndexOf(closed);
        if (at >= 0) this.calls.splice(at, 1);
      }
    }
    this.#t3 = this.#t2;
    this.#t2 = this.#t1;
    this.#t1 = tok;
  }

  /**
   * Whether `call`, followed by `next`, is the definition (or TypeScript
   * signature) of a method named `import` rather than a dynamic import.
   */
  #isMethod(call: DynamicImportCall, next: Token): boolean {
    const before = this.#before.get(call);
    if (before?.type === "id" && METHOD_MODIFIERS.has(before.value)) return true;
    if (next.type !== "punct") return false;
    if (next.value === "{") return true;
    // `import(a: string): T` as a member of a class, an interface or an object
    // literal. In an expression `import(a)` is followed by `:` only as the
    // middle of `c ? … : …`, where an operator or an expression keyword
    // (`?`, `:`, `=>`, `await`) comes before it; a member follows `{`, `;`,
    // `}`, `,`, a decorator, or a member that ended without a semicolon.
    if (next.value !== ":" || !before) return false;
    if (before.type === "punct") return "{;},)]".includes(before.value);
    return before.type !== "id" || !REGEX_AFTER_KEYWORD.has(before.value);
  }

  /** Whether the next literal is the argument of an `import(` call; `undefined` when it is in no import position. */
  #importPosition(): boolean | undefined {
    const t1 = this.#t1;
    const t2 = this.#t2;
    if (t1?.type === "id" && (t1.value === "from" || t1.value === "import") && !isMemberAccess(t2)) return false;
    if (t1?.value === "(" && t2?.type === "id" && !isMemberAccess(this.#t3)) {
      if (t2.value === "import" || (this.require && t2.value === "require")) return true;
    }
    return undefined;
  }

  /**
   * Records a literal in an import position. It returns what `#recorded` must
   * hold once the literal's own token has been pushed, so the tokens after it
   * can confirm (or undo) the record and give its attributes.
   */
  #record(start: number, end: number, value: string | undefined, dynamic: boolean): RecordedLiteral {
    const literal: ImportLiteral = { start, end, value, dynamic };
    this.literals.push(literal);
    const call = dynamic ? this.#parens.at(-1) : undefined;
    if (call) call.literal = true;
    return { literal, call };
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
        let closed: DynamicImportCall | undefined;
        let statementHead = false;
        if (c === 40 /* ( */) {
          let call: DynamicImportCall | undefined;
          if (t1?.type === "id" && t1.value === "import" && !isMemberAccess(this.#t2)) {
            call = { start: t1.start, end: i + 1, literal: false };
            this.calls.push(call);
            this.#before.set(call, this.#t2);
          }
          this.#parens.push(call);
          const head = t1?.type === "id" && t1.value === "await" && this.#t2?.value === "for" ? this.#t2 : t1;
          this.#heads.push(
            head?.type === "id" && STATEMENT_HEADS.has(head.value) &&
              !isMemberAccess(head === t1 ? this.#t2 : this.#t3),
          );
        } else if (c === 41 /* ) */) {
          closed = this.#parens.pop();
          statementHead = this.#heads.pop() ?? false;
        }
        // `if (a) /re/.test(s)`: a `/` after such a `)` starts a regular expression.
        this.#push({ type: "punct", value: src[i]!, start: i, ...(statementHead ? { statementHead } : {}) });
        this.#closed = closed;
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
    const recorded = dynamic !== undefined && closed
      ? this.#record(start, j, escaped ? undefined : raw.slice(1, -1), dynamic)
      : undefined;
    this.#push({ type: "str", value: raw, start });
    this.#recorded = recorded;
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
    const recorded = dynamic && closed && !substitutions
      ? this.#record(start, this.#i, escaped ? undefined : src.slice(start + 1, this.#i - 1), true)
      : undefined;
    this.#push({ type: "tmpl", value: "`", start });
    this.#recorded = recorded;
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
      parens: [...this.#parens],
      closed: this.#closed,
      recorded: this.#recorded,
      attributes: this.#attributes,
    };
    if (this.#jsxElement()) {
      this.#push({ type: "str", value: "<jsx>", start: save.i });
      return true;
    }
    this.#i = save.i;
    this.#t1 = save.t1;
    this.#t2 = save.t2;
    this.#t3 = save.t3;
    this.literals.length = Math.min(this.literals.length, save.literals);
    this.calls.length = Math.min(this.calls.length, save.calls);
    this.#parens = save.parens;
    this.#closed = save.closed;
    this.#recorded = save.recorded;
    this.#attributes = save.attributes;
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

/**
 * Import attribute types that Bun (1.4) loads as something other than a
 * script, whatever the file's extension. With any other `type` a script
 * stays a module.
 */
export const NON_SCRIPT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "file",
  "json",
  "jsonc",
  "json5",
  "toml",
  "yaml",
  "md",
  "xml",
  "html",
  "css",
  "sqlite",
  "wasm",
  "napi",
  "sh",
  "base64",
  "dataurl",
]);

/**
 * For each specifier `src` writes as a literal in an import position: the
 * `type` attribute every such import of it carries, or undefined when they
 * have none or do not agree (`import a from "x"` next to
 * `import b from "x" with { type: "text" }`).
 */
export function importTypeAttributes(src: string, options: LexOptions = {}): Map<string, string | undefined> {
  const types = new Map<string, string | undefined>();
  for (const l of findImportLiterals(src, options)) {
    if (l.value === undefined) continue;
    types.set(l.value, types.has(l.value) && types.get(l.value) !== l.type ? undefined : l.type);
  }
  return types;
}

const transpilers = new Map<ScriptLoader, Bun.Transpiler>();

function transpilerFor(loader: ScriptLoader): Bun.Transpiler {
  let t = transpilers.get(loader);
  if (!t) {
    t = new Bun.Transpiler({ loader });
    transpilers.set(loader, t);
  }
  return t;
}

/**
 * `source` with a leading `#!` line commented out (the length stays the
 * same): `Bun.Transpiler#scanImports` rejects the line Bun itself accepts
 * (`#!/usr/bin/env -S deno run`).
 */
function withoutHashbang(source: string): string {
  return source.startsWith("#!") ? `//${source.slice(2)}` : source;
}

/** The specifiers `source` really imports (static, dynamic with a literal, re-exports). */
export function scanImportedSpecifiers(source: string, loader: ScriptLoader): Set<string> {
  return new Set(transpilerFor(loader).scanImports(withoutHashbang(source)).map((imp) => imp.path));
}

/**
 * Whether `source` has an `import` / `export` statement that survives
 * transpiling (a type-only one does not). Throws when it does not parse.
 */
export function hasModuleSyntax(source: string, loader: ScriptLoader): boolean {
  const t = transpilerFor(loader);
  const text = withoutHashbang(source);
  return t.scan(text).exports.length > 0 || t.scanImports(text).some((i) => i.kind === "import-statement");
}

/**
 * Whether Bun's bundler takes `source` for an ES module even where it uses
 * `module` or `exports`: it has an `export` of any kind (`scan` lists neither
 * `export {}`, nor `export * from`, nor one of types only) or a top-level
 * `await`. A file with neither is CommonJS to it, `import`s or not. Bun's parser
 * (1.4.5) refuses a top-level `return` in exactly these. Throws when `source`
 * does not parse.
 */
function bundlesAsEsModule(source: string, loader: ScriptLoader): boolean {
  const t = transpilerFor(loader);
  const text = withoutHashbang(source);
  t.scan(text);
  try {
    t.scan(`${text}\n;return;`);
    return false;
  } catch {
    return true;
  }
}

/**
 * `source` with `module` and `exports` declared (undefined) when it is an ES
 * module that asks whether it runs as CommonJS (`if (typeof exports !=
 * "undefined") module.exports = x;`, as ejs 4 does); undefined for any other
 * source. In an ES module both are undeclared, so Deno skips that branch.
 * Bun.build (1.4) instead takes them for its CommonJS wrapper's variables,
 * answers `true` and emits `module_x.exports = x` with no `module_x`, which
 * throws when the bundle loads. The declaration goes at the end (a `var` is
 * hoisted), so line numbers stay, and so do a `#!` line and directives
 * (`"use client"`), which count only as the first statements.
 *
 * `typeof module` alone Bun gets right, and a module that asks it keeps an
 * undeclared `module`: a bundle without any `import` or `export` may be run as
 * CommonJS, where a `var module` at its top level is the wrapper's, not undefined.
 */
export function withoutCommonJsGlobals(source: string, loader: ScriptLoader): string | undefined {
  const asks = (name: string) => new RegExp(`\\btypeof\\s*\\(?\\s*${name}\\b`).test(source);
  if (!asks("exports")) return undefined;
  try {
    // Any other file Bun wraps as CommonJS, where both exist.
    if (!bundlesAsEsModule(source, loader)) return undefined;
  } catch {
    return undefined;
  }
  const declare = (declaration: string) => `${source}\n${declaration}\n`;
  // One the module declares itself (`import module from …`, `function module() {}`)
  // is left alone: a `let` of that name does not parse there. (Bun's parser
  // accepts a `var` next to a function, which then throws when the bundle loads.)
  const undeclared = (asks("module") ? ["exports"] : ["module", "exports"]).filter((name) => {
    try {
      transpilerFor(loader).scan(withoutHashbang(declare(`let ${name};`)));
      return true;
    } catch {
      return false;
    }
  });
  return undeclared.length === 0 ? undefined : declare(`var ${undeclared.join(", ")};`);
}

export interface RewriteOptions {
  /**
   * Replacement for the `import(` of each dynamic import whose argument is
   * not a literal (which cannot be resolved ahead of time), e.g. a call of a
   * resolving helper: `helper("/importer.ts", `. Left alone when unset.
   */
  dynamicImport?: string;
  /** Rewrite the specifiers of `require("x")` calls too. */
  require?: boolean;
  /** Rewrite specifiers written with escapes (`"./\x61.ts"`) too. */
  escapes?: boolean;
}

const ESCAPE = /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[^]))/g;
const ESCAPED: Readonly<Record<string, string>> = {
  n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0",
  // Line continuations.
  "\n": "", "\r": "", "\r\n": "", "\u2028": "", "\u2029": "",
};

/** The string that `text`, a literal without its quotes, stands for. */
function unescaped(text: string): string {
  return text.replace(ESCAPE, (_, point?: string, unit?: string, byte?: string, other = "") => {
    const hex = point ?? unit ?? byte;
    return hex === undefined ? ESCAPED[other] ?? other : String.fromCodePoint(parseInt(hex, 16));
  });
}

/**
 * Rewrites `source`'s import specifiers through `resolve` (specifier →
 * replacement specifier, or undefined to keep it; `type` is the import's
 * `type` attribute, see `ImportLiteral`). Returns undefined when nothing
 * changes, including when `source` does not parse (Bun reports the error
 * when it loads the original). Synchronous unless `resolve` returns a
 * promise.
 */
export function rewriteImports(
  source: string,
  loader: ScriptLoader,
  resolve: (specifier: string, type?: string) => MaybePromise<string | undefined>,
  options: RewriteOptions = {},
): MaybePromise<string | undefined> {
  let imported: Set<string>;
  try {
    imported = scanImportedSpecifiers(source, loader);
  } catch {
    return undefined;
  }
  const lexer = new ImportLexer(source, loader === "tsx" || loader === "jsx", options.require).run();
  if (options.escapes) for (const l of lexer.literals) l.value ??= unescaped(source.slice(l.start + 1, l.end - 1));
  const literals = lexer.literals.filter((l) => l.value !== undefined && imported.has(l.value));
  // A literal with escapes that is left alone has its call resolved when it runs, like a computed one.
  const escaped = (c: DynamicImportCall) =>
    lexer.literals.find((l) => l.dynamic && l.start >= c.end)?.value === undefined;
  const calls = options.dynamicImport === undefined ? [] : lexer.calls.filter((c) => !c.literal || escaped(c));
  if (literals.length === 0 && calls.length === 0) return undefined;

  // One resolution per specifier and type attribute.
  const keyOf = (l: ImportLiteral) => JSON.stringify([l.value, l.type]);
  const resolved = new Map<string, MaybePromise<string | undefined>>();
  let pending = false;
  for (const l of literals) {
    const key = keyOf(l);
    if (resolved.has(key)) continue;
    const r = resolve(l.value!, l.type);
    if (r instanceof Promise) pending = true;
    resolved.set(key, r);
  }

  const apply = (map: Map<string, string | undefined>): string | undefined => {
    const edits: { start: number; end: number; text: string }[] = [];
    for (const l of literals) {
      const to = map.get(keyOf(l));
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

/** Whether `source` may write out import attributes: a cheap test before lexing it. (A comment can come before the `{`.) */
export function mayHaveImportAttributes(source: string): boolean {
  return /\b(?:with|assert)\b["'\s]*:?\s*(?:\{|\/[/*])/.test(source);
}

/**
 * The `type` attributes that the imports of each specifier `source` writes as a
 * literal carry (undefined for an import without one): more than one where the
 * module imports it in several ways (`import a from "x"` next to
 * `import b from "x" with { type: "text" }`). Empty when `source` writes out no
 * import attributes at all.
 */
export function importTypes(source: string, loader: ScriptLoader): Map<string, Set<string | undefined>> {
  const types = new Map<string, Set<string | undefined>>();
  if (!mayHaveImportAttributes(source)) return types;
  for (const l of findImportLiterals(source, { jsx: loader === "tsx" || loader === "jsx" })) {
    if (l.value !== undefined) types.set(l.value, (types.get(l.value) ?? new Set()).add(l.type));
  }
  return types;
}
