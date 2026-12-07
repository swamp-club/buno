// parseJsonc: JSON plus comments and trailing commas, strict elsewhere.

import { describe, expect, test } from "bun:test";
import { parseJsonc } from "../../../src/imports/jsonc.ts";

describe("parseJsonc", () => {
  test("parses plain JSON like JSON.parse", () => {
    const text = '{"a": [1, -2.5e3, true, false, null], "b": {"c": "d\\u0041\\n\\"q\\""}, "e": []}';
    expect(parseJsonc(text)).toEqual(JSON.parse(text));
  });

  test("skips line and block comments, and a BOM", () => {
    const text = `﻿// leading
{
  /* block
     comment */ "a": 1, // trailing
  "b": /* inline */ 2
}
// end`;
    expect(parseJsonc(text)).toEqual({ a: 1, b: 2 });
  });

  test("accepts trailing commas in objects and arrays", () => {
    expect(parseJsonc('{ "a": [1, 2, ], "b": { "c": 3, }, }')).toEqual({ a: [1, 2], b: { c: 3 } });
  });

  test("leaves comment markers and escapes inside strings untouched", () => {
    expect(parseJsonc('{ "url": "https://x.dev/a//b", "c": "/* not */", "e": "\\\\/\\/" }')).toEqual({
      url: "https://x.dev/a//b",
      c: "/* not */",
      e: "\\//",
    });
  });

  test("a __proto__ key is an own property", () => {
    const v = parseJsonc('{ "__proto__": { "x": 1 } }') as Record<string, unknown>;
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(Object.hasOwn(v, "__proto__")).toBe(true);
  });

  test.each([
    ['{ "a": 1 "b": 2 }', 9],
    ["[1,,2]", 3],
    ["{ a: 1 }", 2],
    ['{ "a": 01 }', 8],
    ["{ \"a\": 'x' }", 7],
    ['{ "a": 1 } x', 11],
    ["/* open", 0],
    ["[1, 2", 5],
    ["", 0],
  ])("rejects %j with the offset (%d)", (text, offset) => {
    expect(() => parseJsonc(text)).toThrow(SyntaxError);
    expect(() => parseJsonc(text)).toThrow(`offset ${offset}`);
  });
});
