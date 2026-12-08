// Worker entry point for test/bun-only/standalone.test.ts, embedded in the
// executable with `bun build --compile probe.ts worker.ts`. It imports the
// polyfill itself (there is no on-disk polyfill to preload in a binary) and
// uses FFI, as an embedded FFI worker would.

import "../../../../src/polyfill.ts";

const os = Deno.build.os;
const LIBC = os === "windows" ? "ucrtbase.dll" : os === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
const lib = Deno.dlopen(LIBC, {
  abs: { parameters: ["i32"], result: "i32", nonblocking: true },
  llabs: { parameters: ["i64"], result: "i64" },
});
postMessage({
  deno: typeof Deno,
  args: Deno.args,
  hasMainModule: "mainModule" in Deno,
  standalone: Deno.build.standalone,
  nonblocking: await lib.symbols.abs(-9),
  sync: String(lib.symbols.llabs(-5n)),
});
lib.close();
