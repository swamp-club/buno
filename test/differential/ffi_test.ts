// Deno.dlopen and the Unsafe* FFI classes: symbol definitions, argument
// validation, result types, pointers, statics, nonblocking calls, callbacks,
// and Swamp's five symbol tables, each on its own platform. Only the
// platform C library is used (no compiled test library), so every case runs
// in CI on Linux, macOS and Windows.

// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects, assertStrictEquals, assertThrows, errorShape } from "./_assert.ts";

const os = Deno.build.os;
const posix = os !== "windows";
// A variable both runtimes pass through unchanged. Not PATH: on Windows, once
// Deno 2.9.8 has created %LOCALAPPDATA%\deno\node_compat_bin (any
// `deno test` that touches Node compat does), Deno.env's PATH gains that
// directory but the C runtime's copy, which getenv reads, does not.
const ENV_PROBE = os === "windows" ? "SystemRoot" : "HOME";
const LIBC = os === "windows" ? "ucrtbase.dll" : os === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
const LIBM = os === "linux" ? "libm.so.6" : LIBC;
const cString = (s: string) => new TextEncoder().encode(`${s}\0`);
const dl = Deno.dlopen as (path: any, symbols: any) => any;

const VARIANTS =
  "expected one of `void`, `bool`, `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `usize`, `isize`, `f32`, `f64`, `pointer`, `buffer`, `function`, `struct`";

function openLibc() {
  return Deno.dlopen(LIBC, {
    strlen: { parameters: ["buffer"], result: "usize" },
    abs: { parameters: ["i32"], result: "i32" },
    llabs: { parameters: ["i64"], result: "i64" },
    getenv: { parameters: ["buffer"], result: "pointer" },
    abs_u8: { name: "abs", parameters: ["u8"], result: "u8" },
    abs_i8: { name: "abs", parameters: ["i8"], result: "i8" },
    abs_u16: { name: "abs", parameters: ["u16"], result: "u16" },
    abs_i16: { name: "abs", parameters: ["i16"], result: "i16" },
    abs_u32: { name: "abs", parameters: ["u32"], result: "u32" },
    abs_bool: { name: "abs", parameters: ["bool"], result: "i32" },
    llabs_u64: { name: "llabs", parameters: ["u64"], result: "u64" },
    llabs_usize: { name: "llabs", parameters: ["usize"], result: "usize" },
    llabs_isize: { name: "llabs", parameters: ["isize"], result: "isize" },
    ptrid: { name: "llabs", parameters: ["pointer"], result: "pointer" },
    fnid: { name: "llabs", parameters: ["function"], result: "function" },
    bufid: { name: "llabs", parameters: ["buffer"], result: "pointer" },
    bufret: { name: "llabs", parameters: ["buffer"], result: "buffer" },
    qsort: { parameters: ["buffer", "usize", "usize", "function"], result: "void" },
    free: { parameters: ["pointer"], result: "void" },
    nope_optional: { parameters: [], result: "void", optional: true },
  } as const);
}

// ---------------------------------------------------------------------------
// Namespace shape

Deno.test("ffi: members are classes and functions with Deno's lengths", () => {
  assertStrictEquals(typeof Deno.dlopen, "function");
  assertStrictEquals(Deno.dlopen.length, 2);
  assertStrictEquals(Deno.UnsafeCallback.length, 2);
  assertStrictEquals(Deno.UnsafePointer.length, 0);
  assertStrictEquals(Deno.UnsafePointerView.length, 1);
  assertStrictEquals(Deno.UnsafeFnPointer.length, 2);
  assertEquals(Object.getOwnPropertyNames(Deno.UnsafePointer).filter((k) => !["length", "name", "prototype"].includes(k)), [
    "create",
    "equals",
    "of",
    "offset",
    "value",
  ]);
  assertEquals(Object.getOwnPropertyNames(Deno.UnsafeCallback.prototype), ["constructor", "ref", "unref", "close"]);
  assertEquals(Object.getOwnPropertyNames(Deno.UnsafeFnPointer.prototype), ["constructor", "call"]);
});

// ---------------------------------------------------------------------------
// dlopen: the library object and symbols

Deno.test("dlopen: library object, symbols object and descriptors", () => {
  const lib = openLibc();
  try {
    assertEquals(Reflect.ownKeys(lib), ["symbols"]);
    assertStrictEquals(Object.getPrototypeOf(lib).constructor.name, "DynamicLibrary");
    assertEquals(Reflect.ownKeys(Object.getPrototypeOf(lib)), ["constructor", "close"]);
    assertStrictEquals(Object.getPrototypeOf(lib.symbols), Object.prototype);
    const desc = Object.getOwnPropertyDescriptor(lib.symbols, "abs")!;
    assertEquals([desc.writable, desc.enumerable, desc.configurable], [true, true, true]);
    assertStrictEquals(lib.symbols.abs.name, "");
    assertStrictEquals(lib.symbols.abs.length, 0);
    assertStrictEquals(lib.symbols.nope_optional, null);
    assertEquals(Object.keys(lib.symbols).sort(), [
      "abs", "abs_bool", "abs_i16", "abs_i8", "abs_u16", "abs_u32", "abs_u8", "bufid", "bufret", "fnid", "free", "getenv",
      "llabs", "llabs_isize", "llabs_u64", "llabs_usize", "nope_optional", "ptrid", "qsort", "strlen",
    ]);
  } finally {
    lib.close();
  }
});

Deno.test("dlopen: close twice is BadResource; sync symbols survive close", () => {
  const lib = Deno.dlopen(LIBC, { llabs: { parameters: ["i64"], result: "i64" } });
  const llabs = lib.symbols.llabs;
  assertStrictEquals(lib.close(), undefined);
  assertEquals(errorShape(() => lib.close()), ["BadResource", "Bad resource ID"]);
  assertStrictEquals((llabs as any)(-4), 4n);
});

Deno.test("dlopen: results have Deno's types", () => {
  const lib = openLibc();
  const m = Deno.dlopen(LIBM, { sqrt: { parameters: ["f64"], result: "f64" }, sqrtf: { parameters: ["f32"], result: "f32" } });
  try {
    assertStrictEquals(lib.symbols.strlen(cString("hello")), 5n);
    assertStrictEquals(lib.symbols.abs(-5), 5);
    assertStrictEquals((lib.symbols.llabs as any)(-5), 5n);
    assertStrictEquals(lib.symbols.llabs(-5n), 5n);
    assertStrictEquals((lib.symbols.llabs_u64 as any)(5), 5n);
    assertStrictEquals(lib.symbols.llabs_usize(5n), 5n);
    assertStrictEquals((lib.symbols.llabs_isize as any)(-5), 5n);
    assertStrictEquals(lib.symbols.abs_u32(7), 7);
    assertStrictEquals(lib.symbols.abs_bool(true), 1);
    assertStrictEquals(lib.symbols.abs_bool(false), 0);
    assertStrictEquals(m.symbols.sqrt(2), Math.SQRT2);
    assertStrictEquals(m.symbols.sqrtf(2), Math.fround(Math.SQRT2));
    // free(NULL) is a no-op everywhere (a NULL qsort comparator ends the
    // process on Windows: the UCRT's invalid-parameter handler).
    assertStrictEquals(lib.symbols.free(null), undefined);
  } finally {
    lib.close();
    m.close();
  }
});

Deno.test("dlopen: integer arguments are checked and truncated as Deno does", () => {
  const lib = openLibc();
  const s = lib.symbols as any;
  try {
    const i32 = "Invalid FFI i32 type, expected integer";
    for (const bad of [1.5, -0, NaN, "3", 5n, true, undefined, 2 ** 31, -(2 ** 31) - 1]) {
      assertEquals(errorShape(() => s.abs(bad)), ["TypeError", i32], `abs(${String(bad)})`);
    }
    assertEquals(errorShape(() => s.abs()), ["TypeError", i32]);
    assertStrictEquals(s.abs(-5, 9), 5);
    assertEquals(errorShape(() => s.abs_u32(-1)), ["TypeError", "Invalid FFI u32 type, expected unsigned integer"]);
    assertEquals(errorShape(() => s.abs_u32(2 ** 32)), ["TypeError", "Invalid FFI u32 type, expected unsigned integer"]);
    assertEquals(errorShape(() => s.abs_u16(-1)), ["TypeError", "Invalid FFI u16 type, expected unsigned integer"]);
    assertEquals(errorShape(() => s.abs_u8(-1)), ["TypeError", "Invalid FFI u8 type, expected unsigned integer"]);
    assertEquals(errorShape(() => s.abs_i8(1.5)), ["TypeError", "Invalid FFI i8 type, expected integer"]);
    assertEquals(errorShape(() => s.abs_i16("1")), ["TypeError", "Invalid FFI i16 type, expected integer"]);
    assertEquals(errorShape(() => s.abs_bool(1)), ["TypeError", "Invalid FFI u8 type, expected boolean"]);
    assertStrictEquals(s.abs_u8(353), 97);
    assertStrictEquals(s.abs_u16(65537), 1);
    assertStrictEquals(s.abs_i8(-200), 56);
    // Positive after truncation: a negative i16 passed to abs(int) leaves
    // the upper register bits undefined (Windows x64 does not sign-extend).
    assertStrictEquals(s.abs_i16(70000), 4464);
    // 64-bit: bigints wrap, numbers truncate and saturate.
    assertStrictEquals(s.llabs(1.7), 1n);
    assertStrictEquals(s.llabs(NaN), 0n);
    assertStrictEquals(s.llabs(Infinity), 9223372036854775807n);
    assertStrictEquals(s.llabs(2n ** 64n + 3n), 3n);
    assertStrictEquals(s.llabs_u64(-1), 1n);
    assertStrictEquals(s.llabs_u64(-1n), 1n);
    assertEquals(errorShape(() => s.llabs("1")), ["TypeError", "Invalid FFI i64 type, expected integer"]);
    assertEquals(errorShape(() => s.llabs_u64(null)), ["TypeError", "Invalid FFI u64 type, expected unsigned integer"]);
    assertEquals(errorShape(() => s.llabs_usize({})), ["TypeError", "Invalid FFI usize type, expected unsigned integer"]);
    assertEquals(errorShape(() => s.llabs_isize("x")), ["TypeError", "Invalid FFI isize type, expected integer"]);
  } finally {
    lib.close();
  }
});

Deno.test("dlopen: float arguments must be numbers", () => {
  const m = dl(LIBM, { sqrt: { parameters: ["f64"], result: "f64" }, sqrtf: { parameters: ["f32"], result: "f32" } });
  try {
    for (const bad of ["4", 4n, undefined, true]) {
      assertEquals(errorShape(() => m.symbols.sqrt(bad)), ["TypeError", "Invalid FFI f64 type, expected number"]);
      assertEquals(errorShape(() => m.symbols.sqrtf(bad)), ["TypeError", "Invalid FFI f32 type, expected number"]);
    }
    assert(Number.isNaN(m.symbols.sqrt(NaN)));
  } finally {
    m.close();
  }
});

Deno.test("dlopen: pointer, function and buffer arguments", () => {
  const lib = openLibc();
  const s = lib.symbols as any;
  try {
    const path = s.getenv(cString("PATH"));
    assert(path !== null, "getenv(PATH) returns a pointer");
    assertStrictEquals(s.getenv(cString("BUNO_FFI_SURELY_UNSET_VARIABLE")), null);
    const same = s.ptrid(path);
    assert(same !== path, "a fresh object per value");
    assert(Deno.UnsafePointer.equals(same, path));
    assertStrictEquals(s.ptrid(null), null);
    assertStrictEquals(s.fnid(null), null);
    assert(Deno.UnsafePointer.equals(s.fnid(path), path), "function params take pointers");
    for (const bad of [5, 5n, undefined, {}, new Uint8Array(4), "x"]) {
      assertEquals(errorShape(() => s.ptrid(bad)), ["TypeError", "Invalid FFI pointer type, expected null, or External"]);
      assertEquals(errorShape(() => s.fnid(bad)), ["TypeError", "Invalid FFI function type, expected null, or External"]);
    }
    const bufferError = "Invalid FFI buffer type, expected null, ArrayBuffer, or ArrayBufferView";
    for (const bad of [path, 5, undefined, "x", new SharedArrayBuffer(8), {}]) {
      assertEquals(errorShape(() => s.bufid(bad)), ["TypeError", bufferError]);
    }
    assertStrictEquals(s.bufid(null), null);
    assertStrictEquals(s.bufid(new Uint8Array(0)), null);
    assertStrictEquals(s.bufid(new ArrayBuffer(0)), null);
    assertStrictEquals(typeof s.bufid(new ArrayBuffer(8)), "object");
    assertStrictEquals(typeof s.bufid(new DataView(new ArrayBuffer(8))), "object");
    assertStrictEquals(typeof s.bufid(new Uint8Array(new SharedArrayBuffer(8))), "object");
    assertStrictEquals(typeof s.bufret(new Uint8Array(8)), "object");
    const u8 = new Uint8Array(16);
    const base = Deno.UnsafePointer.value(s.bufid(u8));
    assertStrictEquals(Deno.UnsafePointer.value(s.bufid(u8.subarray(4))) - base, 4n);
    assertStrictEquals(Deno.UnsafePointer.value(s.bufid(new DataView(u8.buffer, 3))) - base, 3n);
    assertStrictEquals(Deno.UnsafePointer.value(s.bufid(u8)), base, "a typed array's address is stable");
  } finally {
    lib.close();
  }
});

Deno.test("dlopen: pointer objects are opaque", () => {
  const lib = openLibc();
  try {
    const p = lib.symbols.getenv(cString(ENV_PROBE))!;
    assertStrictEquals(typeof p, "object");
    assertStrictEquals(Object.getPrototypeOf(p), null);
    assertEquals(Reflect.ownKeys(p), []);
    assert(Object.isFrozen(p));
    assert(!Object.isExtensible(p));
    assertStrictEquals(Deno.UnsafePointerView.getCString(p), Deno.env.get(ENV_PROBE));
  } finally {
    lib.close();
  }
});

// ---------------------------------------------------------------------------
// dlopen: definitions, errors, aliases, optional, statics

Deno.test("dlopen: symbol definitions are validated with serde's messages", () => {
  const cases: [unknown, string][] = [
    [{ malloc: null }, "invalid type: null, expected struct ForeignFunction"],
    [{ malloc: 5 }, "invalid type: integer `5`, expected struct ForeignFunction"],
    [{ malloc: "x" }, 'invalid type: string "x", expected struct ForeignFunction'],
    [{ malloc: [] }, "invalid length 0, expected struct ForeignFunction with 5 elements"],
    [{ malloc: { parameters: ["a"], result: "b" } }, `unknown variant \`a\`, ${VARIANTS}`],
    [{ malloc: { result: "b", parameters: ["a"] } }, `unknown variant \`b\`, ${VARIANTS}`],
    [{ malloc: { parameters: [] } }, "missing field `result`"],
    [{ malloc: { result: "void" } }, "missing field `parameters`"],
    [{ malloc: {} }, "missing field `parameters`"],
    [{ malloc: { parameters: "i32", result: "void" } }, 'invalid type: string "i32", expected a sequence'],
    [{ malloc: { parameters: null, result: "void" } }, "invalid type: null, expected a sequence"],
    [{ malloc: { parameters: {}, result: "void" } }, "invalid type: map, expected a sequence"],
    [{ malloc: { parameters: [5], result: "void" } }, "invalid type: integer `5`, expected string or map"],
    [{ malloc: { parameters: [null], result: "void" } }, "invalid type: null, expected string or map"],
    [{ malloc: { parameters: [true], result: "void" } }, "invalid type: boolean `true`, expected string or map"],
    [{ malloc: { parameters: [{}], result: "void" } }, "invalid value: map, expected map with a single key"],
    [{ malloc: { parameters: [{ struct: "x" }], result: "void" } }, 'invalid type: string "x", expected a sequence'],
    [{ malloc: { parameters: [], result: 5 } }, "invalid type: integer `5`, expected string or map"],
    [{ malloc: { parameters: [], result: null } }, "invalid type: null, expected string or map"],
    [{ malloc: { name: 5, parameters: [], result: "void" } }, "invalid type: integer `5`, expected a string"],
    [{ malloc: { parameters: [], result: "void", nonblocking: "yes" } }, 'invalid type: string "yes", expected a boolean'],
    [{ malloc: { parameters: [], result: "void", optional: 1 } }, "invalid type: integer `1`, expected a boolean"],
    [{ malloc: { type: 5 } }, "missing field `parameters`"],
    [{ malloc: { parameters: [{ struct: [] }], result: "void" } }, "Struct must have at least one field"],
    [{ environ: { type: "void" } }, "Foreign symbol of type 'void' is not supported"],
    [{ environ: { type: "zzz" } }, `unknown variant \`zzz\`, ${VARIANTS}`],
  ];
  const symbol = os === "windows" ? "malloc" : "environ";
  for (const [symbols, message] of cases) {
    const fixed = JSON.parse(JSON.stringify(symbols).replace(/"environ"/g, JSON.stringify(symbol)));
    assertEquals(errorShape(() => dl(LIBC, fixed)), ["TypeError", message], JSON.stringify(symbols));
  }
  assertEquals(errorShape(() => dl(LIBC, undefined)), ["TypeError", "serde_v8 error: invalid type; expected: object, got: undefined"]);
  assertEquals(errorShape(() => dl(LIBC, null)), ["TypeError", "serde_v8 error: invalid type; expected: object, got: null"]);
  assertEquals(errorShape(() => dl(LIBC, "x")), ["TypeError", "serde_v8 error: invalid type; expected: object, got: string"]);
  assertEquals(errorShape(() => (Deno.dlopen as any)()), ["TypeError", "serde_v8 error: invalid type; expected: object, got: undefined"]);
  // Validation comes before the library is opened.
  assertEquals(errorShape(() => dl("libbuno-not-here.so.9", { x: { result: "void" } })), ["TypeError", "missing field `parameters`"]);
  assertEquals(Object.keys(dl(LIBC, []).symbols), []);
  assertEquals(Object.keys(dl(LIBC, {}).symbols), []);
});

Deno.test("dlopen: a missing library or symbol is an Error", () => {
  const [cls, message] = errorShape(() => Deno.dlopen("libbuno-not-here.so.9", {}));
  assertStrictEquals(cls, "Error");
  if (os === "windows") {
    // FormatMessageW's text for ERROR_MOD_NOT_FOUND (126), after one prefix.
    assertStrictEquals(message, "Could not open library: The specified module could not be found.\r\n");
  } else {
    assert(message.startsWith("Could not open library: Could not open library: "), message);
  }
  if (os === "linux") {
    assertStrictEquals(
      message,
      "Could not open library: Could not open library: libbuno-not-here.so.9: cannot open shared object file: No such file or directory",
    );
  }
  for (const def of [{ nope_fn: { parameters: [], result: "void" } }, { x: { name: "nope_fn", parameters: [], result: "void" } }]) {
    const [cls2, message2] = errorShape(() => dl(LIBC, def));
    assertStrictEquals(cls2, "Error");
    assert(message2.startsWith("Failed to register symbol nope_fn: Could not obtain symbol from the library: "), message2);
    if (os === "linux") assert(message2.endsWith("libc.so.6: undefined symbol: nope_fn"), message2);
    if (os === "windows") {
      assertStrictEquals(
        message2,
        "Failed to register symbol nope_fn: Could not obtain symbol from the library: The specified procedure could not be found. (os error 127)",
      );
    }
  }
  assertEquals(errorShape(() => dl(new URL("http://example.com/libc.so"), {})), ["TypeError", "Must be a file URL"]);
});

Deno.test("dlopen: optional symbols, name aliases and duplicate natives", () => {
  const lib = dl(LIBC, {
    first: { name: "abs", parameters: ["i32"], result: "i32" },
    second: { name: "abs", parameters: ["u8"], result: "u8" },
    missing: { name: "buno_not_a_symbol", parameters: [], result: "i32", optional: true },
    missingStatic: { name: "buno_not_a_static", type: "u32", optional: true },
  });
  try {
    assertStrictEquals(lib.symbols.first(-3), 3);
    assertStrictEquals(lib.symbols.second(300), 44);
    assertStrictEquals(lib.symbols.missing, null);
    assertStrictEquals(lib.symbols.missingStatic, null);
    assertEquals(Object.getOwnPropertyDescriptor(lib.symbols, "missingStatic"), {
      value: null,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  } finally {
    lib.close();
  }
});

Deno.test({ name: "dlopen: statics", ignore: os === "windows" }, () => {
  const name = os === "darwin" ? "__stdoutp" : "stdout";
  const lib = dl(LIBC, {
    value: { name, type: "u64" },
    address: { name, type: "pointer" },
    fn: { name: "abs", type: "function" },
  });
  try {
    assertStrictEquals(typeof lib.symbols.value, "bigint");
    assert(lib.symbols.value > 0n, "FILE* is set");
    const desc = Object.getOwnPropertyDescriptor(lib.symbols, "value")!;
    assertEquals([desc.writable, desc.enumerable, desc.configurable], [false, true, false]);
    // A pointer static is the symbol's address; the u64 static is what is stored there.
    assertStrictEquals(new Deno.UnsafePointerView(lib.symbols.address).getBigUint64(), lib.symbols.value);
    const absFn = new Deno.UnsafeFnPointer(lib.symbols.fn, { parameters: ["i32"], result: "i32" });
    assertStrictEquals(absFn.call(-11), 11);
    assertEquals(errorShape(() => dl(LIBC, { nope_static: { type: "u32" } }))[0], "Error");
  } finally {
    lib.close();
  }
});

Deno.test("dlopen: struct definitions are accepted", () => {
  const lib = dl(LIBC, { abs: { parameters: [{ struct: ["i32", "u8"] }], result: "i32" } });
  assertStrictEquals(typeof lib.symbols.abs, "function");
  lib.close();
});

// ---------------------------------------------------------------------------
// nonblocking

function openSleeper() {
  return os === "windows"
    ? dl("kernel32.dll", { sleep: { name: "Sleep", parameters: ["u32"], result: "void", nonblocking: true } })
    : dl(LIBC, { sleep: { name: "usleep", parameters: ["u32"], result: "i32", nonblocking: true } });
}
const sleepArg = (ms: number) => (os === "windows" ? ms : ms * 1000);

Deno.test("nonblocking: returns a promise from a non-writable symbol", async () => {
  const lib = dl(LIBC, {
    abs: { parameters: ["i32"], result: "i32", nonblocking: true },
    llabs: { parameters: ["i64"], result: "i64", nonblocking: true },
    strlen: { parameters: ["buffer"], result: "usize", nonblocking: true },
    getenv: { parameters: ["buffer"], result: "pointer", nonblocking: true },
    syncAbs: { name: "abs", parameters: ["i32"], result: "i32", nonblocking: false },
  });
  try {
    const desc = Object.getOwnPropertyDescriptor(lib.symbols, "abs")!;
    assertEquals([desc.writable, desc.enumerable, desc.configurable], [false, true, false]);
    assertStrictEquals(lib.symbols.abs.name, "value");
    assertStrictEquals(lib.symbols.abs.length, 0);
    const syncDesc = Object.getOwnPropertyDescriptor(lib.symbols, "syncAbs")!;
    assertEquals([syncDesc.writable, syncDesc.configurable], [true, true]);
    const p = lib.symbols.abs(-7);
    assert(p instanceof Promise);
    assertStrictEquals(await p, 7);
    assertStrictEquals(await lib.symbols.llabs(-8n), 8n);
    assertStrictEquals(await lib.symbols.strlen(cString("abcdef")), 6n);
    const ptr = await lib.symbols.getenv(cString(ENV_PROBE));
    assertStrictEquals(Deno.UnsafePointerView.getCString(ptr), Deno.env.get(ENV_PROBE));
    await assertRejects(() => lib.symbols.abs("x"), TypeError, "Invalid FFI i32 type, expected integer");
    await assertRejects(() => lib.symbols.strlen(5), TypeError, "Invalid FFI buffer type");
  } finally {
    lib.close();
  }
  await assertRejects(() => lib.symbols.abs(-1), Deno.errors.BadResource, "Bad resource ID");
});

Deno.test("nonblocking: calls run off the event loop and in parallel", async () => {
  const lib = openSleeper();
  try {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const t0 = performance.now();
    await Promise.all([lib.symbols.sleep(sleepArg(300)), lib.symbols.sleep(sleepArg(300)), lib.symbols.sleep(sleepArg(300))]);
    const elapsed = performance.now() - t0;
    clearInterval(timer);
    assert(elapsed < 800, `three 300 ms calls overlap (took ${Math.round(elapsed)} ms)`);
    assert(ticks >= 5, `the event loop kept running (${ticks} ticks)`);
  } finally {
    lib.close();
  }
});

// ---------------------------------------------------------------------------
// UnsafePointer

Deno.test("UnsafePointer: create, value, equals, offset", () => {
  const U = Deno.UnsafePointer as any;
  assertStrictEquals(U.create(0n), null);
  assertStrictEquals(U.value(U.create(16n)), 16n);
  assertStrictEquals(U.value(U.create(16)), 16n);
  assertStrictEquals(U.value(U.create(1.5)), 1n);
  assertStrictEquals(U.value(U.create(-1n)), 18446744073709551615n);
  assertStrictEquals(U.value(U.create(-1)), 18446744073709551615n);
  assertStrictEquals(U.value(U.create(2n ** 64n + 5n)), 5n);
  assertStrictEquals(U.create(NaN), null);
  assertEquals(errorShape(() => U.create("16")), ["TypeError", "expected u64"]);
  assertEquals(errorShape(() => U.create()), ["TypeError", "expected u64"]);
  assertStrictEquals(U.value(null), 0n);
  for (const bad of [5, {}, undefined]) assertEquals(errorShape(() => U.value(bad)), ["TypeError", "expected external"]);
  assert(U.equals(null, null));
  assert(!U.equals(U.create(16n), null));
  assert(U.equals(U.create(16n), U.create(16n)));
  assert(!U.equals(U.create(16n), U.create(17n)));
  assertEquals(errorShape(() => U.equals(5, 5)), ["TypeError", "expected external"]);
  assertStrictEquals(U.value(U.offset(U.create(16n), 4)), 20n);
  assertStrictEquals(U.value(U.offset(U.create(16n), 4n)), 20n);
  assertStrictEquals(U.value(U.offset(U.create(16n), 1.5)), 17n);
  assertStrictEquals(U.value(U.offset(U.create(16n), NaN)), 16n);
  assertStrictEquals(U.value(U.offset(U.create(16n), -32)), 18446744073709551600n);
  assertStrictEquals(U.offset(U.create(16n), -16), null);
  assertEquals(errorShape(() => U.offset(U.create(16n), "4")), ["TypeError", "expected f64"]);
  assertEquals(errorShape(() => U.offset(U.create(16n))), ["TypeError", "expected f64"]);
  assertEquals(errorShape(() => U.offset(null, 4)), ["TypeError", "Invalid pointer to offset, pointer is null"]);
  assertStrictEquals(typeof new U(), "object");
});

Deno.test("UnsafePointer.of: buffers, views and callbacks", () => {
  const U = Deno.UnsafePointer as any;
  const buffer = new ArrayBuffer(1024);
  const base = U.value(U.of(buffer));
  assert(base !== 0n);
  assertStrictEquals(U.value(U.of(new Uint8Array(buffer))), base);
  assertStrictEquals(U.value(U.of(new Float64Array(buffer))), base);
  assertStrictEquals(U.value(U.of(new Uint8Array(buffer, 100))), base + 100n);
  assertStrictEquals(U.value(U.of(new Float64Array(buffer, 80))), base + 80n);
  assertStrictEquals(U.value(U.of(new DataView(buffer, 3))), base + 3n);
  // A zero-length typed array resolves to its buffer's base address.
  assertStrictEquals(U.value(U.of(new Uint8Array(buffer, 4, 0))), base);
  assertStrictEquals(U.of(new Uint8Array(0)), null);
  assertStrictEquals(U.of(new ArrayBuffer(0)), null);
  assertStrictEquals(U.of(new SharedArrayBuffer(0)), null);
  const sab = new SharedArrayBuffer(64);
  assert(U.value(U.of(sab)) !== 0n);
  assertStrictEquals(U.value(U.of(new Uint8Array(sab))), U.value(U.of(sab)));
  assert(U.of(buffer) !== U.of(buffer), "a fresh object each time");
  const message = (t: string) =>
    `Cannot access pointer: expected 'ArrayBuffer', 'SharedArrayBuffer', 'ArrayBufferView' or 'UnsafeCallbackPrototype', received ${t}`;
  assertEquals(errorShape(() => U.of(5)), ["TypeError", message("number")]);
  assertEquals(errorShape(() => U.of(null)), ["TypeError", message("object")]);
  assertEquals(errorShape(() => U.of("x")), ["TypeError", message("string")]);
  const cb = new Deno.UnsafeCallback({ parameters: [], result: "void" }, () => {});
  try {
    assertStrictEquals(U.of(cb), cb.pointer);
    assertStrictEquals(U.value(cb), U.value(cb.pointer));
  } finally {
    cb.close();
  }
});

// ---------------------------------------------------------------------------
// UnsafePointerView

function viewFixture() {
  const buf = new Uint8Array(32);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, 200);
  dv.setInt8(1, -3);
  dv.setUint16(2, 60000, true);
  dv.setInt16(4, -2, true);
  dv.setUint32(8, 4000000000, true);
  dv.setInt32(12, -5, true);
  dv.setBigUint64(16, 2n ** 63n + 1n, true);
  dv.setFloat64(24, 1.25, true);
  return { buf, ptr: Deno.UnsafePointer.of(buf)! };
}

Deno.test("UnsafePointerView: reads at offsets", () => {
  const { buf, ptr } = viewFixture();
  const v = new Deno.UnsafePointerView(ptr) as any;
  assertEquals(Object.keys(v), ["pointer"]);
  assertStrictEquals(v.pointer, ptr);
  assertStrictEquals(v.getUint8(), 200);
  assertStrictEquals(v.getInt8(1), -3);
  assertStrictEquals(v.getUint16(2), 60000);
  assertStrictEquals(v.getInt16(4), -2);
  assertStrictEquals(v.getUint32(8), 4000000000);
  assertStrictEquals(v.getInt32(12), -5);
  assertStrictEquals(v.getBigUint64(16), 9223372036854775809n);
  assertStrictEquals(v.getBigInt64(16), -9223372036854775807n);
  assertStrictEquals(v.getBigUint64(16n), 9223372036854775809n);
  assertStrictEquals(v.getFloat64(24), 1.25);
  assertStrictEquals(v.getFloat32(24), 0);
  assertStrictEquals(v.getUint8(1.5), 253);
  assertStrictEquals(v.getUint8(1n), 253);
  assertStrictEquals(v.getUint8(undefined), 200);
  assertEquals(errorShape(() => v.getUint8("1")), ["TypeError", "expected f64"]);
  assertEquals(errorShape(() => v.getUint8(null)), ["TypeError", "expected f64"]);
  assertEquals(errorShape(() => v.getBigUint64(1.5)), [
    "RangeError",
    "The number 1.5 cannot be converted to a BigInt because it is not an integer",
  ]);
  assertStrictEquals(Deno.UnsafePointer.value(v.getPointer(16)), 9223372036854775809n);
  assertStrictEquals(new Deno.UnsafePointerView(Deno.UnsafePointer.of(new Uint8Array(8))!).getPointer(), null);
  void buf;
});

Deno.test("UnsafePointerView: buffers, copies and C strings", () => {
  const { buf, ptr } = viewFixture();
  const V = Deno.UnsafePointerView as any;
  const v = new V(ptr);
  const ab = v.getArrayBuffer(4);
  assert(ab instanceof ArrayBuffer);
  assertEquals([...new Uint8Array(ab)], [200, 253, 96, 234]);
  new Uint8Array(v.getArrayBuffer(4, 8))[0] = 7;
  assertStrictEquals(buf[8], 7, "getArrayBuffer aliases the memory");
  assertStrictEquals(v.getArrayBuffer(0).byteLength, 0);
  assertStrictEquals(v.getArrayBuffer(-1).byteLength, 0);
  assertEquals(errorShape(() => v.getArrayBuffer(undefined)), ["TypeError", "expected f64"]);
  assertStrictEquals(V.getArrayBuffer(ptr, 2, 1).byteLength, 2);
  const d = new Uint8Array(4);
  v.copyInto(d, 2);
  assertEquals([...d], [96, 234, 254, 255]);
  const dab = new ArrayBuffer(2);
  v.copyInto(dab);
  assertEquals([...new Uint8Array(dab)], [200, 253]);
  const ddv = new DataView(new ArrayBuffer(4), 2);
  v.copyInto(ddv);
  assertEquals([...new Uint8Array(ddv.buffer)], [0, 0, 200, 253]);
  const d2 = new Uint8Array(2);
  V.copyInto(ptr, d2, 2);
  assertEquals([...d2], [96, 234]);
  assertStrictEquals(V.copyInto(ptr, new Uint8Array(0)), undefined);
  assertEquals(errorShape(() => v.copyInto(5))[0], "TypeError");

  const s = new TextEncoder().encode("héllo\0world\0");
  const sp = Deno.UnsafePointer.of(s)!;
  assertStrictEquals(new V(sp).getCString(), "héllo");
  assertStrictEquals(new V(sp).getCString(7), "world");
  assertStrictEquals(V.getCString(sp, 1), "éllo");
  assertStrictEquals(V.getCString(Deno.UnsafePointer.of(new Uint8Array([0xff, 0x41, 0]))), "�A");
});

Deno.test("UnsafePointerView: null and invalid pointers", () => {
  const nv = new Deno.UnsafePointerView(null as any) as any;
  const kinds: [string, string][] = [
    ["getUint8", "u8"], ["getInt8", "i8"], ["getUint16", "u16"], ["getInt16", "i16"], ["getUint32", "u32"],
    ["getInt32", "i32"], ["getBigUint64", "u64"], ["getBigInt64", "i64"], ["getFloat32", "f32"],
    ["getFloat64", "f64"], ["getPointer", "pointer"], ["getCString", "CString"],
  ];
  for (const [method, kind] of kinds) {
    assertEquals(errorShape(() => nv[method]()), ["TypeError", `Invalid ${kind} pointer, pointer is null`], method);
  }
  assertEquals(errorShape(() => nv.getArrayBuffer(4)), ["TypeError", "Invalid ArrayBuffer pointer, pointer is null"]);
  assertEquals(errorShape(() => nv.copyInto(new Uint8Array(1))), ["TypeError", "Invalid ArrayBuffer pointer, pointer is null"]);
  assertEquals(errorShape(() => (new Deno.UnsafePointerView(5 as any) as any).getUint8()), ["TypeError", "expected external"]);
  assertEquals(errorShape(() => (new Deno.UnsafePointerView({} as any) as any).getCString()), ["TypeError", "expected external"]);
});

// ---------------------------------------------------------------------------
// UnsafeFnPointer and UnsafeCallback

function absPointer() {
  return dl(LIBC, { abs: { type: "pointer" } }).symbols.abs;
}

Deno.test("UnsafeFnPointer: call, validation, nonblocking", async () => {
  const fp = new Deno.UnsafeFnPointer(absPointer(), { parameters: ["i32"], result: "i32" }) as any;
  assertEquals(Object.keys(fp), ["pointer", "definition"]);
  assertStrictEquals(fp.call(-9), 9);
  assertEquals(errorShape(() => fp.call("x")), ["TypeError", "Invalid FFI i32 type, expected integer"]);
  const nb = new Deno.UnsafeFnPointer(absPointer(), { parameters: ["i32"], result: "i32", nonblocking: true }) as any;
  const p = nb.call(-3);
  assert(p instanceof Promise);
  assertStrictEquals(await p, 3);
  const bad = new Deno.UnsafeFnPointer(absPointer(), { parameters: ["zz"], result: "i32" } as any) as any;
  assertEquals(errorShape(() => bad.call(1)), ["TypeError", `unknown variant \`zz\`, ${VARIANTS}`]);
  assertEquals(errorShape(() => new (Deno.UnsafeFnPointer as any)(absPointer())), [
    "TypeError",
    "Cannot read properties of undefined (reading 'result')",
  ]);
});

Deno.test("UnsafeCallback: qsort comparator receives pointer objects", () => {
  const lib = openLibc();
  const seen: unknown[] = [];
  const cmp = new Deno.UnsafeCallback({ parameters: ["pointer", "pointer"], result: "i32" } as const, (a, b) => {
    seen.push(Object.getPrototypeOf(a));
    return new Deno.UnsafePointerView(a!).getInt32() - new Deno.UnsafePointerView(b!).getInt32();
  });
  try {
    assertEquals(Object.keys(cmp), ["definition", "callback", "pointer"]);
    assertStrictEquals(typeof cmp.pointer, "object");
    const arr = new Int32Array([5, -1, 3, 9, 0]);
    lib.symbols.qsort(arr, 5n, 4n, cmp.pointer);
    assertEquals([...arr], [-1, 0, 3, 5, 9]);
    assert(seen.length > 0 && seen.every((p) => p === null));
  } finally {
    cmp.close();
    lib.close();
  }
});

Deno.test("UnsafeCallback: ref counting, close, threadSafe, construction errors", () => {
  const cb = new Deno.UnsafeCallback({ parameters: [], result: "void" }, () => {});
  assertStrictEquals(cb.ref(), 1);
  assertStrictEquals(cb.ref(), 2);
  assertStrictEquals(cb.unref(), 1);
  assertStrictEquals(cb.unref(), 0);
  assertStrictEquals(cb.unref(), 0);
  cb.ref();
  assertStrictEquals(cb.close(), undefined);
  assertEquals(errorShape(() => cb.close()), ["BadResource", "Bad resource ID"]);
  const ts = Deno.UnsafeCallback.threadSafe({ parameters: [], result: "void" }, () => {});
  assert(ts instanceof Deno.UnsafeCallback);
  assertStrictEquals(ts.unref(), 0);
  ts.close();
  const U = Deno.UnsafeCallback as any;
  assertEquals(errorShape(() => new U({ parameters: [], result: "void", nonblocking: true }, () => {})), [
    "TypeError",
    "Cannot construct UnsafeCallback: cannot be nonblocking",
  ]);
  assertEquals(errorShape(() => new U({ parameters: ["zz"], result: "void" }, () => {})), [
    "TypeError",
    `unknown variant \`zz\`, ${VARIANTS}`,
  ]);
  assertEquals(errorShape(() => new U({ parameters: [], result: "void" }, undefined)), ["TypeError", "expected Function"]);
  assertEquals(errorShape(() => new U({ parameters: [{ struct: [] }], result: "void" }, () => {})), [
    "TypeError",
    "Struct must have at least one field",
  ]);
});

Deno.test("UnsafeCallback: argument and result types round-trip", () => {
  const types = ["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "usize", "isize", "f32", "f64", "bool", "pointer", "buffer", "function"];
  for (const t of types) {
    const got: unknown[] = [];
    const cb = new (Deno.UnsafeCallback as any)({ parameters: [t], result: t }, (x: unknown) => {
      got.push(x);
      return x;
    });
    try {
      const fn = new Deno.UnsafeFnPointer(cb.pointer, { parameters: [t], result: t } as any) as any;
      const ptr = Deno.UnsafePointer.create(64n);
      const arg = t === "bool" ? true : /^f(32|64)$/.test(t) ? 1.5 : /^[ui]64$|size/.test(t) ? 7n : t === "buffer" ? new Uint8Array(4) : /pointer|function/.test(t) ? ptr : 7;
      const out = fn.call(arg);
      const expectedType = t === "bool" ? "boolean" : /^[ui]64$|size/.test(t) ? "bigint" : /pointer|buffer|function/.test(t) ? "object" : "number";
      assertStrictEquals(typeof got[0], expectedType, `${t} argument`);
      assertStrictEquals(typeof out, expectedType, `${t} result`);
      if (/pointer|function/.test(t)) assertStrictEquals(Deno.UnsafePointer.value(got[0] as any), 64n);
      else if (t !== "buffer") assertStrictEquals(got[0], arg, `${t} value`);
    } finally {
      cb.close();
    }
  }
});

Deno.test("UnsafeCallback: return values are coerced; exceptions propagate", () => {
  const call = (result: string, ret: () => unknown) => {
    const cb = new Deno.UnsafeCallback({ parameters: [], result } as any, ret as any);
    try {
      return (new Deno.UnsafeFnPointer(cb.pointer, { parameters: [], result } as any) as any).call();
    } finally {
      cb.close();
    }
  };
  assertStrictEquals(call("u64", () => 5), 5n);
  assertStrictEquals(call("i32", () => "12"), 12);
  assertStrictEquals(call("i32", () => 5n === 5n ? 3.9 : 0), 3);
  assertStrictEquals(call("bool", () => "yes"), true);
  assertStrictEquals(call("bool", () => 0), false);
  assertStrictEquals(call("pointer", () => 5), null);
  assertStrictEquals(call("u8", () => 300), 44);
  assertStrictEquals(call("void", () => 5), null);
  assertStrictEquals(typeof call("buffer", () => new Uint8Array(4)), "object");
  assertEquals(errorShape(() => call("i32", () => {
    throw new RangeError("boom");
  })), ["RangeError", "boom"]);
});

// ---------------------------------------------------------------------------
// Swamp's symbol tables (../swamp/src/infrastructure), verbatim, called as
// Swamp calls them.

Deno.test({ name: "swamp: runtime/process.ts LINUX_LIBC_SYMBOLS and rlimits", ignore: os !== "linux" }, () => {
  const LINUX_LIBC_SYMBOLS = {
    access: { parameters: ["buffer", "i32"], result: "i32" },
    readlink: { parameters: ["buffer", "buffer", "usize"], result: "isize" },
  } as const;
  for (let i = 0; i < 50; i++) {
    // withLinuxLibc opens and closes libc per probe.
    const lib = Deno.dlopen("libc.so.6", LINUX_LIBC_SYMBOLS);
    try {
      assertStrictEquals(lib.symbols.access(cString(`/proc/${Deno.pid}`), 0), 0);
    } finally {
      lib.close();
    }
  }
  const lib = Deno.dlopen("libc.so.6", LINUX_LIBC_SYMBOLS);
  try {
    assertStrictEquals(lib.symbols.access(cString("/proc/999999999"), 0), -1);
    const buffer = new Uint8Array(256);
    const length = Number(lib.symbols.readlink(cString("/proc/self/ns/pid"), buffer, BigInt(256)));
    assertStrictEquals(new TextDecoder().decode(buffer.subarray(0, length)), Deno.readLinkSync("/proc/self/ns/pid"));
  } finally {
    lib.close();
  }
  const rl = Deno.dlopen("libc.so.6", {
    getrlimit: { parameters: ["i32", "buffer"], result: "i32" },
    setrlimit: { parameters: ["i32", "buffer"], result: "i32" },
  });
  try {
    const rlimit = new BigUint64Array(2);
    const buf = new Uint8Array(rlimit.buffer);
    assertStrictEquals(rl.symbols.getrlimit(7, buf), 0);
    assert(rlimit[0]! > 0n && rlimit[1]! >= rlimit[0]!);
    assertStrictEquals(rl.symbols.setrlimit(7, buf), 0);
    const out = new Deno.Command("sh", { args: ["-c", "ulimit -n"] }).outputSync();
    const shown = new TextDecoder().decode(out.stdout).trim();
    assertStrictEquals(shown === "unlimited" ? "unlimited" : BigInt(shown), shown === "unlimited" ? "unlimited" : rlimit[0]);
  } finally {
    rl.close();
  }
});

Deno.test({ name: "swamp: runtime/process_ancestry.ts LIBC_SYMBOLS", ignore: os !== "linux" }, () => {
  const LIBC_SYMBOLS = {
    open: { parameters: ["buffer", "i32"], result: "i32" },
    read: { parameters: ["i32", "buffer", "usize"], result: "isize" },
    close: { parameters: ["i32"], result: "i32" },
    readlink: { parameters: ["buffer", "buffer", "usize"], result: "isize" },
    sysconf: { parameters: ["i32"], result: "i64" },
  } as const;
  const lib = Deno.dlopen("libc.so.6", LIBC_SYMBOLS);
  try {
    const O_CLOEXEC = 0o2000000;
    const fd = lib.symbols.open(cString("/proc/self/stat"), 0 | O_CLOEXEC);
    assert(fd >= 0);
    const maxSize = 4096;
    const buffer = new Uint8Array(maxSize);
    let length = 0;
    try {
      for (;;) {
        const n = Number(lib.symbols.read(fd, buffer.subarray(length), BigInt(maxSize - length)));
        if (n <= 0) break;
        length += n;
      }
    } finally {
      assertStrictEquals(lib.symbols.close(fd), 0);
    }
    assert(new TextDecoder().decode(buffer.subarray(0, length)).startsWith(`${Deno.pid} (`));
    assertStrictEquals(lib.symbols.sysconf(2), 100n);
    const exe = new Uint8Array(4096);
    const n = Number(lib.symbols.readlink(cString("/proc/self/exe"), exe, BigInt(4096)));
    assertStrictEquals(new TextDecoder().decode(exe.subarray(0, n)), Deno.realPathSync(Deno.execPath()));
  } finally {
    lib.close();
  }
});

Deno.test({ name: "swamp: persistence/barrier_sync.ts LIBSYSTEM_SYMBOLS (nonblocking fcntl)", ignore: os !== "darwin" }, async () => {
  const LIBSYSTEM_SYMBOLS = {
    open: { parameters: ["buffer", "i32"], result: "i32" },
    fcntl: { parameters: ["i32", "i32"], result: "i32", nonblocking: true },
    close: { parameters: ["i32"], result: "i32" },
  } as const;
  const libc = Deno.dlopen("libSystem.B.dylib", LIBSYSTEM_SYMBOLS).symbols;
  const path = Deno.makeTempFileSync();
  try {
    Deno.writeTextFileSync(path, "chunk");
    const fd = libc.open(cString(path), 0x0 | 0x01000000);
    assert(fd >= 0);
    try {
      const pending = libc.fcntl(fd, 85);
      assert(pending instanceof Promise);
      assertStrictEquals(await pending, 0);
      const both = await Promise.all([libc.fcntl(fd, 85), libc.fcntl(fd, 85)]);
      assertEquals(both, [0, 0]);
    } finally {
      assertStrictEquals(libc.close(fd), 0);
    }
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test({ name: "swamp: runtime/process_ancestry.ts LIBPROC_SYMBOLS and SYSCTL_SYMBOLS", ignore: os !== "darwin" }, () => {
  const LIBPROC_SYMBOLS = {
    proc_pidinfo: { parameters: ["i32", "i32", "u64", "buffer", "i32"], result: "i32" },
    proc_pidpath: { parameters: ["i32", "buffer", "u32"], result: "i32" },
  } as const;
  const lib = Deno.dlopen("libSystem.B.dylib", LIBPROC_SYMBOLS);
  try {
    const short = new Uint8Array(64);
    assertStrictEquals(lib.symbols.proc_pidinfo(Deno.pid, 13, 0n, short, 64), 64);
    const sv = new DataView(short.buffer);
    assertStrictEquals(sv.getUint32(0, true), Deno.pid);
    assertStrictEquals(sv.getUint32(4, true), Deno.ppid);
    const full = new Uint8Array(136);
    assertStrictEquals(lib.symbols.proc_pidinfo(Deno.pid, 3, 0n, full, 136), 136);
    const fv = new DataView(full.buffer);
    assertStrictEquals(fv.getUint32(12, true), Deno.pid);
    const started = Number(fv.getBigUint64(120, true));
    assert(started > 0 && started <= Date.now() / 1000 + 1);
    const path = new Uint8Array(4096);
    const length = lib.symbols.proc_pidpath(Deno.pid, path, 4096);
    assert(length > 0);
    assertStrictEquals(Deno.realPathSync(new TextDecoder().decode(path.subarray(0, length))), Deno.realPathSync(Deno.execPath()));
  } finally {
    lib.close();
  }
  const SYSCTL_SYMBOLS = {
    sysctl: { parameters: ["buffer", "u32", "buffer", "buffer", "buffer", "usize"], result: "i32" },
  } as const;
  const sys = Deno.dlopen("libSystem.B.dylib", SYSCTL_SYMBOLS);
  try {
    const mib = new Int32Array([1, 14, 1, Deno.pid]);
    const info = new Uint8Array(648);
    const length = new BigUint64Array([648n]);
    const result = sys.symbols.sysctl(new Uint8Array(mib.buffer), mib.length, info, new Uint8Array(length.buffer), null, 0n);
    assertStrictEquals(result, 0);
    assertStrictEquals(length[0], 648n);
    const view = new DataView(info.buffer);
    assertStrictEquals(view.getInt32(40, true), Deno.pid);
    assert(view.getBigInt64(0, true) > 0n);
    assert(view.getUint8(36) !== 5, "not a zombie");
  } finally {
    sys.close();
  }
});

Deno.test({ name: "swamp: runtime/process.ts KERNEL32_LIVENESS_SYMBOLS", ignore: os !== "windows" }, () => {
  const KERNEL32_LIVENESS_SYMBOLS = {
    OpenProcess: { parameters: ["u32", "i32", "u32"], result: "pointer" },
    GetExitCodeProcess: { parameters: ["pointer", "buffer"], result: "i32" },
    CloseHandle: { parameters: ["pointer"], result: "i32" },
  } as const;
  const kernel32 = Deno.dlopen("kernel32.dll", KERNEL32_LIVENESS_SYMBOLS).symbols;
  const process = kernel32.OpenProcess(0x1000, 0, Deno.pid);
  assert(process !== null);
  try {
    const exitCode = new Uint32Array(1);
    assert(kernel32.GetExitCodeProcess(process, exitCode) !== 0);
    assertStrictEquals(exitCode[0], 259, "STILL_ACTIVE");
  } finally {
    assert(kernel32.CloseHandle(process) !== 0);
  }
  assertStrictEquals(kernel32.OpenProcess(0x1000, 0, 0xfffffff0), null);
});

Deno.test({ name: "swamp: process/windows_job.ts KERNEL32_SYMBOLS", ignore: os !== "windows" }, async () => {
  const KERNEL32_SYMBOLS = {
    CreateJobObjectW: { parameters: ["pointer", "pointer"], result: "pointer" },
    SetInformationJobObject: { parameters: ["pointer", "i32", "buffer", "u32"], result: "i32" },
    OpenProcess: { parameters: ["u32", "i32", "u32"], result: "pointer" },
    AssignProcessToJobObject: { parameters: ["pointer", "pointer"], result: "i32" },
    TerminateJobObject: { parameters: ["pointer", "u32"], result: "i32" },
    CloseHandle: { parameters: ["pointer"], result: "i32" },
  } as const;
  const kernel32 = Deno.dlopen("kernel32.dll", KERNEL32_SYMBOLS).symbols;
  const child = new Deno.Command("cmd.exe", { args: ["/c", "ping -n 30 127.0.0.1 > NUL"], stdout: "null", stderr: "null" }).spawn();
  const job = kernel32.CreateJobObjectW(null, null);
  assert(job !== null);
  const info = new Uint8Array(144);
  new DataView(info.buffer).setUint32(16, 0x2000 | 0x0800, true);
  assert(kernel32.SetInformationJobObject(job, 9, info, info.byteLength) !== 0);
  const process = kernel32.OpenProcess(0x0100 | 0x0001, 0, child.pid);
  assert(process !== null);
  try {
    assert(kernel32.AssignProcessToJobObject(job, process) !== 0);
  } finally {
    kernel32.CloseHandle(process);
  }
  assert(kernel32.TerminateJobObject(job, 1) !== 0);
  kernel32.CloseHandle(job);
  const status = await child.status;
  assertStrictEquals(status.code, 1);
});

Deno.test({ name: "swamp: process/windows_stop_request.ts KERNEL32_SYMBOLS", ignore: os !== "windows" }, () => {
  const KERNEL32_SYMBOLS = {
    CreateEventW: { parameters: ["pointer", "i32", "i32", "buffer"], result: "pointer" },
    OpenEventW: { parameters: ["u32", "i32", "buffer"], result: "pointer" },
    SetEvent: { parameters: ["pointer"], result: "i32" },
    WaitForSingleObject: { parameters: ["pointer", "u32"], result: "u32" },
    CloseHandle: { parameters: ["pointer"], result: "i32" },
  } as const;
  const kernel32 = Deno.dlopen("kernel32.dll", KERNEL32_SYMBOLS).symbols;
  const wideString = (text: string) => {
    const wide = new Uint16Array(text.length + 1);
    for (let i = 0; i < text.length; i++) wide[i] = text.charCodeAt(i);
    return wide;
  };
  const name = wideString(`Local\\swamp-stop-${Deno.pid}-buno`);
  const event = kernel32.CreateEventW(null, 0, 0, name);
  assert(event !== null);
  try {
    assertStrictEquals(kernel32.WaitForSingleObject(event, 0), 258, "WAIT_TIMEOUT before a request");
    const opened = kernel32.OpenEventW(0x0002, 0, name);
    assert(opened !== null);
    try {
      assert(kernel32.SetEvent(opened) !== 0);
    } finally {
      kernel32.CloseHandle(opened);
    }
    assertStrictEquals(kernel32.WaitForSingleObject(event, 0), 0, "WAIT_OBJECT_0 after a request");
    assertStrictEquals(kernel32.OpenEventW(0x0002, 0, wideString("Local\\buno-no-such-event")), null);
  } finally {
    kernel32.CloseHandle(event);
  }
});
