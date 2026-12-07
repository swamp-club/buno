/**
 * Minimal JSONC parser for `deno.jsonc` (and `deno.json`, which Deno also
 * reads leniently): JSON plus `//` line comments, `/* *\/` block comments,
 * and trailing commas in arrays and objects. A leading BOM is skipped.
 *
 * String contents are never touched: `"//"` inside a string stays as-is, and
 * escapes are decoded exactly as `JSON.parse` decodes them. Malformed input
 * throws a `SyntaxError` naming the character offset.
 */

export function parseJsonc(text: string): unknown {
  const p = new Parser(text);
  p.skipTrivia();
  const value = p.value();
  p.skipTrivia();
  if (p.pos < text.length) p.fail("unexpected trailing content");
  return value;
}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

class Parser {
  pos = 0;
  constructor(readonly text: string) {
    if (text.charCodeAt(0) === 0xfeff) this.pos = 1;
  }

  fail(message: string, at = this.pos): never {
    const found = at < this.text.length ? JSON.stringify(this.text[at]) : "end of input";
    throw new SyntaxError(`JSONC: ${message} at offset ${at} (found ${found})`);
  }

  skipTrivia(): void {
    const t = this.text;
    while (this.pos < t.length) {
      const c = t.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0xfeff) {
        this.pos++;
      } else if (c === 0x2f /* / */ && t[this.pos + 1] === "/") {
        const nl = t.indexOf("\n", this.pos + 2);
        this.pos = nl < 0 ? t.length : nl + 1;
      } else if (c === 0x2f && t[this.pos + 1] === "*") {
        const end = t.indexOf("*/", this.pos + 2);
        if (end < 0) this.fail("unterminated block comment");
        this.pos = end + 2;
      } else {
        break;
      }
    }
  }

  value(): unknown {
    const t = this.text;
    const c = t[this.pos];
    switch (c) {
      case "{":
        return this.object();
      case "[":
        return this.array();
      case '"':
        return this.string();
      case "t":
        return this.literal("true", true);
      case "f":
        return this.literal("false", false);
      case "n":
        return this.literal("null", null);
    }
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) {
      NUMBER.lastIndex = this.pos;
      const m = NUMBER.exec(t);
      if (!m) this.fail("invalid number");
      this.pos += m[0].length;
      return Number(m[0]);
    }
    return this.fail(c === undefined ? "unexpected end of input" : "unexpected character");
  }

  literal<T>(word: string, value: T): T {
    if (!this.text.startsWith(word, this.pos)) this.fail("unexpected character");
    this.pos += word.length;
    return value;
  }

  string(): string {
    STRING.lastIndex = this.pos;
    const m = STRING.exec(this.text);
    if (!m) this.fail("invalid string");
    this.pos += m[0].length;
    return JSON.parse(m[0]) as string;
  }

  array(): unknown[] {
    this.pos++; // [
    const out: unknown[] = [];
    this.skipTrivia();
    while (this.text[this.pos] !== "]") {
      out.push(this.value());
      this.skipTrivia();
      if (this.text[this.pos] === ",") {
        this.pos++;
        this.skipTrivia();
      } else if (this.text[this.pos] !== "]") {
        this.fail("expected ',' or ']'");
      }
    }
    this.pos++; // ]
    return out;
  }

  object(): Record<string, unknown> {
    this.pos++; // {
    const out: Record<string, unknown> = {};
    this.skipTrivia();
    while (this.text[this.pos] !== "}") {
      if (this.text[this.pos] !== '"') this.fail("expected a string key");
      const key = this.string();
      this.skipTrivia();
      if (this.text[this.pos] !== ":") this.fail("expected ':'");
      this.pos++;
      this.skipTrivia();
      // defineProperty so a "__proto__" key is an own property, as in JSON.parse.
      Object.defineProperty(out, key, { value: this.value(), writable: true, enumerable: true, configurable: true });
      this.skipTrivia();
      if (this.text[this.pos] === ",") {
        this.pos++;
        this.skipTrivia();
      } else if (this.text[this.pos] !== "}") {
        this.fail("expected ',' or '}'");
      }
    }
    this.pos++; // }
    return out;
  }
}
