import { describe, expect, test } from "bun:test";
import { Deno, installDenoGlobal } from "../../src/index.ts";

describe("buno", () => {
  test("Deno.cwd() matches process.cwd()", () => {
    expect(Deno.cwd()).toBe(process.cwd());
  });

  test("Deno.env get/set/has/delete/toObject", () => {
    const key = "BUNO_TEST_VAR";
    Deno.env.delete(key);
    expect(Deno.env.has(key)).toBe(false);
    expect(Deno.env.get(key)).toBeUndefined();

    Deno.env.set(key, "hello");
    expect(Deno.env.has(key)).toBe(true);
    expect(Deno.env.get(key)).toBe("hello");
    expect(Deno.env.toObject()[key]).toBe("hello");

    Deno.env.delete(key);
    expect(Deno.env.has(key)).toBe(false);
  });

  test("Deno.args returns argv without runtime and script", () => {
    expect(Array.isArray(Deno.args)).toBe(true);
    expect(Deno.args).toEqual(Bun.argv.slice(2));
  });

  test("installDenoGlobal attaches Deno to globalThis", () => {
    const globalObj = globalThis as Record<string, unknown>;
    delete globalObj.Deno;

    const installed = installDenoGlobal();
    expect(installed).toBe(Deno);
    expect(globalObj.Deno).toBe(Deno);

    delete globalObj.Deno;
  });
});
