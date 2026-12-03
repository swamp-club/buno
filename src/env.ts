/**
 * `Deno.env` backed by `process.env` (item 46 §3.2, §2.3 contract 1).
 *
 * Measured on Deno 2.9.8:
 * - A plain object (prototype `Object.prototype`) whose five methods are own
 *   writable/enumerable/configurable data properties, in Deno's key order
 *   (`get`, `toObject`, `set`, `has`, `delete`). Swamp redefines `get`,
 *   `has`, and `toObject` with `Object.defineProperty` (AsyncLocalStorage).
 * - Keys and values are coerced with `String()` (a symbol throws).
 * - `toObject()` returns a fresh null-prototype object.
 * - `get`/`has`/`set`: empty key → `TypeError("Key is an empty string.")`;
 *   a key containing `=` or NUL → `TypeError('Key contains invalid
 *   characters: "<debug>"')`. `delete` reports an empty key with the
 *   invalid-characters message.
 * - `set`: a value containing NUL → `TypeError('Value contains invalid
 *   characters: "<debug>"')`.
 * The quoted text is Rust's `{:?}` rendering of the string.
 */

export interface DenoEnv {
  get(key: string): string | undefined;
  toObject(): { [index: string]: string };
  set(key: string, value: string): void;
  has(key: string): boolean;
  delete(key: string): void;
}

/** Rust's `<str as Debug>::fmt`: the string in double quotes with escapes. */
export function rustDebugString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    switch (ch) {
      case "\0":
        out += "\\0";
        continue;
      case "\t":
        out += "\\t";
        continue;
      case "\n":
        out += "\\n";
        continue;
      case "\r":
        out += "\\r";
        continue;
      case '"':
        out += '\\"';
        continue;
      case "\\":
        out += "\\\\";
        continue;
    }
    // Control characters (C0, DEL, C1) and other non-printables are
    // `\u{hex}`; everything else prints as-is.
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || isUnassignedOrFormat(cp)) {
      out += `\\u{${cp.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  return out + '"';
}

function isUnassignedOrFormat(cp: number): boolean {
  // Best-effort subset of Rust's `is_printable` = false: format characters
  // (zero-width, bidi controls) and lone surrogates.
  return (
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    cp === 0xfeff ||
    (cp >= 0xd800 && cp <= 0xdfff)
  );
}

function checkKey(key: string, emptyMessage: boolean): void {
  if (key === "") {
    if (emptyMessage) throw new TypeError("Key is an empty string.");
    throw new TypeError(`Key contains invalid characters: ${rustDebugString(key)}`);
  }
  if (key.includes("=") || key.includes("\0")) {
    throw new TypeError(`Key contains invalid characters: ${rustDebugString(key)}`);
  }
}

// Windows environment names are case-insensitive. Bun's `process.env` is a
// case-insensitive proxy there, as is the OS block Deno reads.

function getEnv(key: string): string | undefined {
  const k = String(key);
  checkKey(k, true);
  // `process.env` inherits from Object.prototype: without the own-property
  // check, `get("toString")` would return a function.
  return Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
}

function setEnv(key: string, value: string): void {
  const k = String(key);
  const v = String(value);
  checkKey(k, true);
  if (v.includes("\0")) {
    throw new TypeError(`Value contains invalid characters: ${rustDebugString(v)}`);
  }
  process.env[k] = v;
}

function deleteEnv(key: string): void {
  const k = String(key);
  checkKey(k, false);
  delete process.env[k];
}

/** Creates a fresh `Deno.env` object (each namespace gets its own, so redefinitions do not leak). */
export function createEnv(): DenoEnv {
  return {
    get: getEnv,
    toObject(): { [index: string]: string } {
      // Deno builds the object from an op result: it has a null prototype.
      const result: { [index: string]: string } = Object.create(null);
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) result[k] = v;
      }
      return result;
    },
    set: setEnv,
    has(key: string): boolean {
      return getEnv(key) !== undefined;
    },
    delete: deleteEnv,
  };
}
