// mapError() parity cases.
//
// `mapError` is internal to buno, and Phase 0 has no Deno.* filesystem or
// network adapters to drive it through, so it cannot be reached from a
// test/differential file. Instead this script triggers the same real OS
// failures on both runtimes and prints what was thrown as JSON:
//
//   deno run -A test/parity/os_errors.ts   → Deno.* APIs (the reference)
//   bun test/parity/os_errors.ts           → node:* APIs + mapError()
//
// scripts/run-differential-tests.ts runs both and fails on any difference
// in class, name, message, or code. Once Phase 1 adds the Deno.* adapters,
// these cases move into test/differential/ as ordinary tests.

type Platform = "linux" | "darwin" | "windows";

interface Case {
  id: string;
  /** Platforms the case is skipped on (e.g. symlinks need privileges on Windows). */
  skipOn?: Platform[];
  deno: (t: Fixture) => unknown;
  bun: (t: Fixture, b: BunSide) => unknown;
}

interface Fixture {
  root: string;
  file: string;
  dir: string;
  nonEmptyDir: string;
  missing: string;
  readOnlyDir: string;
  loopA: string;
  freePort: number;
  busyPort: number;
}

interface BunSide {
  fs: typeof import("node:fs");
  net: typeof import("node:net");
  mapError: (err: unknown, op?: string, path?: string, dest?: string) => unknown;
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
const platform: Platform = process.platform === "win32"
  ? "windows"
  : process.platform === "darwin"
  ? "darwin"
  : "linux";

const sep = platform === "windows" ? "\\" : "/";
const join = (...parts: string[]) => parts.join(sep);

function rethrow(b: BunSide, op?: string, path?: string, dest?: string) {
  return (err: unknown): never => {
    throw b.mapError(err, op, path, dest);
  };
}

function sync(b: BunSide, fn: () => unknown, op: string, path?: string, dest?: string) {
  try {
    return fn();
  } catch (err) {
    rethrow(b, op, path, dest)(err);
  }
}

const cases: Case[] = [
  {
    id: "stat missing (ENOENT)",
    deno: (t) => Deno.statSync(t.missing),
    bun: (t, b) => sync(b, () => b.fs.statSync(t.missing), "stat", t.missing),
  },
  {
    id: "lstat missing (ENOENT)",
    deno: (t) => Deno.lstatSync(t.missing),
    bun: (t, b) => sync(b, () => b.fs.lstatSync(t.missing), "lstat", t.missing),
  },
  {
    id: "stat through a file (ENOTDIR)",
    skipOn: ["windows"],
    deno: (t) => Deno.statSync(join(t.file, "x")),
    bun: (t, b) => sync(b, () => b.fs.statSync(join(t.file, "x")), "stat", join(t.file, "x")),
  },
  {
    id: "mkdir existing (EEXIST)",
    deno: (t) => Deno.mkdirSync(t.dir),
    bun: (t, b) => sync(b, () => b.fs.mkdirSync(t.dir), "mkdir", t.dir),
  },
  {
    id: "readTextFile missing (ENOENT)",
    deno: (t) => Deno.readTextFile(t.missing),
    bun: (t, b) => b.fs.promises.readFile(t.missing, "utf8").catch(rethrow(b, "readfile", t.missing)),
  },
  {
    id: "writeTextFile onto a directory (EISDIR)",
    skipOn: ["windows"],
    deno: (t) => Deno.writeTextFileSync(t.dir, "x"),
    bun: (t, b) => sync(b, () => b.fs.writeFileSync(t.dir, "x"), "writefile", t.dir),
  },
  {
    id: "writeTextFile into a read-only dir (EACCES)",
    skipOn: ["windows"],
    deno: (t) => Deno.writeTextFileSync(join(t.readOnlyDir, "f"), "x"),
    bun: (t, b) =>
      sync(b, () => b.fs.writeFileSync(join(t.readOnlyDir, "f"), "x"), "writefile", join(t.readOnlyDir, "f")),
  },
  {
    id: "readDir on a file (ENOTDIR)",
    deno: (t) => Deno.readDirSync(t.file)[Symbol.iterator]().next(),
    bun: (t, b) => sync(b, () => b.fs.readdirSync(t.file), "readdir", t.file),
  },
  {
    id: "readLink on a regular file (EINVAL → TypeError)",
    skipOn: ["windows"],
    deno: (t) => Deno.readLinkSync(t.file),
    bun: (t, b) => sync(b, () => b.fs.readlinkSync(t.file), "readlink", t.file),
  },
  {
    id: "stat a symlink loop (ELOOP)",
    skipOn: ["windows"],
    deno: (t) => Deno.statSync(t.loopA),
    bun: (t, b) => sync(b, () => b.fs.statSync(t.loopA), "stat", t.loopA),
  },
  {
    id: "remove a non-empty dir (ENOTEMPTY stays Error)",
    deno: (t) => Deno.removeSync(t.nonEmptyDir),
    bun: (t, b) => sync(b, () => b.fs.rmdirSync(t.nonEmptyDir), "remove", t.nonEmptyDir),
  },
  {
    id: "remove missing (ENOENT)",
    deno: (t) => Deno.removeSync(t.missing),
    bun: (t, b) => sync(b, () => b.fs.rmSync(t.missing), "remove", t.missing),
  },
  {
    id: "rename missing (two paths)",
    deno: (t) => Deno.renameSync(t.missing, join(t.root, "dest")),
    bun: (t, b) =>
      sync(b, () => b.fs.renameSync(t.missing, join(t.root, "dest")), "rename", t.missing, join(t.root, "dest")),
  },
  {
    id: "copyFile missing (two paths)",
    deno: (t) => Deno.copyFileSync(t.missing, join(t.root, "dest")),
    bun: (t, b) =>
      sync(b, () => b.fs.copyFileSync(t.missing, join(t.root, "dest")), "copy", t.missing, join(t.root, "dest")),
  },
  {
    id: "link missing (two paths)",
    deno: (t) => Deno.linkSync(t.missing, join(t.root, "dest")),
    bun: (t, b) =>
      sync(b, () => b.fs.linkSync(t.missing, join(t.root, "dest")), "link", t.missing, join(t.root, "dest")),
  },
  {
    id: "symlink onto an existing path (EEXIST)",
    skipOn: ["windows"],
    deno: (t) => Deno.symlinkSync(t.missing, t.file),
    bun: (t, b) => sync(b, () => b.fs.symlinkSync(t.missing, t.file), "symlink", t.missing, t.file),
  },
  {
    id: "open missing (ENOENT)",
    deno: (t) => Deno.openSync(t.missing),
    bun: (t, b) => sync(b, () => b.fs.openSync(t.missing, "r"), "open", t.missing),
  },
  {
    id: "realPath missing (ENOENT)",
    deno: (t) => Deno.realPathSync(t.missing),
    bun: (t, b) => sync(b, () => b.fs.realpathSync(t.missing), "realpath", t.missing),
  },
  {
    id: "truncate missing (ENOENT)",
    deno: (t) => Deno.truncateSync(t.missing),
    bun: (t, b) => sync(b, () => b.fs.truncateSync(t.missing), "truncate", t.missing),
  },
  {
    id: "chmod missing (ENOENT)",
    skipOn: ["windows"],
    deno: (t) => Deno.chmodSync(t.missing, 0o644),
    bun: (t, b) => sync(b, () => b.fs.chmodSync(t.missing, 0o644), "chmod", t.missing),
  },
  {
    id: "chdir missing (ENOENT)",
    deno: (t) => Deno.chdir(t.missing),
    bun: (t, b) => sync(b, () => process.chdir(t.missing), "chdir", t.missing),
  },
  {
    id: "connect to a closed port (ECONNREFUSED, no op suffix)",
    deno: (t) => Deno.connect({ hostname: "127.0.0.1", port: t.freePort }),
    bun: (t, b) =>
      new Promise((resolve, reject) => {
        const s = b.net.connect({ host: "127.0.0.1", port: t.freePort });
        s.once("connect", () => {
          s.destroy();
          resolve(undefined);
        });
        s.once("error", (err) => reject(b.mapError(err)));
      }),
  },
  {
    id: "listen on a busy port (EADDRINUSE, no op suffix)",
    deno: (t) => Deno.listen({ hostname: "127.0.0.1", port: t.busyPort }),
    bun: (t, b) =>
      new Promise((resolve, reject) => {
        const srv = b.net.createServer();
        srv.once("error", (err) => reject(b.mapError(err)));
        srv.listen({ host: "127.0.0.1", port: t.busyPort, exclusive: true }, () => {
          srv.close();
          resolve(undefined);
        });
      }),
  },
];

interface Outcome {
  threw: boolean;
  class?: string;
  name?: string;
  message?: string;
  code?: string;
  ownName?: boolean;
}

function describe(err: unknown, root: string): Outcome {
  if (!(err instanceof Error)) return { threw: true, message: String(err) };
  const e = err as Error & { code?: string };
  return {
    threw: true,
    class: e.constructor.name,
    name: e.name,
    message: e.message.split(root).join("<tmp>"),
    code: e.code,
    ownName: Object.hasOwn(e, "name"),
  };
}

async function main() {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const net = await import("node:net");
  const path = await import("node:path");

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "buno-os-errors-")));
  const t: Fixture = {
    root,
    file: path.join(root, "file.txt"),
    dir: path.join(root, "dir"),
    nonEmptyDir: path.join(root, "full"),
    missing: path.join(root, "missing"),
    readOnlyDir: path.join(root, "ro"),
    loopA: path.join(root, "loop-a"),
    freePort: 0,
    busyPort: 0,
  };
  fs.writeFileSync(t.file, "hello");
  fs.mkdirSync(t.dir);
  fs.mkdirSync(t.nonEmptyDir);
  fs.writeFileSync(path.join(t.nonEmptyDir, "x"), "x");
  fs.mkdirSync(t.readOnlyDir);
  if (platform !== "windows") {
    fs.chmodSync(t.readOnlyDir, 0o500);
    fs.symlinkSync(path.join(root, "loop-b"), t.loopA);
    fs.symlinkSync(t.loopA, path.join(root, "loop-b"));
  }

  // A port nothing listens on, and one that stays busy for the run.
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  t.freePort = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const busy = net.createServer();
  await new Promise<void>((r) => busy.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => r()));
  t.busyPort = (busy.address() as { port: number }).port;

  const b: BunSide | undefined = isBun
    ? { fs, net, mapError: (await import("../../src/errors.ts")).mapError as BunSide["mapError"] }
    : undefined;

  const results: Record<string, Outcome | "skipped"> = {};
  const cwd = process.cwd();
  for (const c of cases) {
    if (c.skipOn?.includes(platform)) {
      results[c.id] = "skipped";
      continue;
    }
    try {
      const r = b ? c.bun(t, b) : c.deno(t);
      await r;
      results[c.id] = { threw: false };
    } catch (err) {
      results[c.id] = describe(err, root);
    } finally {
      process.chdir(cwd);
    }
  }

  await new Promise<void>((r) => busy.close(() => r()));
  if (platform !== "windows") fs.chmodSync(t.readOnlyDir, 0o700);
  fs.rmSync(root, { recursive: true, force: true });

  console.log(JSON.stringify({ runtime: isBun ? "bun" : "deno", platform, results }, null, 2));
}

await main();
