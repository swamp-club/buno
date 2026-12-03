// Deno namespace shape: descriptor rules for data members, lazily loaded
// accessors, getter-only members, exitCode, and the global binding.

import { assert, assertEquals, assertStrictEquals } from "./_assert.ts";

// deno-lint-ignore no-explicit-any
const ns = Deno as any;

function describe(key: PropertyKey) {
  const d = Object.getOwnPropertyDescriptor(Deno, key);
  if (!d) return undefined;
  return {
    kind: "value" in d ? "data" : "accessor",
    writable: d.writable,
    enumerable: d.enumerable,
    configurable: d.configurable,
    get: typeof d.get,
    set: typeof d.set,
  };
}

Deno.test("globalThis.Deno is non-writable, enumerable, configurable", () => {
  const d = Object.getOwnPropertyDescriptor(globalThis, "Deno")!;
  assertEquals([d.writable, d.enumerable, d.configurable], [false, true, true]);
});

Deno.test("plain members are writable, enumerable, configurable data properties", () => {
  for (const key of ["readFile", "env", "inspect", "errors", "build", "version", "FsFile", "SeekMode", "exit"]) {
    assertEquals(
      describe(key),
      { kind: "data", writable: true, enumerable: true, configurable: true, get: "undefined", set: "undefined" },
      key,
    );
  }
});

Deno.test("lazily loaded members are configurable getter/setter pairs", () => {
  for (const key of ["Command", "ChildProcess", "spawn", "spawnAndWait", "spawnAndWaitSync", "kill"]) {
    assertEquals(
      describe(key),
      { kind: "accessor", writable: undefined, enumerable: true, configurable: true, get: "function", set: "function" },
      key,
    );
  }
});

Deno.test("assigning a lazy member replaces it with a data property", () => {
  const original = Deno.Command;
  try {
    const replacement = function Replacement() {};
    ns.Command = replacement;
    assertStrictEquals(Deno.Command, replacement);
    assertEquals(describe("Command")?.kind, "data");
    assertEquals(describe("Command")?.writable, true);
  } finally {
    Object.defineProperty(Deno, "Command", { value: original, writable: true, enumerable: true, configurable: true });
  }
  assertStrictEquals(Deno.Command, original);
});

Deno.test("pid, ppid, noColor, args, mainModule are getter-only accessors", () => {
  for (const key of ["pid", "ppid", "noColor", "args", "mainModule"]) {
    const d = describe(key)!;
    assertEquals([d.kind, d.enumerable, d.configurable, d.get], ["accessor", true, true, "function"], key);
  }
  const pid = Deno.pid;
  ns.pid = 1;
  assertStrictEquals(Deno.pid, pid, "assigning pid is ignored");
});

Deno.test("Object.defineProperty can override args (Swamp CLI pattern)", () => {
  const original = Object.getOwnPropertyDescriptor(Deno, "args")!;
  try {
    Object.defineProperty(Deno, "args", { value: ["a", "b"], configurable: true });
    assertEquals(Deno.args, ["a", "b"]);
  } finally {
    Object.defineProperty(Deno, "args", original);
  }
});

Deno.test("exitCode is a non-enumerable, non-configurable accessor", () => {
  const d = Object.getOwnPropertyDescriptor(Deno, "exitCode")!;
  assertEquals([typeof d.get, typeof d.set, d.enumerable, d.configurable], ["function", "function", false, false]);
});

Deno.test("Deno.internal is a symbol keying an object", () => {
  assertStrictEquals(typeof ns.internal, "symbol");
  assertStrictEquals(ns.internal.toString(), "Symbol(Deno.internal)");
  assertStrictEquals(typeof ns[ns.internal], "object");
});

Deno.test("the namespace is extensible and not frozen", () => {
  assert(Object.isExtensible(Deno));
  assert(!Object.isFrozen(Deno));
});

Deno.test("Deno.version and Deno.build", () => {
  assertStrictEquals(Deno.version.deno, "2.9.8");
  assertEquals(Object.keys(Deno.version), ["deno", "v8", "typescript"]);
  const keys = Object.keys(Deno.build);
  assertEquals(keys.slice(0, 4), ["target", "arch", "os", "vendor"]);
  assert(keys.includes("standalone"));
  assertStrictEquals(Deno.build.standalone, false);
  assert(Deno.build.target.startsWith(`${Deno.build.arch}-`), Deno.build.target);
  if (Deno.build.os === "linux") {
    assert(/-unknown-linux-(gnu|musl)$/.test(Deno.build.target), Deno.build.target);
    assertStrictEquals(Deno.build.vendor, "unknown");
  }
});

Deno.test("Deno.noColor reflects NO_COLOR at startup", () => {
  // The differential runner sets NO_COLOR=1 for both runtimes.
  assertStrictEquals(Deno.noColor, true);
});

Deno.test("Permissions and PermissionStatus cannot be constructed", () => {
  for (const C of [Deno.Permissions, Deno.PermissionStatus]) {
    assertStrictEquals(C.length, 0);
    let message = "";
    try {
      // deno-lint-ignore no-explicit-any
      new (C as any)();
    } catch (e) {
      message = `${(e as Error).constructor.name}: ${(e as Error).message}`;
    }
    assertStrictEquals(message, "TypeError: Illegal constructor");
  }
});

Deno.test("FsFile cannot be constructed directly", () => {
  let message = "";
  try {
    // deno-lint-ignore no-explicit-any
    new (Deno.FsFile as any)(0, Symbol.for("Deno.internal.FsFile"));
  } catch (e) {
    message = `${(e as Error).constructor.name}: ${(e as Error).message}`;
  }
  assertStrictEquals(
    message,
    "TypeError: 'Deno.FsFile' cannot be constructed, use 'Deno.open()' or 'Deno.openSync()' instead",
  );
});
