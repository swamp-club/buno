# buno

A `Deno.*` compatibility shim and opt-in Deno import resolver for running
Deno 2.9.9 code on Bun 1.4.5+, verified directly against Deno itself. Zero
runtime dependencies.

- [Usage](#usage) — install, polyfill/explicit import, TypeScript types, and
  `@swamp-club/buno/imports`
- [What buno supports](#what-buno-supports) — member-by-member compatibility
  matrix, import resolution, and runtime differences
- [Verification](#verification) — how buno is tested against Deno and its
  conformance scorecard

## Usage

### Install

```bash
bun add @swamp-club/buno
```

Requires Bun **1.4.5 or newer** (`engines.bun`). buno has no runtime
dependencies and ships its TypeScript sources directly for Bun to execute.

| Entry point                    | What it provides                                                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `@swamp-club/buno`             | `Deno`, `installDenoGlobal`, `uninstallDenoGlobal`, `createDenoNamespace` (no global side effects)             |
| `@swamp-club/buno/polyfill`    | Side effect: installs `globalThis.Deno` and loads global `Deno` types                                          |
| `@swamp-club/buno/types`       | Types only: global `Deno` namespace declarations (see [TypeScript](#typescript))                               |
| `@swamp-club/buno/imports`     | Side-effect preload: registers Deno import resolution (`bun --preload @swamp-club/buno/imports`)               |
| `@swamp-club/buno/imports/api` | Programmatic API for import resolution, syncing, and bundling (no side effects)                                |
| `buno` (CLI)                   | `buno sync` and `buno prepare`                                                                                 |

### Using `Deno.*`

**Global polyfill** — import for side effects or preload with Bun:

```ts
import "@swamp-club/buno/polyfill";

console.log(Deno.cwd());
```

```bash
bun --preload @swamp-club/buno/polyfill ./your-script.ts
```

For custom setup (such as an in-memory permission policy or `workerPreload`),
call `installDenoGlobal(options)` from `"@swamp-club/buno"` instead.

**Explicit import** — use `Deno` without modifying `globalThis`:

```ts
import { Deno } from "@swamp-club/buno";

console.log(Deno.cwd());
console.log(Deno.env.get("HOME"));
```

**Tests** — run `Deno.test` files with `bun test`. `Deno.bench` is a no-op
under `bun test` and plain `bun`, as it is outside `deno bench`; the package
does not ship a `deno bench` equivalent.

```bash
bun test --isolate --preload @swamp-club/buno/polyfill
```

### TypeScript

`@swamp-club/buno/types` declares the global `Deno` namespace (extracted from
Deno 2.9.9's `deno types`) plus Deno's web API additions (`WebSocketOptions`,
`fetch(input, { client })`, and `WorkerOptions.deno`). Enable it in any one of
three ways:

1. `import "@swamp-club/buno/polyfill"` — brings both `globalThis.Deno` and its
   global types.
2. Add `"@swamp-club/buno/types"` to `tsconfig.json`:

   ```jsonc
   {
     "compilerOptions": {
       "types": ["bun", "@swamp-club/buno/types"]
     }
   }
   ```

3. Add `/// <reference types="@swamp-club/buno/types" />` in one file.

`@swamp-club/buno/types` is types only (importing it at runtime fails).
`import { Deno } from "@swamp-club/buno"` is typed automatically without adding
a global `Deno` type.

**Compiler requirements:**
- Install `@types/bun` (`bun add -d @types/bun`).
- Set `moduleResolution` to `"bundler"` or `"NodeNext"` with
  `allowImportingTsExtensions` (`node10` ignores `exports`).
- Leave `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`
  off when type-checking buno's `.ts` sources (the default `bun init` config
  works, including `skipLibCheck: false` and `noImplicitOverride`).

**Type caveats:**
- `@swamp-club/buno/types` declares the full Deno 2.9.9 namespace, including
  unimplemented Phase 4 APIs — check the
  [Compatibility matrix](#compatibility-matrix) for runtime availability.
- `new WebSocket(url, { client })` with an inline object literal fails excess
  property checking against `Bun.WebSocketOptions`; pass a variable typed as
  `WebSocketOptions` or spread it (`{ ...(client ? { client } : {}) }`).
- Adding `"DOM"` to `compilerOptions.lib` switches `@types/bun`'s `WebSocket`
  and `RequestInit` to `lib.dom`'s versions, which drop Bun's options parameter.

### Deno imports (opt-in)

`@swamp-club/buno/imports` lets Bun run and bundle unmodified Deno code without
a `deno` binary. `@swamp-club/buno` and `@swamp-club/buno/polyfill` never load
it unless you opt in.

#### Runtime and tests

```bash
# Scripts: preload @swamp-club/buno/imports before @swamp-club/buno/polyfill
bun --preload @swamp-club/buno/imports --preload @swamp-club/buno/polyfill ./main.ts

# Tests: preload order does not matter under bun test
bun test --isolate --preload @swamp-club/buno/polyfill --preload @swamp-club/buno/imports
```

Config discovery walks up to the nearest `deno.json` / `deno.jsonc` from the
main module's directory (or the working directory under `bun test`). Packages
resolve from `node_modules` (populated with `buno sync`) or a `buno prepare`
cache directory. A package an import reaches that is in neither (one a
generated module imports, or a computed `import()` names) is installed when
the import runs, as in Deno: into the `buno prepare` cache directory, or
without one into a per-user cache (`buno/npm` under the OS cache directory).
`BUNO_ALLOW_REMOTE=cache-only` or `0` turns that off. Configure the preload via
environment variables:

| Variable                 | Purpose                                                                           |
| ------------------------ | --------------------------------------------------------------------------------- |
| `BUNO_DENO_CONFIG`       | Explicit `deno.json(c)` path, or `none` to disable config discovery               |
| `BUNO_IMPORTS_CACHE_DIR` | Cache directory created by `prepareExtensionDeps()` / `buno prepare`              |
| `BUNO_PACKAGE_CACHE_DIR` | Where missing packages are installed without `BUNO_IMPORTS_CACHE_DIR` (default: OS cache `buno/npm`) |
| `BUNO_REMOTE_CACHE_DIR`  | On-disk cache directory for `http(s)://` modules (default: OS cache `buno/remote`) |
| `BUNO_ALLOW_REMOTE`      | Unset or `1`/`true` fetches remote modules and installs missing packages, `cache-only` for offline use, `0`/`false` off |
| `BUNO_STEP_REPORT`       | File to append each `t.step` result to, one JSON line in Deno's JUnit form (`test > step`), for test harnesses |

#### Syncing a dual-runtime project (`buno sync`)

`buno sync` translates root and workspace `deno.json` / `deno.jsonc` files into
`package.json` (`dependencies`, `workspaces`, `"workspace:*"` links) and
`bunfig.toml` (`@jsr` registry scope when needed) without modifying `deno.json`:

```bash
buno sync --install   # sync files and run bun install
buno sync --check     # CI check: exit 1 if any generated file is out of date
buno sync --dry-run   # preview changes without writing
```

Additional flags: `--root <dir>`, `--config <path>`, `--members` (also write
workspace member `package.json` files), `--tsconfig` (write `tsconfig.json`
`paths` and JSX settings), and `--scan <entry>` (repeatable; include inline
`npm:`/`jsr:` imports from a module graph). Programmatic API:
`syncProject(options)` from `"@swamp-club/buno/imports/api"`.

#### Bundling with `Bun.build`

`prepareExtensionDeps()` scans an entry's module graph and installs each
`npm:`/`jsr:` package version under an isolated alias in a shared cache
directory. `createDenoImportsPlugin()` resolves imports against that cache
inside `Bun.build` (or `Bun.plugin`):

```ts
import {
  createDenoImportsPlugin,
  prepareExtensionDeps,
} from "@swamp-club/buno/imports/api";

const entry = "/path/to/extension.ts";
const deps = await prepareExtensionDeps(entry, {
  cacheDir: "/var/cache/app/deno-deps",
  // Optional: npm packages the host supplies; an npm: specifier naming one,
  // inline or as an import-map target, is never installed
  // provided: ["zod"],
});

const result = await Bun.build({
  entrypoints: [entry],
  target: "bun",
  format: "esm",
  // Optional: keep host-provided packages external (exact, subpath root, or *)
  // external: ["npm:zod@4", "npm:zod", "zod"],
  plugins: [
    createDenoImportsPlugin({ cacheDir: deps.cacheDir, aliases: deps.aliases }),
  ],
});
```

CLI equivalent for preparing the cache:

```bash
buno prepare <entry...> --cache-dir <dir>
```

`createDenoImportsPlugin(options)` and `registerDenoImportsPlugin(options)`
accept:

| Option           | Meaning                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `root`           | Starting directory for `deno.json(c)` discovery (default: first entrypoint dir in build, main dir at run)                     |
| `config`         | Explicit config path (relative to `root`), or `false` to disable config                                                       |
| `external`       | `Bun.build` only: specifiers kept as written and marked external                                                              |
| `cacheDir`       | Cache directory from `prepareExtensionDeps()` / `buno prepare`                                                                |
| `aliases`        | Alias map override (default: reads `<cacheDir>/buno-aliases.json`)                                                            |
| `allowRemote`    | `true` to fetch `http(s)` modules (default, as in Deno), `"cache-only"` for offline mode, or `false` to turn them off          |
| `remoteCacheDir` | Remote module cache directory (default: OS cache dir under `buno/remote`)                                                     |
| `fetchTimeoutMs` | Per-request timeout for remote fetches (default: `30000`)                                                                     |
| `installMissing` | Install an `npm:`/`jsr:` package that is not prepared when an import reaches it (default: at runtime, when `allowRemote` fetches; off under `Bun.build`) |
| `packageCacheDir`| Where `installMissing` installs without a `cacheDir` (default: OS cache dir under `buno/npm`)                                  |

#### Remote modules

`http(s)://` imports are fetched and cached on disk by default, as in Deno
(the cache is `buno/remote` under the OS cache directory unless
`remoteCacheDir` / `BUNO_REMOTE_CACHE_DIR` names one). Use
`allowRemote: "cache-only"` (`BUNO_ALLOW_REMOTE=cache-only`) for offline/CI
builds, or `allowRemote: false` (`BUNO_ALLOW_REMOTE=0`) to turn them off. A
`deno run` child of `Deno.execPath()` started with `--cached-only` or
`--no-remote` gets `cache-only` or off. Use `prefetchRemote(urls, { remoteCacheDir })` from
`"@swamp-club/buno/imports/api"` to warm the remote cache and collect transitive
`npm:`/`jsr:` specifiers (`remote.packages`) to pass into
`prepareExtensionDeps(..., { specifiers: remote.packages })`.

## What buno supports

### Compatibility matrix

<!-- BEGIN GENERATED: compat-matrix (bun run docs:readme; do not edit) -->

Deno 2.9.9 exposes 136 members on its namespace with every `--unstable-*` flag. buno implements 112 of them: 98 as Deno does, 13 with a documented difference, and the `internal` key (Deno's runtime internals, not public API). 24 are not implemented yet (Phase 4: unstable and legacy APIs); `@swamp-club/buno/types` still declares them, as types only.

Status and shape are measured by `bun run audit:surface` against Deno on every CI platform; the area and notes come from `scripts/lib/compat-areas.ts`.

| Area | Members | Yes | Partial | Not yet (Phase 4) | Internal |
|---|---|---|---|---|---|
| Filesystem | 50 | 49 | 1 | 0 | 0 |
| Stdio and inspect | 7 | 6 | 1 | 0 | 0 |
| Process, OS and environment | 27 | 25 | 2 | 0 | 0 |
| Subprocess | 7 | 5 | 0 | 2 | 0 |
| Networking | 15 | 6 | 0 | 9 | 0 |
| HTTP and WebSocket | 6 | 2 | 2 | 2 | 0 |
| FFI | 5 | 2 | 3 | 0 | 0 |
| Permissions | 3 | 0 | 3 | 0 | 0 |
| Testing, benchmarking and lint | 3 | 2 | 1 | 0 | 0 |
| Errors | 1 | 1 | 0 | 0 | 0 |
| KV and cron | 6 | 0 | 0 | 6 | 0 |
| WebGPU | 2 | 0 | 0 | 2 | 0 |
| Tooling and telemetry | 3 | 0 | 0 | 3 | 0 |
| Internal | 1 | 0 | 0 | 0 | 1 |
| **all** | 136 | 98 | 13 | 24 | 1 |

<details><summary>All 136 members</summary>

| Area | Member | Kind | Status | Shape | Notes |
|---|---|---|---|---|---|
| Filesystem | `FsFile` | class | yes | exact |  |
| Filesystem | `SeekMode` | object | yes | exact |  |
| Filesystem | `chmod` | function | yes | exact |  |
| Filesystem | `chmodSync` | function | yes | exact |  |
| Filesystem | `chown` | function | yes | exact |  |
| Filesystem | `chownSync` | function | yes | exact |  |
| Filesystem | `copyFile` | function | yes | exact |  |
| Filesystem | `copyFileSync` | function | yes | exact |  |
| Filesystem | `create` | function | yes | exact |  |
| Filesystem | `createSync` | function | yes | exact |  |
| Filesystem | `link` | function | yes | exact |  |
| Filesystem | `linkSync` | function | yes | exact |  |
| Filesystem | `lstat` | function | yes | exact |  |
| Filesystem | `lstatSync` | function | yes | exact |  |
| Filesystem | `makeTempDir` | function | yes | exact |  |
| Filesystem | `makeTempDirSync` | function | yes | exact |  |
| Filesystem | `makeTempFile` | function | yes | exact |  |
| Filesystem | `makeTempFileSync` | function | yes | exact |  |
| Filesystem | `mkdir` | function | yes | exact |  |
| Filesystem | `mkdirSync` | function | yes | exact |  |
| Filesystem | `open` | function | yes | exact |  |
| Filesystem | `openSync` | function | yes | exact |  |
| Filesystem | `readDir` | function | yes | exact |  |
| Filesystem | `readDirSync` | function | yes | exact |  |
| Filesystem | `readFile` | function | yes | exact |  |
| Filesystem | `readFileSync` | function | yes | exact |  |
| Filesystem | `readLink` | function | yes | exact |  |
| Filesystem | `readLinkSync` | function | yes | exact |  |
| Filesystem | `readTextFile` | function | yes | exact |  |
| Filesystem | `readTextFileSync` | function | yes | exact |  |
| Filesystem | `realPath` | function | yes | exact |  |
| Filesystem | `realPathSync` | function | yes | exact |  |
| Filesystem | `remove` | function | yes | exact |  |
| Filesystem | `removeSync` | function | yes | exact |  |
| Filesystem | `rename` | function | yes | exact |  |
| Filesystem | `renameSync` | function | yes | exact |  |
| Filesystem | `stat` | function | yes | exact |  |
| Filesystem | `statSync` | function | yes | exact |  |
| Filesystem | `symlink` | function | yes | exact |  |
| Filesystem | `symlinkSync` | function | yes | exact |  |
| Filesystem | `truncate` | function | yes | exact |  |
| Filesystem | `truncateSync` | function | yes | exact |  |
| Filesystem | `umask` | function | yes | exact |  |
| Filesystem | `utime` | function | yes | exact |  |
| Filesystem | `utimeSync` | function | yes | exact |  |
| Filesystem | `watchFs` | function | partial | exact | best-effort over `fs.watch`: kinds are inferred, no `access`/`other` events (see [Permanent differences](#permanent-differences)) |
| Filesystem | `writeFile` | function | yes | exact |  |
| Filesystem | `writeFileSync` | function | yes | exact |  |
| Filesystem | `writeTextFile` | function | yes | exact |  |
| Filesystem | `writeTextFileSync` | function | yes | exact |  |
| Stdio and inspect | `consoleSize` | function | yes | exact |  |
| Stdio and inspect | `inspect` | function | partial | exact | Node's formatter with Deno's defaults and quoting (see [Permanent differences](#permanent-differences)) |
| Stdio and inspect | `isatty` | function | yes | exact |  |
| Stdio and inspect | `noColor` | boolean | yes | exact |  |
| Stdio and inspect | `stderr` | object | yes | exact |  |
| Stdio and inspect | `stdin` | object | yes | differs: `instanceOf:[REF]`, `instanceOf:[UNREF]` (internal keys) |  |
| Stdio and inspect | `stdout` | object | yes | exact |  |
| Process, OS and environment | `addSignalListener` | function | yes | exact |  |
| Process, OS and environment | `args` | object | yes | exact |  |
| Process, OS and environment | `build` | object | yes | exact |  |
| Process, OS and environment | `chdir` | function | yes | exact |  |
| Process, OS and environment | `cpuUsage` | function | yes | exact |  |
| Process, OS and environment | `cwd` | function | yes | exact |  |
| Process, OS and environment | `env` | object | yes | exact |  |
| Process, OS and environment | `execPath` | function | partial | exact | the Bun executable, not a `deno` binary; `run`/`eval` children of it are run under buno |
| Process, OS and environment | `exit` | function | yes | exact |  |
| Process, OS and environment | `exitCode` | number | yes | exact |  |
| Process, OS and environment | `gid` | function | yes | exact |  |
| Process, OS and environment | `hostname` | function | yes | exact |  |
| Process, OS and environment | `kill` | function | yes | exact |  |
| Process, OS and environment | `loadavg` | function | yes | exact |  |
| Process, OS and environment | `mainModule` | string | yes | exact |  |
| Process, OS and environment | `memoryUsage` | function | yes | exact |  |
| Process, OS and environment | `networkInterfaces` | function | yes | exact |  |
| Process, OS and environment | `osRelease` | function | yes | exact |  |
| Process, OS and environment | `osUptime` | function | yes | exact |  |
| Process, OS and environment | `pid` | number | yes | exact |  |
| Process, OS and environment | `ppid` | number | yes | exact |  |
| Process, OS and environment | `refTimer` | function | yes | exact |  |
| Process, OS and environment | `removeSignalListener` | function | yes | exact |  |
| Process, OS and environment | `systemMemoryInfo` | function | partial | exact | outside Linux only `total`, `free` and `available` are known |
| Process, OS and environment | `uid` | function | yes | exact |  |
| Process, OS and environment | `unrefTimer` | function | yes | exact |  |
| Process, OS and environment | `version` | object | yes | exact |  |
| Subprocess | `ChildProcess` | class | yes | exact |  |
| Subprocess | `Command` | class | yes | exact |  |
| Subprocess | `Process` | class | Phase 4 | — | legacy; use `Deno.Command` |
| Subprocess | `run` | function | Phase 4 | — | legacy; use `Deno.Command` |
| Subprocess | `spawn` | function | yes | exact |  |
| Subprocess | `spawnAndWait` | function | yes | exact |  |
| Subprocess | `spawnAndWaitSync` | function | yes | exact |  |
| Networking | `QuicBidirectionalStream` | class | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `QuicConn` | class | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `QuicEndpoint` | class | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `QuicIncoming` | class | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `QuicListener` | class | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `QuicReceiveStream` | class | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `QuicSendStream` | class | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `connect` | function | yes | exact |  |
| Networking | `connectQuic` | function | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `connectTls` | function | yes | exact |  |
| Networking | `listen` | function | yes | exact |  |
| Networking | `listenDatagram` | function | Phase 4 | — | unstable (`--unstable-net`) |
| Networking | `listenTls` | function | yes | exact |  |
| Networking | `resolveDns` | function | yes | exact |  |
| Networking | `startTls` | function | yes | exact |  |
| HTTP and WebSocket | `HttpClient` | class | yes | exact |  |
| HTTP and WebSocket | `createHttpClient` | function | partial | exact | SOCKS5 and vsock proxies reject with `NotSupported` |
| HTTP and WebSocket | `serve` | function | partial | exact | automatic compression has edge cases; no `vsock`/`tunnel` transports (see [Permanent differences](#permanent-differences)) |
| HTTP and WebSocket | `serveHttp` | function | Phase 4 | — | legacy; use `Deno.serve` |
| HTTP and WebSocket | `upgradeWebSocket` | function | yes | exact |  |
| HTTP and WebSocket | `upgradeWebTransport` | function | Phase 4 | — | unstable (`--unstable-net`) |
| FFI | `UnsafeCallback` | class | partial | exact | callbacks run on the JS thread (see [Permanent differences](#permanent-differences)) |
| FFI | `UnsafeFnPointer` | class | partial | exact | no struct-by-value parameters or results (see [Permanent differences](#permanent-differences)) |
| FFI | `UnsafePointer` | class | yes | exact |  |
| FFI | `UnsafePointerView` | class | yes | exact |  |
| FFI | `dlopen` | function | partial | exact | no struct-by-value parameters or results (see [Permanent differences](#permanent-differences)) |
| Permissions | `PermissionStatus` | class | partial | differs: `prototype:[Deno.privateCustomInspect]`, `prototype:[Deno.customInspect]:extra` (internal keys) | answers from an in-memory policy, not a sandbox; `NotCapable` is never thrown (see [Permanent differences](#permanent-differences)) |
| Permissions | `Permissions` | class | partial | exact | answers from an in-memory policy, not a sandbox; `NotCapable` is never thrown (see [Permanent differences](#permanent-differences)) |
| Permissions | `permissions` | object | partial | exact | answers from an in-memory policy, not a sandbox; `NotCapable` is never thrown (see [Permanent differences](#permanent-differences)) |
| Testing, benchmarking and lint | `bench` | function | yes | exact | runs under `bun run bench` (scripts/bench.ts) |
| Testing, benchmarking and lint | `lint` | object | yes | exact |  |
| Testing, benchmarking and lint | `test` | function | partial | exact | runs under `bun test`; sanitizers and `permissions` are validated and ignored (see [Permanent differences](#permanent-differences)) |
| Errors | `errors` | object | yes | exact |  |
| KV and cron | `AtomicOperation` | class | Phase 4 | — | unstable (`--unstable-kv`) |
| KV and cron | `Kv` | class | Phase 4 | — | unstable (`--unstable-kv`) |
| KV and cron | `KvListIterator` | class | Phase 4 | — | unstable (`--unstable-kv`) |
| KV and cron | `KvU64` | class | Phase 4 | — | unstable (`--unstable-kv`) |
| KV and cron | `cron` | function | Phase 4 | — | unstable (`--unstable-cron`) |
| KV and cron | `openKv` | function | Phase 4 | — | unstable (`--unstable-kv`) |
| WebGPU | `UnsafeWindowSurface` | class | Phase 4 | — | unstable (`--unstable-webgpu`) |
| WebGPU | `webgpu` | object | Phase 4 | — | unstable (`--unstable-webgpu`) |
| Tooling and telemetry | `bundle` | function | Phase 4 | — | unstable (`--unstable-bundle`); use `Bun.build` with `@swamp-club/buno/imports` |
| Tooling and telemetry | `jupyter` | unknown | Phase 4 | — | `deno jupyter` only |
| Tooling and telemetry | `telemetry` | object | Phase 4 | — | OpenTelemetry API |
| Internal | `internal` | symbol | internal | exact | the key exists; the object behind it is Deno's runtime internals |

</details>
<!-- END GENERATED: compat-matrix -->

### Opt-in Deno imports

`@swamp-club/buno/imports` supports:
- `deno.json` / `deno.jsonc` `imports` and `scopes` (including Deno's implicit
  subpath mapping for `npm:`/`jsr:` entries)
- Deno `workspace` members resolved by name through their `exports`
- Inline `npm:` and `jsr:` specifiers (`jsr:` resolved via `https://npm.jsr.io`)
- Optional on-disk cached `http(s)://` modules (following redirects, blocking
  remote-to-`file:` and `https:`-to-`http:` imports)
- npm's `undici` where it is installed, in place of the module Bun has under
  that name, which ignores a `dispatcher` (a custom CA, a client certificate, a
  proxy, timeouts), in your modules, in packages and in `Bun.build`

Known limits of `@swamp-club/buno/imports`:
- At runtime, `require("npm:...")`, `import.meta.resolve("npm:...")`, and
  auto-injected JSX runtime imports are not rewritten (all are handled in
  `Bun.build`).
- At runtime, non-module import attributes (`with { type: "text" }`, etc.) on
  local scripts require a literal specifier and `type`, and CommonJS modules
  outside `node_modules` must use `.js` rather than `.ts`.
- At runtime, `import("undici")` in a package's CommonJS file, and `undici` in a
  package that does not list it as a dependency, still give Bun's module.
- Bare-package fallbacks do not validate installed semver ranges.
- In `Bun.build`, a bundled module that does `export * from` an external module
  fails when it loads (`ReferenceError`), with or without buno: Bun 1.4.5 never
  declares the external's namespace. Name the exports instead.
- In `Bun.build`, list buno's plugin last in `plugins`: Bun gives a file to the
  first plugin whose `onLoad` answers, and buno's answers for every script it
  has to change.
- In `Bun.build`, one script can be imported both as code and with
  `with { type: "text" }`, but not when a package's `exports` conditions (with
  `conditions`, or a `target` other than `"bun"`) or a `tsconfig` option choose
  the file: Bun takes the two for one module, as it always does without buno.
- In `Bun.build`, the module that a bare specifier names (`import { a } from
  "pkg"`) stays in the bundle when nothing of it is used, though its package says
  `sideEffects: false`. The modules it imports by a relative path do not.
- Inside cached remote modules, `import.meta.url` is the cached file path, and
  lockfile integrity hashes are not verified.

### Permanent differences

These are inherent differences between running on Bun vs. Deno's runtime:

- **No permission sandbox.** `Deno.permissions` answers from an in-memory policy
  (all `"granted"` unless `installDenoGlobal({ permissions })` configures one).
  `permissions` options are accepted but not enforced, and
  `Deno.errors.NotCapable` is never thrown.
- **No test sanitizers.** `Deno.test`'s `sanitizeOps`, `sanitizeResources`,
  `sanitizeExit`, `permissions`, and `Deno.test.sanitizer()` are validated and
  ignored under `bun test`.
- **`Deno.inspect` uses Node's formatter.** Backed by `node:util`'s `inspect`
  with Deno's defaults (`depth: 4`, `breakLength: 80`, `iterableLimit: 100`),
  Deno string quoting, and `Symbol.for("Deno.customInspect")` at any depth.
- **`Deno.serve` automatic compression edge cases.** Negotiates `br`/`gzip`,
  weak ETags, and `vary: Accept-Encoding`, except: bodies under 64 bytes are
  also compressed, string bodies without an explicit `content-type` header are
  not compressed, and compressed HTTP/2 responses omit `content-length`.
- **FFI limits.** `bun:ffi` has no struct-by-value ABI, so struct parameters or
  results throw `Deno.errors.NotSupported`. Callbacks run on the JS thread;
  `UnsafeCallback.threadSafe` with a `void` result runs deferred, and
  `nonblocking` calls given other callbacks reject with `NotSupported`.
- **`Deno.watchFs` is best-effort.** Built on `fs.watch`, so event kinds are
  inferred via `lstat`, `access`/`other` events are not emitted, moving an
  unseen file appears as `remove` + `create`, and bursts can drop events.

### Other runtime differences

- **`Deno.execPath()`** returns the Bun executable, not `deno`. `Deno.Command`
  and `Deno.spawn*` children of it started with `deno run` or `deno eval` run
  under Bun with buno's import plugin and polyfill preloaded: permission, type
  check and cache flags are ignored, `--config`/`--no-config`, `--env-file` and
  `--preload` are mapped, and other flags (`--watch`, `--import-map`, ...),
  stdin scripts and remote/`jsr:`/`npm:` scripts throw
  `Deno.errors.NotSupported`. `eval` code runs from a temporary
  `$deno$eval-<pid>-<n>.mts` file in the child's working directory (its
  `Deno.mainModule`), removed when the child exits. Bun loads `.env` from the
  working directory on its own. Other subcommands (`fmt`, `check`, `test`,
  `lint`) get Bun's own CLI. Never in a `--compile` executable, where
  `Deno.execPath()` is the program itself.
- **Custom request methods.** `fetch` and `Request` keep methods such as `LIST`,
  as Deno does, but `Bun.serve` closes a connection that sends one it does not
  know. `Deno.serve` handlers therefore get them only from `fetch` calls of the
  same process and thread, to `localhost` or an address of the machine. `fetch`
  with such a method throws `Deno.errors.NotSupported` through an HTTP proxy
  (but for a lower-case `patch`, which is sent as `PATCH`).
- **Piped child stdio on Linux.** A child's piped `stdout` and `stderr` are
  pipes, as under Deno, but its piped `stdin` is a socket, so it cannot open
  `/dev/stdin`. More than 128 `outputSync()` calls without returning to the
  event loop, or fewer when descriptors run low, get sockets for output too.
- **Cache-busting `file://` imports.** Bun 1.4.5 returns the cached module when
  re-importing a modified `file://` URL with a different query string. Import a
  plain filesystem path with a query string (`/path/mod.js?v=2`) or use a
  content-addressed filename instead.
- **Workers in bundles and `--compile` binaries.** Pass
  `installDenoGlobal({ force: true, workerPreload: "<on-disk polyfill>" })` or
  have the Worker `import "@swamp-club/buno/polyfill"` directly. `import.meta.main` is
  `false` inside Bun Workers (Deno reports `true`), and `node:worker_threads`
  threads do not auto-install `Deno`.
- **Exit behavior.** `Deno.exit()` can drop still-queued asynchronous
  `process.stdout.write` / `process.stderr.write` bytes on pipes (use
  `console.log` or `Deno.stdout.writeSync` before exiting). On `process.exit()`,
  `unload` runs before `process` `'exit'` listeners.
- **Unpatched Bun runtime differences.** On a TTY, Bun colors `console.error`
  red (unless `NO_COLOR` is set) and ignores `%c` CSS formatting;
  `process.stdout.write` invokes its callback synchronously; and an unsettled
  top-level `await` hangs instead of exiting with code 1.
- **Unimplemented APIs (Phase 4).** `Deno.openKv`, `Deno.cron`, `Deno.bundle`,
  `Deno.run`/`Deno.Process`, `Deno.serveHttp`, `Deno.listenDatagram`,
  QUIC, WebTransport, WebGPU, `Deno.telemetry`, and `Deno.jupyter` are not
  implemented at runtime (declared as types only in
  `@swamp-club/buno/types`).

## Verification

buno is verified directly against **Deno 2.9.9** on **Bun 1.4.5** across
**Linux x64**, **macOS arm64**, and **Windows x64** in CI. Every known
difference is recorded in a checked-in list (conformance manifest tag, surface
audit entry, or known-difference entry) that fails CI if it goes stale.

| Layer                     | Command                                                                            | What it verifies                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Differential tests        | `bun run test:differential`                                                        | Runs `test/differential/` and OS error parity (`test/parity/os_errors.ts`) on both Deno and Bun, comparing per test  |
| Upstream Deno conformance | `bun run test:conformance`                                                         | Runs 43 allowlisted files from `denoland/deno` v2.9.9 `tests/unit/` against buno with a strict manifest              |
| Namespace surface audit   | `bun run audit:surface`                                                            | Compares `Deno` member names, order, descriptors, `typeof`, `length`, prototypes, and nested shapes against Deno     |
| Unit & standalone tests   | `bun test`                                                                         | Tests internals, `Deno.test`/`Deno.bench` failures, `bun build --compile` binaries, type guards, and README tooling  |
| Types & package consumer  | `bun run typecheck`, `bun run types:check`, `bun run test:package`                 | Checks `deno.d.ts` against `deno types` and `@types/bun`; installs the packed tarball in a fresh project (6 `tsc` configs, zero deps, `--compile`) |
| Real-world & bundling     | `bun run test:swamp-compat`, `bun run test:swamp-deps`, `bun run test:extension-bundling` | Checks real-world app contracts, ecosystem packages sniffing `Deno`, and Deno-free `Bun.build` + `@swamp-club/buno/imports` |
| Startup budget            | `bun run bench:startup --check`                                                    | Gates static/runtime lazy-loading module counts and, under `CI=true` or `--check-timing`, preload timing overhead (budget 29 ms Linux/macOS, 44 ms Windows; recorded ~8 ms and ~14.5 ms) |
| Bun assumption probes     | `bun run spike`                                                                    | Tracks underlying Bun runtime assumptions across Linux (x64, arm64, Alpine musl), macOS, and Windows                 |
| Generated README checks   | `bun run docs:readme:check`                                                        | Ensures the compatibility matrix (all platforms) and Linux x64 conformance scorecard match the latest verified runs  |

### Conformance scorecard

<!-- BEGIN GENERATED: conformance-scorecard (bun run docs:readme; do not edit) -->

Upstream Deno `tests/unit` at v2.9.9 against buno on Bun 1.4.5 (linux-x64, enforce mode, 43 allowlisted files): **697 of 1021 tests pass (68.3%)**. The other 324 are 68 expected failures and 256 skips, each a tagged manifest entry; 0 fail.

| Subsystem | Files | Passed | Expected-fail by tag | Skipped by tag | Failed | Total | Score |
|---|---|---|---|---|---|---|---|
| errors | 1 | 2 | 0 | 0 | 0 | 2 | 100.0% |
| ffi | 1 | 4 | 0 | 2 (permission-model 1, upstream-ignore 1) | 0 | 6 | 66.7% |
| fs | 22 | 278 | 0 | 57 (permission-model 53, upstream-ignore 4) | 0 | 335 | 83.0% |
| http | 3 | 158 | 43 (not-supported 4, bun-runtime 37, error-wording 2) | 85 (permission-model 3, rust-test-server 53, hang 21, deno-internal 6, upstream-ignore 2) | 0 | 286 | 55.2% |
| net | 2 | 79 | 18 (not-supported 15, bun-runtime 3) | 28 (permission-model 14, upstream-ignore 10, deno-cli 1, rust-test-server 3) | 0 | 125 | 63.2% |
| process-os | 7 | 103 | 0 | 24 (permission-model 14, upstream-ignore 10) | 0 | 127 | 81.1% |
| stdio-inspect-timers-permissions | 6 | 66 | 7 (inspect-format 6, bun-runtime 1) | 60 (deno-internal 55, permission-model 5) | 0 | 133 | 49.6% |
| test-bench | 1 | 7 | 0 | 0 | 0 | 7 | 100.0% |
| **all** | 43 | 697 | 68 (not-supported 19, bun-runtime 41, error-wording 2, inspect-format 6) | 256 (permission-model 90, upstream-ignore 27, rust-test-server 56, hang 21, deno-internal 61, deno-cli 1) | 0 | 1021 | 68.3% |

These are Linux x64 numbers. macOS and Windows differ slightly through platform-limited manifest entries and upstream's own `ignore: Deno.build.os …` conditions; every CI platform uploads its own scorecard (`.cache/conformance/scorecard.{md,json}`) as an artifact. Skips and expected failures count against the score.
<!-- END GENERATED: conformance-scorecard -->

## License

Apache License 2.0 — see [LICENSE](LICENSE).

`src/types/deno.d.ts` contains type declarations from Deno, Copyright
2018-2026 the Deno authors, MIT license; the full notice is in the file's
header.
