# buno

A `Deno.*` compatibility shim for migrating from Deno to Bun. It implements the
`Deno` namespace of Deno 2.9.8 on Bun 1.4.5 and is tested against Deno itself.
[Compatibility](#compatibility) lists what is covered, member by member, and
[Permanent differences](#permanent-differences) what can't be the same.

## Install

```bash
bun add buno
```

buno needs Bun 1.4.5 or newer (`engines.bun`) and has no runtime dependencies:
installing it adds only `buno` to `node_modules`. It ships its TypeScript
sources, which Bun runs directly.

| Entry point        | What it is                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| `buno`             | `Deno`, `installDenoGlobal`, `uninstallDenoGlobal`, `createDenoNamespace`; no global is installed  |
| `buno/polyfill`    | Side effect: installs `globalThis.Deno` (`import "buno/polyfill"` or `bun --preload buno/polyfill`) |
| `buno/types`       | Types only: the global `Deno` namespace (see [Types](#types))                                      |
| `buno/imports`     | Opt-in Deno import resolution as a preload (see [Deno imports](#deno-imports-opt-in))              |
| `buno/imports/api` | The import-resolution and bundling API                                                             |
| `buno` (bin)       | `buno sync` and `buno prepare`                                                                     |

`bun run test:package` checks all of this against the packed tarball.

### TypeScript

`buno/types` declares the global `Deno` namespace, taken from Deno 2.9.8's
`deno types`. Pick one way to load it:

- `import "buno/polyfill"`: `src/polyfill.ts` references the types, so the
  import brings both the global and its types;
- `"types": ["bun", "buno/types"]` in `tsconfig.json`:

  ```jsonc
  {
    "compilerOptions": {
      "types": ["bun", "buno/types"]
    }
  }
  ```

- `/// <reference types="buno/types" />` in one file.

`buno/types` is types only, so importing it at runtime fails.
`import { Deno } from "buno"` is typed without it and adds no global type.

Because buno ships `.ts` sources, your `tsc` also checks buno's code under your
compiler settings. The `tsconfig.json` that `bun init` writes works, including
`noImplicitOverride` and `skipLibCheck: false`. In general you need:

- `@types/bun` (`bun add -d @types/bun`), because buno's sources import `bun`
  and `bun:ffi`, and `buno/types` augments module `"bun"`;
- `moduleResolution` set to `bundler` or `NodeNext`, with
  `allowImportingTsExtensions`. `node10` ignores `exports`, so `buno/types`
  does not resolve under it;
- `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature` left
  off: buno's sources do not compile under them yet. `buno/types` itself does.

## Usage

### Explicit import

```ts
import { Deno } from "buno";

console.log(Deno.cwd());
console.log(Deno.env.get("HOME"));
```

### Global polyfill

Import for side effects:

```ts
import "buno/polyfill";

console.log(Deno.cwd());
```

Or preload with Bun:

```bash
bun --preload buno/polyfill ./your-script.ts
```

### Types

`buno/types` (set up as in [TypeScript](#typescript)) is
`src/types/deno.d.ts`, generated from `deno types` of the pinned Deno (2.9.8)
by `scripts/extract-deno-types.ts`. It is committed, and CI checks it with
`bun run types:check`. It contains every `declare namespace Deno` block, stable
and unstable. It also contains the three global declarations that add Deno
members to web APIs: `WebSocketOptions`, the `fetch(input, { client })`
overload, and `WorkerOptions.deno`. Code therefore type-checks as it does under
`deno check`. Web globals (`Request`, `WebSocket`, `WebAssembly`, ...) are left
to `@types/bun`. The file type-checks with `skipLibCheck: false` next to
`@types/bun`.

Limitations:

- **Types are not an implementation.** The types also cover members buno does
  not implement yet (Phase 4: `Deno.openKv`, `Deno.cron`, `Deno.bundle`,
  `Deno.listenDatagram`, `Deno.resolveDns`, QUIC, WebGPU, ...). Those
  type-check but are missing at runtime; the
  [compatibility matrix](#compatibility) lists each one.
- **`new WebSocket(url, { client })` with an object literal does not
  type-check.** Bun's constructor takes `Bun.WebSocketOptions`, a type alias
  that cannot be extended, so the excess-property check rejects `client`. A
  variable typed as `WebSocketOptions`, or a spread
  (`{ ...(client ? { client } : {}) }`), works. Deno accepts the literal.
- **No `RequestInit.client`.** As in Deno, `client` is accepted only by
  `fetch(input, { client })`, and `new Request(url, { client })` is a type
  error in both runtimes.
- **Types Bun lacks are `unknown`.** WebGPU (`GPUDevice`), WebTransport and
  OffscreenCanvas types used by `Deno.*` signatures are `unknown`. Deno's
  `HeadersInit` in `WebSocketOptions` is narrowed to
  `[string, string][] | Record<string, string> | Headers` so the options can be
  passed to Bun's `WebSocket`.
- **`@types/bun` is required.** `WorkerOptions.deno` is declared as an
  augmentation of module `"bun"`.
- **`lib: ["DOM"]` changes Bun's own types.** With it, `@types/bun` switches
  `WebSocket` and `RequestInit` to lib.dom's versions, which take no options
  object.

### Deno imports (opt-in)

`buno/imports` lets Bun load and bundle unmodified Deno code without a `deno`
binary. It resolves what Deno resolves and Bun doesn't:

- `deno.json` / `deno.jsonc` `imports` and `scopes`, including Deno's implicit
  subpaths (`"@std/path": "jsr:@std/path@1"` also maps `@std/path/posix`)
- `workspace` members by name, through their `exports`
- inline `npm:` and `jsr:` specifiers (`jsr:` packages come from the `@jsr` npm
  mirror, https://npm.jsr.io)
- `http(s)://` modules, when enabled, through an on-disk cache

`buno` and `buno/polyfill` never load it, so polyfill startup is unchanged. It
has no dependencies beyond Bun.

| Entry point        | What it is                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `buno/imports`     | Side-effect preload: registers the runtime plugin (`bun --preload buno/imports`). No exports.  |
| `buno/imports/api` | The API: `createDenoImportsPlugin`, `prepareExtensionDeps`, `syncProject`, `prefetchRemote`, … |
| `buno` (bin)       | `buno sync` and `buno prepare` (`src/cli.ts`)                                                  |

The API lives at its own export because importing `buno/imports` registers a
process-wide runtime plugin, and a host that only wants to call `Bun.build`
should not get one by accident. Importing `buno/imports/api` registers nothing.

#### Bundling extensions in a Bun host

`prepareExtensionDeps()` scans an extension's module graph (its own files, the
nearest `deno.json` import map, and inline `npm:` / `jsr:` imports) and installs
every package version under its own alias in one cache directory. Two extensions
that need `zod@3` and `zod@4` (or `jsr:@std/path@1.0` and `@1.1`) share the
cache without conflict. `createDenoImportsPlugin()` then resolves each import to
the right alias inside `Bun.build`:

```ts
import {
  createDenoImportsPlugin,
  prepareExtensionDeps,
} from "buno/imports/api";

const entry = "/path/to/extensions/models/my_model.ts";
const deps = await prepareExtensionDeps(entry, {
  cacheDir: "/var/cache/my-host/deno-deps",
});

// Share the host's zod: keep it external, spelled the ways extensions import it.
const shared = await Bun.build({
  entrypoints: [entry],
  target: "bun",
  format: "esm",
  external: ["npm:zod@4", "npm:zod", "zod"],
  plugins: [
    createDenoImportsPlugin({ cacheDir: deps.cacheDir, aliases: deps.aliases }),
  ],
});

// Or self-contained: every package is bundled in.
const standalone = await Bun.build({
  entrypoints: [entry],
  target: "bun",
  format: "esm",
  plugins: [createDenoImportsPlugin({ cacheDir: deps.cacheDir })],
});
```

- An external specifier is kept exactly as written (`import { z } from "zod"` or
  `from "npm:zod@4"`), so the host has to supply it when it loads the bundle,
  for example by rewriting those imports as Swamp's loader does.
  `Bun.build({ external })` entries and the plugin's own `external` option work
  the same way, with `Bun.build`'s own rules: an entry matches the specifier as
  written, before the import map, exactly or as the root of a subpath (`zod`
  also keeps `zod/v4` external), and `*` is a wildcard (`npm:zod*`).
- Under `Bun.build`, when neither `root` nor `config` is given, `deno.json`
  discovery starts at the first entry point's directory. That is the same config
  `prepareExtensionDeps()` used.
- `aliases` is optional. Given only `cacheDir`, the plugin reads
  `<cacheDir>/buno-aliases.json`, and re-reads it if an installer updates it.
- `prepareExtensionDeps()` runs `bun install` only when the cache's set of
  dependencies changes or a package is missing, so later calls are fast. Calls
  are serialized per cache directory, across processes too (a lock whose owner
  died, or stopped refreshing it for 30 seconds, is taken over; an owner on
  another host sharing the directory is judged by the 30 seconds alone).
- Each package is also installed under its own name, at one of the versions the
  cache holds (the first one, kept when later extensions add others). That copy
  is what other packages' imports of it resolve to, such as `react-dom`'s peer
  dependency on `react`, and the plugin uses it instead of the alias when the
  versions match. So, as in Deno, the extension and those packages share one
  instance.
- `buno prepare <entry...> --cache-dir <dir>` does the same from the command
  line.

`prepareExtensionDeps(entries, options)` options: `cacheDir` (required; relative
to the working directory), `root` / `config` / `external` (as for the plugin; by
default each entry finds its own nearest `deno.json`), `install` (default
`true`; `false` only writes the manifests), `jsrRegistry` (default
https://npm.jsr.io), `env` (extra environment for `bun install`, e.g.
`NPM_CONFIG_REGISTRY`), `bunPath`, `lockTimeoutMs`, and `specifiers` (more
`npm:` / `jsr:` specifiers to install, such as `prefetchRemote()`'s `packages`).
It resolves to `{ cacheDir, aliases, installed, specifiers, remote }`, where
`remote` lists the `http(s)` modules the graph imports. Those are not fetched;
see [Remote modules](#remote-modules).

#### Running extension source and tests

```bash
# Tests: --preload order does not matter under bun test.
bun test --isolate --preload buno/polyfill --preload buno/imports extensions/

# Scripts: preload buno/imports first.
bun --preload buno/imports --preload buno/polyfill ./main.ts
```

At runtime the plugin rewrites each module's import specifiers as it loads,
because Bun runs runtime `onResolve` hooks only for the entry point. Modules
under `node_modules` are left alone, as Deno applies import maps only to local
code. As with `deno run`, `deno.json` discovery starts at the main module's
directory, not the working directory; under `bun test` it starts at the working
directory, as with `deno test`.

Outside `bun test`, put `buno/imports` before `buno/polyfill`. The polyfill's
`load` event timer imports the entry module, and it can start loading the entry
before a later preload has registered the plugin.

Packages come from the project's own `node_modules` (see `buno sync`), or from a
`prepareExtensionDeps()` cache through `BUNO_IMPORTS_CACHE_DIR`. Environment
variables for the preload:

| Variable                 | Meaning                                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `BUNO_DENO_CONFIG`       | A `deno.json` path, or `none` for no config. Default: discovery from the main module (`bun test`: cwd).               |
| `BUNO_IMPORTS_CACHE_DIR` | A `prepareExtensionDeps()` cache directory (its `buno-aliases.json`).                                                 |
| `BUNO_REMOTE_CACHE_DIR`  | The remote module cache directory. Setting it enables remote modules.                                                 |
| `BUNO_ALLOW_REMOTE`      | `1` / `true` to fetch `http(s)` imports, `cache-only`, or `0` / `false` to forbid them (any other value is an error). |

#### Dual-runtime projects: `buno sync`

`buno sync` translates the root and workspace `deno.json` / `deno.jsonc` into
what Bun reads. It does not change `deno.json`, so the project keeps working
under Deno:

- `package.json`: `dependencies` from `npm:` / `jsr:` imports and scopes
  (`"zod": "^4"`, `"@std/path": "npm:@jsr/std__path@^1.1.4"`, aliased keys as
  `"cel-js": "npm:@marcbachmann/cel-js@7.6.1"`; a scoped version that conflicts
  with another is a warning, since one `package.json` holds one version),
  `workspaces`, and `"<member>": "workspace:*"` under the name the member's own
  `package.json` gives it
- `bunfig.toml`: `[install.scopes] "@jsr" = "https://npm.jsr.io"`, only when a
  `jsr:` package is needed (an existing `@jsr` entry is kept)
- `tsconfig.json` with `--tsconfig`: `paths` for local import-map targets and
  member exports (relative to `baseUrl` when one is set), plus JSX settings from
  `compilerOptions`

```bash
buno sync --install       # write the files, then bun install
buno sync --check         # CI: exit 1 and list the drifted files; writes nothing
buno sync --dry-run       # print a diff
```

Other options: `--root <dir>`, `--config <path>`, `--members` (also write each
member's `package.json`), `--tsconfig`, and `--scan <entry>` (repeatable; adds
the inline `npm:` / `jsr:` imports of that module graph). Files already in sync
are left byte for byte. Changed JSON keeps its key order and indentation, but a
rewritten `tsconfig.json` loses its comments (sync warns when it does).
Dependencies are added or updated, never removed. The same is available as
`syncProject(options)` from `buno/imports/api`.

#### Remote modules

`http(s)://` imports, direct or reached through an import map, are off by
default and are an error until enabled. Set `allowRemote: true` (or a
`remoteCacheDir`) in the plugin options, or `BUNO_ALLOW_REMOTE=1` /
`BUNO_REMOTE_CACHE_DIR` for the preload.

- A module is fetched once and stored in the cache directory. It is never
  re-fetched; delete the directory to refresh it.
- Redirects are followed, and relative imports resolve against the final URL, as
  in Deno. Import-map entries for URLs apply to them too.
- As in Deno, a remote module may not import a `file:` module, and an `https:`
  module may not import an `http:` one.
- The media type follows Deno's rules (`Content-Type`, then the extension).
- In `Bun.build`, remote modules are bundled in. At runtime they load from the
  cache, and their own imports are rewritten in turn. A dynamic `import()` with
  a computed specifier in a remote module resolves against the module's URL when
  it runs.
- `allowRemote: "cache-only"` (`BUNO_ALLOW_REMOTE=cache-only`) never touches the
  network. A module missing from the cache is an error, which makes offline and
  CI runs reproducible.
- `prefetchRemote(urls, options)` warms the cache for a set of URLs and
  everything they import. It accepts `prepareExtensionDeps()`'s `remote` list,
  and reports the `npm:` / `jsr:` packages the remote modules import (inline, or
  through the import map) as `packages`, which `prepareExtensionDeps()` installs
  when given them as `specifiers`.

```ts
import {
  createDenoImportsPlugin,
  prefetchRemote,
  prepareExtensionDeps,
} from "buno/imports/api";

const cacheDir = "/var/cache/my-host/deno-deps";
const remoteCacheDir = "/var/cache/my-host/deno-remote";
const local = await prepareExtensionDeps(entry, { cacheDir, install: false });
const remote = await prefetchRemote(local.remote, { remoteCacheDir });
const deps = await prepareExtensionDeps(entry, {
  cacheDir,
  specifiers: remote.packages,
});
await Bun.build({
  entrypoints: [entry],
  target: "bun",
  plugins: [
    createDenoImportsPlugin({
      cacheDir: deps.cacheDir,
      remoteCacheDir,
      allowRemote: "cache-only",
    }),
  ],
});
```

#### Plugin options

`createDenoImportsPlugin(options)` (for `Bun.build`, or for `Bun.plugin` at
runtime: the same object works in both) and `registerDenoImportsPlugin(options)`
(calls `Bun.plugin`) take:

| Option           | Meaning                                                                                                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `root`           | Where `deno.json` / `deno.jsonc` discovery starts, walking up. Default (with no `config`): for `Bun.build`, the first entry point's directory; at runtime, the main module's directory (`bun test`: cwd). Relative `config`, `cacheDir` and `remoteCacheDir` resolve against a given `root`, else cwd. |
| `config`         | An explicit config path (relative to `root`), or `false` for none.                                                                                                                                                                                                                                     |
| `external`       | `Bun.build` only: specifiers kept as written and marked external (`Bun.build`'s rules: exact, the root of a subpath, or a `*` wildcard).                                                                                                                                                               |
| `cacheDir`       | A `prepareExtensionDeps()` cache directory.                                                                                                                                                                                                                                                            |
| `aliases`        | The alias map (`canonicalKey` to alias package). Default: `<cacheDir>/buno-aliases.json`.                                                                                                                                                                                                              |
| `allowRemote`    | `true` fetches `http(s)` modules; `"cache-only"` serves only cached ones. Default `false`, or `true` when `remoteCacheDir` is set.                                                                                                                                                                     |
| `remoteCacheDir` | The remote module cache. Default: `$XDG_CACHE_HOME/buno/remote` or `~/.cache/buno/remote` (`~/Library/Caches/buno/remote` on macOS, `%LOCALAPPDATA%\buno\remote` on Windows).                                                                                                                          |
| `fetchTimeoutMs` | The timeout for each remote fetch. Default 30000.                                                                                                                                                                                                                                                      |

Bare specifiers go through the import map first (scopes, then `imports`; the
longest prefix wins, and as in Deno an `npm:` / `jsr:` entry `"k"` also maps
`k/…`), then workspace member names. Package resolution, in order:

1. a `jsr:` name that matches a workspace member resolves to that member
2. the alias for the specifier in the cache directory, or the same version
   installed there under the package's own name
3. the bare package (and, for `jsr:`, `@jsr/<scope>__<name>`), searched from the
   importer's directory, the config directory, `root`, then `cacheDir`. For an
   import-map entry this includes its key, when the package installed under that
   name is the mapped one. A `jsr:` package must be the `@jsr/` one, never an
   npm package that happens to share its name. Only directories with a
   `node_modules` above them are searched, so Bun's auto-install never fetches a
   missing package (at whatever version the registry has) behind the cache's
   back.

`buno/imports/api` also exports the pieces underneath:

- `createDenoResolver` (the pure resolver)
- `scanExtensionGraph` (the scan behind `prepareExtensionDeps`, which downloads
  nothing)
- `parseJsonc`
- the specifier helpers `parsePackageSpecifier`, `canonicalKey`, `aliasName`,
  `jsrNpmName` and `npmInstallTarget`
- the remote cache classes

Known limits:

- At runtime, `require("npm:…")`, `import.meta.resolve("npm:…")` and the JSX
  automatic runtime import that Bun injects are not rewritten. They are handled
  in `Bun.build`.
- At runtime, a script imported as something else
  (`import src from "./worker.ts" with { type: "text" }`) is loaded as that type
  only when the `type` is written out next to a literal specifier. A dynamic
  import whose specifier or options are computed (`import(path, options)`) can
  still load a local script as a module: Bun does not tell a runtime `onLoad`
  hook which type the import asked for. In `Bun.build`, a specifier the plugin
  resolves (an import-map key, a remote module) is loaded as `text`, `file`,
  `json`, `jsonc`, `toml` or `yaml` when every import of it in the importing
  module asks for that type.
- At runtime, a CommonJS module outside `node_modules` must be a `.js` file: a
  `.ts` module that assigns `module.exports` fails (`module is not defined`).
- Versions are not checked against what is installed when a bare fallback is
  used.
- When one cache holds several versions of a package, only one of them is the
  shared copy under its own name; peers of the packages that use another version
  resolve to that shared copy.
- In a remote module, `import.meta.url` is the cached file, not the URL.
- Remote modules have no lockfile integrity checks.

## Permanent differences

buno runs on Bun, not on Deno's runtime, so a few things can't be the same.
These are design decisions, not gaps a later phase will close. Each one is still
counted by the tests (manifest tags, audit entries), not hidden.

- **No permission sandbox.** `Deno.permissions` (`query`, `request`, `revoke`)
  answers from an in-memory policy. Every descriptor is `"granted"` unless
  `installDenoGlobal({ permissions })` supplies a policy. `permissions` options
  are accepted but nothing is enforced, and `Deno.errors.NotCapable` is never
  thrown. Upstream tests that need the permission model are `skip` entries
  tagged `permission-model`.
- **No test sanitizers.** `Deno.test`'s `sanitizeOps`, `sanitizeResources`,
  `sanitizeExit` and `permissions` options, and `Deno.test.sanitizer()`, are
  validated as Deno validates them and then ignored. Under `bun test`, a leaked
  timer, an open resource or a `Deno.exit` call does not fail the test.
- **`Deno.inspect` uses Node's formatter.** `Deno.inspect` is Node's
  `util.inspect` with Deno's defaults (`depth: 4`, `breakLength: 80`,
  `iterableLimit: 100`), Deno's string quoting, and
  `Symbol.for("Deno.customInspect")` at any depth. Everything else is Node's
  formatting. Upstream exact-string cases are `inspect-format` expected
  failures.
- **Automatic compression is implemented, with edge cases.**
  `Deno.serve({ automaticCompression })` and `DENO_SERVE_AUTOMATIC_COMPRESSION`
  follow Deno's rules (`src/http/compression.ts`): `br`/`gzip` negotiation,
  Deno's list of compressible content types, weak ETags, and
  `vary: Accept-Encoding`. There are three differences:
  - A body of known length under 64 bytes is compressed too. Deno leaves it
    uncompressed, but a Bun `Response` doesn't expose its body's length without
    reading it. Clients decode it as usual.
  - A string body without an explicit `content-type` is not compressed, because
    Bun keeps the implied `text/plain;charset=utf-8` off `response.headers`.
    Deno compresses it.
  - Over HTTP/2 the compressed response has no `content-length`. Deno sends
    one. (Over HTTP/1.1 both stream it chunked.)
- **FFI has no struct-by-value.** `bun:ffi` has no struct ABI, so a
  `Deno.dlopen` or `Deno.UnsafeFnPointer` symbol with struct parameters or
  results throws `Deno.errors.NotSupported` when called. Callbacks run on the JS
  thread. `Deno.UnsafeCallback.threadSafe` with a `void` result uses Bun's
  thread-safe callbacks, which run deferred even on the JS thread. A
  `nonblocking` call given any other callback rejects with `NotSupported` (its
  worker thread cannot run it).
- **`Deno.watchFs` is best-effort.** It is built on `fs.watch`, which reports
  only `rename` and `change`, so buno infers the event kind with `lstat`. That
  means:
  - no `access` or `other` events;
  - moving a file the watcher hasn't seen since it started shows up as
    `remove` + `create`;
  - on macOS, FSEvents reports content changes as renames, so kinds there come
    from buno's inference.

  Bun's `fs.watch` can also drop events under bursts on every platform.
  Debounce and re-scan, as Swamp does.

### Known differences

Smaller per-member differences (`Deno.systemMemoryInfo` outside Linux, SOCKS5
proxies in `Deno.createHttpClient`, ...) are in the Notes column of the
[compatibility matrix](#compatibility). These are the ones that change how a
program behaves:

- **`Deno.execPath()` is the Bun executable.** Code that detects "running from
  source" by matching it against `/deno(\.exe)?$/` (as Swamp does) needs to
  change. Spawning `Deno.execPath()` runs Bun, not `deno`.
- **Re-importing a changed module by query string returns the old one (spike
  B9).** Bun 1.4.5 returns the module already loaded for a `file://` URL whose
  query string changed, so `import("file:///…/bundle.js?h=<sha256>")` after a
  rebuild gets the first build. This was measured on Linux, macOS and Windows,
  compiled and from source. Swamp's loader re-imports
  `file://<bundle>?fp=…&h=<sha256>`, so under buno a rebuilt extension keeps its
  old code until restart. buno stays runtime-only, so the fix belongs in the
  importer: import the plain path plus the query (`/…/bundle.js?h=<sha256>`),
  or write the bundle under a content-addressed file name. Both load a fresh
  copy on Bun and Deno. `test/bun-only/standalone.test.ts` asserts both and
  keeps a canary that fails once Bun fixes the `file://` case.
- **Workers in bundles and compiled binaries.** Workers get `Deno` by
  preloading the polyfill, which a `bun build` bundle or `--compile` executable
  does not have as a file. There, pass
  `installDenoGlobal({ force: true, workerPreload: "<path to an on-disk polyfill>" })`
  or have the Worker `import "buno/polyfill"` itself. Workers get the default
  install, not the main thread's options. As in Deno, every `Worker` sees the
  process's command-line `Deno.args` and `Deno.build.standalone`, and has no
  `Deno.mainModule`, compiled or not. One difference remains:
  `import.meta.main` is `false` in a Bun Worker, while Deno reports `true`.
- **node:worker_threads threads get no `Deno`.** Deno gives a
  `node:worker_threads` Worker the `Deno` namespace, with the process's
  command-line `Deno.args` and `Deno.build.standalone`. buno does not wrap that
  constructor (Bun fixes the ESM bindings of `node:worker_threads` when the
  importing graph is linked, so a wrapper installed by `import "buno/polyfill"`
  would be missed), so such a thread has `Deno` only if it
  `import "buno/polyfill"` itself, and even then it inherits no launch state:
  its `Deno.args` is `[]`, and an eval thread in a compiled binary reports
  `Deno.build.standalone` as `false`. Handing the state over through
  node:worker_threads' environment data would work, but it means loading
  node:worker_threads on every startup (about 1 ms, measured), which is not
  worth it for a case Swamp and its dependencies do not have.
- **F1: Bun colours `console.error` red on a terminal and ignores `%c`.** On a
  TTY, Bun wraps `console.error` output in red (`\x1b[31m…\x1b[0m`) unless
  `NO_COLOR` is set, and drops `%c` CSS in format strings. Deno prints
  `console.error` unchanged and renders `%c` as ANSI colour and bold. Swamp
  shows the red in cliffy's error messages and logtape's console sink for error
  and fatal records; `%c` changes the look of logtape's _default_ console
  formatter (Swamp's text formatters are not affected). Output redirected to a
  file or pipe is the same on both. These are console behaviours, not `Deno.*`
  APIs: documented, not patched.
- **F2: Bun calls stdout write callbacks synchronously.** Bun calls the
  callback of `process.stdout.write(chunk, cb)` and
  `process.stderr.write(chunk, cb)` before `write` returns; Node and Deno call
  it later. ink resolves `waitUntilExit()` from such a callback, so an ink app
  that calls `useApp().exit()` during its first render, before `render()`
  returns, loses that exit on Bun and `waitUntilExit()` never settles. Exiting
  later, for example on a key press as Swamp's TUIs do, works. Not a `Deno.*`
  API: documented, not patched.
- **An unsettled top-level `await` hangs.** Where Deno exits with code 1 and
  "Top-level await promise never resolved", Bun keeps waiting. F2 is one way to
  get there.
- **`Deno.exit()` can drop queued `process.stdout.write` output.** When stdout
  or stderr is a pipe, Bun's `process.stdout.write` and `process.stderr.write`
  are asynchronous, and data still queued when `Deno.exit()` runs is lost, as
  with Bun's own `process.exit()`. A 2 MB `process.stdout.write` followed by
  `Deno.exit(3)` delivers 65536 bytes to a slow reader on Bun 1.4.5 and all of
  it on Deno 2.9.8, whose node:process writes are synchronous. `console.log`
  and `Deno.stdout.writeSync` lose nothing, so write large output with those
  before `Deno.exit()`. Bun keeps the queued bytes in its native sink, out of
  buno's reach.
- **Event order on `process.exit()`.** A natural exit and `Deno.exit()` match
  Deno (`Deno.exit()` dispatches `unload` and, as in Deno, runs no node:process
  `'exit'` listeners). On `process.exit()`, Deno runs the `'exit'` listeners first
  and dispatches `unload` last; buno dispatches `unload` first, because its own
  `'exit'` listener is registered by the preload, before any of the program's.
- **Startup cost.** `--preload buno/polyfill` adds about 8–9 ms to process start
  on Linux x64 and macOS arm64 (see [Startup budget](#8-startup-budget-bun-run-benchstartup)).
- **Phase 4 is deferred.** `Deno.openKv`, `Deno.cron`, `Deno.bundle`,
  `Deno.run`/`Deno.Process`, `Deno.serveHttp`, `Deno.listenDatagram`,
  `Deno.resolveDns`, QUIC, WebTransport, WebGPU, `Deno.telemetry` and
  `Deno.jupyter` are not implemented yet. `buno/types` still declares them, as
  types only (see [Types](#types)).

## Compatibility

The tables below are generated by `bun run docs:readme`, and CI fails when they
are stale (`bun run docs:readme:check`). Status and shape come from the
[surface audit](#3-namespace-surface-audit-bun-run-auditsurface) against Deno
2.9.8. Areas and notes come from `scripts/lib/compat-areas.ts`, which must
classify every Deno member.

<!-- BEGIN GENERATED: compat-matrix (bun run docs:readme; do not edit) -->

Deno 2.9.8 exposes 136 members on its namespace with every `--unstable-*` flag. buno implements 111 of them: 97 as Deno does, 13 with a documented difference, and the `internal` key (Deno's runtime internals, not public API). 25 are not implemented yet (Phase 4: unstable and legacy APIs); `buno/types` still declares them, as types only.

Status and shape are measured by `bun run audit:surface` against Deno on every CI platform; the area and notes come from `scripts/lib/compat-areas.ts`.

| Area | Members | Yes | Partial | Not yet (Phase 4) | Internal |
|---|---|---|---|---|---|
| Filesystem | 50 | 49 | 1 | 0 | 0 |
| Stdio and inspect | 7 | 6 | 1 | 0 | 0 |
| Process, OS and environment | 27 | 25 | 2 | 0 | 0 |
| Subprocess | 7 | 5 | 0 | 2 | 0 |
| Networking | 15 | 5 | 0 | 10 | 0 |
| HTTP and WebSocket | 6 | 2 | 2 | 2 | 0 |
| FFI | 5 | 2 | 3 | 0 | 0 |
| Permissions | 3 | 0 | 3 | 0 | 0 |
| Testing, benchmarking and lint | 3 | 2 | 1 | 0 | 0 |
| Errors | 1 | 1 | 0 | 0 | 0 |
| KV and cron | 6 | 0 | 0 | 6 | 0 |
| WebGPU | 2 | 0 | 0 | 2 | 0 |
| Tooling and telemetry | 3 | 0 | 0 | 3 | 0 |
| Internal | 1 | 0 | 0 | 0 | 1 |
| **all** | 136 | 97 | 13 | 25 | 1 |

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
| Process, OS and environment | `execPath` | function | partial | exact | the Bun executable, not a `deno` binary |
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
| Networking | `resolveDns` | function | Phase 4 | — | stable in Deno; deferred with the rest of Phase 4 |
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
| Tooling and telemetry | `bundle` | function | Phase 4 | — | unstable (`--unstable-bundle`); use `Bun.build` with `buno/imports` |
| Tooling and telemetry | `jupyter` | unknown | Phase 4 | — | `deno jupyter` only |
| Tooling and telemetry | `telemetry` | object | Phase 4 | — | OpenTelemetry API |
| Internal | `internal` | symbol | internal | exact | the key exists; the object behind it is Deno's runtime internals |

</details>
<!-- END GENERATED: compat-matrix -->

### Conformance scorecard

<!-- BEGIN GENERATED: conformance-scorecard (bun run docs:readme; do not edit) -->

Upstream Deno `tests/unit` at v2.9.8 against buno on Bun 1.4.5 (linux-x64, enforce mode, 43 allowlisted files): **695 of 1017 tests pass (68.3%)**. The other 322 are 66 expected failures and 256 skips, each a tagged manifest entry; 0 fail.

| Subsystem | Files | Passed | Expected-fail by tag | Skipped by tag | Failed | Total | Score |
|---|---|---|---|---|---|---|---|
| errors | 1 | 2 | 0 | 0 | 0 | 2 | 100.0% |
| ffi | 1 | 4 | 0 | 2 (permission-model 1, upstream-ignore 1) | 0 | 6 | 66.7% |
| fs | 22 | 278 | 0 | 57 (permission-model 53, upstream-ignore 4) | 0 | 335 | 83.0% |
| http | 3 | 158 | 43 (not-supported 4, bun-runtime 37, error-wording 2) | 85 (permission-model 3, rust-test-server 53, hang 21, deno-internal 6, upstream-ignore 2) | 0 | 286 | 55.2% |
| net | 2 | 79 | 18 (not-supported 15, bun-runtime 3) | 28 (permission-model 14, upstream-ignore 10, deno-cli 1, rust-test-server 3) | 0 | 125 | 63.2% |
| process-os | 7 | 103 | 0 | 24 (permission-model 14, upstream-ignore 10) | 0 | 127 | 81.1% |
| stdio-inspect-timers-permissions | 6 | 64 | 5 (inspect-format 4, bun-runtime 1) | 60 (deno-internal 55, permission-model 5) | 0 | 129 | 49.6% |
| test-bench | 1 | 7 | 0 | 0 | 0 | 7 | 100.0% |
| **all** | 43 | 695 | 66 (not-supported 19, bun-runtime 41, error-wording 2, inspect-format 4) | 256 (permission-model 90, upstream-ignore 27, rust-test-server 56, hang 21, deno-internal 61, deno-cli 1) | 0 | 1017 | 68.3% |

These are Linux x64 numbers. macOS and Windows differ slightly through platform-limited manifest entries and upstream's own `ignore: Deno.build.os …` conditions; every CI platform uploads its own scorecard (`.cache/conformance/scorecard.{md,json}`) as an artifact. Skips and expected failures count against the score.
<!-- END GENERATED: conformance-scorecard -->

## Development

Requires Bun (>= 1.4.5) and Deno 2.9.8 (the reference runtime).

```bash
bun install
bun test                      # Bun-only unit tests (test/bun-only/), incl. the compiled-binary suite
bun run typecheck             # tsc on the repo and on test/types (the global Deno types)
bun run types:extract         # regenerate src/types/deno.d.ts from `deno types` (needs Deno 2.9.8)
bun run types:check           # fail if src/types/deno.d.ts is out of date
bun run test:differential     # test/differential/ under deno test AND bun test, compared per test
bun run test:conformance      # upstream denoland/deno tests/unit (pinned tag) against the shim
bun run audit:surface         # Deno namespace shape on Deno vs. the shim
bun run test:swamp-compat     # Swamp runtime contracts (+ bundles and tests, given ../swamp and ../swamp-extensions checkouts)
bun run test:swamp-deps       # Swamp's dependency set under buno vs. Deno (needs the network; --swamp <dir> adds the coverage guard)
bun run test:extension-bundling  # Bun.build + buno/imports bundling of Swamp extensions, no deno (needs the network)
bun run test:package          # the packed tarball in a fresh project: contents, exports, zero deps, runtime, tsc variants, --compile (needs the network)
bun run docs:readme           # regenerate the README's compatibility matrix and conformance scorecard
bun run docs:readme:check     # fail, with a diff, if those regions are stale (--section matrix|scorecard, --scorecard <path>)
bun run spike                 # Bun assumption probes B1–B15 (scripts/bun-spike/)
bun run bench [files|dirs]    # run Deno.bench files (the `deno bench` analog; --json, --filter)
bun run bench:startup         # preload startup overhead + lazy-loading checks (--check, --check-timing, --json, --runs, --record)
bun --preload ./src/polyfill.ts scripts/bench-ffi-nonblocking.ts  # nonblocking FFI cost (also: deno run -A …)
```

`Deno.bench` is a no-op under `bun test` and plain `bun`, as it is outside
`deno bench`. `bun run bench` (`scripts/bench.ts`) enables it, imports the
bench files and measures them with Deno's rules (warmup, `n`, `BenchContext`
`start()`/`end()`, `only`, `ignore`, groups and baselines), printing Deno's
table or, with `--json`, Deno's JSON schema.

## Testing strategy: how we know the shim is correct

buno's job is to make code written for `Deno.*` behave the same on Bun. So the
tests don't check what we _think_ Deno does. Wherever possible they check what
**Deno 2.9.8 actually does**: Deno is installed next to Bun in development and
CI, and the same code runs on both. There are eight layers.

### 1. Differential tests: same test, both runtimes (`bun run test:differential`)

The tests in `test/differential/*_test.ts` are plain `Deno.test` files. They use
only `Deno.*` globals and the `_`-prefixed helpers beside them: `_assert.ts` is
a dependency-free assertion module, and `_tls.ts` builds a throwaway CA and
certificates with WebCrypto on import, so no private key is committed.
`scripts/run-differential-tests.ts` runs the whole directory twice:

- `deno test -A`: the reference
- `bun test --isolate --preload ./src/polyfill.ts`: the shim

It then compares the two JUnit reports test by test. The run fails if a test's
outcome differs between runtimes, if a test exists on only one runtime, or if a
test fails on both (a broken test proves nothing). Assertions compare exact
behavior: return values, error classes, error messages, and ordering.

`test/parity/os_errors.ts` is the same idea for error mapping. It triggers real
OS failures (missing files, non-empty directories, permission denied, symlink
loops, ports already in use, and so on) through `Deno.*` on Deno and through
`node:*` plus buno's `mapError()` on Bun. The runner fails on any difference in
the thrown error's class, name, message, or code.

### 2. Upstream Deno unit tests (`bun run test:conformance`)

`scripts/run-deno-conformance.ts` runs Deno's own test suite against the shim:

1. It sparse-checks-out `tests/unit/` and the needed fixtures from
   `denoland/deno` at the pinned tag into `.cache/deno/<tag>/`.
2. It runs each file allowlisted in `conformance/deno-unit-manifest.json` in its
   own `bun test` process, preloading `conformance/preload.ts`. That preload
   installs the polyfill and applies the manifest to each `Deno.test` call.
3. Upstream tests that spawn `Deno.execPath()` with `eval` or `run` get
   `conformance/deno_cli.ts`, a small `deno` launcher compiled with
   `bun build --compile`, so those subprocess tests run on the shim too.

The manifest is strict. Any failure without an entry fails the run. Every
exception has to be either `skip` (never run) or `expected-fail` (run as
`test.failing`), and each one carries a required tag and a reason. The tags are
`permission-model`, `deno-internal`, `inspect-format`, `not-supported`, and the
others listed in `conformance/manifest.ts`. The manifest is also kept current:
an `expected-fail` test that starts passing fails the run, and so does an entry
that names a test that no longer exists.

Each run writes a per-subsystem scorecard to
`.cache/conformance/scorecard.{md,json}`, uploaded as a CI artifact. The JSON
also records whether the run was complete, its failure count, the manifest's
SHA-256, the Bun version and the platform. The Linux x64 scorecard is quoted
under [Conformance scorecard](#conformance-scorecard), and
`bun run docs:readme:check` refuses a scorecard that is partial, has failures,
comes from another manifest, or comes from another platform. `Deno.serve`'s
default port 8000 and one `net_test.ts` case on 8080 must be free for a
complete local run.

Flags:

- `--triage <file>` lists a file's permission-denial tests before you allowlist
  it.
- `--run-skipped` audits whether `skip` entries still need skipping.

### 3. Namespace surface audit (`bun run audit:surface`)

`scripts/audit-surface.ts` dumps the `Deno` namespace on real Deno (with every
`--unstable-*` flag that adds members) and on Bun with the polyfill loaded, then
compares the two. It checks:

- member names and their order
- property descriptors
- `typeof` and function `length`
- static keys and class prototype keys
- the shape of nested objects (`Deno.env`, `Deno.errors`, `Deno.build`,
  `Deno.stdin`, …)

Every known difference sits in an `EXPECTED` table (`scripts/lib/surface.ts`)
with a reason. The reason either names the phase that will close the difference
(`Phase 4: not implemented yet (unstable and legacy APIs)`) or says it never
will (Deno runtime internals). A difference not in the table fails the audit,
and so does an `EXPECTED` entry that no longer matches. This catches missing
APIs, and also subtle mismatches like a method that should be a getter, or a
wrong `length`. `--json` writes both dumps and every finding with its reason.
The same audit result feeds the [compatibility matrix](#compatibility).

### 4. Real-world contracts (`bun run test:swamp-compat`)

`scripts/run-swamp-compat.ts` checks the patterns that buno's first consumer,
Swamp, depends on:

- **Contract tests** (`test/swamp-compat/contracts_test.ts`): small copies of
  specific Swamp source patterns, each naming the file it mirrors. They must
  pass on both Deno and Bun.
- **With a Swamp checkout** (`--swamp <dir>`, default `../swamp`): every
  extension is bundled with `deno bundle` (zod external, and self-contained),
  and each bundle is loaded and run three ways by
  `test/swamp-compat/run_bundle.ts`: under `bun --preload buno/polyfill`;
  inside a `bun build --compile` binary of
  `test/swamp-compat/run_bundle_standalone.ts`, as a compiled Swamp loads
  extensions from disk; and under `deno run -A` as the reference. All three
  must pass with the same checks. The extensions' own test suites also run on
  Bun, and their pass count must equal the count from `deno test`. Swamp's own
  `src/` tests whose imports buno's devDependencies can resolve (a few hundred
  files) run on both `deno test` and `bun test`, compared test by test.
- **With a swamp-extensions checkout** (`--extensions <dir>`, default
  `../swamp-extensions`): a curated set, at least one per extension kind, gets
  the same three-way run. The set is the `@swamp/git` model, the
  `@swamp/1password` vault, the `@swamp/s3-datastore` and
  `@swamp/gcs-datastore` datastores, and the cfgmgmt `state`, `node_state` and
  `workflow_summary` reports. Each is bundled from its own package with its own
  `deno.json` and lock (`--frozen`, as Swamp's loader does, so the checkout is
  never written). Each runs offline:
  - git: `status`, `commit` and `log` in a scratch repository (when git is on
    `PATH`).
  - 1password: `get()` with no `op` on `PATH`, and against a fake `op` that
    checks the service-account token reached its environment (POSIX).
  - s3 and gcs: the datastores pointed at local fake S3 and GCS servers
    (`Deno.serve`) for lock inspection, namespace registration and listing,
    and request signing.
  - The reports: run with their own test contexts, including secret redaction.

  The set covers every extension kind, not every package: the hundreds of AWS
  models share one shape with `@swamp/git`. `deno bundle` fetches the packages'
  npm/jsr dependencies on first use.

  Missing checkouts are skipped unless you pass `--require`. CI has neither
  checkout, so the bundle runs happen locally on Linux x64, macOS arm64 and
  Windows 11.
- **Deno-free bundling** (`bun run test:extension-bundling`,
  `scripts/run-extension-bundling.ts`): the same extensions bundled with
  `Bun.build()` and `buno/imports` instead of `deno bundle`. A `deno` trap
  goes first on `PATH`, so any `deno` call fails the run. Each extension's
  packages come from `prepareExtensionDeps()`, and it is bundled both with
  zod external and self-contained, then run by the same `run_bundle.ts`, both
  under `bun --preload` and inside the compiled harness, which must agree check
  by check. The extensions' tests run from a copy outside the repo with
  `bun test --preload buno/polyfill --preload buno/imports`, and their pass
  count must match the polyfill-only run. Synthetic fixtures
  (`test/bun-only/fixtures/imports/e2e/`) cover three cases: inline
  `npm:`/`jsr:` imports with no config, two extensions needing conflicting
  versions in one process, and a remote module served by a local server
  (redirect, relative import, cache hit, cache-only). The run also checks
  that `buno/polyfill` never reaches `src/imports`, including modules that are
  only `require()`d later. Last, an external project installs the
  `bun pm pack` tarball and uses `buno/imports`, `buno/imports/api` and the
  `buno sync --check` bin. Without a Swamp checkout, only the Swamp steps are
  skipped.
- **Dependency sweep** (`bun run test:swamp-deps`, `scripts/run-swamp-deps.ts`):
  Swamp's dependencies sniff `globalThis.Deno`. chalk's vendored supports-color
  reads `Deno.args`, environment reads `Deno.version.deno`, croner calls
  `Deno.unrefTimer`, logtape disposes sinks on `unload` and formats with
  `Deno.inspect`, and cliffy reads `Deno.noColor` and calls `Deno.exit`. Under
  buno each of these takes its Deno path on Bun.

  `test/swamp-compat/deps/swamp_deps.json` pins Swamp's runtime dependency set
  from its `deno.json` and `deno.lock`. JSR packages come through npm.jsr.io,
  and `overrides` (nested ones where Swamp locks several versions of a package)
  pin every transitive version to the lock. The script installs the set into
  `.cache/swamp-deps` from the committed `test/swamp-compat/deps/bun.lock` with
  `--frozen-lockfile`; with a Swamp checkout it also warns about any locked
  version that Swamp's `deno.lock` does not have. `--update-snapshot`
  regenerates both files. Each probe in
  `test/swamp-compat/deps/probes.ts` then runs in a fresh process three ways:
  under `bun --preload buno/polyfill`, under bare Bun, and under `deno run`.
  On Linux and macOS the color and terminal-width probes also run under a
  pseudo-terminal. A probe fails the run when its import or smoke call throws
  under buno, or when it times out. buno and Deno must also agree on the value,
  stdout, stderr and exit code. Every case that differs is listed in
  `KNOWN_DIFFERENCES` with its reason (F1 and F2 under
  [Known differences](#known-differences) among them), and an entry that no
  longer differs fails the run.

  With a Swamp checkout (`--swamp <dir>`, or `../swamp` when present), every
  import in Swamp's `deno.json` and in its workspace members' files must be
  swept or excluded with a reason. Drift from `deno.lock` is reported, and
  `--update-snapshot` regenerates the snapshot. Each run writes the `Deno`
  members each package touched to `.cache/swamp-deps/report.json`, for
  information only. Without the network the sweep is skipped, unless you pass
  `--require`. The packages' sniffing patterns also run as package-free
  contracts in `contracts_test.ts`.

### 5. Bun-only unit tests (`bun test`)

`test/bun-only/` covers what can't be compared against Deno:

- buno internals (`mapError` edge cases, `installDenoGlobal` /
  `uninstallDenoGlobal`)
- behavior where Deno's output isn't deterministic, such as `FsFile` sync/async
  call ordering, which Deno races
- the test harness itself (JUnit parsing, manifest validation, triage)
- `Deno.test` hook, retry, repeats and timeout failures and `only` runs, and
  the `Deno.bench` runner against `deno bench --json`: fixtures in
  `test/bun-only/fixtures/` that fail on purpose, run on both runtimes with
  outcomes and messages compared
- buno inside a `bun build --compile` executable
  (`test/bun-only/standalone.test.ts`). One binary is built from
  `fixtures/standalone/probe.ts` with `worker.ts` as a second, embedded entry
  point. Every check then runs both compiled and from source:
  - `Deno.args`, `execPath()`, `mainModule` and `build.standalone`;
  - `Deno.Command` re-invoking the binary (quoting, cwd, env, piped stdio, exit
    code, `BUN_BE_BUN=1`);
  - `import()` of modules written after the build;
  - reloading a rebuilt bundle in the same process (B9: the workarounds, and a
    canary for the Bun bug);
  - nonblocking and 64-bit FFI;
  - an embedded FFI Worker, and Blob Workers with and without `workerPreload`;
  - the lazily loaded serve, net, lock and `watchFs` subsystems.
- the deterministic startup checks and the `-e ""` pitfall
  (`test/bun-only/startup.test.ts`, see
  [Startup budget](#8-startup-budget-bun-run-benchstartup))
- the global-type guard (`test/bun-only/types.test.ts`, see
  [Types and the published package](#7-types-and-the-published-package-bun-run-typescheck-bun-run-testpackage))
- the README generator (`test/bun-only/readme_gen.test.ts`): region markers,
  CRLF handling, the `--check` diff and exit code, scorecard validation, and
  member classification against the audit

### 6. Bun assumption spike (`bun run spike`)

The shim is only as correct as the Bun features under it. `scripts/bun-spike/`
holds one probe per assumption the design relies on (B1–B15):

- `node:sqlite`, the fetch and WebSocket clients, `Bun.serve`, `Bun.spawn`, and
  FFI
- `bun test` behavior and compiled binaries
- TLS, recursive `fs.watch`, and Windows handles
- and more

Results for each platform are committed under `scripts/bun-spike/results/`. A
`FAIL` row is a recorded finding about Bun, not a harness error. CI reruns the
spike on every platform, so a Bun upgrade that changes the platform underneath
buno shows up as a diff. `bun run spike` also needs `openssl`: the TLS probes
generate a throwaway CA and localhost certificate into `.cache/bun-spike/tls/`
on first use.

### 7. Types and the published package (`bun run types:check`, `bun run test:package`)

- **Generated types** (`bun run types:check`): `scripts/extract-deno-types.ts`
  regenerates `src/types/deno.d.ts` from `deno types` and fails when the
  committed file differs (line endings folded to LF; `.gitattributes` keeps the
  file LF in every checkout). It refuses any Deno version but the pinned one,
  and fails on a new top-level declaration in `deno types` that mentions `Deno`
  instead of dropping it. The output is type-checked in memory with
  `skipLibCheck: false`, `strict`, `exactOptionalPropertyTypes` and
  `noImplicitOverride` next to the installed `@types/bun`, so a `@types/bun`
  release that adds or renames globals fails the check too.
- **Consumer types** (`test/types/`, part of `bun run typecheck`):
  `consumer.ts` uses the Swamp-used APIs, the three web-API augmentations,
  every rewritten declaration and the unstable and Phase 4 members, under a
  strict `tsconfig.json` with `skipLibCheck: false`. Its `@ts-expect-error`
  lines (the WebSocket `{ client }` literal, `new Request(url, { client })`,
  `Deno.notAMember()`) fail the check if the types turn into `any`.
- **Global-type guard** (`test/bun-only/types.test.ts`): `src/polyfill.ts`
  references the types, so every src file sees a global `Deno` type. A src
  module that used it without importing `Deno` would type-check and then break
  for explicit-import users. The test resolves every `Deno` identifier in
  `src/` outside `src/types/` with the TypeScript checker and fails if any
  resolves to the global declarations.
- **Package consumer** (`bun run test:package`,
  `scripts/run-package-consumer.ts`): the `bun pm pack` tarball is installed
  into a fresh project outside the repo, and the run checks:
  - the tarball holds only `src/`, `README.md`, `LICENSE` and `package.json`;
  - the package has no dependencies of any kind and exactly the documented
    `exports`;
  - `node_modules` holds only `buno`;
  - `buno/types` is types only (it fails at runtime);
  - `buno`, `buno/polyfill` and `--preload buno/polyfill` work at runtime;
  - `tsc` passes in six variants under the exact `bun init` tsconfig: the
    `types` array, a reference directive, polyfill-only, `NodeNext`, explicit
    import, and `skipLibCheck: false`. Each variant includes
    `@ts-expect-error` lines, so the run fails if the types resolve to `any`;
  - a `bun build --compile` of a program importing `buno/polyfill` from the
    installed package reports `Deno.build.standalone === true`.

  Pack and install live in `scripts/lib/pack.ts`, which the Deno-free bundling
  consumer shares.

### 8. Startup budget (`bun run bench:startup`)

`buno/polyfill` is a preload, so every process pays for it.
`scripts/bench-startup.ts` checks that the cost stays small and does not grow:

- **Static graph:** `src/polyfill.ts` and `src/index.ts` may import only the
  builtins `node:fs`, `node:module`, `node:os`, `node:path`, `node:url` and
  `node:util`. They may import no lazily loaded buno module (command, net, http
  server, bench, imports), and each graph must stay within the module budget in
  `scripts/startup-budget.json` (28 modules today, budget 30). `node:tty`,
  `node:crypto`, `node:net`, `node:tls`, `node:http`, `node:async_hooks`,
  `bun:ffi` and `bun:test` load on first use.
- **Runtime:** after the preload, `require.cache` must hold no lazily loaded
  module, and only modules from the static graph. A positive control touches
  `Deno.Command`, `Deno.serve`, `Deno.listen` and `Deno.UnsafePointer` and must
  see them load. Bun lists no `node:` builtins in `require.cache`, so builtins
  are checked statically.
- **Bundle:** a `Bun.build()` bundle, which is also what `--compile` embeds,
  imports only those six builtins at its top level. A bundle hoists the static
  builtin imports of a lazily required module, so `src/net/tcp.ts`,
  `src/net/tls.ts` and `src/http/serve.ts` `require()` theirs instead.
- **Timing:** `bun -e 0` and `bun --preload ./src/polyfill.ts -e 0` run in
  interleaved pairs after warmup rounds. The p25 of the per-pair difference is
  compared with `maxOverheadMs` in `scripts/startup-budget.json`, keyed by
  `<platform>-<arch>`. The budget is `ceil(max(3 × recorded, recorded + 20))`,
  so slower CI runners still pass. CI enforces it (`--check` with `CI=true`).
  Locally the number is reported only, unless you pass `--check-timing`. A run
  over budget is measured up to three times before it fails. Results are
  written to `.cache/startup/` (a CI artifact).

Recorded with Bun 1.4.5 (overhead = p25 of the paired difference):

| Platform     | Machine             | `bun -e 0` | with the polyfill | Overhead | Budget |
| ------------ | ------------------- | ---------- | ----------------- | -------- | ------ |
| linux-x64    | Ryzen AI Max+ 395   | 4.5 ms     | 13.8 ms           | 8.2 ms   | 29 ms  |
| darwin-arm64 | M1 Max              | 6.3 ms     | 14.8 ms           | 8.3 ms   | 29 ms  |
| win32-x64    | Windows 11 VM (KVM) | 14.4 ms    | 29.5 ms           | 14.5 ms  | 44 ms  |

The budgets come from these machines, not from GitHub's runners. Loading
`node:tty` and Web Crypto on first use, instead of `node:tty` and `node:crypto`
at startup, cut the overhead by about 4 ms on Linux and macOS (13.5 → 9 ms
median). Keeping `node:net`, `node:tls` and `node:async_hooks` out of the
bundle's top level cut the bundled preload by 6–7 ms.

Pitfall: do not benchmark with `bun -e ""`. Bun 1.4.5 treats an empty `-e` as
absent: it prints its help, exits 0 and never runs `--preload`, so both
variants take about 1 ms. Use `-e 0`, or an empty file.
`test/bun-only/startup.test.ts` checks this, and it also runs the static,
runtime and bundle checks under plain `bun test`.

### Generated README regions (`bun run docs:readme`)

The [compatibility matrix](#compatibility) and the
[conformance scorecard](#conformance-scorecard) sit between
`BEGIN GENERATED` / `END GENERATED` comment markers and are written by
`scripts/generate-readme.ts`; don't edit them by hand. The output is
deterministic (no dates or revisions) and CRLF-safe, and `--check` prints a
diff per stale region and exits 1.

- The matrix comes from the surface audit and `scripts/lib/compat-areas.ts`. It
  is refused when the audit is not clean, a Deno member is unclassified, or a
  member's status disagrees with the audit. It needs only `deno`, and
  `bun scripts/generate-readme.ts --section matrix` gives the same output on
  every platform.
- The scorecard quotes a complete, failure-free Linux x64
  `bun run test:conformance` run (`.cache/conformance/scorecard.json`), or the
  file given with `--scorecard <path>`, such as the Linux CI artifact.

### Known gaps are written down

No test layer hides a difference. Every gap is a checked-in entry with a reason:
a manifest tag, an `EXPECTED` audit row, a sweep `KNOWN_DIFFERENCES` entry, a
spike `FAIL`, or a canary test. Each list fails when an entry goes stale, so a
list can't claim a gap that has since been fixed.

What differs by design is listed under
[Permanent differences](#permanent-differences), and the behaviours that differ
under [Known differences](#known-differences). The scorecard counts the
upstream tests they affect by tag (`permission-model`, `inspect-format`,
`not-supported`, `bun-runtime`, …). Out of scope as well:

- Tests that need Deno's Rust test server or other `deno` subcommands
  (`rust-test-server`, `deno-cli`).
- Deno-internal APIs (`deno-internal`).

### CI

`.github/workflows/ci.yml` runs on Linux x64, macOS arm64, and Windows x64,
each with pinned Deno and Bun versions. Each run covers, in order: typecheck,
the generated types check, Bun-only tests (including the compiled-binary
suite), differential tests, the surface audit, the startup budget (timing
gated), the Swamp contracts, the Swamp dependency sweep (its install cached on
`swamp_deps.json` and its `bun.lock`), Deno-free extension bundling, the package consumer check,
and upstream conformance. It then checks the README's generated regions: the
compatibility matrix on every platform, and the conformance scorecard on Linux
x64 against that job's own conformance run. The conformance scorecards and
startup results are uploaded as artifacts. The spike runs separately on Linux
x64/arm64, Linux musl (Alpine), macOS, and Windows.

CI has no Swamp or swamp-extensions checkout, so the bundle runs in
[Real-world contracts](#4-real-world-contracts-bun-run-testswamp-compat) and
the sweep's coverage guard are skipped there. In addition to CI, macOS arm64
and Windows 11 are validated locally, on a Mac (M1 Max) and a Windows 11 VM,
and those runs and the Linux x64 ones pass `--swamp`, `--extensions` and
`--require`.

## License

Apache License 2.0 — see [LICENSE](LICENSE).

`src/types/deno.d.ts` contains type declarations from Deno, Copyright
2018-2026 the Deno authors, MIT license; the full notice is in the file's
header.
