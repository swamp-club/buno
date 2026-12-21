/**
 * Assembles the `Deno` namespace and installs it on `globalThis`.
 *
 * Descriptor rules, measured on Deno 2.9.8 (`scripts/audit-surface.ts`
 * compares them):
 * - `Deno` is an ordinary extensible object; functions, classes, and plain
 *   objects are data properties, writable/enumerable/configurable.
 * - Lazily loaded members (`Command`, `ChildProcess`, `spawn`,
 *   `spawnAndWait`, `spawnAndWaitSync`, `kill`) are accessor pairs: the
 *   getter loads the module with a synchronous `require()` on first access;
 *   the setter replaces the accessor with a data property
 *   (`core.propWritableLazyLoaded`).
 * - `pid`, `ppid`, `noColor`, `args`, `mainModule` are getters whose setter
 *   ignores the assignment (`core.propGetterOnly`). `Object.defineProperty`
 *   still redefines them (Swamp's tests redefine `Deno.args`). A Worker's
 *   namespace has no `mainModule`.
 * - `exitCode` is a non-enumerable, non-configurable accessor.
 * - `Deno.internal` is `Symbol("Deno.internal")` and `Deno[Deno.internal]`
 *   an empty object, so code destructuring it at load time still loads.
 * Member order follows Deno's (runtime/js/90_deno_ns.js, 99_main.js);
 * members of later phases are absent until implemented.
 */

import { createErrorsNamespace } from "./errors.ts";
import { createEnv, type DenoEnv } from "./env.ts";
import * as fs from "./fs/mod.ts";
import { installGlobalEvents, uninstallGlobalEvents } from "./globals/events.ts";
import { inspect } from "./inspect.ts";
import { createPermissions, type PermissionPolicy, Permissions, PermissionStatus } from "./permissions.ts";
import * as proc from "./process.ts";
import { consoleSize, createStdio, isatty } from "./stdio.ts";
import { bench, test } from "./test.ts";
import { installFetchPatch, installUrlPatch, uninstallFetchPatch, uninstallUrlPatch } from "./globals/fetch.ts";
import { installWebSocketPatch, uninstallWebSocketPatch } from "./globals/websocket.ts";
import { installWorkerPatch, uninstallWorkerPatch } from "./globals/worker.ts";
import { createHttpClient, HttpClient } from "./http/client.ts";
import * as ffi from "./ffi/mod.ts";
import { installTimerRegistry, refTimer, uninstallTimerRegistry, unrefTimer } from "./timers.ts";

export type { DenoEnv } from "./env.ts";
export type { DenoBuild, DenoVersion } from "./process.ts";
export type { PermissionPolicy } from "./permissions.ts";

export interface InstallOptions {
  /** Overwrite an existing `globalThis.Deno` if present (default: false). */
  force?: boolean;
  /** Wrap `globalThis.fetch` for Deno's `{ client }` option (default: true). */
  patchFetch?: boolean;
  /**
   * Wrap `globalThis.URL` and `globalThis.Request` so a URL they cannot
   * parse throws Deno's `TypeError: Invalid URL: '<input>'` (default: true).
   */
  patchUrl?: boolean;
  /** Wrap `globalThis.WebSocket` for Deno's options object (default: true). */
  patchWebSocket?: boolean;
  /**
   * Wrap `globalThis.Worker` so new Workers preload the polyfill and have
   * `Deno`, as Deno's do (default: true). Workers get the default install,
   * with the process's `Deno.args` and `Deno.build.standalone`. Inside
   * `bun build --compile` executables, without `workerPreload`, Workers get
   * only those two (a Worker that imports `buno/polyfill` itself sees them).
   */
  patchWorker?: boolean;
  /**
   * Module path Workers preload instead of buno's own `polyfill.ts`, e.g. an
   * on-disk copy of `buno/polyfill` next to a `bun build --compile`
   * executable, where the bundled polyfill is not a file Bun can preload.
   */
  workerPreload?: string;
  /** Bridge error / unhandledrejection / beforeunload / unload onto globalThis (default: true). */
  patchGlobalEvents?: boolean;
  /** Track timers so `Deno.refTimer`/`unrefTimer` accept bare numeric ids (default: false). */
  patchTimers?: boolean;
  /** `Deno.version` overrides. */
  version?: Partial<proc.DenoVersion>;
  /** In-memory permission policy for tests (not a security boundary). */
  permissions?: PermissionPolicy;
}

type CommandModule = typeof import("./command.ts");
let commandModule: CommandModule | undefined;
function loadCommand(): CommandModule {
  // A literal global `require()` so `bun build` (and `--compile`) bundles it.
  return (commandModule ??= require("./command.ts") as CommandModule);
}

type HttpModule = typeof import("./http/mod.ts");
let httpModule: HttpModule | undefined;
function loadHttp(): HttpModule {
  return (httpModule ??= require("./http/mod.ts") as HttpModule);
}

type NetModule = typeof import("./net/mod.ts");
type DnsRecordTypes = import("./net/mod.ts").DnsRecordTypes;
type ResolveDnsOptions = import("./net/mod.ts").ResolveDnsOptions;
let netModule: NetModule | undefined;
function loadNet(): NetModule {
  // node:net and node:tls load on first use, not at startup.
  return (netModule ??= require("./net/mod.ts") as NetModule);
}

// Deno's networking functions are plain data properties, so these thin
// wrappers (same name and length) defer loading the implementation.
function connect(options: Parameters<NetModule["connect"]>[0]): ReturnType<NetModule["connect"]> {
  return loadNet().connect(options);
}
function listen(options: Parameters<NetModule["listen"]>[0]): ReturnType<NetModule["listen"]> {
  return loadNet().listen(options);
}
function connectTls(options: Parameters<NetModule["connectTls"]>[0]): ReturnType<NetModule["connectTls"]> {
  return loadNet().connectTls(options);
}
function listenTls(options: Parameters<NetModule["listenTls"]>[0]): ReturnType<NetModule["listenTls"]> {
  return loadNet().listenTls(options);
}
function startTls(
  conn: Parameters<NetModule["startTls"]>[0],
  options: Parameters<NetModule["startTls"]>[1] = {},
): ReturnType<NetModule["startTls"]> {
  return loadNet().startTls(conn, options);
}
async function resolveDns<T extends keyof DnsRecordTypes>(
  query: string,
  recordType: T,
  options: ResolveDnsOptions | null | undefined,
): Promise<DnsRecordTypes[T][]> {
  return await loadNet().resolveDns(query, recordType, options);
}

function data(ns: object, name: PropertyKey, value: unknown): void {
  Object.defineProperty(ns, name, { value, writable: true, enumerable: true, configurable: true });
}

function lazy(ns: object, name: string, load: () => unknown): void {
  Object.defineProperty(ns, name, {
    get: load,
    set(value: unknown) {
      data(ns, name, value);
    },
    enumerable: true,
    configurable: true,
  });
}

function getterOnly(ns: object, name: string, get: () => unknown): void {
  Object.defineProperty(ns, name, {
    get,
    set() {},
    enumerable: true,
    configurable: true,
  });
}

/** Builds a fresh `Deno` namespace object. */
export function createDenoNamespace(options: InstallOptions = {}): DenoNamespace {
  const internal = Symbol("Deno.internal");
  const ns: Record<PropertyKey, unknown> = {};
  data(ns, "internal", internal);
  data(ns, internal, {});
  data(ns, "test", test);
  data(ns, "bench", bench);
  data(ns, "lint", {
    runPlugin: () => {
      throw new Error("`Deno.lint.runPlugin` is only available in `deno test` subcommand.");
    },
  });

  const stdio = createStdio();
  const members: [string, unknown][] = [
    ["isatty", isatty],
    ["writeFileSync", fs.writeFileSync],
    ["writeFile", fs.writeFile],
    ["writeTextFileSync", fs.writeTextFileSync],
    ["writeTextFile", fs.writeTextFile],
    ["readTextFile", fs.readTextFile],
    ["readTextFileSync", fs.readTextFileSync],
    ["readFile", fs.readFile],
    ["readFileSync", fs.readFileSync],
    ["watchFs", fs.watchFs],
    ["chmodSync", fs.chmodSync],
    ["chmod", fs.chmod],
    ["chown", fs.chown],
    ["chownSync", fs.chownSync],
    ["copyFileSync", fs.copyFileSync],
    ["cwd", proc.cwd],
    ["makeTempDirSync", fs.makeTempDirSync],
    ["makeTempDir", fs.makeTempDir],
    ["makeTempFileSync", fs.makeTempFileSync],
    ["makeTempFile", fs.makeTempFile],
    ["cpuUsage", proc.cpuUsage],
    ["memoryUsage", proc.memoryUsage],
    ["mkdirSync", fs.mkdirSync],
    ["mkdir", fs.mkdir],
    ["chdir", proc.chdir],
    ["copyFile", fs.copyFile],
    ["readDirSync", fs.readDirSync],
    ["readDir", fs.readDir],
    ["readLinkSync", fs.readLinkSync],
    ["readLink", fs.readLink],
    ["realPathSync", fs.realPathSync],
    ["realPath", fs.realPath],
    ["removeSync", fs.removeSync],
    ["remove", fs.remove],
    ["renameSync", fs.renameSync],
    ["rename", fs.rename],
    ["version", proc.createVersion(options.version)],
    ["build", proc.createBuild()],
    ["statSync", fs.statSync],
    ["lstatSync", fs.lstatSync],
    ["stat", fs.stat],
    ["lstat", fs.lstat],
    ["truncateSync", fs.truncateSync],
    ["truncate", fs.truncate],
    ["errors", createErrorsNamespace()],
    ["inspect", inspect],
    ["env", createEnv()],
    ["exit", proc.exit],
    ["execPath", proc.execPath],
    ["SeekMode", fs.SeekMode],
    ["FsFile", fs.FsFile],
    ["open", fs.open],
    ["openSync", fs.openSync],
    ["create", fs.create],
    ["createSync", fs.createSync],
    ["stdin", stdio.stdin],
    ["stdout", stdio.stdout],
    ["stderr", stdio.stderr],
    ["connect", connect],
    ["listen", listen],
    ["loadavg", proc.loadavg],
    ["connectTls", connectTls],
    ["listenTls", listenTls],
    ["startTls", startTls],
    ["symlink", fs.symlink],
    ["symlinkSync", fs.symlinkSync],
    ["link", fs.link],
    ["linkSync", fs.linkSync],
    ["permissions", createPermissions(options.permissions)],
    ["Permissions", Permissions],
    ["PermissionStatus", PermissionStatus],
  ];
  for (const [name, value] of members) data(ns, name, value);
  lazy(ns, "serve", () => loadHttp().serve);
  data(ns, "resolveDns", resolveDns);
  lazy(ns, "upgradeWebSocket", () => loadHttp().upgradeWebSocket);
  data(ns, "utime", fs.utime);
  data(ns, "utimeSync", fs.utimeSync);
  lazy(ns, "kill", () => loadCommand().kill);
  for (
    const [name, value] of [
      ["addSignalListener", proc.addSignalListener],
      ["removeSignalListener", proc.removeSignalListener],
      ["refTimer", refTimer],
      ["unrefTimer", unrefTimer],
      ["osRelease", proc.osRelease],
      ["osUptime", proc.osUptime],
      ["hostname", proc.hostname],
      ["systemMemoryInfo", proc.systemMemoryInfo],
      ["networkInterfaces", proc.networkInterfaces],
      ["consoleSize", consoleSize],
      ["gid", proc.gid],
      ["uid", proc.uid],
    ] as [string, unknown][]
  ) data(ns, name, value);
  lazy(ns, "Command", () => loadCommand().Command);
  lazy(ns, "ChildProcess", () => loadCommand().ChildProcess);
  lazy(ns, "spawn", () => loadCommand().spawn);
  lazy(ns, "spawnAndWait", () => loadCommand().spawnAndWait);
  lazy(ns, "spawnAndWaitSync", () => loadCommand().spawnAndWaitSync);
  // bun:ffi itself loads on first use (src/ffi/mod.ts requires it lazily).
  data(ns, "dlopen", ffi.dlopen);
  data(ns, "UnsafeCallback", ffi.UnsafeCallback);
  data(ns, "UnsafePointer", ffi.UnsafePointer);
  data(ns, "UnsafePointerView", ffi.UnsafePointerView);
  data(ns, "UnsafeFnPointer", ffi.UnsafeFnPointer);
  data(ns, "umask", proc.umask);
  data(ns, "HttpClient", HttpClient);
  data(ns, "createHttpClient", createHttpClient);

  getterOnly(ns, "pid", proc.getPid);
  getterOnly(ns, "ppid", proc.getPpid);
  getterOnly(ns, "noColor", proc.getNoColor);
  getterOnly(ns, "args", proc.getArgs);
  // Deno 2.9.8 defines `mainModule` only on the main thread: in a Worker,
  // `"mainModule" in Deno` is false.
  if (Bun.isMainThread) getterOnly(ns, "mainModule", proc.getMainModule);
  Object.defineProperty(ns, "exitCode", {
    get: proc.getExitCode,
    set: proc.setExitCode,
    enumerable: false,
    configurable: false,
  });
  return ns as unknown as DenoNamespace;
}

/** The shape of the assembled namespace (runtime types; full ambient types arrive with buno/types). */
export interface DenoNamespace {
  readonly internal: unique symbol;
  test: typeof test;
  bench: typeof bench;
  lint: { runPlugin(...args: unknown[]): never };
  isatty: typeof isatty;
  writeFileSync: typeof fs.writeFileSync;
  writeFile: typeof fs.writeFile;
  writeTextFileSync: typeof fs.writeTextFileSync;
  writeTextFile: typeof fs.writeTextFile;
  readTextFile: typeof fs.readTextFile;
  readTextFileSync: typeof fs.readTextFileSync;
  readFile: typeof fs.readFile;
  readFileSync: typeof fs.readFileSync;
  watchFs: typeof fs.watchFs;
  chmodSync: typeof fs.chmodSync;
  chmod: typeof fs.chmod;
  chown: typeof fs.chown;
  chownSync: typeof fs.chownSync;
  copyFileSync: typeof fs.copyFileSync;
  cwd: typeof proc.cwd;
  makeTempDirSync: typeof fs.makeTempDirSync;
  makeTempDir: typeof fs.makeTempDir;
  makeTempFileSync: typeof fs.makeTempFileSync;
  makeTempFile: typeof fs.makeTempFile;
  cpuUsage: typeof proc.cpuUsage;
  memoryUsage: typeof proc.memoryUsage;
  mkdirSync: typeof fs.mkdirSync;
  mkdir: typeof fs.mkdir;
  chdir: typeof proc.chdir;
  copyFile: typeof fs.copyFile;
  readDirSync: typeof fs.readDirSync;
  readDir: typeof fs.readDir;
  readLinkSync: typeof fs.readLinkSync;
  readLink: typeof fs.readLink;
  realPathSync: typeof fs.realPathSync;
  realPath: typeof fs.realPath;
  removeSync: typeof fs.removeSync;
  remove: typeof fs.remove;
  renameSync: typeof fs.renameSync;
  rename: typeof fs.rename;
  version: proc.DenoVersion;
  build: proc.DenoBuild;
  statSync: typeof fs.statSync;
  lstatSync: typeof fs.lstatSync;
  stat: typeof fs.stat;
  lstat: typeof fs.lstat;
  truncateSync: typeof fs.truncateSync;
  truncate: typeof fs.truncate;
  errors: ReturnType<typeof createErrorsNamespace>;
  inspect: typeof inspect;
  env: ReturnType<typeof createEnv>;
  exit: typeof proc.exit;
  execPath: typeof proc.execPath;
  SeekMode: typeof fs.SeekMode;
  FsFile: typeof fs.FsFile;
  open: typeof fs.open;
  openSync: typeof fs.openSync;
  create: typeof fs.create;
  createSync: typeof fs.createSync;
  stdin: ReturnType<typeof createStdio>["stdin"];
  stdout: ReturnType<typeof createStdio>["stdout"];
  stderr: ReturnType<typeof createStdio>["stderr"];
  connect: typeof connect;
  listen: typeof listen;
  loadavg: typeof proc.loadavg;
  connectTls: typeof connectTls;
  listenTls: typeof listenTls;
  startTls: typeof startTls;
  resolveDns: NetModule["resolveDns"];
  symlink: typeof fs.symlink;
  symlinkSync: typeof fs.symlinkSync;
  link: typeof fs.link;
  linkSync: typeof fs.linkSync;
  permissions: Permissions;
  Permissions: typeof Permissions;
  PermissionStatus: typeof PermissionStatus;
  serve: HttpModule["serve"];
  upgradeWebSocket: HttpModule["upgradeWebSocket"];
  utime: typeof fs.utime;
  utimeSync: typeof fs.utimeSync;
  kill: typeof proc.kill;
  addSignalListener: typeof proc.addSignalListener;
  removeSignalListener: typeof proc.removeSignalListener;
  refTimer: typeof refTimer;
  unrefTimer: typeof unrefTimer;
  osRelease: typeof proc.osRelease;
  osUptime: typeof proc.osUptime;
  hostname: typeof proc.hostname;
  systemMemoryInfo: typeof proc.systemMemoryInfo;
  networkInterfaces: typeof proc.networkInterfaces;
  consoleSize: typeof consoleSize;
  gid: typeof proc.gid;
  uid: typeof proc.uid;
  Command: CommandModule["Command"];
  ChildProcess: CommandModule["ChildProcess"];
  spawn: CommandModule["spawn"];
  spawnAndWait: CommandModule["spawnAndWait"];
  spawnAndWaitSync: CommandModule["spawnAndWaitSync"];
  dlopen: typeof ffi.dlopen;
  UnsafeCallback: typeof ffi.UnsafeCallback;
  UnsafePointer: typeof ffi.UnsafePointer;
  UnsafePointerView: typeof ffi.UnsafePointerView;
  UnsafeFnPointer: typeof ffi.UnsafeFnPointer;
  umask: typeof proc.umask;
  HttpClient: typeof HttpClient;
  createHttpClient: typeof createHttpClient;
  readonly pid: number;
  readonly ppid: number;
  readonly noColor: boolean;
  readonly args: string[];
  readonly mainModule: string;
  exitCode: number;
  [key: symbol]: unknown;
}

/** The module-level namespace (what `buno/polyfill` installs). */
export const Deno: DenoNamespace = createDenoNamespace();

/**
 * The module-level namespace's `Deno.env` (the same object, so redefinitions
 * of `Deno.env.get` & co. are seen through it).
 */
export const env: DenoEnv = Deno.env;

/** Back-compat alias of the seed's type name. */
export type DenoShim = DenoNamespace;

interface Installed {
  previous: PropertyDescriptor | undefined;
  installed: DenoNamespace;
  globalEvents: boolean;
  fetch: boolean;
  url: boolean;
  webSocket: boolean;
  worker: boolean;
  timers: boolean;
  /** Namespace members replaced by install options, with their prior descriptors. */
  overridden: [PropertyKey, PropertyDescriptor | undefined][];
}

let installed: Installed | undefined;

/**
 * Installs `Deno` on `globalThis` (and the runtime patches it implies).
 * With an existing `globalThis.Deno` (real Deno, or another shim) and no
 * `force`, nothing changes and the existing object is returned.
 */
export function installDenoGlobal(options: InstallOptions = {}): DenoNamespace {
  const g = globalThis as Record<string, unknown>;
  if (installed && g.Deno === installed.installed && !options.force) return installed.installed;
  if ("Deno" in g && g.Deno !== undefined && !options.force) {
    return g.Deno as DenoNamespace;
  }
  // A forced reinstall keeps the program's signal listeners (they belong to
  // the shared namespace, which stays in place).
  if (installed) teardown(false);

  // Overrides apply to the shared namespace object; uninstall restores them.
  const overridden: [PropertyKey, PropertyDescriptor | undefined][] = [];
  const override = (name: PropertyKey, value: unknown) => {
    overridden.push([name, Object.getOwnPropertyDescriptor(Deno, name)]);
    data(Deno, name, value);
  };
  if (options.version) override("version", proc.createVersion(options.version));
  if (options.permissions) override("permissions", createPermissions(options.permissions));

  const previous = Object.getOwnPropertyDescriptor(g, "Deno");
  // Deno 2.9.8: { writable: false, enumerable: true, configurable: true }.
  Object.defineProperty(g, "Deno", {
    value: Deno,
    writable: false,
    enumerable: true,
    configurable: true,
  });

  const globalEvents = options.patchGlobalEvents ?? true;
  const timers = options.patchTimers ?? false;
  if (globalEvents) installGlobalEvents();
  if (timers) installTimerRegistry();
  const fetch = options.patchFetch ?? true;
  const webSocket = options.patchWebSocket ?? true;
  const url = options.patchUrl ?? true;
  if (fetch) installFetchPatch();
  if (url) installUrlPatch();
  if (webSocket) installWebSocketPatch();
  const worker = (options.patchWorker ?? true) && installWorkerPatch(options.workerPreload);
  installed = { previous, installed: Deno, globalEvents, fetch, url, webSocket, worker, timers, overridden };
  return Deno;
}

/** Removes what `installDenoGlobal()` installed, restoring a replaced `globalThis.Deno`. */
export function uninstallDenoGlobal(): void {
  teardown(true);
}

function teardown(removeSignalListeners: boolean): void {
  if (!installed) return;
  const g = globalThis as Record<string, unknown>;
  const state = installed;
  installed = undefined;
  if (state.globalEvents) uninstallGlobalEvents();
  if (state.timers) uninstallTimerRegistry();
  if (state.fetch) uninstallFetchPatch();
  if (state.url) uninstallUrlPatch();
  if (state.webSocket) uninstallWebSocketPatch();
  if (state.worker) uninstallWorkerPatch();
  if (removeSignalListeners) proc.removeAllSignalListeners();
  for (const [name, desc] of state.overridden.reverse()) {
    if (desc) Object.defineProperty(state.installed, name, desc);
    else Reflect.deleteProperty(state.installed, name);
  }
  if (g.Deno === state.installed) {
    if (state.previous) Object.defineProperty(g, "Deno", state.previous);
    else delete g.Deno;
  }
}
