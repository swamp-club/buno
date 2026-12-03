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

```bash
bun install
bun test
bun run typecheck
```
