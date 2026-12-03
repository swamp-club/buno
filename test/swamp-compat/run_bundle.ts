// Loads and runs one `deno bundle` output of a Swamp extension (item 23).
//
//   bun --preload ./src/polyfill.ts test/swamp-compat/run_bundle.ts <bundle.js> <external|self-contained>
//
// `external` bundles leave zod as an import; it is rewritten to read
// `globalThis.__swamp_zod`, as Swamp's loader does
// (src/domain/models/bundle.ts rewriteZodImportDeclaration), with zod 4 from
// buno's devDependencies. `self-contained` bundles are imported as they are.
//
// Every bundle's primary export must have Swamp's model shape. The
// issue-lifecycle model is also run: link_pr against a fake context, as in
// extensions/models/issue_lifecycle_test.ts. Prints one JSON line; exits 1 on
// failure. Runs on Deno too (`deno run -A`), for reference.

const [bundlePath, mode] = Deno.args;
if (!bundlePath || (mode !== "external" && mode !== "self-contained")) {
  console.error("usage: run_bundle.ts <bundle.js> <external|self-contained>");
  Deno.exit(2);
}

const ZOD_NAMED_IMPORT_RE = /import\s*\{([^}]+)\}\s*from\s*["'](?:npm:)?zod(?:@(?![\^~=v]?3)[^"']*)?["']\s*;?/g;
const ZOD_STAR_IMPORT_RE = /import\s*\*\s*as\s+(\w+)\s+from\s*["'](?:npm:)?zod(?:@(?![\^~=v]?3)[^"']*)?["']\s*;?/g;

function rewriteZodImports(js: string): string {
  return js
    .replace(ZOD_NAMED_IMPORT_RE, (_m, imports: string) => {
      const destructured = imports.split(",")
        .map((s) => {
          const parts = s.trim().split(/\s+as\s+/);
          return parts.length === 2 ? `${parts[0]!.trim()}: ${parts[1]!.trim()}` : parts[0]!.trim();
        })
        .filter((s) => s.length > 0)
        .join(", ");
      return `const { ${destructured} } = globalThis.__swamp_zod;`;
    })
    .replace(ZOD_STAR_IMPORT_RE, (_m, name: string) => `const ${name} = globalThis.__swamp_zod;`);
}

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
const check = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, ...(detail ? { detail } : {}) });

let importPath = bundlePath;
if (mode === "external") {
  // deno-lint-ignore no-explicit-any
  (globalThis as any).__swamp_zod = await import("zod");
  const js = await Deno.readTextFile(bundlePath);
  const rewritten = rewriteZodImports(js);
  check("zod imports rewritten", !/from\s*["'](?:npm:)?zod/.test(rewritten));
  importPath = bundlePath.replace(/\.js$/, ".rewritten.js");
  await Deno.writeTextFile(importPath, rewritten);
}

// deno-lint-ignore no-explicit-any
let mod: Record<string, any>;
try {
  mod = await import(new URL(`file://${importPath.startsWith("/") ? "" : "/"}${importPath}`).href);
  check("import", true);
} catch (err) {
  check("import", false, String((err as Error)?.stack ?? err));
  finish();
}

const model = mod!.model;
check("exports model", typeof model === "object" && model !== null);
check("model.type", typeof model?.type === "string" && model.type.startsWith("@"), String(model?.type));
check("model.version", typeof model?.version === "string", String(model?.version));
check("globalArguments is a zod schema", typeof model?.globalArguments?.safeParse === "function");
const methods = Object.entries(model?.methods ?? {}) as [string, { execute?: unknown; arguments?: unknown }][];
check("methods", methods.length > 0 && methods.every(([, m]) => typeof m.execute === "function"), `${methods.length}`);

if (model?.type === "@swamp/issue-lifecycle") await runIssueLifecycle(model);
finish();

// deno-lint-ignore no-explicit-any
async function runIssueLifecycle(model: any): Promise<void> {
  const tempDir = await Deno.makeTempDir({ prefix: "buno_bundle_run_" });
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries({ SWAMP_API_KEY: undefined, SWAMP_CLUB_URL: undefined, HOME: tempDir, XDG_CONFIG_HOME: tempDir })) {
    saved.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  try {
    const writes: { specName: string; instanceName: string; data: Record<string, unknown> }[] = [];
    const resources: Record<string, Record<string, unknown>> = {};
    const context = {
      globalArgs: { issueNumber: 42 },
      logger: { info: () => {}, warning: () => {} },
      writeResource: (specName: string, instanceName: string, data: Record<string, unknown>) => {
        writes.push({ specName, instanceName, data });
        resources[instanceName] = data;
        return Promise.resolve({ name: instanceName });
      },
      readResource: (instanceName: string) => Promise.resolve(resources[instanceName] ?? null),
    };
    await model.methods.link_pr.execute({ url: "https://github.com/swamp-club/swamp/pull/1141" }, context);
    const pr = writes.find((w) => w.specName === "pullRequest");
    check("link_pr writes pullRequest-main", pr?.instanceName === "pullRequest-main" && pr.data.attempt === 1);
    const state = writes.find((w) => w.specName === "state");
    check("link_pr moves to pr_open", state?.data.phase === "pr_open" && state.data.issueNumber === 42);
    await model.methods.link_pr.execute({ url: "https://github.com/swamp-club/swamp/pull/1141" }, context);
    const second = writes.filter((w) => w.specName === "pullRequest").at(-1);
    check("link_pr is idempotent (attempt 2)", second?.data.attempt === 2);
    let rejected = false;
    try {
      await model.methods.link_pr.arguments.parseAsync({ url: "" });
    } catch {
      rejected = true;
    }
    check("zod rejects an empty url", rejected);
  } catch (err) {
    check("issue-lifecycle run", false, String((err as Error)?.stack ?? err));
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
    await Deno.remove(tempDir, { recursive: true });
  }
}

function finish(): never {
  const ok = checks.every((c) => c.ok);
  console.log(JSON.stringify({ bundle: bundlePath, mode, ok, checks }));
  Deno.exit(ok ? 0 : 1);
}
