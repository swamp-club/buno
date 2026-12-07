# buno

A `Deno.*` compatibility shim for migrating from Deno to Bun.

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

## Development

Requires Bun (>= 1.4.5) and Deno 2.9.8 (the reference runtime).

```bash
bun install
bun test                      # Bun-only unit tests (test/bun-only/)
bun run typecheck
bun run test:differential     # test/differential/ under deno test AND bun test, compared per test
bun run test:conformance      # upstream denoland/deno tests/unit (pinned tag) against the shim
bun run audit:surface         # Deno namespace shape on Deno vs. the shim
bun run test:swamp-compat     # Swamp runtime contracts (+ extensions, given a ../swamp checkout)
bun run test:extension-bundling  # Bun.build + buno/imports bundling of Swamp extensions, no deno (needs the network)
bun run spike                 # Bun assumption probes B1–B15 (scripts/bun-spike/)
bun run bench [files|dirs]    # run Deno.bench files (the `deno bench` analog; --json, --filter)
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
CI, and the same code runs on both. There are six layers.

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
that names a test that no longer exists. Each run writes a per-subsystem
scorecard to `.cache/conformance/scorecard.md` (uploaded as a CI artifact).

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

Every known difference sits in an `EXPECTED` table, next to the phase that will
close it. A difference not in the table fails the audit, and so does an
`EXPECTED` entry that no longer matches. This catches missing APIs, and also
subtle mismatches like a method that should be a getter, or a wrong `length`.

### 4. Real-world contracts (`bun run test:swamp-compat`)

`scripts/run-swamp-compat.ts` checks the patterns that buno's first consumer,
Swamp, depends on:

- **Contract tests** (`test/swamp-compat/contracts_test.ts`): small copies of
  specific Swamp source patterns, each naming the file it mirrors. They must
  pass on both Deno and Bun.
- **With a Swamp checkout** (`--swamp <dir>`, default `../swamp`): every
  extension is bundled with `deno bundle`, and each bundle is loaded and run
  under `bun --preload buno/polyfill`. The extensions' own test suites also run
  on Bun, and their pass count must equal the count from `deno test`. Swamp's
  own `src/` tests whose imports buno's devDependencies can resolve (a few
  hundred files) run on both `deno test` and `bun test`, compared test by test.
  Without a checkout these steps are skipped (as in CI), unless you pass
  `--require`.
- **Deno-free bundling** (`bun run test:extension-bundling`,
  `scripts/run-extension-bundling.ts`): the same extensions bundled with
  `Bun.build()` and `buno/imports` instead of `deno bundle`. A `deno` trap
  goes first on `PATH`, so any `deno` call fails the run. Each extension's
  packages come from `prepareExtensionDeps()`, and it is bundled both with
  zod external and self-contained, then run by the same `run_bundle.ts`.
  The extensions' tests run from a copy outside the repo with
  `bun test --preload buno/polyfill --preload buno/imports`, and their pass
  count must match the polyfill-only run. Synthetic fixtures
  (`test/bun-only/fixtures/imports/e2e/`) cover three cases: inline
  `npm:`/`jsr:` imports with no config, two extensions needing conflicting
  versions in one process, and a remote module served by a local server
  (redirect, relative import, cache hit, cache-only). The run also checks
  that `buno/polyfill` never reaches `src/imports`. Last, an external
  project installs the `bun pm pack` tarball and uses `buno/imports`,
  `buno/imports/api` and the `buno sync --check` bin. Without a Swamp
  checkout, only the Swamp steps are skipped.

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

### Known gaps are written down

No test layer hides a difference. Every gap is a checked-in entry with a reason:
a manifest tag, an `EXPECTED` audit row, or a spike `FAIL`. Each list fails when
an entry goes stale, so a list can't claim a gap that has since been fixed. Some
things are out of scope by design, and the scorecard counts them by tag:

- Deno's permission model and test sanitizers: `permissions` and `sanitize*`
  options are accepted and ignored.
- Tests that need Deno's Rust test server or other `deno` subcommands.
- Deno-internal APIs.
- Workers get `Deno` by preloading the polyfill, which a `bun build` bundle or
  `--compile` executable does not have as a file: there, pass
  `installDenoGlobal({ force: true, workerPreload: "<path to an on-disk polyfill>" })`
  or have the Worker `import "buno/polyfill"` itself. Workers get the default
  install, not the main thread's options.
- FFI struct-by-value parameters and results: `bun:ffi` has no struct ABI, so
  such symbols throw `Deno.errors.NotSupported` when called. Callbacks run on
  the JS thread; `Deno.UnsafeCallback.threadSafe` with a `void` result uses
  Bun's thread-safe callbacks, which run deferred even on the JS thread. A
  `nonblocking` call given any other callback rejects with
  `Deno.errors.NotSupported` (its worker thread cannot run it).

### CI

`.github/workflows/ci.yml` runs typecheck, Bun-only tests, differential tests,
the surface audit, the Swamp contracts, Deno-free extension bundling, and
upstream conformance on Linux x64, macOS arm64, and Windows x64, each with
pinned Deno and Bun versions. The spike
runs separately on Linux x64/arm64, Linux musl (Alpine), macOS, and Windows.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
