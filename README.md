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
bun run spike                 # Bun assumption probes B1–B15 (scripts/bun-spike/)
```

`bun run spike` also needs `openssl`: the TLS probes generate a throwaway CA and
localhost certificate into `.cache/bun-spike/tls/` on first use.

- `test/differential/` files use only `Deno.*` globals and the `_`-prefixed helpers
  beside them (`_tls.ts` builds a throwaway CA and certificates with WebCrypto
  on import, so no private key is committed); they run
  under `deno test -A` and `bun test --isolate --preload ./src/polyfill.ts`, and
  any per-test divergence fails. `test/parity/os_errors.ts` compares real OS
  errors from `Deno.*` with `node:*` + `mapError()`.
- The conformance runner sparse-checks-out the pinned Deno tests into
  `.cache/deno/<tag>/`, runs each file allowlisted in
  `conformance/deno-unit-manifest.json` in its own `bun test` process, enforces
  the manifest, and writes `.cache/conformance/scorecard.md`. Use
  `--triage <file>` to list permission-denial tests before allowlisting a file,
  and `--run-skipped` to audit `skip` entries.

## License

MIT — see [LICENSE](LICENSE).
