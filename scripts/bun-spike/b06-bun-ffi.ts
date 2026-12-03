/**
 * B6 — bun:ffi covers Swamp's Deno.dlopen symbol tables.
 * Tables copied from ../swamp/src/infrastructure/{runtime/process.ts, runtime/process_ancestry.ts,
 * persistence/barrier_sync.ts, process/windows_job.ts, process/windows_stop_request.ts}.
 * Deno type names are translated where Bun lacks them; untranslated acceptance is probed separately.
 */
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { assert, check, done, info, platform, row, Skip, skipUnlessPlatform, tmpDir, withTimeout } from "./lib.ts";

row("b06", "bun:ffi (Swamp's symbol tables, bigint results, null buffers, Worker)");

const ffi = await import("bun:ffi");
const { dlopen } = ffi;
const cString = (s: string) => new TextEncoder().encode(`${s}\0`);
const dir = tmpDir("b06-");
const LIBC = "libc.so.6";

function tryDlopen(lib: string, symbols: Record<string, unknown>): { ok: true; lib: ReturnType<typeof dlopen> } | { ok: false; error: string } {
  try {
    return { ok: true, lib: dlopen(lib, symbols as any) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// --- type-name acceptance (Deno names used by Swamp) ------------------------------------

check("Deno type names accepted by bun:ffi (usize, isize, buffer, pointer, u64, i64)", () => {
  const lib = platform.windows ? "kernel32.dll" : platform.darwin ? "libSystem.B.dylib" : LIBC;
  const sym = platform.windows ? "GetCurrentProcessId" : "getpid";
  // The roles Swamp's tables use each name in (results: i32/u32/i64/isize/pointer; params: + buffer/u64/usize).
  const resultNames = ["i32", "u32", "i64", "u64", "usize", "isize", "pointer"];
  const paramNames = ["i32", "u32", "u64", "usize", "pointer", "buffer"];
  const out: Record<string, string> = {};
  const probe = (key: string, def: { args: string[]; returns: string }) => {
    // Binding only; the symbol is never called with the probe signature.
    const r = tryDlopen(lib, { [sym]: def });
    out[key] = r.ok ? "ok" : r.error;
    if (r.ok) r.lib.close();
  };
  for (const t of resultNames) probe(`result:${t}`, { args: [], returns: t });
  for (const t of paramNames) probe(`param:${t}`, { args: [t], returns: "i32" });
  const rejected = Object.entries(out)
    .filter(([, v]) => v !== "ok")
    .map(([k]) => k);
  return rejected.length === 0 ? out : info({ ...out, rejected, note: "rejected names need a translation in the shim (e.g. isize→i64, usize→u64)" });
});

// --- Linux tables (process.ts / process_ancestry.ts) ---------------------------------------

check("process.ts LINUX_LIBC_SYMBOLS: access + readlink(usize bigint) → isize", () => {
  skipUnlessPlatform("linux");
  const lib = dlopen(LIBC, {
    access: { args: ["buffer", "i32"], returns: "i32" },
    readlink: { args: ["buffer", "buffer", "usize"], returns: "i64" },
  });
  const acc = lib.symbols.access(cString(`/proc/${process.pid}`), 0);
  const buf = new Uint8Array(256);
  const n = lib.symbols.readlink(cString("/proc/self/ns/pid"), buf, BigInt(256));
  const nNum = lib.symbols.readlink(cString("/proc/self/ns/pid"), buf, 256 as unknown as bigint);
  lib.close();
  const link = new TextDecoder().decode(buf.subarray(0, Number(n)));
  assert(acc === 0, "access(/proc/pid) === 0", acc);
  assert(/^pid:\[\d+\]$/.test(link), "readlink(/proc/self/ns/pid)", link);
  return { access: acc, readlinkResult: n, readlinkResultType: typeof n, usizeAsNumberAlsoWorks: Number(nNum) === Number(n), link };
});

check("process.ts getrlimit/setrlimit with BigUint64Array buffer", () => {
  skipUnlessPlatform("linux", "darwin");
  const lib = dlopen(platform.darwin ? "libSystem.B.dylib" : LIBC, {
    getrlimit: { args: ["i32", "buffer"], returns: "i32" },
    setrlimit: { args: ["i32", "buffer"], returns: "i32" },
  });
  const RLIMIT_NOFILE = platform.linux ? 7 : 8;
  const rlimit = new BigUint64Array(2);
  const view = new Uint8Array(rlimit.buffer);
  const g = lib.symbols.getrlimit(RLIMIT_NOFILE, view);
  const before = [rlimit[0], rlimit[1]];
  const s = lib.symbols.setrlimit(RLIMIT_NOFILE, view); // same values: no change
  lib.close();
  assert(g === 0 && s === 0, "getrlimit/setrlimit return 0", { g, s });
  assert(typeof before[0] === "bigint" && before[0]! > 0n, "soft limit read", before);
  return { soft: before[0], hard: before[1], hardIsInfinity: before[1] === 0xffffffffffffffffn };
});

check("process_ancestry.ts LIBC_SYMBOLS: open/read into subarray/close/readlink/sysconf(i64)", () => {
  skipUnlessPlatform("linux");
  const lib = dlopen(LIBC, {
    open: { args: ["buffer", "i32"], returns: "i32" },
    read: { args: ["i32", "buffer", "usize"], returns: "i64" },
    close: { args: ["i32"], returns: "i32" },
    readlink: { args: ["buffer", "buffer", "usize"], returns: "i64" },
    sysconf: { args: ["i32"], returns: "i64" },
  });
  const O_CLOEXEC = 0o2000000;
  const fd = lib.symbols.open(cString("/proc/self/stat"), 0 | O_CLOEXEC);
  const buffer = new Uint8Array(4096);
  const offset = 10;
  const n = Number(lib.symbols.read(fd, buffer.subarray(offset), BigInt(buffer.length - offset)));
  const closed = lib.symbols.close(fd);
  const exe = new Uint8Array(4096);
  const exeLen = Number(lib.symbols.readlink(cString("/proc/self/exe"), exe, BigInt(4096)));
  const clk = lib.symbols.sysconf(2); // _SC_CLK_TCK
  lib.close();
  const head = buffer.subarray(0, offset);
  const text = new TextDecoder().decode(buffer.subarray(offset, offset + n));
  assert(fd >= 0 && n > 0 && closed === 0, "open/read/close", { fd, n, closed });
  assert(head.every((b) => b === 0) && text.startsWith(`${process.pid} (`), "read landed at the subarray offset", { head: Array.from(head), text: text.slice(0, 40) });
  return { fd, bytes: n, statPrefix: text.slice(0, 30), exe: new TextDecoder().decode(exe.subarray(0, exeLen)), sysconfClkTck: clk, sysconfType: typeof clk };
});

check("64-bit result types (u64/i64/usize) and *_fast variants", () => {
  skipUnlessPlatform("linux", "darwin");
  const types: Record<string, string> = {};
  for (const t of ["u64", "i64", "usize", "u64_fast", "i64_fast"]) {
    const r = tryDlopen(platform.darwin ? "libSystem.B.dylib" : LIBC, { strlen: { args: ["buffer"], returns: t } });
    if (!r.ok) {
      types[t] = `rejected: ${r.error}`;
      continue;
    }
    const v = (r.lib.symbols.strlen as unknown as (b: Uint8Array) => unknown)(cString("hello"));
    types[t] = `${typeof v} ${String(v)}`;
    r.lib.close();
  }
  assert(types.u64?.startsWith("bigint") && types.i64?.startsWith("bigint"), "u64/i64 return bigint (Deno contract)", types);
  return { results: types, denoContract: "u64/i64/usize/isize always bigint; narrower ints number" };
});

check("null for a buffer argument (Swamp sysctl/CreateJobObjectW pass null)", () => {
  skipUnlessPlatform("linux", "darwin");
  const lib = dlopen(platform.darwin ? "libSystem.B.dylib" : LIBC, { access: { args: ["buffer", "i32"], returns: "i32" } });
  let r: unknown;
  try {
    r = lib.symbols.access(null as unknown as Uint8Array, 0);
  } catch (e) {
    r = `threw: ${(e as Error).message}`;
  }
  lib.close();
  assert(r === -1, "access(NULL) → -1 (EFAULT), i.e. null accepted for buffer", r);
  return { accessNull: r };
});

check("null for a pointer argument; 'ptr' params accept TypedArray or null (buffer workaround)", () => {
  skipUnlessPlatform("linux", "darwin");
  const lib = dlopen(platform.darwin ? "libSystem.B.dylib" : LIBC, {
    time: { args: ["pointer"], returns: "i64" },
    access: { args: ["ptr", "i32"], returns: "i32" },
    open: { args: ["ptr", "i32"], returns: "i32" },
    read: { args: ["i32", "ptr", "u64"], returns: "i64" },
    close: { args: ["i32"], returns: "i32" },
  });
  const t = lib.symbols.time(null);
  const fd = lib.symbols.open(cString(platform.linux ? "/proc/self/stat" : "/etc/hosts") as unknown as number, 0);
  const buf = new Uint8Array(512);
  const n = Number(lib.symbols.read(fd, buf.subarray(10) as unknown as number, 100n));
  lib.symbols.close(fd);
  const offsetKept = buf.subarray(0, 10).every((b) => b === 0) && buf[10] !== 0 && n > 0;
  const viaTyped = lib.symbols.access(cString(`/proc/${process.pid}`) as unknown as number, 0);
  const viaNull = lib.symbols.access(null, 0);
  lib.close();
  assert(typeof t === "bigint" && Math.abs(Number(t) - Date.now() / 1000) < 5, "time(NULL)", t);
  assert(viaTyped === (platform.linux ? 0 : -1) && viaNull === -1, "ptr param takes TypedArray and null", { viaTyped, viaNull });
  assert(offsetKept, "ptr param honors subarray byteOffset", { n, head: Array.from(buf.subarray(0, 12)) });
  return { subarrayOffsetKept: offsetKept, timeNull: t, ptrParamTypedArray: viaTyped, ptrParamNull: viaNull, workaround: "declare Deno 'buffer' params as 'ptr' in Bun so null passes through" };
});

check("missing library throws", () => {
  let missing: string;
  try {
    dlopen("libdefinitely-not-here.so.9", { x: { args: [], returns: "void" } });
    missing = "did not throw";
  } catch (e) {
    missing = `${(e as Error).name}: ${(e as Error).message}`;
  }
  return info({ missingLibrary: missing });
});

check("libc.so.6 resolvable on this system (Swamp hard-codes it; fails on musl)", () => {
  skipUnlessPlatform("linux");
  const r = tryDlopen(LIBC, { getpid: { args: [], returns: "i32" } });
  if (r.ok) r.lib.close();
  assert(r.ok, "dlopen(libc.so.6)", r);
  return { arch: process.arch };
});

// --- Worker (nonblocking emulation) -----------------------------------------------------

check("dlopen inside a Worker (nonblocking symbol emulation) + round-trip cost", async () => {
  skipUnlessPlatform("linux", "darwin");
  const file = join(dir, "data.bin");
  const fd = openSync(file, "w");
  writeSync(fd, "x".repeat(4096));
  const workerFile = join(dir, "ffi-worker.ts");
  await Bun.write(
    workerFile,
    `import { dlopen } from "bun:ffi";
     const lib = dlopen(${JSON.stringify(platform.darwin ? "libSystem.B.dylib" : LIBC)}, {
       fsync: { args: ["i32"], returns: "i32" },
       getpid: { args: [], returns: "i32" },
     });
     self.onmessage = (e) => {
       const { id, op, arg } = e.data;
       const result = op === "fsync" ? lib.symbols.fsync(arg) : lib.symbols.getpid();
       postMessage({ id, result });
     };`,
  );
  const w = new Worker(workerFile);
  w.unref();
  let next = 0;
  const pendingCalls = new Map<number, (v: number) => void>();
  w.onmessage = (e) => pendingCalls.get(e.data.id)?.(e.data.result);
  const call = (op: string, arg?: number) =>
    new Promise<number>((resolve) => {
      const id = next++;
      pendingCalls.set(id, resolve);
      w.postMessage({ id, op, arg });
    });
  const fsyncResult = await withTimeout(call("fsync", fd), 10_000);
  const pidInWorker = await call("getpid");
  const N = 200;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) await call("getpid");
  const perCallUs = Math.round(((performance.now() - t0) / N) * 1000);
  w.terminate();
  closeSync(fd);
  assert(fsyncResult === 0, "fsync via worker", fsyncResult);
  assert(pidInWorker === process.pid, "worker shares the process", pidInWorker);
  return { fsyncResult, pidInWorker, roundTripMicros: perCallUs };
});

// --- macOS tables (barrier_sync.ts, process_ancestry.ts libproc/sysctl) -------------------

check("macOS barrier_sync LIBSYSTEM_SYMBOLS (open/fcntl F_BARRIERFSYNC/close)", () => {
  skipUnlessPlatform("darwin");
  const lib = dlopen("libSystem.B.dylib", {
    open: { args: ["buffer", "i32"], returns: "i32" },
    fcntl: { args: ["i32", "i32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
  const file = join(dir, "barrier.bin");
  closeSync(openSync(file, "w"));
  const O_RDONLY = 0;
  const O_CLOEXEC = 0x1000000;
  const fd = lib.symbols.open(cString(file), O_RDONLY | O_CLOEXEC);
  const r = lib.symbols.fcntl(fd, 85); // F_BARRIERFSYNC
  const c = lib.symbols.close(fd);
  lib.close();
  assert(fd >= 0 && r !== -1 && c === 0, "barrier fsync", { fd, r, c });
  return { fd, fcntl: r, close: c, note: "nonblocking: true is emulated via the Worker check" };
});

check("macOS process_ancestry LIBPROC_SYMBOLS (proc_pidinfo u64 0n, proc_pidpath)", () => {
  skipUnlessPlatform("darwin");
  const lib = dlopen("libSystem.B.dylib", {
    proc_pidinfo: { args: ["i32", "i32", "u64", "buffer", "i32"], returns: "i32" },
    proc_pidpath: { args: ["i32", "buffer", "u32"], returns: "i32" },
  });
  const PROC_PIDTBSDINFO = 3;
  const info136 = new Uint8Array(136);
  const n = lib.symbols.proc_pidinfo(process.pid, PROC_PIDTBSDINFO, 0n, info136, info136.length);
  const path = new Uint8Array(4096);
  const pl = lib.symbols.proc_pidpath(process.pid, path, path.length);
  lib.close();
  const dv = new DataView(info136.buffer);
  // struct proc_bsdinfo: pbi_flags, pbi_status, pbi_xstatus, pbi_pid (12), pbi_ppid (16); Swamp's PBI_PID_OFFSET = 12.
  const pid = dv.getUint32(12, true); // pbi_pid
  const ppid = dv.getUint32(16, true); // pbi_ppid
  assert(n === 136 && pid === process.pid, "proc_pidinfo", { n, pid });
  return { pid, ppid, path: new TextDecoder().decode(path.subarray(0, pl)) };
});

check("macOS process_ancestry SYSCTL_SYMBOLS (null buffer arg, usize 0n)", () => {
  skipUnlessPlatform("darwin");
  const lib = dlopen("libSystem.B.dylib", {
    sysctl: { args: ["buffer", "u32", "buffer", "buffer", "buffer", "u64"], returns: "i32" },
  });
  const mib = new Int32Array([1, 14, 1, process.pid]); // CTL_KERN, KERN_PROC, KERN_PROC_PID
  const out = new Uint8Array(648);
  const length = new BigUint64Array([BigInt(out.length)]);
  const r = lib.symbols.sysctl(new Uint8Array(mib.buffer), mib.length, out, new Uint8Array(length.buffer), null as unknown as Uint8Array, 0n);
  lib.close();
  assert(r === 0 && length[0] === 648n, "sysctl(kern.proc.pid)", { r, length: length[0] });
  return { r, length: length[0] };
});

// --- Windows tables (process.ts, windows_job.ts, windows_stop_request.ts) -------------------

check("Windows process.ts KERNEL32_LIVENESS_SYMBOLS (OpenProcess → pointer, null compare)", () => {
  skipUnlessPlatform("win32");
  const lib = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "pointer" },
    GetExitCodeProcess: { args: ["pointer", "buffer"], returns: "i32" },
    CloseHandle: { args: ["pointer"], returns: "i32" },
  });
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const h = lib.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process.pid);
  const code = new Uint32Array(1);
  const ok = lib.symbols.GetExitCodeProcess(h, new Uint8Array(code.buffer));
  const closed = lib.symbols.CloseHandle(h);
  const missing = lib.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, 0x7ffffff0);
  lib.close();
  assert(h !== null && ok !== 0 && code[0] === 259, "own process is STILL_ACTIVE", { h, ok, code: code[0] });
  return { handleType: typeof h, exitCode: code[0], closed, nonexistentPidHandle: missing, nonexistentIsNull: missing === null };
});

check("Windows windows_job.ts KERNEL32_SYMBOLS (CreateJobObjectW(null,null), SetInformationJobObject)", () => {
  skipUnlessPlatform("win32");
  const lib = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["pointer", "pointer"], returns: "pointer" },
    SetInformationJobObject: { args: ["pointer", "i32", "buffer", "u32"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "pointer" },
    AssignProcessToJobObject: { args: ["pointer", "pointer"], returns: "i32" },
    TerminateJobObject: { args: ["pointer", "u32"], returns: "i32" },
    CloseHandle: { args: ["pointer"], returns: "i32" },
  });
  const job = lib.symbols.CreateJobObjectW(null, null);
  const infoBuf = new Uint8Array(144);
  new DataView(infoBuf.buffer).setUint32(16, 0x2000, true); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  const set = lib.symbols.SetInformationJobObject(job, 9, infoBuf, infoBuf.length);
  const child = Bun.spawn(["cmd", "/c", "ping -n 30 127.0.0.1 >NUL"], { stdio: ["ignore", "ignore", "ignore"] });
  const PROCESS_SET_QUOTA = 0x0100;
  const PROCESS_TERMINATE = 0x0001;
  const ph = lib.symbols.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, child.pid);
  const assigned = lib.symbols.AssignProcessToJobObject(job, ph);
  const terminated = lib.symbols.TerminateJobObject(job, 1);
  lib.symbols.CloseHandle(ph);
  const closed = lib.symbols.CloseHandle(job);
  lib.close();
  assert(job !== null && set !== 0 && assigned !== 0 && terminated !== 0, "job object lifecycle", { job, set, assigned, terminated });
  return { set, assigned, terminated, closed };
});

check("Windows windows_stop_request.ts KERNEL32_SYMBOLS (Uint16Array wide-string buffer)", () => {
  skipUnlessPlatform("win32");
  const lib = dlopen("kernel32.dll", {
    CreateEventW: { args: ["pointer", "i32", "i32", "buffer"], returns: "pointer" },
    OpenEventW: { args: ["u32", "i32", "buffer"], returns: "pointer" },
    SetEvent: { args: ["pointer"], returns: "i32" },
    WaitForSingleObject: { args: ["pointer", "u32"], returns: "u32" },
    CloseHandle: { args: ["pointer"], returns: "i32" },
  });
  const wide = (s: string) => {
    const a = new Uint16Array(s.length + 1);
    for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
    return a;
  };
  const name = wide(`Local\\buno-spike-${process.pid}`);
  const ev = lib.symbols.CreateEventW(null, 0, 0, name as unknown as Uint8Array);
  const before = lib.symbols.WaitForSingleObject(ev, 0);
  const EVENT_MODIFY_STATE = 0x0002;
  const SYNCHRONIZE = 0x00100000;
  const opened = lib.symbols.OpenEventW(EVENT_MODIFY_STATE | SYNCHRONIZE, 0, name as unknown as Uint8Array);
  const set = lib.symbols.SetEvent(opened);
  const after = lib.symbols.WaitForSingleObject(ev, 0);
  lib.symbols.CloseHandle(opened);
  lib.symbols.CloseHandle(ev);
  lib.close();
  const WAIT_TIMEOUT = 0x102;
  assert(ev !== null && opened !== null && before === WAIT_TIMEOUT && set !== 0 && after === 0, "named event round trip", { before, set, after });
  return { before, after };
});

check("Linux arm64 / musl coverage", async () => {
  skipUnlessPlatform("linux");
  const ldd = Bun.spawnSync(["ldd", "--version"], { stderr: "pipe" });
  const musl = /musl/i.test(ldd.stdout.toString() + ldd.stderr.toString());
  if (process.arch !== "arm64" && !musl) throw new Skip(`platform: needs linux-arm64 or musl (running ${process.arch}, glibc) — pending CI`);
  return { arch: process.arch, musl, note: "the Linux checks above ran on this arch/libc" };
});

await done();
