// Deno.env: shape, round trips, coercion, validation messages, and
// redefinability (Swamp's AsyncLocalStorage-backed env).

import { assert, assertEquals, assertStrictEquals, errorShape } from "./_assert.ts";

const KEY = "BUNO_DIFF_ENV_TEST";

Deno.test("Deno.env has five own writable, configurable methods", () => {
  assertEquals(Object.keys(Deno.env).sort(), ["delete", "get", "has", "set", "toObject"]);
  for (const k of ["get", "set", "has", "delete", "toObject"]) {
    const d = Object.getOwnPropertyDescriptor(Deno.env, k)!;
    assertStrictEquals(typeof d.value, "function", k);
    assertEquals([d.writable, d.configurable], [true, true], k);
  }
});

Deno.test("set/get/has/delete round trip", () => {
  assertStrictEquals(Deno.env.get(KEY), undefined);
  assertStrictEquals(Deno.env.has(KEY), false);
  Deno.env.set(KEY, "value");
  assertStrictEquals(Deno.env.get(KEY), "value");
  assertStrictEquals(Deno.env.has(KEY), true);
  assertStrictEquals(Deno.env.toObject()[KEY], "value");
  Deno.env.delete(KEY);
  assertStrictEquals(Deno.env.get(KEY), undefined);
  assertStrictEquals(Deno.env.has(KEY), false);
  assert(!(KEY in Deno.env.toObject()));
  // Deleting a missing key is not an error.
  Deno.env.delete(KEY);
});

Deno.test("set stringifies keys and values", () => {
  // deno-lint-ignore no-explicit-any
  Deno.env.set(KEY, 42 as any);
  assertStrictEquals(Deno.env.get(KEY), "42");
  Deno.env.set(KEY, "");
  assertStrictEquals(Deno.env.get(KEY), "");
  assertStrictEquals(Deno.env.has(KEY), true);
  Deno.env.delete(KEY);
});

Deno.test("toObject returns a fresh null-prototype object", () => {
  const a = Deno.env.toObject();
  const b = Deno.env.toObject();
  assert(a !== b);
  assertStrictEquals(Object.getPrototypeOf(a), null);
});

Deno.test("key validation messages", () => {
  assertEquals(errorShape(() => Deno.env.get("")), ["TypeError", "Key is an empty string."]);
  assertEquals(errorShape(() => Deno.env.has("")), ["TypeError", "Key is an empty string."]);
  assertEquals(errorShape(() => Deno.env.set("", "x")), ["TypeError", "Key is an empty string."]);
  assertEquals(errorShape(() => Deno.env.delete("")), ["TypeError", 'Key contains invalid characters: ""']);
  assertEquals(errorShape(() => Deno.env.get("a=b")), ["TypeError", 'Key contains invalid characters: "a=b"']);
  assertEquals(errorShape(() => Deno.env.set("a=b", "x")), ["TypeError", 'Key contains invalid characters: "a=b"']);
  assertEquals(errorShape(() => Deno.env.get("a\0b")), ["TypeError", 'Key contains invalid characters: "a\\0b"']);
});

Deno.test("value validation message", () => {
  assertEquals(
    errorShape(() => Deno.env.set(KEY, "a\0b")),
    ["TypeError", 'Value contains invalid characters: "a\\0b"'],
  );
  assertStrictEquals(Deno.env.has(KEY), false);
});

Deno.test("Deno.env methods can be redefined (AsyncLocalStorage pattern)", () => {
  const original = Object.getOwnPropertyDescriptor(Deno.env, "get")!;
  try {
    Object.defineProperty(Deno.env, "get", {
      value: (k: string) => (k === KEY ? "scoped" : undefined),
      writable: true,
      configurable: true,
    });
    assertStrictEquals(Deno.env.get(KEY), "scoped");
  } finally {
    Object.defineProperty(Deno.env, "get", original);
  }
  assertStrictEquals(Deno.env.get(KEY), undefined);
});
