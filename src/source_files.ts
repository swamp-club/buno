/**
 * Paths of buno's own entry modules (`polyfill.ts`, `imports.ts`) as files
 * Bun can `--preload`: Workers preload the polyfill (src/globals/worker.ts),
 * and `deno run` / `deno eval` children of `Deno.execPath()` preload both
 * (src/deno_cli.ts).
 *
 * Only when this module runs from its own file: in a `bun build` bundle or a
 * `--compile` executable `import.meta.url` is the bundle's, and
 * `./polyfill.ts` would name whatever file happens to sit beside the output.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type BunoEntry = "polyfill.ts" | "imports.ts";

const cache = new Map<BunoEntry, string | null>();

export function bunoSourceFile(name: BunoEntry): string | undefined {
  const hit = cache.get(name);
  if (hit !== undefined) return hit ?? undefined;
  let path: string | null = null;
  try {
    if (/\/source_files\.ts$/.test(new URL(import.meta.url).pathname)) {
      const url = new URL(`./${name}`, import.meta.url);
      if (url.protocol === "file:") {
        const p = fileURLToPath(url);
        if (existsSync(p)) path = p;
      }
    }
  } catch {
    // not a file URL: no path
  }
  cache.set(name, path);
  return path ?? undefined;
}
