// buno inside a `bun build --compile` executable, the way Swamp ships.
//
// fixtures/standalone/probe.ts is built once into a binary (with
// fixtures/standalone/worker.ts as a second, embedded entry point) and every
// check runs twice, compiled and from source (`bun probe.ts`), from a
// directory other than the binary's:
// - Deno.args, Deno.execPath(), Deno.mainModule, Deno.build (standalone is
//   the only field that differs);
// - Deno.Command re-invoking the program itself (arguments with spaces,
//   quotes, backslashes, Unicode and empty strings; cwd, env, piped stdio,
//   exit code; BUN_BE_BUN=1 turning the binary back into bun);
// - import() of modules written after the build, and B9: Swamp rebuilds a
//   bundle in place and re-imports `file://…?fp=…&h=<sha256>` in the same
//   process. Bun 1.4.5 returns the first module for a `file://` URL whose
//   query changed (measured on Linux, macOS and Windows, compiled and from
//   source; scripts/bun-spike/b09-query-string-import.ts), so that case is a
//   known-gap canary; the two working workarounds (a plain path with the
//   query, a content-addressed file name) are asserted;
// - FFI: a nonblocking pool call and a sync 64-bit call;
// - Workers: an embedded entry point that imports the polyfill itself, a
//   Blob Worker with and without `installDenoGlobal({ workerPreload })`, and
//   the process state every Worker inherits (args, standalone, no
//   mainModule);
// - the subsystems src/deno.ts loads with a literal require() (serve, net,
//   file locks, watchFs) and Deno.inspect, which a bundler could drop.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { removeBestEffort } from "../../scripts/lib/fs_retry.ts";

const repo = resolve(import.meta.dir, "../..");
const fixtures = join(import.meta.dir, "fixtures", "standalone");
const source = join(fixtures, "probe.ts");
const isWindows = process.platform === "win32";

let dir = "";
let exe = "";
let polyfillJs = "";
let runDir = "";

/** Same file, through symlinks (macOS /var → /private/var), case and 8.3 short names on Windows. */
function sameFile(a: string, b: string): boolean {
  const norm = (p: string) => {
    let real = p;
    try {
      real = realpathSync.native(p);
    } catch {}
    return isWindows ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

async function run(cmd: string[], timeout: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const p = Bun.spawn(cmd, {
    cwd: runDir || repo,
    env: { ...process.env, NO_COLOR: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "buno-standalone-"));
  exe = join(dir, isWindows ? "probe.exe" : "probe");
  polyfillJs = join(dir, "polyfill.js");
  runDir = join(dir, "run here");
  mkdirSync(runDir);
  const compiled = await run(
    [process.execPath, "build", "--compile", source, join(fixtures, "worker.ts"), "--outfile", exe],
    240_000,
  );
  if (compiled.code !== 0) throw new Error(`bun build --compile failed:\n${compiled.stdout}${compiled.stderr}`);
  // What `workerPreload` names next to a binary: buno/polyfill built to one file.
  const bundled = await run(
    [process.execPath, "build", join(repo, "src", "polyfill.ts"), "--target", "bun", "--outfile", polyfillJs],
    120_000,
  );
  if (bundled.code !== 0) throw new Error(`bun build failed:\n${bundled.stdout}${bundled.stderr}`);
}, 300_000);

afterAll(() => {
  // Windows keeps an executable locked briefly after it exits, and Bun
  // ignores rmSync's maxRetries (see scripts/lib/fs_retry.ts).
  if (dir) removeBestEffort(dir);
});

type Mode = "compiled" | "source";

async function probe(mode: Mode, ...args: string[]): Promise<any> {
  const cmd = mode === "compiled" ? [exe, ...args] : [process.execPath, source, ...args];
  const r = await run(cmd, 60_000);
  if (r.code !== 0 || r.stderr !== "") {
    throw new Error(`${mode} probe ${args[0]} exited ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  }
  const line = r.stdout.trim().split(/\r?\n/).at(-1) ?? "";
  return JSON.parse(line);
}

const TRICKY = [
  "a b",
  `q"uote`,
  "it's",
  "é ü 日本",
  "",
  "back\\slash",
  "trail\\",
  "--version",
  "-e",
  "x",
  "--",
  "$HOME %PATH%",
];

for (const mode of ["compiled", "source"] as const) {
  const compiled = mode === "compiled";

  describe(`${mode}: Deno.* basics`, () => {
    test("Deno.args are exactly the program's arguments", async () => {
      const got = await probe(mode, "info", ...TRICKY);
      expect(got.args).toEqual(["info", ...TRICKY]);
      expect(got.same).toBe(true);
    }, 60_000);

    test("Deno.execPath() is the binary (from source: bun)", async () => {
      const got = await probe(mode, "info");
      expect(sameFile(got.execPath, compiled ? exe : process.execPath)).toBe(true);
    }, 60_000);

    test("Deno.mainModule names the entry module", async () => {
      const got = await probe(mode, "info");
      expect(got.importMetaMain).toBe(true);
      expect(got.mainModule.startsWith("file:///")).toBe(true);
      const path = fileURLToPath(got.mainModule);
      if (compiled) {
        // B8: /$bunfs/root/probe, or B:\~BUN\root\probe.exe (`~` URL-encoded as %7E).
        expect(path.includes("$bunfs") || path.includes("~BUN")).toBe(true);
        expect(basename(path)).toBe(basename(exe));
      } else {
        expect(sameFile(path, source)).toBe(true);
        expect(got.mainModule).toBe(pathToFileURL(path).href);
      }
    }, 60_000);

    test("Deno.build.standalone is true only when compiled", async () => {
      const [mine, other] = await Promise.all([probe(mode, "info"), probe(compiled ? "source" : "compiled", "info")]);
      expect(mine.build.standalone).toBe(compiled);
      expect({ ...mine.build, standalone: !compiled }).toEqual(other.build);
    }, 60_000);
  });

  describe(`${mode}: Deno.Command re-invoking itself`, () => {
    test("arguments, cwd, env, piped stdio and the exit code reach the child", async () => {
      const cwd = join(dir, `child cwd é-${mode}`);
      mkdirSync(cwd, { recursive: true });
      const got = await probe(mode, "command", cwd, ...TRICKY);
      expect(got.output.code).toBe(3);
      expect(got.output.success).toBe(false);
      expect(got.output.stderr).toBe("child-stderr");
      expect(got.output.stdout.args).toEqual(TRICKY);
      expect(got.output.stdout.standalone).toBe(compiled);
      expect(got.output.stdout.env).toBe("env-ok");
      expect(sameFile(got.output.stdout.cwd, cwd)).toBe(true);
      expect(got.spawned).toMatchObject({
        code: 3,
        success: false,
        stdout: { args: ["--stdin"], stdin: "from the parent" },
      });
      // BUN_BE_BUN=1 makes a compiled binary act as the bun CLI (B8).
      expect(got.bunBeBun).toBe(Bun.version);
    }, 60_000);
  });

  describe(`${mode}: import() from disk`, () => {
    test("a module written after the build loads, with its relative imports and Deno", async () => {
      expect(await probe(mode, "import")).toEqual({
        value: "sibling",
        standalone: compiled,
        tmp: "function",
        meta: true,
        sameNamespace: true,
      });
    }, 60_000);

    test("a rebuilt bundle reloads in the same process through a path query or a new name", async () => {
      const got = await probe(mode, "b9");
      expect({ path3: got.path3, path4: got.path4, named5: got.named5, sameNamespace: got.sameNamespace }).toEqual({
        path3: 3,
        path4: 4,
        named5: 5,
        sameNamespace: true,
      });
    }, 60_000);

    test("known gap (B9): Swamp's file://…?h=<sha256> re-import returns the stale module", async () => {
      // Swamp's loader (extension_loader.ts bundleImportUrl) gets version 1
      // back after rewriting the bundle to version 2. buno stays runtime-only,
      // so the fix is Swamp-side: import the bundle by plain path plus query,
      // or write it under a content-addressed name. If this starts failing
      // with swamp2 === 2, Bun fixed it: drop this canary and the README gap.
      const got = await probe(mode, "b9");
      expect(got.swamp1).toBe(1);
      expect(got.swamp2).toBe(1);
    }, 60_000);
  });

  describe(`${mode}: FFI and Workers`, () => {
    test("FFI: a nonblocking pool call and a sync 64-bit call", async () => {
      expect(await probe(mode, "ffi")).toEqual({ nonblocking: 42, sync: String(2n ** 40n) });
    }, 60_000);

    test("an embedded Worker entry point that imports the polyfill has Deno and FFI", async () => {
      expect(await probe(mode, "worker-entry")).toEqual({
        deno: "object",
        args: ["worker-entry"],
        hasMainModule: false,
        standalone: compiled,
        nonblocking: 9,
        sync: "5",
      });
    }, 60_000);

    test("a Blob Worker without workerPreload inherits the launch state; Deno only from source", async () => {
      // Inside a binary the polyfill is not a file Bun can preload (README
      // "Known gaps"); the Worker patch still passes the launch state.
      expect(await probe(mode, "worker-blob")).toEqual({
        deno: compiled ? "undefined" : "object",
        state: { args: ["worker-blob"], standalone: compiled },
      });
    }, 60_000);

    test("a Blob Worker with workerPreload has Deno, the process's args and standalone", async () => {
      expect(await probe(mode, "worker-blob-preload", polyfillJs)).toEqual({
        deno: "object",
        args: ["worker-blob-preload", polyfillJs],
        hasMainModule: false,
        standalone: compiled,
        nonblocking: 7,
      });
    }, 60_000);
  });

  describe(`${mode}: lazily loaded subsystems`, () => {
    test("serve + fetch, connect/listen, FsFile.lock, watchFs and inspect work", async () => {
      expect(await probe(mode, "lazy")).toEqual({
        serve: "served",
        lock: "ok",
        watchFs: "event",
        inspect: `{ a: [ 1, "b" ] }`,
        connect: "ok",
      });
    }, 60_000);
  });
}
