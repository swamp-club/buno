/**
 * The README compatibility matrix's hand-maintained half: every member of
 * Deno 2.9.8's namespace (the 136 names the surface audit dumps with every
 * `--unstable-*` flag; the same list on Linux x64, macOS arm64 and Windows
 * x64) mapped to an area, a status and an optional note.
 *
 * The other half is measured: scripts/generate-readme.ts takes each
 * member's kind and shape from the surface audit (scripts/lib/surface.ts)
 * and refuses to render when this table and the audit disagree:
 *   - a Deno member with no entry here (a Deno upgrade added it), or an
 *     entry naming a member Deno does not have (`classificationProblems`);
 *   - an entry marked `phase4` that buno implements, or an implemented
 *     status for a member the audit reports missing (`auditProblems`).
 *
 * Statuses:
 *   yes      implemented; behavior is checked against Deno (differential,
 *            conformance, audit).
 *   partial  implemented with a documented difference (the note says which;
 *            "permanent" ones are in the README's "Permanent differences").
 *   phase4   not implemented yet: Phase 4 (unstable and legacy APIs) is
 *            deferred. `buno/types` still declares it, as types only.
 *   internal Deno runtime internals, not public API.
 */

export const AREAS = [
  "Filesystem",
  "Stdio and inspect",
  "Process, OS and environment",
  "Subprocess",
  "Networking",
  "HTTP and WebSocket",
  "FFI",
  "Permissions",
  "Testing, benchmarking and lint",
  "Errors",
  "KV and cron",
  "WebGPU",
  "Tooling and telemetry",
  "Internal",
] as const;

export type Area = (typeof AREAS)[number];
export type Status = "yes" | "partial" | "phase4" | "internal";

export interface MemberEntry {
  area: Area;
  status: Status;
  note?: string;
}

const PD = "(see [Permanent differences](#permanent-differences))";

const fs = (note?: string): MemberEntry => ({ area: "Filesystem", status: note ? "partial" : "yes", note });
const os = (note?: string): MemberEntry => ({ area: "Process, OS and environment", status: note ? "partial" : "yes", note });
const io: MemberEntry = { area: "Stdio and inspect", status: "yes" };
const sub: MemberEntry = { area: "Subprocess", status: "yes" };
const net: MemberEntry = { area: "Networking", status: "yes" };
const http: MemberEntry = { area: "HTTP and WebSocket", status: "yes" };
const ffi = (note?: string): MemberEntry => ({ area: "FFI", status: note ? "partial" : "yes", note });
const phase4 = (area: Area, note?: string): MemberEntry => ({ area, status: "phase4", note });

const NO_SANDBOX = `answers from an in-memory policy, not a sandbox; \`NotCapable\` is never thrown ${PD}`;
const FFI_STRUCTS = `no struct-by-value parameters or results ${PD}`;

export const MEMBERS: Readonly<Record<string, MemberEntry>> = {
  // Filesystem
  writeFileSync: fs(),
  writeFile: fs(),
  writeTextFileSync: fs(),
  writeTextFile: fs(),
  readTextFile: fs(),
  readTextFileSync: fs(),
  readFile: fs(),
  readFileSync: fs(),
  watchFs: fs(`best-effort over \`fs.watch\`: kinds are inferred, no \`access\`/\`other\` events ${PD}`),
  chmodSync: fs(),
  chmod: fs(),
  chown: fs(),
  chownSync: fs(),
  copyFileSync: fs(),
  copyFile: fs(),
  makeTempDirSync: fs(),
  makeTempDir: fs(),
  makeTempFileSync: fs(),
  makeTempFile: fs(),
  mkdirSync: fs(),
  mkdir: fs(),
  readDirSync: fs(),
  readDir: fs(),
  readLinkSync: fs(),
  readLink: fs(),
  realPathSync: fs(),
  realPath: fs(),
  removeSync: fs(),
  remove: fs(),
  renameSync: fs(),
  rename: fs(),
  statSync: fs(),
  lstatSync: fs(),
  stat: fs(),
  lstat: fs(),
  truncateSync: fs(),
  truncate: fs(),
  SeekMode: fs(),
  FsFile: fs(),
  open: fs(),
  openSync: fs(),
  create: fs(),
  createSync: fs(),
  symlink: fs(),
  symlinkSync: fs(),
  link: fs(),
  linkSync: fs(),
  utime: fs(),
  utimeSync: fs(),
  umask: fs(),

  // Stdio and inspect
  isatty: io,
  stdin: io,
  stdout: io,
  stderr: io,
  consoleSize: io,
  noColor: io,
  inspect: { area: "Stdio and inspect", status: "partial", note: `Node's formatter with Deno's defaults and quoting ${PD}` },

  // Process, OS and environment
  cwd: os(),
  chdir: os(),
  cpuUsage: os(),
  memoryUsage: os(),
  version: os(),
  build: os(),
  env: os(),
  exit: os(),
  execPath: os("the Bun executable, not a `deno` binary; `run`/`eval` children of it are run under buno"),
  loadavg: os(),
  kill: os(),
  addSignalListener: os(),
  removeSignalListener: os(),
  refTimer: os(),
  unrefTimer: os(),
  osRelease: os(),
  osUptime: os(),
  hostname: os(),
  systemMemoryInfo: os("outside Linux only `total`, `free` and `available` are known"),
  networkInterfaces: os(),
  gid: os(),
  uid: os(),
  pid: os(),
  ppid: os(),
  args: os(),
  mainModule: os(),
  exitCode: os(),

  // Subprocess
  Command: sub,
  ChildProcess: sub,
  spawn: sub,
  spawnAndWait: sub,
  spawnAndWaitSync: sub,
  run: phase4("Subprocess", "legacy; use `Deno.Command`"),
  Process: phase4("Subprocess", "legacy; use `Deno.Command`"),

  // Networking
  connect: net,
  listen: net,
  connectTls: net,
  listenTls: net,
  startTls: net,
  resolveDns: phase4("Networking", "stable in Deno; deferred with the rest of Phase 4"),
  listenDatagram: phase4("Networking", "unstable (`--unstable-net`)"),
  connectQuic: phase4("Networking", "unstable (`--unstable-net`)"),
  QuicEndpoint: phase4("Networking", "unstable (`--unstable-net`)"),
  QuicBidirectionalStream: phase4("Networking", "unstable (`--unstable-net`)"),
  QuicConn: phase4("Networking", "unstable (`--unstable-net`)"),
  QuicListener: phase4("Networking", "unstable (`--unstable-net`)"),
  QuicReceiveStream: phase4("Networking", "unstable (`--unstable-net`)"),
  QuicSendStream: phase4("Networking", "unstable (`--unstable-net`)"),
  QuicIncoming: phase4("Networking", "unstable (`--unstable-net`)"),

  // HTTP and WebSocket
  serve: {
    area: "HTTP and WebSocket",
    status: "partial",
    note: `automatic compression has edge cases; no \`vsock\`/\`tunnel\` transports ${PD}`,
  },
  upgradeWebSocket: http,
  HttpClient: http,
  createHttpClient: { area: "HTTP and WebSocket", status: "partial", note: "SOCKS5 and vsock proxies reject with `NotSupported`" },
  serveHttp: phase4("HTTP and WebSocket", "legacy; use `Deno.serve`"),
  upgradeWebTransport: phase4("HTTP and WebSocket", "unstable (`--unstable-net`)"),

  // FFI
  dlopen: ffi(FFI_STRUCTS),
  UnsafeCallback: ffi(`callbacks run on the JS thread ${PD}`),
  UnsafePointer: ffi(),
  UnsafePointerView: ffi(),
  UnsafeFnPointer: ffi(FFI_STRUCTS),

  // Permissions
  permissions: { area: "Permissions", status: "partial", note: NO_SANDBOX },
  Permissions: { area: "Permissions", status: "partial", note: NO_SANDBOX },
  PermissionStatus: { area: "Permissions", status: "partial", note: NO_SANDBOX },

  // Testing, benchmarking and lint
  test: {
    area: "Testing, benchmarking and lint",
    status: "partial",
    note: `runs under \`bun test\`; sanitizers and \`permissions\` are validated and ignored ${PD}`,
  },
  bench: { area: "Testing, benchmarking and lint", status: "yes", note: "runs under `bun run bench` (scripts/bench.ts)" },
  lint: { area: "Testing, benchmarking and lint", status: "yes" },

  // Errors
  errors: { area: "Errors", status: "yes" },

  // KV and cron
  openKv: phase4("KV and cron", "unstable (`--unstable-kv`)"),
  AtomicOperation: phase4("KV and cron", "unstable (`--unstable-kv`)"),
  Kv: phase4("KV and cron", "unstable (`--unstable-kv`)"),
  KvU64: phase4("KV and cron", "unstable (`--unstable-kv`)"),
  KvListIterator: phase4("KV and cron", "unstable (`--unstable-kv`)"),
  cron: phase4("KV and cron", "unstable (`--unstable-cron`)"),

  // WebGPU
  webgpu: phase4("WebGPU", "unstable (`--unstable-webgpu`)"),
  UnsafeWindowSurface: phase4("WebGPU", "unstable (`--unstable-webgpu`)"),

  // Tooling and telemetry
  bundle: phase4("Tooling and telemetry", "unstable (`--unstable-bundle`); use `Bun.build` with `@swamp-club/buno/imports`"),
  telemetry: phase4("Tooling and telemetry", "OpenTelemetry API"),
  jupyter: phase4("Tooling and telemetry", "`deno jupyter` only"),

  // Internal
  internal: { area: "Internal", status: "internal", note: "the key exists; the object behind it is Deno's runtime internals" },
};

/** Members of `names` with no entry, and entries for names Deno does not have. */
export function classificationProblems(
  names: readonly string[],
  members: Readonly<Record<string, MemberEntry>> = MEMBERS,
): string[] {
  const problems: string[] = [];
  for (const n of names) {
    if (!Object.hasOwn(members, n)) problems.push(`unclassified Deno member: ${n} (add it to scripts/lib/compat-areas.ts)`);
  }
  for (const n of Object.keys(members)) {
    if (!names.includes(n)) problems.push(`unknown member in scripts/lib/compat-areas.ts: ${n} (Deno does not have it)`);
    else if (!(AREAS as readonly string[]).includes(members[n]!.area)) {
      problems.push(`${n}: unknown area ${JSON.stringify(members[n]!.area)}`);
    }
  }
  return problems;
}

/**
 * Disagreements between the statuses here and the audit: `missing` maps a
 * member buno lacks to the audit's EXPECTED reason for it.
 */
export function auditProblems(
  names: readonly string[],
  missing: ReadonlyMap<string, string | undefined>,
  phase4Reason: string,
  members: Readonly<Record<string, MemberEntry>> = MEMBERS,
): string[] {
  const problems: string[] = [];
  for (const n of names) {
    const entry = members[n];
    if (!entry) continue;
    const isMissing = missing.has(n);
    if (entry.status === "phase4") {
      if (!isMissing) problems.push(`${n} is marked phase4 but buno implements it`);
      else if (missing.get(n) !== phase4Reason) {
        problems.push(`${n} is marked phase4 but the audit's reason is ${JSON.stringify(missing.get(n))}`);
      }
    } else if (isMissing) {
      problems.push(`${n} is marked ${entry.status} but buno does not have it`);
    }
  }
  return problems;
}
