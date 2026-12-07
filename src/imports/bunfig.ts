/**
 * Minimal bunfig.toml editing: make sure `[install.scopes]` maps a scope
 * (normally `"@jsr"` → https://npm.jsr.io) while leaving every other byte
 * of the file alone. No TOML library: a small line lexer finds table
 * headers and key/value lines (skipping strings, comments and multi-line
 * arrays), and the entry is inserted where TOML allows it.
 */

export const JSR_REGISTRY = "https://npm.jsr.io";

interface TomlLine {
  /** Offset of the line's first character. */
  start: number;
  /** Offset of the newline that ends the line's last physical line (or text.length). */
  end: number;
  kind: "header" | "kv" | "other";
  /** header: the table path; kv: the table the line sits in. */
  table: string[];
  /** kv: the key path as written (relative to `table`). */
  key: string[];
  /** kv: the raw value text. */
  value: string;
}

class TomlError extends Error {}

function lineOf(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length;
}

/** Parses a dotted key at `i`; returns the path and the offset just past it. */
function parseKey(text: string, i: number): { path: string[]; end: number } {
  const path: string[] = [];
  for (;;) {
    while (text[i] === " " || text[i] === "\t") i++;
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"' && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      if (text[j] !== '"') throw new TomlError(`unterminated key at line ${lineOf(text, i)}`);
      const raw = text.slice(i, j + 1);
      try {
        path.push(JSON.parse(raw) as string);
      } catch {
        path.push(raw.slice(1, -1));
      }
      i = j + 1;
    } else if (c === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0 || text.slice(i, j).includes("\n")) throw new TomlError(`unterminated key at line ${lineOf(text, i)}`);
      path.push(text.slice(i + 1, j));
      i = j + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i, i + 256));
      if (!m) throw new TomlError(`expected a key at line ${lineOf(text, i)}`);
      path.push(m[0]);
      i += m[0].length;
    }
    while (text[i] === " " || text[i] === "\t") i++;
    if (text[i] !== ".") return { path, end: i };
    i++;
  }
}

/** Skips a value starting at `i`; returns the offset of the newline ending it (or text.length). */
function skipValue(text: string, i: number): number {
  let depth = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      const q = text.slice(i, i + 3);
      let j = i + 3;
      for (;;) {
        const k = text.indexOf(q, j);
        if (k < 0) throw new TomlError(`unterminated string at line ${lineOf(text, i)}`);
        if (q === '"""') {
          let bs = 0;
          while (text[k - 1 - bs] === "\\") bs++;
          if (bs % 2 === 1) {
            j = k + 1;
            continue;
          }
        }
        // A closing run can be up to five quotes long ("""a"""" ends after the 4th).
        let end = k + 3;
        while (text[end] === q[0] && end < k + 5) end++;
        i = end;
        break;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += c === '"' && text[j] === "\\" ? 2 : 1;
      if (text[j] !== c) throw new TomlError(`unterminated string at line ${lineOf(text, i)}`);
      i = j + 1;
      continue;
    }
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    else if (c === "\n" && depth <= 0) return i;
    i++;
  }
  return i;
}

function lex(text: string): TomlLine[] {
  const lines: TomlLine[] = [];
  let table: string[] = [];
  let i = 0;
  while (i < text.length) {
    const start = i;
    while (text[i] === " " || text[i] === "\t" || text[i] === "\r") i++;
    const c = text[i];
    if (c === undefined || c === "\n" || c === "#") {
      let end = text.indexOf("\n", i);
      if (end < 0) end = text.length;
      lines.push({ start, end, kind: "other", table, key: [], value: "" });
      i = end + 1;
      continue;
    }
    if (c === "[") {
      const array = text[i + 1] === "[";
      const { path, end: keyEnd } = parseKey(text, i + (array ? 2 : 1));
      const close = array ? "]]" : "]";
      if (!text.startsWith(close, keyEnd)) throw new TomlError(`bad table header at line ${lineOf(text, i)}`);
      let end = text.indexOf("\n", keyEnd);
      if (end < 0) end = text.length;
      table = path;
      lines.push({ start, end, kind: "header", table: path, key: [], value: "" });
      i = end + 1;
      continue;
    }
    const { path, end: keyEnd } = parseKey(text, i);
    if (text[keyEnd] !== "=") throw new TomlError(`expected "=" at line ${lineOf(text, keyEnd)}`);
    const end = skipValue(text, keyEnd + 1);
    lines.push({ start, end, kind: "kv", table, key: path, value: text.slice(keyEnd + 1, end).trim() });
    i = end + 1;
  }
  return lines;
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((s, i) => s === b[i]);
}

function startsWithPath(a: readonly string[], prefix: readonly string[]): boolean {
  return a.length >= prefix.length && prefix.every((s, i) => s === a[i]);
}

function tomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

/**
 * Returns `text` (a bunfig.toml, or undefined for none) with
 * `[install.scopes] "<scope>" = "<url>"`. An existing entry for the scope
 * is kept as is, whatever its value (a mirror, or a table with a token).
 */
export function ensureBunfigScope(text: string | undefined, scope = "@jsr", url = JSR_REGISTRY): string {
  const entry = `${tomlKey(scope)} = ${JSON.stringify(url)}`;
  if (text === undefined || text.trim() === "") return `[install.scopes]\n${entry}\n`;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  let lines: TomlLine[];
  try {
    lines = lex(text);
  } catch (e) {
    if (e instanceof TomlError) throw new Error(`bunfig.toml: ${e.message}`);
    throw e;
  }
  const scopes = ["install", "scopes"];
  const target = [...scopes, scope];
  /** Inserts `content` as a new line after `line` (before its line terminator). */
  const insertAfter = (line: TomlLine, content: string) => {
    const at = text[line.end - 1] === "\r" ? line.end - 1 : line.end;
    return text.slice(0, at) + nl + content + text.slice(at);
  };

  let scopesHeader: TomlLine | undefined;
  let lastInScopesTable: TomlLine | undefined;
  let dotted: TomlLine | undefined;
  for (const line of lines) {
    if (line.kind === "header") {
      if (startsWithPath(line.table, target)) return text; // [install.scopes."@jsr"]
      if (samePath(line.table, scopes)) scopesHeader = lastInScopesTable = line;
      continue;
    }
    if (line.kind !== "kv") continue;
    const full = [...line.table, ...line.key];
    if (startsWithPath(full, target)) return text;
    if (samePath(line.table, scopes) && scopesHeader) lastInScopesTable = line;
    if (samePath(full, scopes)) {
      // scopes = { ... } inline table: add the entry inside the braces.
      const quoted = [JSON.stringify(scope), `'${scope}'`].map((q) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      if (new RegExp(`[{,]\\s*(?:${quoted.join("|")})\\s*[.=]`).test(line.value)) return text;
      if (line.value.includes("\n")) throw new Error(`bunfig.toml: add ${entry} to install.scopes by hand`);
      const raw = text.slice(line.start, line.end);
      const open = raw.indexOf("{", raw.indexOf("="));
      if (open < 0) throw new Error("bunfig.toml: install.scopes is not a table");
      const after = raw.slice(open + 1);
      const edited = raw.slice(0, open + 1) +
        (/^\s*\}/.test(after) ? ` ${entry} ${after.trimStart()}` : ` ${entry}, ${after.trimStart()}`);
      return text.slice(0, line.start) + edited + text.slice(line.end);
    }
    if (startsWithPath(full, scopes) && line.table.length < scopes.length) dotted = line;
    if (samePath(full, ["install"]) && line.value.startsWith("{")) {
      throw new Error(`bunfig.toml: install is an inline table; add ${entry} to install.scopes by hand`);
    }
  }
  if (lastInScopesTable) return insertAfter(lastInScopesTable, entry);
  if (dotted) {
    const rel = target.slice(dotted.table.length).map(tomlKey).join(".");
    return insertAfter(dotted, `${rel} = ${JSON.stringify(url)}`);
  }
  const sep = text.endsWith("\n") ? (text.endsWith(`${nl}${nl}`) ? "" : nl) : nl + nl;
  return `${text}${sep}[install.scopes]${nl}${entry}${nl}`;
}
