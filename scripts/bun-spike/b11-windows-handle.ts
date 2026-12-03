/**
 * B11 — Windows: can a Win32 HANDLE be obtained for a Bun file descriptor (for LockFileEx)?
 * Bun's descriptors on Windows are libuv-mapped integers; `_get_osfhandle` only knows CRT fds.
 * Runs only on Windows; elsewhere every check is SKIP(platform).
 *
 * The first CI run (2026-12-03, windows-latest) died with exit 9 and no output when the probe
 * called the CRT's `_get_osfhandle` in-process: passing a non-CRT fd triggers the CRT's
 * invalid-parameter handler, which terminates the process. Every strategy therefore runs in
 * its own child process, so a crash is recorded as data instead of killing the probe.
 *
 * Strategies:
 *  1. CRT `_get_osfhandle(fd)` (ucrtbase.dll, then msvcrt.dll).
 *  2. libuv `uv_get_osfhandle(fd)` exported by the Bun executable itself (for N-API addons).
 *  3. Fallback design (item 46 §3.3 / item 29): a dedicated `CreateFileW` handle per locked
 *     FsFile, locked with `LockFileEx`, contended by a second process.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, check, done, fail, info, row, runBunScript, skipUnlessPlatform, tmpDir } from "./lib.ts";

row("b11", "Windows HANDLE for a descriptor (_get_osfhandle → LockFileEx)");

const LOCKFILE_FAIL_IMMEDIATELY = 0x1;
const LOCKFILE_EXCLUSIVE_LOCK = 0x2;
const FLAGS = LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY;

const dir = process.platform === "win32" ? tmpDir("b11-") : "";
const file = dir ? join(dir, "lock.bin") : "";

const k32Decl = `{
  LockFileEx: { args: ["ptr", "u32", "u32", "u32", "u32", "ptr"], returns: "i32" },
  UnlockFileEx: { args: ["ptr", "u32", "u32", "u32", "ptr"], returns: "i32" },
  GetLastError: { args: [], returns: "u32" },
  GetFileType: { args: ["ptr"], returns: "u32" },
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "ptr" },
  CloseHandle: { args: ["ptr"], returns: "i32" },
}`;

/** Child: obtain a handle for a Bun fs.openSync fd via `how`, then try to lock it. */
function handleChild(how: "crt" | "uv"): string {
  return `
    import { openSync } from "node:fs";
    import { dlopen } from "bun:ffi";
    const out = (o) => console.log("B11RESULT " + JSON.stringify(o, (_k, v) => typeof v === "bigint" ? String(v) : v));
    const fd = openSync(${JSON.stringify(file)}, "r+");
    const k32 = dlopen("kernel32.dll", ${k32Decl});
    let lib = "", get;
    if (${JSON.stringify(how)} === "crt") {
      for (const n of ["ucrtbase.dll", "msvcrt.dll"]) {
        try { get = dlopen(n, { _get_osfhandle: { args: ["i32"], returns: "i64" } }).symbols._get_osfhandle; lib = n; break; } catch {}
      }
    } else {
      try { get = dlopen(process.execPath, { uv_get_osfhandle: { args: ["i32"], returns: "i64" } }).symbols.uv_get_osfhandle; lib = process.execPath; }
      catch (e) { out({ stage: "dlopen", error: String(e) }); process.exit(0); }
    }
    if (!get) { out({ stage: "dlopen", error: "symbol not found" }); process.exit(0); }
    out({ stage: "before-call", lib, fd });
    const h = get(fd);
    const fileType = h !== -1n && h !== 0n ? k32.symbols.GetFileType(Number(h)) : null;
    const ok = h !== -1n && h !== 0n ? k32.symbols.LockFileEx(Number(h), ${FLAGS}, 0, 1, 0, new Uint8Array(32)) : 0;
    out({ stage: "done", lib, fd, handle: h, fileType, lockOk: ok, lastError: ok ? 0 : k32.symbols.GetLastError() });
  `;
}

function parse(stdout: string): Record<string, unknown>[] {
  return stdout.split("\n").filter((l) => l.startsWith("B11RESULT ")).map((l) => JSON.parse(l.slice(10)));
}

async function strategy(how: "crt" | "uv") {
  skipUnlessPlatform("win32");
  writeFileSync(file, "data");
  const r = await runBunScript(handleChild(how), { dir });
  const lines = parse(r.stdout);
  const last = lines.at(-1);
  const detail = { exitCode: r.exitCode, signalCode: r.signalCode, lines, stderr: r.stderr.slice(-800) };
  if (!last || last.stage !== "done") {
    return fail({ error: `${how}: no handle (child ${last?.stage === "before-call" ? "crashed inside the call" : "stopped early"})`, ...detail });
  }
  assert(last.fileType === 1, `${how}: handle is a disk file (GetFileType = FILE_TYPE_DISK)`, detail);
  assert(last.lockOk !== 0, `${how}: LockFileEx succeeded on the handle`, detail);
  return detail;
}

check("CRT _get_osfhandle(fd) on a Bun fs.openSync descriptor (child process)", () => strategy("crt"));

check("libuv uv_get_osfhandle(fd) exported by the Bun executable (child process)", () => strategy("uv"));

check("fallback: CreateFileW handle + LockFileEx excludes another process", async () => {
  skipUnlessPlatform("win32");
  writeFileSync(file, "data");
  // GENERIC_READ|GENERIC_WRITE, FILE_SHARE_READ|WRITE|DELETE, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL
  const lockChild = (holdMs: number) => `
    import { dlopen, ptr } from "bun:ffi";
    const k32 = dlopen("kernel32.dll", ${k32Decl});
    const wpath = Buffer.from(${JSON.stringify(file)} + "\\0", "utf16le");
    const h = k32.symbols.CreateFileW(ptr(wpath), 0xC0000000, 0x7, null, 3, 0x80, null);
    // bun:ffi returns INVALID_HANDLE_VALUE as the bigint 0xFFFFFFFFFFFFFFFFn, never -1.
    if (!h || BigInt(h) === 0xFFFFFFFFFFFFFFFFn) { console.log("B11RESULT " + JSON.stringify({ stage: "open", lastError: k32.symbols.GetLastError() })); process.exit(0); }
    const ov = new Uint8Array(32);
    const ok = k32.symbols.LockFileEx(h, ${FLAGS}, 0, 1, 0, ov);
    console.log("B11RESULT " + JSON.stringify({ stage: "locked", ok, lastError: ok ? 0 : k32.symbols.GetLastError() }));
    if (ok && ${holdMs} > 0) await Bun.sleep(${holdMs});
    if (ok) k32.symbols.UnlockFileEx(h, 0, 1, 0, ov);
    k32.symbols.CloseHandle(h);
  `;
  const holder = runBunScript(lockChild(4000), { dir });
  await Bun.sleep(1500);
  const contended = parse((await runBunScript(lockChild(0), { dir })).stdout).at(-1);
  const held = parse((await holder).stdout).at(-1);
  const after = parse((await runBunScript(lockChild(0), { dir })).stdout).at(-1);
  const detail = { held, contended, after, ERROR_LOCK_VIOLATION: 33 };
  assert(held?.ok, "holder acquired the lock", detail);
  assert(contended && !contended.ok && contended.lastError === 33, "contender refused with ERROR_LOCK_VIOLATION while held", detail);
  assert(after?.ok, "lock is acquirable after release", detail);
  return detail;
}, { timeoutMs: 60_000 });

check("summary", () => {
  skipUnlessPlatform("win32");
  return info({ note: "If both fd strategies fail, item 29 uses the CreateFileW fallback (one extra handle per locked FsFile)." });
});

await done();
