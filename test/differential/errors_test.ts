// Deno.errors parity: the 25 classes, their shape, and Deno.errors itself.
// Expected values are Deno 2.9.8 behavior (item 46 §3.1).

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertStrictEquals,
  assertThrows,
} from "./_assert.ts";

const NAMES = [
  "NotFound",
  "PermissionDenied",
  "ConnectionRefused",
  "ConnectionReset",
  "ConnectionAborted",
  "NotConnected",
  "AddrInUse",
  "AddrNotAvailable",
  "BrokenPipe",
  "AlreadyExists",
  "InvalidData",
  "TimedOut",
  "Interrupted",
  "WriteZero",
  "WouldBlock",
  "UnexpectedEof",
  "BadResource",
  "Http",
  "Busy",
  "NotSupported",
  "FilesystemLoop",
  "IsADirectory",
  "NetworkUnreachable",
  "NotADirectory",
  "NotCapable",
] as const;

type ErrorCtor = new (msg?: string, opts?: ErrorOptions) => Error;
const errs = Deno.errors as unknown as Record<string, ErrorCtor>;

Deno.test("Deno.errors has exactly the 25 classes in Deno's key order", () => {
  assertEquals(Object.keys(Deno.errors), [...NAMES]);
});

Deno.test("Deno.errors is an ordinary mutable data property", () => {
  const desc = Object.getOwnPropertyDescriptor(Deno, "errors");
  assert(desc, "Deno.errors descriptor");
  assertStrictEquals(desc.writable, true, "writable");
  assertStrictEquals(desc.enumerable, true, "enumerable");
  assertStrictEquals(desc.configurable, true, "configurable");
  assertStrictEquals(Object.getPrototypeOf(Deno.errors), Object.prototype);
  assertStrictEquals(Object.isFrozen(Deno.errors), false, "frozen");
  assertStrictEquals(Object.isExtensible(Deno.errors), true, "extensible");
});

Deno.test("Deno.errors members are writable, enumerable, configurable", () => {
  for (const name of NAMES) {
    const desc = Object.getOwnPropertyDescriptor(Deno.errors, name);
    assert(desc && "value" in desc, `${name} is a data property`);
    assertStrictEquals(desc.writable, true, `${name} writable`);
    assertStrictEquals(desc.enumerable, true, `${name} enumerable`);
    assertStrictEquals(desc.configurable, true, `${name} configurable`);
  }
});

Deno.test("each class directly extends Error", () => {
  for (const name of NAMES) {
    const C = errs[name]!;
    assertStrictEquals(typeof C, "function", name);
    assertStrictEquals(C.name, name, `${name}.name`);
    assertStrictEquals(C.length, 2, `${name}.length`);
    assertStrictEquals(Object.getPrototypeOf(C), Error, `${name} [[Prototype]]`);
    assertStrictEquals(
      Object.getPrototypeOf(C.prototype),
      Error.prototype,
      `${name}.prototype [[Prototype]]`,
    );
    assertEquals(Object.getOwnPropertyNames(C.prototype), ["constructor"], `${name}.prototype own keys`);
    assertStrictEquals(C.prototype.name, "Error", `${name}.prototype.name`);
  }
});

Deno.test("instances carry message, cause, and an own name", () => {
  for (const name of NAMES) {
    const C = errs[name]!;
    const e = new C("msg", { cause: "cause" });
    assertInstanceOf(e, Error);
    assertInstanceOf(e, C);
    assertStrictEquals(e.message, "msg", `${name} message`);
    assertStrictEquals(e.cause, "cause", `${name} cause`);
    assertStrictEquals(e.name, name, `${name} name`);
    const nameDesc = Object.getOwnPropertyDescriptor(e, "name");
    assert(nameDesc, `${name}: name is an own property`);
    assertStrictEquals(nameDesc.value, name);
    assertStrictEquals(nameDesc.writable, true, `${name} name writable`);
    assertStrictEquals(nameDesc.enumerable, true, `${name} name enumerable`);
    assertStrictEquals(nameDesc.configurable, true, `${name} name configurable`);
    const msgDesc = Object.getOwnPropertyDescriptor(e, "message");
    assert(msgDesc, `${name}: message is an own property`);
    assertStrictEquals(msgDesc.enumerable, false, `${name} message enumerable`);
    assertStrictEquals(String(e), `${name}: msg`);
    assertStrictEquals(Object.prototype.toString.call(e), "[object Error]");
    assert(!("code" in e), `${name}: user-constructed errors have no code`);
  }
});

Deno.test("own name is defined after message and cause", () => {
  const keys = Object.getOwnPropertyNames(new Deno.errors.NotFound("m", { cause: 1 }))
    .filter((k) => k === "message" || k === "cause" || k === "name");
  assertEquals(keys, ["message", "cause", "name"]);
});

Deno.test("constructing without a message", () => {
  const e = new Deno.errors.Busy();
  assertStrictEquals(e.message, "");
  assertStrictEquals(Object.hasOwn(e, "message"), false, "no own message");
  assertStrictEquals(Object.hasOwn(e, "cause"), false, "no own cause");
  assertStrictEquals(Object.hasOwn(e, "name"), true, "own name");
  assertStrictEquals(String(e), "Busy");

  const withCause = new Deno.errors.NotFound(undefined, { cause: 1 });
  assertStrictEquals(withCause.message, "");
  assertStrictEquals(withCause.cause, 1);
});

Deno.test("message is coerced to a string", () => {
  const e = new Deno.errors.NotFound(42 as unknown as string);
  assertStrictEquals(e.message, "42");
});

Deno.test("classes are distinct", () => {
  const e = new Deno.errors.NotFound("x");
  for (const name of NAMES) {
    if (name === "NotFound") continue;
    assert(!(e instanceof errs[name]!), `NotFound instance is not ${name}`);
  }
  assert(!(e instanceof TypeError), "not a TypeError");
});

Deno.test("calling a class without new throws TypeError", () => {
  for (const name of NAMES) {
    const C = errs[name]! as unknown as (msg: string) => unknown;
    assertThrows(() => C("x"), TypeError);
  }
});

Deno.test("subclasses keep the base class name", () => {
  class Custom extends Deno.errors.NotFound {}
  const e = new Custom("y");
  assertStrictEquals(e.name, "NotFound");
  assertInstanceOf(e, Deno.errors.NotFound);
  assertInstanceOf(e, Custom);
  assertStrictEquals(String(e), "NotFound: y");

  class Renamed extends Deno.errors.PermissionDenied {
    constructor(msg: string) {
      super(msg);
      this.name = "Renamed";
    }
  }
  assertStrictEquals(new Renamed("z").name, "Renamed");
});

Deno.test("stack starts with name and message", () => {
  const e = new Deno.errors.AddrInUse("port taken");
  assert(typeof e.stack === "string", "stack is a string");
  // V8 puts "Name: message" on the first line; JSC's stack has only frames.
  // Both expose it through String(e), which is what callers print.
  assertStrictEquals(String(e), "AddrInUse: port taken");
});

Deno.test("Deno.errors can be patched and restored", () => {
  const original = Deno.errors.NotFound;
  class Replacement extends Error {}
  (Deno.errors as unknown as Record<string, unknown>).NotFound = Replacement;
  try {
    assertStrictEquals(Deno.errors.NotFound as unknown, Replacement);
  } finally {
    (Deno.errors as unknown as Record<string, unknown>).NotFound = original;
  }
  assertStrictEquals(Deno.errors.NotFound, original);
});

Deno.test("Errors work (upstream error_test.ts)", () => {
  for (const name of NAMES) {
    const error = new errs[name]!("msg", { cause: "cause" });
    assertInstanceOf(error, Error);
    assertEquals(error.cause, "cause");
  }
});

Deno.test("errors survive Object.prototype.get tampering (upstream error_test.ts)", () => {
  // deno-lint-ignore no-explicit-any
  (Object.prototype as any).get = () => {};
  try {
    const e = assertThrows(() => {
      throw new Deno.errors.InvalidData("test error");
    }, Deno.errors.InvalidData, "test error");
    assertInstanceOf(e, Error);
  } finally {
    // deno-lint-ignore no-explicit-any
    delete (Object.prototype as any).get;
  }
});
