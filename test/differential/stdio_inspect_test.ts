// Deno.stdin/stdout/stderr, consoleSize, isatty, Deno.inspect, refTimer /
// unrefTimer, and Deno.permissions.

import { assert, assertEquals, assertRejects, assertStrictEquals, assertThrows, errorShape } from "./_assert.ts";
import { runScript } from "./_child.ts";

Deno.test("stdio objects: rids, prototypes, writable methods", () => {
  // deno-lint-ignore no-explicit-any
  const rid = (s: unknown) => (s as any).rid;
  assertEquals([rid(Deno.stdin), rid(Deno.stdout), rid(Deno.stderr)], [0, 1, 2]);
  assert(!(Deno.stdout instanceof Deno.FsFile));
  for (const s of [Deno.stdin, Deno.stdout, Deno.stderr]) {
    assertStrictEquals(typeof s.isTerminal, "function");
    assertStrictEquals(typeof s.close, "function");
  }
  assertStrictEquals(typeof Deno.stdin.read, "function");
  assertStrictEquals(typeof Deno.stdin.setRaw, "function");
  assertStrictEquals(typeof Deno.stdout.writeSync, "function");
});

Deno.test("stdout methods can be reassigned (Swamp's output capture)", () => {
  const original = Deno.stdout.writeSync;
  const captured: string[] = [];
  try {
    Deno.stdout.writeSync = (p: Uint8Array) => {
      captured.push(new TextDecoder().decode(p));
      return p.byteLength;
    };
    Deno.stdout.writeSync(new TextEncoder().encode("captured"));
  } finally {
    Deno.stdout.writeSync = original;
  }
  assertEquals(captured, ["captured"]);
  assert(!Object.hasOwn(Deno.stdout, "writeSync") || Deno.stdout.writeSync === original);
});

Deno.test("stdout/stderr write in a child, stdin reads piped input", async () => {
  const r = await runScript(`
    const enc = new TextEncoder();
    const n = Deno.stdout.writeSync(enc.encode("out"));
    await Deno.stderr.write(enc.encode("err"));
    console.log("", n, Deno.stdin.isTerminal(), Deno.stdout.isTerminal());
  `);
  assertEquals([r.code, r.stdout, r.stderr], [0, "out 3 false false\n", "err"]);
});

Deno.test("consoleSize without a terminal and isatty", () => {
  if (!Deno.stdin.isTerminal() && !Deno.stdout.isTerminal() && !Deno.stderr.isTerminal()) {
    assertEquals(errorShape(() => Deno.consoleSize()), [
      "Error",
      "Could not get console size: stdin, stdout, and stderr are not connected to a terminal",
    ]);
  }
  // deno-lint-ignore no-explicit-any
  const isatty = (Deno as any).isatty;
  if (typeof isatty === "function") {
    assertStrictEquals(isatty(9999), false);
  }
});

Deno.test("inspect: strings, objects, nesting", () => {
  assertStrictEquals(Deno.inspect("x"), '"x"');
  assertStrictEquals(Deno.inspect("it's"), `"it's"`);
  assertStrictEquals(Deno.inspect(`say "hi"`), `'say "hi"'`);
  assertStrictEquals(Deno.inspect("a\nb\x1b"), '"a\\nb\\x1b"');
  assertStrictEquals(Deno.inspect("a\nb", { escapeSequences: false }), '"a\nb"');
  assertStrictEquals(Deno.inspect({ a: 1, b: "two", c: [1, 2] }), '{ a: 1, b: "two", c: [ 1, 2 ] }');
  assertStrictEquals(Deno.inspect({ "a-b": 1 }), '{ "a-b": 1 }');
  assertStrictEquals(Deno.inspect(new Map([["k", 1]])), 'Map(1) { "k" => 1 }');
  assertStrictEquals(Deno.inspect(new Set([1])), "Set(1) { 1 }");
  assertStrictEquals(
    Deno.inspect([1, [2, [3, [4, [5, [6]]]]]]),
    "[\n  1,\n  [\n    2,\n    [ 3, [ 4, [ 5, [Array] ] ] ]\n  ]\n]",
  );
  assertStrictEquals(Deno.inspect({ a: { b: { c: { d: { e: 1 } } } } }, { depth: 1 }), "{ a: { b: [Object] } }");
  assertStrictEquals(Deno.inspect(null), "null");
  assertStrictEquals(Deno.inspect(undefined), "undefined");
  assertStrictEquals(Deno.inspect(Symbol("s")), "Symbol(s)");
  assertStrictEquals(Deno.inspect(10n), "10n");
  class Foo {
    x = 1;
  }
  assertStrictEquals(Deno.inspect(new Foo()), "Foo { x: 1 }");
});

// `trailingComma` with the options `@std/testing`'s snapshot `serialize` passes.
Deno.test("inspect: trailingComma", () => {
  const snap = {
    depth: Infinity,
    sorted: true,
    trailingComma: true,
    compact: false,
    iterableLimit: Infinity,
    strAbbreviateSize: Infinity,
    breakLength: Infinity,
    escapeSequences: false,
  };
  assertStrictEquals(
    Deno.inspect({ a: { b: 1 }, e: {}, l: [1, 2], m: new Map([["k", { x: 1 }]]), s: new Set([1]) }, snap),
    '{\n  a: {\n    b: 1,\n  },\n  e: {},\n  l: [\n    1,\n    2,\n  ],\n  m: Map(1) {\n    "k" => {\n      x: 1,\n    },\n  },' +
      "\n  s: Set(1) {\n    1,\n  },\n}",
  );
  assertStrictEquals(Deno.inspect([1, 2, 3, 4, 5], { ...snap, iterableLimit: 2 }), "[\n  1,\n  2,\n  ... 3 more items,\n]");
  assertStrictEquals(
    Deno.inspect({ c: Array.from({ length: 27 }, (_, i) => i + 1) }, { trailingComma: true }),
    "{\n  c: [\n     1,  2,  3,  4,  5,  6,  7,  8,\n     9, 10, 11, 12, 13, 14, 15, 16,\n" +
      "    17, 18, 19, 20, 21, 22, 23, 24,\n    25, 26, 27,\n  ],\n}",
  );
  assertStrictEquals(Deno.inspect({ a: 1 }, { trailingComma: true }), "{ a: 1 }");
  // A Map key that is an object closes with `} => value`.
  assertStrictEquals(
    Deno.inspect(new Map<unknown, unknown>([[{ a: 1 }, { b: 2 }], [[1], 3]]), snap),
    "Map(2) {\n  [\n    1,\n  ] => 3,\n  {\n    a: 1,\n  } => {\n    b: 2,\n  },\n}",
  );
  // Lines of strings printed with raw newlines are not taken for braces.
  assertStrictEquals(
    Deno.inspect({ a: { s: "x {\n  }\n]\n}", t: 1 }, z: "q [\n" }, snap),
    '{\n  a: {\n    s: "x {\n  }\n]\n}",\n    t: 1,\n  },\n  z: "q [\n",\n}',
  );
});

Deno.test("inspect: Deno.customInspect canary (Swamp secret redaction)", () => {
  class Secret {
    #value = "hunter2";
    [Symbol.for("Deno.customInspect")]() {
      return "Secret {}";
    }
    reveal() {
      return this.#value;
    }
  }
  const s = new Secret();
  assertStrictEquals(Deno.inspect(s), "Secret {}");
  assertStrictEquals(Deno.inspect({ a: s }), "{ a: Secret {} }");
  assert(!Deno.inspect([s]).includes("hunter2"));
});

Deno.test("inspect: customInspect receives inspect and options", () => {
  let gotInspect = false;
  let gotDepth: unknown;
  const obj = {
    [Symbol.for("Deno.customInspect")](inspect: unknown, options: { depth?: number }) {
      gotInspect = typeof inspect === "function";
      gotDepth = options.depth;
      return "custom";
    },
  };
  assertStrictEquals(Deno.inspect(obj, { depth: 7 }), "custom");
  assertStrictEquals(gotInspect, true);
  assertStrictEquals(gotDepth, 7);
});

Deno.test("inspect does not run proxy traps for custom-inspect symbols", () => {
  const touched: PropertyKey[] = [];
  const proxy = new Proxy({}, {
    get(_t, prop) {
      touched.push(prop);
      return undefined;
    },
  });
  Deno.inspect(proxy);
  assert(!touched.includes(Symbol.for("Deno.customInspect")));
});

Deno.test("refTimer / unrefTimer accept a timer id", async () => {
  const id = setTimeout(() => {}, 10);
  Deno.unrefTimer(id);
  Deno.refTimer(id);
  clearTimeout(id);
  const r = await runScript(`
    const id = setTimeout(() => console.log("not reached"), 5000);
    Deno.unrefTimer(id);
    console.log("exiting");
  `);
  assertEquals([r.code, r.stdout], [0, "exiting\n"]);
});

Deno.test("permissions: query/request/revoke default to granted", async () => {
  const status = await Deno.permissions.query({ name: "read" });
  assert(status instanceof Deno.PermissionStatus);
  assert(status instanceof EventTarget);
  assertEquals([status.state, status.partial], ["granted", false]);
  assertStrictEquals(Deno.permissions.querySync({ name: "env", variable: "HOME" }).state, "granted");
  assertStrictEquals((await Deno.permissions.request({ name: "net", host: "example.com" })).state, "granted");
  assertStrictEquals(Deno.permissions.requestSync({ name: "sys", kind: "hostname" }).state, "granted");
  assertStrictEquals(status.onchange, null);
});

Deno.test("permissions: descriptor validation", async () => {
  // deno-lint-ignore no-explicit-any
  const p = Deno.permissions as any;
  assertEquals(errorShape(() => p.querySync({ name: "nope" })), [
    "TypeError",
    'The provided value "nope" is not a valid permission name',
  ]);
  await assertRejects(() => p.query({ name: "nope" }), TypeError);
  // With the permission fully granted (deno test -A, buno's default), kinds
  // and hosts are not validated.
  assertStrictEquals(p.querySync({ name: "sys", kind: "nope" }).state, "granted");
  assertStrictEquals(p.querySync({ name: "net", host: "a b" }).state, "granted");
});

Deno.test("permissions: kinds and hosts are validated once revoked", async () => {
  const r = await runScript(`
    const p = Deno.permissions;
    p.revokeSync({ name: "sys" });
    p.revokeSync({ name: "net" });
    for (const d of [{ name: "sys", kind: "nope" }, { name: "net", host: "a b" }, { name: "net", host: "http://x" }]) {
      try { p.querySync(d); console.log("no error"); } catch (e) { console.log(e.constructor.name, e.message); }
    }
  `);
  assertStrictEquals(
    r.stdout,
    'TypeError unknown system info kind "nope"\n' +
      "URIError invalid host 'a b': invalid char found in FQDN\n" +
      "URIError invalid value 'http://x': URLs are not supported, only domains and IPs\n",
  );
});

Deno.test("permissions: revoke in a child changes the state", async () => {
  const r = await runScript(`
    const s = await Deno.permissions.revoke({ name: "write" });
    console.log(s.state, Deno.permissions.querySync({ name: "write" }).state);
  `);
  assertEquals([r.code, r.stdout], [0, "prompt prompt\n"]);
});
