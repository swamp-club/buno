/**
 * B11 — Windows: can a Win32 HANDLE be obtained for a Bun file descriptor (for LockFileEx)?
 * Bun's descriptors on Windows are libuv-mapped integers; `_get_osfhandle` only knows CRT fds.
 * Runs only on Windows; elsewhere every check is SKIP(platform).
 */
import { closeSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, check, done, info, row, runBunScript, skipUnlessPlatform, tmpDir } from "./lib.ts";

row("b11", "Windows HANDLE for a descriptor (_get_osfhandle → LockFileEx)");

const LOCKFILE_FAIL_IMMEDIATELY = 0x1;
const LOCKFILE_EXCLUSIVE_LOCK = 0x2;
const INVALID_HANDLE = -1n;

// Symbol tables are typed loosely: bun-types' FFI generics reject the casts this Windows-only probe needs.
// biome-ignore lint/suspicious/noExplicitAny: see above
type Sym = "_get_osfhandle" | "LockFileEx" | "UnlockFileEx" | "GetLastError" | "GetFileType";
// biome-ignore lint/suspicious/noExplicitAny: see above
type Lib = { symbols: Record<Sym, (...args: any[]) => any>; close(): void };
function loadLibs(): { crt: Lib | undefined; crtName: string; k32: Lib } {
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  let crt: Lib | undefined;
  let crtName = "";
  for (const name of ["ucrtbase.dll", "msvcrt.dll"]) {
    try {
      crt = dlopen(name, { _get_osfhandle: { args: ["i32"], returns: "i64" } }) as unknown as Lib;
      crtName = name;
      break;
    } catch {
      // try the next CRT
    }
  }
  const k32 = dlopen("kernel32.dll", {
    LockFileEx: { args: ["ptr", "u32", "u32", "u32", "u32", "ptr"], returns: "i32" },
    UnlockFileEx: { args: ["ptr", "u32", "u32", "u32", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
    GetFileType: { args: ["ptr"], returns: "u32" },
  }) as unknown as Lib;
  return { crt, crtName, k32 };
}

const dir = process.platform === "win32" ? tmpDir("b11-") : "";
const file = dir ? join(dir, "lock.bin") : "";

check("_get_osfhandle(fd) on a Bun fs.openSync descriptor", () => {
  skipUnlessPlatform("win32");
  writeFileSync(file, "data");
  const fd = openSync(file, "r+");
  const { crt, crtName, k32 } = loadLibs();
  assert(crt, "a CRT with _get_osfhandle loads", { crtName });
  const h = crt.symbols._get_osfhandle(fd) as bigint;
  const fileType = h !== INVALID_HANDLE ? k32.symbols.GetFileType(Number(h)) : null;
  closeSync(fd);
  assert(h !== INVALID_HANDLE, "_get_osfhandle returned a handle (not -1)", { fd, h });
  return { crtName, fd, handle: h, getFileType: fileType, FILE_TYPE_DISK: 1 };
});

check("LockFileEx on that handle excludes another process", async () => {
  skipUnlessPlatform("win32");
  writeFileSync(file, "data");
  const fd = openSync(file, "r+");
  const { crt, k32 } = loadLibs();
  const h = Number(crt!.symbols._get_osfhandle(fd) as bigint);
  const overlapped = new Uint8Array(32); // OVERLAPPED on x64/arm64
  const locked = k32.symbols.LockFileEx(h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, overlapped as unknown as number);
  const lockErr = locked ? 0 : k32.symbols.GetLastError();
  const contender = `
    import { openSync } from "node:fs";
    import { dlopen } from "bun:ffi";
    const crt = (() => { for (const n of ["ucrtbase.dll", "msvcrt.dll"]) { try { return dlopen(n, { _get_osfhandle: { args: ["i32"], returns: "i64" } }); } catch {} } })();
    const k32 = dlopen("kernel32.dll", { LockFileEx: { args: ["ptr","u32","u32","u32","u32","ptr"], returns: "i32" }, GetLastError: { args: [], returns: "u32" } });
    const fd = openSync(${JSON.stringify(file)}, "r+");
    const h = Number(crt.symbols._get_osfhandle(fd));
    const ok = k32.symbols.LockFileEx(h, ${LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY}, 0, 1, 0, new Uint8Array(32));
    console.log(JSON.stringify({ ok, err: ok ? 0 : k32.symbols.GetLastError() }));`;
  const whileHeld = JSON.parse((await runBunScript(contender, { dir })).stdout.trim() || "{}");
  const unlocked = k32.symbols.UnlockFileEx(h, 0, 1, 0, overlapped as unknown as number);
  const afterRelease = JSON.parse((await runBunScript(contender, { dir })).stdout.trim() || "{}");
  closeSync(fd);
  assert(locked !== 0, "parent acquired the lock", { lockErr });
  assert(whileHeld.ok === 0 && afterRelease.ok !== 0, "contender blocked while held, succeeds after release", { whileHeld, afterRelease });
  return { whileHeld, unlocked, afterRelease, ERROR_LOCK_VIOLATION: 33 };
});

check("fallback: CreateFileW-opened handle per locked FsFile", () => {
  skipUnlessPlatform("win32");
  return info({ note: "only needed if the checks above fail; design in plan §3.3 / item 29" });
});

await done();
