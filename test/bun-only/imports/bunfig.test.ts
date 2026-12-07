// ensureBunfigScope: a minimal bunfig.toml edit that keeps everything else.

import { describe, expect, test } from "bun:test";
import { ensureBunfigScope } from "../../../src/imports/mod.ts";

const ENTRY = '"@jsr" = "https://npm.jsr.io"';

describe("ensureBunfigScope", () => {
  test("creates the table in a new or empty file", () => {
    expect(ensureBunfigScope(undefined)).toBe(`[install.scopes]\n${ENTRY}\n`);
    expect(ensureBunfigScope("  \n")).toBe(`[install.scopes]\n${ENTRY}\n`);
  });

  test("appends a table after unrelated content", () => {
    const text = '# comment\n[test]\nroot = "test"\n';
    expect(ensureBunfigScope(text)).toBe(`${text}\n[install.scopes]\n${ENTRY}\n`);
    expect(ensureBunfigScope('[test]\nroot = "x"')).toBe(`[test]\nroot = "x"\n\n[install.scopes]\n${ENTRY}\n`);
  });

  test("adds the key to an existing [install.scopes] table, after its last entry", () => {
    const text = '[install]\nexact = true\n\n[install.scopes]\n"@org" = "https://r.example"\n\n[run]\nbun = true\n';
    expect(ensureBunfigScope(text)).toBe(
      `[install]\nexact = true\n\n[install.scopes]\n"@org" = "https://r.example"\n${ENTRY}\n\n[run]\nbun = true\n`,
    );
    expect(ensureBunfigScope("[install.scopes]\n")).toBe(`[install.scopes]\n${ENTRY}\n`);
    expect(ensureBunfigScope("[ install . scopes ] # c")).toBe(`[ install . scopes ] # c\n${ENTRY}`);
  });

  test("keeps an existing @jsr entry, whatever its value", () => {
    for (
      const text of [
        `[install.scopes]\n${ENTRY}\n`,
        "[install.scopes]\n'@jsr' = \"https://mirror.example\"\n",
        '[install.scopes]\n"@jsr" = { url = "https://x", token = "t" }\n',
        '[install.scopes."@jsr"]\nurl = "https://x"\n',
        '[install]\nscopes."@jsr" = "https://x"\n',
        'install.scopes."@jsr" = "https://x"\n',
        '[install]\nscopes = { "@jsr" = "https://x" }\n',
      ]
    ) {
      expect(ensureBunfigScope(text)).toBe(text);
    }
  });

  test("inline tables and dotted keys get the entry in the same form", () => {
    expect(ensureBunfigScope('[install]\nscopes = { "@a" = "https://a" }\n')).toBe(
      `[install]\nscopes = { ${ENTRY}, "@a" = "https://a" }\n`,
    );
    expect(ensureBunfigScope("[install]\nscopes = {}\n")).toBe(`[install]\nscopes = { ${ENTRY} }\n`);
    expect(ensureBunfigScope('[install]\nscopes."@a" = "https://a"\nexact = true\n')).toBe(
      `[install]\nscopes."@a" = "https://a"\nscopes."@jsr" = "https://npm.jsr.io"\nexact = true\n`,
    );
    expect(ensureBunfigScope('install.scopes."@a" = "https://a"\n')).toBe(
      `install.scopes."@a" = "https://a"\ninstall.scopes."@jsr" = "https://npm.jsr.io"\n`,
    );
  });

  test("ignores look-alikes inside strings, comments and multi-line values", () => {
    const text = [
      '# [install.scopes] "@jsr" = "x"',
      "[test]",
      "preload = [",
      '  "./a.ts", # "@jsr" = "nope"',
      '  "[install.scopes]",',
      "]",
      'note = """',
      "[install.scopes]",
      '"@jsr" = "inside a string"',
      '"""',
      "",
    ].join("\n");
    expect(ensureBunfigScope(text)).toBe(`${text}\n[install.scopes]\n${ENTRY}\n`);
  });

  test("keeps CRLF line endings", () => {
    expect(ensureBunfigScope('[install.scopes]\r\n"@a" = "https://a"\r\n')).toBe(
      `[install.scopes]\r\n"@a" = "https://a"\r\n${ENTRY}\r\n`,
    );
  });

  test("custom scope and registry", () => {
    expect(ensureBunfigScope(undefined, "@jsr", "http://127.0.0.1:1/")).toBe(
      '[install.scopes]\n"@jsr" = "http://127.0.0.1:1/"\n',
    );
  });

  test("every result is valid TOML with the scope (Bun.TOML.parse)", () => {
    for (
      const text of [
        undefined,
        '[test]\nroot = "x"',
        '[install]\nexact = true\n[install.scopes]\n"@a" = "https://a"\n[run]\nbun = true\n',
        '[install]\nscopes = { "@a" = "https://a" }\n',
        "[install]\nscopes = {}\n",
        '[install]\nscopes."@a" = "https://a"\nexact = true\n',
        'install.scopes."@a" = "https://a"\n',
        '[install.scopes."@org"]\nurl = "https://o"\n',
      ]
    ) {
      const parsed = Bun.TOML.parse(ensureBunfigScope(text)) as { install: { scopes: Record<string, unknown> } };
      expect(parsed.install.scopes["@jsr"]).toBe("https://npm.jsr.io");
    }
  });

  test("malformed TOML throws", () => {
    expect(() => ensureBunfigScope("[install\n")).toThrow(/bunfig\.toml/);
    expect(() => ensureBunfigScope('a = "unterminated\n')).toThrow(/bunfig\.toml/);
  });
});
