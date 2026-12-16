/**
 * One runtime's side of the method sweep (scripts/run-method-diff.ts). Runs
 * under Deno (`deno run -A --no-check`) and under Bun with buno
 * (`bun --preload src/polyfill.ts`), with the same code: only `node:`
 * modules, zod, and the runtime-neutral harness (scripts/lib/swamp-harness.ts).
 *
 *   <runtime> scripts/method-child.ts <job.json>
 *
 * The job names the bundles to load and the repo directory to run in (the
 * child chdirs there before loading them, as Swamp runs from its repo), then:
 * - plan: for every model method, inputs and global arguments generated
 *   from its schemas (scripts/lib/method-diff.ts sampleFromSchema), with
 *   whether they validate;
 * - run: the planned methods from `skip` on, one at a time, each with its
 *   own timeout, through `runModelMethod` (Swamp's context, in memory).
 *
 * Results are appended to the job's `out` file, one JSON line each, as they
 * happen: a method that exits the process or hangs it loses only itself, and
 * the orchestrator restarts the child after it. Extension output on stdout
 * and stderr is not read.
 */

import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import * as zod from "zod";
import { clip, errorKind, type MethodOutcome, replacePaths, sampleFromSchema, seededRandom } from "./lib/method-diff.ts";
import {
  hasEntryExport,
  MethodRunError,
  type MethodRunResult,
  normalizeModelType,
  type RunnableModel,
  runModelMethod,
  safeStringify,
  validateContract,
} from "./lib/swamp-harness.ts";

export interface PlanItem {
  type: string;
  method: string;
  methodKind?: string;
  globalArgs: Record<string, unknown>;
  inputs: Record<string, unknown>;
  globalArgsValid: boolean | null;
  inputsValid: boolean | null;
  /** Why a schema gave no sample (toJSONSchema threw): the empty object was used. */
  schemaError?: string;
}

export interface ChildJob {
  mode: "plan" | "run";
  bundles: string[];
  /** ctx.extensionFile() roots, by bundle path. */
  filesDirByBundle: Record<string, string>;
  repoDir: string;
  out: string;
  methodTimeoutMs: number;
  /** Strings (paths) replaced by tokens in every result, so runs in different directories compare. */
  replacements: Record<string, string>;
  items?: PlanItem[];
  skip?: number;
}

const [jobPath] = process.argv.slice(2);
if (!jobPath) {
  console.error("usage: method-child.ts <job.json>");
  process.exit(2);
}
const job = JSON.parse(readFileSync(jobPath, "utf8")) as ChildJob;
const emit = (record: Record<string, unknown>) => appendFileSync(job.out, `${safeStringify(record)}\n`);

// A method abandoned at its timeout may still reject later: that must not end the child.
process.on("unhandledRejection", () => {});
process.on("uncaughtException", (err) => emit({ kind: "uncaught", error: String((err as Error)?.message ?? err) }));
(globalThis as Record<string, unknown>).__swamp_zod = zod;
process.chdir(job.repoDir);
// Seeded before loading too, for code that draws at import time.
Math.random = seededRandom("load");

// ---------------------------------------------------------------------------
// Load

const models = new Map<string, RunnableModel & { augmentation: boolean }>();
for (const bundle of job.bundles) {
  try {
    const mod = (await import(pathToFileURL(bundle).href)) as Record<string, unknown>;
    // A bundled helper module (no extension export): Swamp skips it, so it is not a load failure.
    if (!hasEntryExport("auto", mod)) {
      emit({ kind: "load", bundle, ok: true, helper: true, types: [] });
      continue;
    }
    const c = validateContract("auto", mod);
    const types: string[] = [];
    if (c.kind === "model") {
      const key = normalizeModelType(c.exportedType).replace(/^@/, "");
      const base = models.get(key);
      if (base && c.augmentation) {
        // An augmentation joins whatever holds its type so far, the base model or
        // earlier augmentations (bundle order varies); members already there win.
        for (const [name, def] of Object.entries(c.methodDefs)) if (!(name in base.methodDefs)) base.methodDefs[name] = def;
        base.resourceSpecs = { ...c.resourceSpecs, ...base.resourceSpecs };
      } else if (!base || base.augmentation) {
        // The base model replaces augmentations loaded before it, keeping their members.
        const merged = base ? { ...base.methodDefs } : {};
        models.set(key, {
          resolvedKind: "model",
          exportedType: c.exportedType,
          primary: c.primary,
          methodDefs: { ...merged, ...c.methodDefs },
          resourceSpecs: { ...(base?.resourceSpecs ?? {}), ...c.resourceSpecs },
          fileSpecs: c.fileSpecs,
          filesDir: job.filesDirByBundle[bundle],
          repoDir: job.repoDir,
          augmentation: c.augmentation,
        });
      }
      types.push(c.exportedType);
    }
    emit({ kind: "load", bundle, ok: true, contractKind: c.kind, types });
  } catch (err) {
    emit({ kind: "load", bundle, ok: false, error: String((err as Error)?.message ?? err).slice(0, 4000) });
  }
}

const modelFor = (type: string) => models.get(normalizeModelType(type).replace(/^@/, ""));

// ---------------------------------------------------------------------------
// Plan

function sample(schema: unknown): { value: Record<string, unknown>; valid: boolean | null; error?: string } {
  if (schema === undefined) return { value: {}, valid: true };
  let value: unknown = {};
  let error: string | undefined;
  try {
    const json = zod.toJSONSchema(schema as zod.ZodType, { io: "input", unrepresentable: "any" });
    value = sampleFromSchema(json as Parameters<typeof sampleFromSchema>[0]);
  } catch (err) {
    error = String((err as Error)?.message ?? err).slice(0, 500);
  }
  const obj = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  let valid: boolean | null = null;
  try {
    valid = (schema as { safeParse(v: unknown): { success: boolean } }).safeParse(obj).success;
  } catch {
    valid = null; // async refinements: only parseAsync can tell
  }
  return { value: obj, valid, ...(error ? { error } : {}) };
}

if (job.mode === "plan") {
  for (const model of models.values()) {
    const g = sample(model.primary.globalArguments);
    for (const [method, def] of Object.entries(model.methodDefs)) {
      const i = sample(def.arguments);
      const item: PlanItem = {
        type: model.exportedType,
        method,
        ...(typeof def.kind === "string" ? { methodKind: def.kind } : {}),
        globalArgs: g.value,
        inputs: i.value,
        globalArgsValid: g.valid,
        inputsValid: i.valid,
        ...(g.error || i.error ? { schemaError: g.error ?? i.error } : {}),
      };
      emit({ kind: "item", item });
    }
  }
  emit({ kind: "done" });
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Run

function outcomeOf(item: PlanItem, r: MethodRunResult | undefined, durationMs: number): Omit<MethodOutcome, "outcome" | "error"> {
  return {
    type: item.type,
    method: item.method,
    resources: (r?.resources ?? []).map((x) => ({ specName: x.specName, name: x.name, data: clip(x.data) })),
    files: (r?.files ?? []).map((f) => ({
      specName: f.specName,
      name: f.name,
      size: f.size,
      contentType: f.contentType,
      ...(f.content !== undefined ? { content: clip(f.content) as string } : {}),
    })),
    returnValue: r ? clip(JSON.parse(safeStringify(r.returnValue ?? null))) : null,
    logCount: r?.logs.length ?? 0,
    durationMs: Math.round(durationMs),
  };
}

const items = job.items ?? [];
for (let index = job.skip ?? 0; index < items.length; index++) {
  const item = items[index]!;
  const model = modelFor(item.type);
  if (!model || !(item.method in model.methodDefs)) {
    emit({
      kind: "result",
      index,
      outcome: {
        type: item.type,
        method: item.method,
        outcome: "not-loaded",
        error: { name: "NotLoaded", message: model ? `no method ${item.method}` : `type ${item.type} did not load`, kind: "not-loaded" },
        resources: [],
        files: [],
        returnValue: null,
        logCount: 0,
        durationMs: 0,
      } satisfies MethodOutcome,
    });
    continue;
  }
  emit({ kind: "start", index });
  // The same random sequence in every run of this method.
  Math.random = seededRandom(`${item.type}\0${item.method}`);
  const controller = new AbortController();
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), job.methodTimeoutMs);
  });
  let outcome: MethodOutcome;
  try {
    const r = await Promise.race([
      runModelMethod(model, item.method, {
        globalArgs: item.globalArgs,
        inputs: item.inputs,
        repoDir: job.repoDir,
        definitionName: "method-sweep",
        signal: controller.signal,
      }),
      timedOut,
    ]);
    if (r === "timeout") {
      controller.abort();
      outcome = { ...outcomeOf(item, undefined, performance.now() - started), outcome: "timeout" };
    } else {
      outcome = { ...outcomeOf(item, r, performance.now() - started), outcome: "ok" };
    }
  } catch (err) {
    const stage = err instanceof MethodRunError ? err.stage : "execute";
    const cause = err instanceof MethodRunError ? err.cause : err;
    const e = cause as { name?: unknown; message?: unknown; constructor?: { name?: string } } | undefined;
    const name = String(e?.name ?? e?.constructor?.name ?? typeof cause);
    const message = String(e?.message ?? cause);
    outcome = {
      ...outcomeOf(item, err instanceof MethodRunError ? err.partial : undefined, performance.now() - started),
      outcome: stage,
      error: { name, message: message.slice(0, 4000), kind: errorKind(name, message) },
    };
  } finally {
    clearTimeout(timer);
  }
  emit({ kind: "result", index, outcome: replacePaths(outcome, job.replacements) });
}
emit({ kind: "done" });
process.exit(0);
