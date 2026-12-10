/**
 * Pack buno with `bun pm pack` and install the tarball into a consumer
 * project, as a user installing the published package would. Shared by
 * scripts/run-package-consumer.ts (`bun run test:package`: tarball contents,
 * exports, runtime and tsc checks) and scripts/run-extension-bundling.ts
 * step 5 (the `buno/imports` consumer).
 *
 * The consumer depends on nothing but `"@swamp-club/buno": "file:./<tgz>"`, so after
 * `bun install` its node_modules must hold exactly `@swamp-club/buno`: that is the
 * zero-runtime-dependency check. `bun install` reaches the npm registry (or
 * Bun's cache) only for what the consumer itself adds.
 */

import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Runner = (cmd: string[], cwd: string) => Promise<RunResult>;
export type Check = (name: string, ok: boolean, detail?: string) => boolean;

/** Spawns with NO_COLOR, stdin closed, both pipes read, and a kill timeout. */
export async function spawnText(
  cmd: string[],
  cwd: string,
  env: Record<string, string | undefined> = {},
  timeoutMs = 600_000,
): Promise<RunResult> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, NO_COLOR: "1", ...env })) {
    if (v !== undefined) merged[k] = v;
  }
  const p = Bun.spawn(cmd, {
    cwd,
    env: merged,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}

export const outputTail = (r: { stdout: string; stderr: string }, n = 3000) =>
  `${r.stdout.slice(-n)}${r.stderr.slice(-n)}`.trim();

export interface PackOptions {
  /** The buno checkout to pack. */
  repo: string;
  /** The consumer project directory (created; the tarball is packed into it). */
  project: string;
  check: Check;
  run?: Runner;
  /** Extra fields for the consumer's package.json (its dependencies stay `@swamp-club/buno` only). */
  packageJson?: Record<string, unknown>;
  /** Files (relative path → content) written into the project before `bun install`. */
  files?: Record<string, string>;
}

/**
 * Packs `repo` into `project`, writes a consumer package.json depending on
 * the tarball, installs it and checks that node_modules holds only `@swamp-club/buno`.
 * Returns the tarball's file name, or undefined after a failed step (the
 * failure is reported through `check`).
 */
export async function packAndInstall(opts: PackOptions): Promise<string | undefined> {
  const { repo, project, check } = opts;
  const run = opts.run ?? ((cmd, cwd) => spawnText(cmd, cwd));
  mkdirSync(project, { recursive: true });
  const pack = await run([process.execPath, "pm", "pack", "--destination", project, "--quiet"], repo);
  const tarball = readdirSync(project).find((f) => f.endsWith(".tgz"));
  if (!check(`bun pm pack: ${tarball ?? "no tarball"}`, pack.code === 0 && !!tarball, outputTail(pack))) return undefined;
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify(
      {
        name: "buno-consumer",
        private: true,
        type: "module",
        ...opts.packageJson,
        dependencies: { "@swamp-club/buno": `file:./${tarball}` },
      },
      null,
      2,
    ),
  );
  for (const [name, content] of Object.entries(opts.files ?? {})) writeFileSync(join(project, name), content);
  const install = await run([process.execPath, "install", "--no-progress"], project);
  if (!check("bun install", install.code === 0, outputTail(install))) return undefined;
  const modules = nodeModules(project);
  check(`zero runtime dependencies: node_modules holds ${modules.join(", ")}`, JSON.stringify(modules) === '["@swamp-club/buno"]');
  return tarball;
}

/** Top-level node_modules entries (scopes expanded), dot entries excluded. */
export function nodeModules(project: string): string[] {
  const top = readdirSync(join(project, "node_modules")).filter((f) => !f.startsWith("."));
  return top.flatMap((f) =>
    f.startsWith("@") ? readdirSync(join(project, "node_modules", f)).map((s) => `${f}/${s}`) : [f]
  ).sort();
}

/** What `spec` resolves to from `project`, project-relative with `/`, or `error: …`. */
export function resolveFrom(project: string, spec: string): string {
  try {
    return relative(project, Bun.resolveSync(spec, project)).replace(/\\/g, "/");
  } catch (e) {
    return `error: ${(e as Error).message}`;
  }
}
