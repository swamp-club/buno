/**
 * npm's `undici` instead of the module Bun (1.4) has under that name.
 *
 * Bun answers `import "undici"` and `require("undici")` itself, even where the
 * package is installed. Its `fetch` is Bun's own and its `Agent` an empty
 * class, so what a `dispatcher` asks for is ignored: a custom CA, a client
 * certificate, a proxy, timeouts, mocks. Deno loads the package, which works
 * under Bun too. (`ws` and `node-fetch` are Bun's own as well, but behave as
 * the packages do with a CA or a client certificate, and are left alone.)
 *
 * Bun asks no hook about the name, except where noted, so each way to it is
 * redirected on its own:
 *
 * - An import in a module the runtime plugin loads, and an `npm:undici`
 *   specifier: plugin.ts and resolver.ts, through `installedUndici`.
 * - An import in a package's ES module: `node_modules` is otherwise left to
 *   Bun, because a runtime onLoad has to answer for every file its filter
 *   matches. `createUndiciRedirect` follows the dependencies of each package an
 *   import reaches, and hooks exactly the files that import `undici`.
 * - `require()`: `Module._resolveFilename`, which Bun does ask.
 * - `mock.module("undici")` under `bun test`: `redirectMocks`.
 * - Bun.build for the `bun` target: the source is rewritten before it is
 *   bundled. (For other targets Bun bundles the package itself.)
 *
 * Bun's module stays where no `undici` is installed, for `import("undici")` in
 * a package's CommonJS file, and in a package that does not list `undici` among
 * its dependencies.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { MaybePromise } from "./resolver.ts";
import { hasModuleSyntax, rewriteImports, type ScriptLoader } from "./rewrite.ts";

export const UNDICI = "undici";

/** A cheap test before parsing a source. */
const MENTIONS_UNDICI = /(["'`])undici\1/;

/** The directory of the package `path` is in, when that is in a `node_modules`. */
export function packageDir(path: string): string | undefined {
  return /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+(?=[\\/])/.exec(path)?.[0];
}

/** The directory of the package `name` as a module in `from` finds it, or undefined. */
function findPackage(name: string, from: string): string | undefined {
  for (let dir = from;; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

/** The file of the npm package `undici` that a module in the directory `from` gets under Deno; undefined when none is installed. */
export function installedUndici(from: string): string | undefined {
  const dir = findPackage(UNDICI, resolve(from));
  if (dir === undefined) return undefined;
  let file: string;
  try {
    file = Bun.resolveSync(dir, dirname(dir)); // By path: the name would give Bun's module.
  } catch {
    return undefined;
  }
  if (!found.has(file)) {
    found.add(file);
    mockFile?.(file);
  }
  return file;
}

/** The files `installedUndici` has answered. */
const found = new Set<string>();
/** Mocks one of them as the test last mocked `undici`, if it did. */
let mockFile: ((file: string) => void) | undefined;

/**
 * `source` with its imports and `require()` calls of `undici` changed to the
 * file `target` answers; undefined when it has none, or `target` has no answer.
 */
export function redirectUndici(
  source: string,
  loader: ScriptLoader,
  target: () => MaybePromise<string | undefined>,
): MaybePromise<string | undefined> {
  if (!MENTIONS_UNDICI.test(source)) return undefined;
  return rewriteImports(source, loader, (specifier) => (specifier === UNDICI ? target() : undefined), { require: true });
}

type ResolveFilename = (
  request: string,
  parent: { filename?: string | null } | null | undefined,
  isMain?: boolean,
  options?: { paths?: string[] },
) => string;

const REDIRECTS = Symbol.for("buno.imports.undici");

/** Makes `require("undici")` and `require.resolve("undici")` find the installed package, everywhere. */
function redirectRequire(): void {
  const module = Module as unknown as { _resolveFilename: ResolveFilename };
  const native = module._resolveFilename;
  if (REDIRECTS in native) return;
  const redirecting: ResolveFilename = function (this: unknown, request, parent, isMain, options) {
    if (request === UNDICI) {
      for (const from of options?.paths ?? [parent?.filename ? dirname(parent.filename) : process.cwd()]) {
        const file = installedUndici(from);
        if (file !== undefined) return file;
      }
    }
    return native.call(this, request, parent, isMain, options);
  };
  module._resolveFilename = Object.assign(redirecting, { [REDIRECTS]: true });
}

type MockModule = (specifier: string, factory: () => unknown) => void | Promise<void>;

/**
 * Under `bun test`: makes `mock.module("undici", …)` (`jest.mock`, `vi.mock`)
 * mock the installed packages too, whose files the redirected imports name.
 */
export function redirectMocks(): void {
  const { mock, jest, vi } = createRequire(import.meta.url)("bun:test") as unknown as {
    mock: { module: MockModule };
    jest: { mock: MockModule };
    vi: { mock: MockModule };
  };
  const native = mock.module;
  if (REDIRECTS in native) return;
  const redirecting: MockModule = function (specifier, factory) {
    // Bun resolves `specifier` (`./dep.ts`) from the file of its caller. This must stay a plain call in tail position:
    // that takes this function off the stack, so the caller is still the test. Any other call makes it this file.
    if (specifier !== UNDICI) return native(specifier, factory);
    const mocked = native(specifier, factory);
    mockFile = (file) => native(file, factory);
    const all = [mocked, ...[...found].map(mockFile)];
    return all.some((m) => m instanceof Promise) ? Promise.all(all).then(() => {}) : undefined;
  };
  mock.module = jest.mock = vi.mock = Object.assign(redirecting, { [REDIRECTS]: true });
}

/** The names of the packages that the one in `dir` may import. */
function dependencyNames(dir: string): string[] {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, object | undefined>;
    return Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    });
  } catch {
    return [];
  }
}

/** The ES modules of the package in `dir` that import `undici`, by path. */
function modulesImportingUndici(dir: string): string[] {
  const files: string[] = [];
  for (const file of new Bun.Glob("**/*.{js,mjs}").scanSync({ cwd: dir, dot: true })) {
    if (/(?:^|[\\/])node_modules[\\/]/.test(file)) continue;
    const path = join(dir, file);
    try {
      const source = readFileSync(path, "utf8");
      // Source a plugin supplies only runs as an ES module; `redirectRequire` sees to the others.
      if (redirectUndici(source, "js", () => path) !== undefined && hasModuleSyntax(source, "js")) files.push(path);
    } catch {
      // Not one Bun can load either.
    }
  }
  return files;
}

export interface UndiciRedirect {
  /**
   * To be told of each import of a module outside `node_modules`, before the
   * import loads: `path` is the file it resolved to, or undefined when Bun
   * resolves `specifier` itself.
   */
  reached(specifier: string, path: string | undefined, importer: string): void;
}

/** The runtime redirect. `root` is where the program's own `node_modules` is looked for. */
export function createUndiciRedirect(root: string, pluginName: string): UndiciRedirect {
  const visited = new Set<string>();

  const hook = (dir: string): void => {
    const undici = installedUndici(dir);
    if (undici === undefined) return;
    redirectRequire();
    // A linked package outside node_modules is loaded by the plugin like any local module.
    const files = packageDir(join(dir, "package.json")) === undefined ? [] : modulesImportingUndici(dir);
    if (files.length === 0) return;
    const pattern = files.map((f) => f.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("|");
    Bun.plugin({
      name: `${pluginName}-undici`,
      setup(build) {
        build.onLoad({ filter: new RegExp(`^(?:${pattern})$`, process.platform === "win32" ? "i" : "") }, (args) => {
          const source = readFileSync(args.path, "utf8");
          const contents = redirectUndici(source, "js", () => undici) as string | undefined;
          return { contents: contents ?? source, loader: "js" };
        });
      },
    });
  };

  const visit = (found: string): void => {
    const pending = [found];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      let dir: string;
      try {
        dir = realpathSync(next); // As Bun names a module: isolated installs link their packages.
      } catch {
        continue;
      }
      if (visited.has(dir)) continue;
      visited.add(dir);
      const names = dependencyNames(dir);
      if (names.includes(UNDICI)) hook(dir);
      for (const name of names) {
        const dependency = name === UNDICI ? undefined : findPackage(name, dir);
        if (dependency !== undefined) pending.push(dependency);
      }
    }
  };

  // CommonJS files Bun loads by itself (`.cjs`) are never reported to `reached`.
  if (installedUndici(root) !== undefined) redirectRequire();

  return {
    reached(specifier, path, importer) {
      if (path !== undefined) {
        const dir = isAbsolute(path) ? packageDir(path) : undefined;
        if (dir !== undefined) visit(dir);
        if (specifier === UNDICI) redirectRequire();
        return;
      }
      const name = /^(?:@[^/\\:]+\/)?[^./\\:@][^/\\:]*/.exec(specifier)?.[0];
      const dir = name === undefined || Module.isBuiltin(specifier) ? undefined : findPackage(name, dirname(importer));
      if (dir !== undefined) visit(dir);
    },
  };
}
