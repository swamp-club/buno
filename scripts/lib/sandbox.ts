#!/usr/bin/env bun
/**
 * A bubblewrap (bwrap) sandbox for running untrusted code: extension imports
 * and extension test suites.
 *
 * Inside the sandbox:
 * - the root is empty except for read-only /usr (with the /bin, /sbin, /lib,
 *   /lib64 links or binds of the host), a few files from /etc, /proc, /dev
 *   and private /tmp and /run: the home directory, other users' files and
 *   the rest of the host are not there;
 * - this repository (buno) is read-only, `readOnly` paths are read-only,
 *   `writable` paths are read-write, and `overlays` are writable copies whose
 *   changes are thrown away (shared caches nobody inside can tamper with);
 * - no network unless `net` (then DNS and CA certificates are added);
 * - the environment is cleared: PATH, HOME and TMPDIR (inside the first
 *   writable path), LANG, NO_COLOR and `env` only;
 * - every namespace is unshared, and everything inside dies with bwrap.
 *
 * As a command: bun scripts/lib/sandbox.ts [--net] [--rw <dir>]... [--ro <path>]...
 *   [--overlay <dir>]... [--env K=V]... [--cwd <dir>] -- <command> [args...]
 */

import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const REPO = resolve(import.meta.dir, "..", "..");

export interface SandboxOptions {
  /** Read-write paths; the first holds the sandbox's HOME and TMPDIR. */
  writable: string[];
  readOnly?: string[];
  /** Directories mounted as writable overlays whose changes are discarded. */
  overlays?: string[];
  net?: boolean;
  env?: Record<string, string>;
  cwd?: string;
}

const ETC_FILES = ["passwd", "group", "hosts", "nsswitch.conf", "localtime", "ld.so.cache", "ld.so.conf", "ld.so.conf.d"];
const ETC_NET = ["ssl", "ca-certificates", "pki", "resolv.conf", "gai.conf"];

export function bwrapAvailable(): boolean {
  return Bun.which("bwrap") !== null;
}

/** The `bwrap` command line that runs `cmd` in the sandbox. */
export function sandboxCommand(cmd: string[], opts: SandboxOptions): string[] {
  if (opts.writable.length === 0) throw new Error("sandbox: at least one writable path is required");
  const bwrap = Bun.which("bwrap");
  if (!bwrap) throw new Error("sandbox: bwrap (bubblewrap) is not installed");
  const writable = opts.writable.map((p) => resolve(p));
  const home = join(writable[0]!, ".sandbox-home");
  const tmp = join(writable[0]!, ".sandbox-tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });

  const args = [bwrap, "--die-with-parent", "--new-session", "--unshare-all"];
  if (opts.net) args.push("--share-net");
  args.push("--ro-bind", "/usr", "/usr");
  for (const p of ["/bin", "/sbin", "/lib", "/lib64"]) {
    if (!existsSync(p)) continue;
    if (lstatSync(p).isSymbolicLink()) args.push("--symlink", readlinkSync(p), p);
    else args.push("--ro-bind", p, p);
  }
  for (const f of [...ETC_FILES, ...(opts.net ? ETC_NET : [])]) {
    const p = `/etc/${f}`;
    if (!existsSync(p)) continue;
    // resolv.conf is usually a link into /run, which the sandbox replaces.
    args.push("--ro-bind", realpathSync(p), p);
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run");
  args.push("--ro-bind", REPO, REPO);
  for (const p of opts.readOnly ?? []) args.push("--ro-bind", resolve(p), resolve(p));
  for (const p of opts.overlays ?? []) {
    const abs = resolve(p);
    mkdirSync(abs, { recursive: true });
    args.push("--overlay-src", abs, "--tmp-overlay", abs);
  }
  for (const p of writable) args.push("--bind", p, p);

  const bins = new Set(["/usr/local/bin", "/usr/bin"]);
  for (const c of [cmd[0]!, process.execPath]) {
    const abs = c.includes("/") ? resolve(c) : Bun.which(c);
    if (!abs) continue;
    const real = realpathSync(abs);
    if (!real.startsWith("/usr/")) {
      args.push("--ro-bind", real, real);
      bins.add(dirname(real));
    }
    // A link (~/.local/bin/deno -> ...) is run by its own path, so the binary is there too.
    if (abs !== real && !abs.startsWith("/usr/")) {
      args.push("--ro-bind", real, abs);
      bins.add(dirname(abs));
    }
  }
  const env: Record<string, string> = {
    PATH: [...bins].join(":"),
    HOME: home,
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    NO_COLOR: "1",
    ...opts.env,
  };
  args.push("--clearenv");
  for (const [k, v] of Object.entries(env)) args.push("--setenv", k, v);
  args.push("--chdir", resolve(opts.cwd ?? writable[0]!));
  args.push("--", ...cmd);
  return args;
}

if (import.meta.main) {
  const sep = process.argv.indexOf("--");
  if (sep < 0 || sep === process.argv.length - 1) {
    console.error("Usage: bun scripts/lib/sandbox.ts [--net] [--rw <dir>]... [--ro <path>]... [--overlay <dir>]... [--env K=V]... [--cwd <dir>] -- <command> [args...]");
    process.exit(2);
  }
  const { values } = parseArgs({
    args: process.argv.slice(2, sep),
    options: {
      net: { type: "boolean", default: false },
      rw: { type: "string", multiple: true },
      ro: { type: "string", multiple: true },
      overlay: { type: "string", multiple: true },
      env: { type: "string", multiple: true },
      cwd: { type: "string" },
    },
  });
  const env: Record<string, string> = {};
  for (const kv of values.env ?? []) {
    const i = kv.indexOf("=");
    if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const argv = sandboxCommand(process.argv.slice(sep + 1), {
    writable: values.rw ?? [],
    readOnly: values.ro,
    overlays: values.overlay,
    net: values.net,
    env,
    cwd: values.cwd,
  });
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  process.exit(await proc.exited);
}
