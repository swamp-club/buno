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
the surface audit, the Swamp contracts, and upstream conformance on Linux x64,
macOS arm64, and Windows x64, each with pinned Deno and Bun versions. The spike
runs separately on Linux x64/arm64, Linux musl (Alpine), macOS, and Windows.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
