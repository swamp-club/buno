/**
 * `@swamp-club/buno/imports/api` — opt-in Deno import resolution for Bun: deno.json /
 * deno.jsonc `imports`, `scopes` and `workspace` exports, and inline
 * `npm:` / `jsr:` specifiers, at runtime (`bun --preload @swamp-club/buno/imports`) and
 * in `Bun.build({ plugins: [createDenoImportsPlugin()] })`. Importing this
 * module has no side effects (no plugin is registered).
 *
 * Nothing here is loaded by `@swamp-club/buno` or `@swamp-club/buno/polyfill`.
 */

export { discoverWorkspace, findDenoConfig, loadWorkspace, readDenoConfig } from "./config.ts";
export type { DenoConfigFile, DenoWorkspace, SpecifierMap } from "./config.ts";
export { parseJsonc } from "./jsonc.ts";
export {
  createDenoImportsPlugin,
  optionsFromEnv,
  PLUGIN_NAME,
  registerDenoImportsPlugin,
  REMOTE_NAMESPACE,
  runtimeLoadFilter,
} from "./plugin.ts";
export { prefetchRemote } from "./prefetch.ts";
export type { PrefetchRemoteOptions, PrefetchRemoteResult } from "./prefetch.ts";
export {
  createRemoteCache,
  defaultPackageCacheDir,
  defaultRemoteCacheDir,
  remoteCacheKey,
  remoteLoaderFor,
  remoteModeFor,
  RemoteModuleCache,
  RemoteModuleError,
} from "./remote.ts";
export type {
  RemoteCacheEntry,
  RemoteCacheMeta,
  RemoteLoader,
  RemoteMode,
  RemoteModuleCacheOptions,
} from "./remote.ts";
export { createDenoResolver, DenoResolveError } from "./resolver.ts";
export type {
  DenoImportsOptions,
  DenoResolution,
  DenoResolver,
  DenoResolverOptions,
  MaybePromise,
  PackageInstaller,
  RemoteModuleHandler,
} from "./resolver.ts";
export {
  findDynamicImportCalls,
  findImportLiterals,
  loaderFor,
  rewriteImports,
  scanImportedSpecifiers,
} from "./rewrite.ts";
export type { DynamicImportCall, ImportLiteral, LexOptions, RewriteOptions, ScriptLoader } from "./rewrite.ts";
export {
  aliasName,
  canonicalKey,
  externalMatcher,
  installName,
  jsrNpmName,
  npmInstallTarget,
  parsePackageSpecifier,
} from "./specifiers.ts";
export type { PackageSpecifier } from "./specifiers.ts";
export { ensureBunfigScope, JSR_REGISTRY } from "./bunfig.ts";
export { scanExtensionGraph } from "./scan.ts";
export type { ExtensionGraph, ScannedPackage, ScanOptions } from "./scan.ts";
export { ALIAS_MANIFEST, installPackages, prepareExtensionDeps, readAliasManifest } from "./install.ts";
export type { InstallOptions, PreparedExtensionDeps, PrepareExtensionDepsOptions } from "./install.ts";
export { importMapDependency, isValidPackageName, syncProject } from "./sync.ts";
export type { SyncFile, SyncOptions, SyncResult } from "./sync.ts";
