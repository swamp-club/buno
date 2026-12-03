/**
 * B8 — `bun build --compile` facts for Deno.execPath/mainModule/build.standalone and the FFI worker.
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { assert, check, done, platform, row, run, runBun, tmpDir } from "./lib.ts";

row("b08", "bun build --compile (Bun.main, standalone signal, on-disk import, embedded FFI worker)");

const dir = tmpDir("b08-");
const libc = platform.windows ? "kernel32.dll" : platform.darwin ? "libSystem.B.dylib" : "libc.so.6";
const pidSym = platform.windows ? "GetCurrentProcessId" : "getpid";

await Bun.write(
  join(dir, "app.ts"),
  `
const info: Record<string, unknown> = {
  BunMain: Bun.main,
  importMetaMain: import.meta.main,
  importMetaUrl: import.meta.url,
  importMetaPath: import.meta.path,
  execPath: process.execPath,
  argv: process.argv,
  embeddedFiles: Bun.embeddedFiles.map((f) => (f as File).name),
  isBunfsMain: Bun.main.startsWith("/$bunfs/") || /^[A-Z]:[\\\\/]~BUN[\\\\/]/i.test(Bun.main),
};
try {
  const mod = await import(process.argv.at(-1)!);
  info.onDiskImport = mod.value;
} catch (e) {
  info.onDiskImport = "error: " + (e as Error).message;
}
info.worker = await new Promise((resolve) => {
  try {
    const w = new Worker("./worker.ts");
    const t = setTimeout(() => resolve("timeout"), 5000);
    w.onmessage = (e) => { clearTimeout(t); w.terminate(); resolve(e.data); };
    w.onerror = (e) => { clearTimeout(t); resolve("worker error: " + (e as ErrorEvent).message); };
  } catch (e) {
    resolve("worker threw: " + (e as Error).message);
  }
});
console.log("APP " + JSON.stringify(info));
`,
);
await Bun.write(
  join(dir, "worker.ts"),
  `import { dlopen } from "bun:ffi";
   const lib = dlopen(${JSON.stringify(libc)}, { ${pidSym}: { args: [], returns: "i32" } });
   postMessage({ ffiPid: lib.symbols.${pidSym}(), processPid: process.pid });`,
);
const onDisk = join(dir, "ondisk.mjs");
await Bun.write(onDisk, "export const value = 'on-disk-module';");

const exe = join(dir, platform.windows ? "app.exe" : "app");
let buildOut: { exitCode: number | null; stderr: string; ms: number } | undefined;
async function build() {
  if (!buildOut) {
    const r = await runBun(["build", "--compile", "./app.ts", "./worker.ts", "--outfile", exe], { cwd: dir, timeoutMs: 120_000 });
    buildOut = { exitCode: r.exitCode, stderr: r.stderr.slice(-800), ms: r.ms };
  }
  return buildOut;
}
const parse = (stdout: string) => {
  const line = stdout.split("\n").find((l) => l.startsWith("APP "));
  return line ? JSON.parse(line.slice(4)) : null;
};

check(
  "compile succeeds (entry + worker entrypoint)",
  async () => {
    const b = await build();
    assert(b.exitCode === 0, "bun build --compile", b);
    return { buildMs: b.ms };
  },
  { timeoutMs: 130_000 },
);

let compiled: Record<string, any> | null = null;
let source: Record<string, any> | null = null;

check(
  "Bun.main / import.meta / execPath / argv: compiled vs source",
  async () => {
    await build();
    const otherCwd = tmpDir("b08-cwd-");
    const c = await run([exe, "extra-arg", onDisk], { cwd: otherCwd, timeoutMs: 20_000 });
    compiled = parse(c.stdout);
    const s = await runBun([join(dir, "app.ts"), "extra-arg", onDisk], { cwd: dir, timeoutMs: 20_000 });
    source = parse(s.stdout);
    assert(compiled, "compiled app printed info", { stdout: c.stdout, stderr: c.stderr.slice(-600) });
    // Compare resolved paths: on macOS the temp dir is under the /var → /private/var symlink and execPath is resolved.
    // On Windows, os.tmpdir() can be an 8.3 short path (RUNNER~1) while execPath is the long
    // path; realpathSync.native resolves both, and the comparison is case-insensitive there.
    const sameFile = (a: string, b: string) => {
      const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
      try {
        return norm(realpathSync.native(a)) === norm(realpathSync.native(b));
      } catch {
        return norm(a) === norm(b);
      }
    };
    assert(typeof compiled.execPath === "string" && sameFile(compiled.execPath, exe), "process.execPath is the binary", { execPath: compiled.execPath, exe });
    const pick = (o: Record<string, any> | null) =>
      o && { BunMain: o.BunMain, importMetaMain: o.importMetaMain, importMetaUrl: o.importMetaUrl, execPath: o.execPath, argv: o.argv, embeddedFiles: o.embeddedFiles };
    return { compiled: pick(compiled), source: pick(source) };
  },
  { timeoutMs: 140_000 },
);

check(
  "reliable standalone signal (Bun.main under /$bunfs/ or B:\\~BUN\\)",
  async () => {
    await build();
    if (!compiled) compiled = parse((await run([exe, onDisk], { timeoutMs: 20_000 })).stdout);
    if (!source) source = parse((await runBun([join(dir, "app.ts"), onDisk], { cwd: dir })).stdout);
    assert(compiled?.isBunfsMain === true && source?.isBunfsMain === false, "signal is true only when compiled", {
      compiled: compiled?.BunMain,
      source: source?.BunMain,
    });
    return { compiledMain: compiled.BunMain, sourceMain: source!.BunMain, mainModuleForDeno: "file://" + compiled.BunMain };
  },
  { timeoutMs: 140_000 },
);

check(
  "on-disk dynamic import() from a compiled binary",
  async () => {
    await build();
    assert(compiled?.onDiskImport === "on-disk-module", "import() of an absolute on-disk path", compiled?.onDiskImport);
    return { onDiskImport: compiled.onDiskImport };
  },
  { timeoutMs: 140_000 },
);

check(
  "embedded Worker that dlopens libc (FFI worker inside the binary)",
  async () => {
    await build();
    const w = compiled?.worker;
    assert(w && typeof w === "object" && w.ffiPid === w.processPid, "embedded worker ran FFI", w);
    return w;
  },
  { timeoutMs: 140_000 },
);

check(
  "BUN_BE_BUN=1 runs the binary as the bun CLI",
  async () => {
    await build();
    const r = await run([exe, "--version"], { env: { ...process.env, BUN_BE_BUN: "1" }, timeoutMs: 20_000 });
    assert(r.stdout.trim() === Bun.version, "prints the bun version", { stdout: r.stdout, stderr: r.stderr.slice(-300) });
    return { version: r.stdout.trim() };
  },
  { timeoutMs: 140_000 },
);

await done();
