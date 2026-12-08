// Loads and runs one `deno bundle` output of a Swamp extension of any kind.
//
//   bun --preload ./src/polyfill.ts test/swamp-compat/run_bundle.ts <bundle.js> <external|self-contained>
//   <compiled run_bundle_standalone.ts> <bundle.js> <external|self-contained>
//   deno run -A test/swamp-compat/run_bundle.ts <bundle.js> <external|self-contained>
//
// scripts/run-swamp-compat.ts runs all three on every bundle and requires
// the same checks to pass on each.
//
// `external` bundles leave zod as an import; it is rewritten to read
// `globalThis.__swamp_zod`, as Swamp's loader does
// (src/domain/models/bundle.ts rewriteZodImportDeclaration), with zod 4 from
// buno's devDependencies. `self-contained` bundles are imported as they are.
//
// The bundle's primary export is found the way Swamp's kind adapters do
// (src/domain/extensions/*_kind_adapter.ts primaryExportKey: `model` or its
// alias `behavior`, `vault`, `datastore`, `report`, `webhook`) and checked
// against that adapter's schema. Known extensions are then run offline:
// - @swamp/issue-lifecycle (Swamp's extensions/): link_pr against a fake
//   context, as in extensions/models/issue_lifecycle_test.ts;
// - @swamp/git: status, commit and log in a scratch repository, when git is
//   on PATH;
// - @swamp/1password: get() with no `op` on PATH, and (POSIX) against a fake
//   `op` that checks the service-account token file reached its env;
// - @swamp/s3-datastore and @swamp/gcs-datastore: providers pointed at a
//   local fake S3 / GCS JSON API (Deno.serve): lock inspect, namespace
//   register and list, replica target, config validation;
// - @swamp/cfgmgmt-* reports: execute with the fake contexts of
//   cfgmgmt/extensions/reports/*_test.ts, including secret redaction.
//
// Prints one JSON line ({ bundle, mode, kind, ok, checks }); exits 1 on
// failure. Check names never depend on the runtime, so the three runs can be
// compared name by name.

const [bundlePath, mode] = Deno.args;
if (!bundlePath || (mode !== "external" && mode !== "self-contained")) {
  console.error("usage: run_bundle.ts <bundle.js> <external|self-contained>");
  Deno.exit(2);
}

const isWindows = Deno.build.os === "windows";
const SEP = isWindows ? "\\" : "/";
const join = (...parts: string[]) => parts.join(SEP);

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
const describeError = (err: unknown) => String((err as Error)?.stack ?? err);

/** Runs `fn` as one check: ok unless it throws or returns a string (the failure detail). */
async function step(name: string, fn: () => Promise<string | void> | string | void): Promise<void> {
  try {
    const problem = await fn();
    check(name, problem === undefined, problem ?? undefined);
  } catch (err) {
    check(name, false, describeError(err));
  }
}

/** Sets environment variables for the duration of `fn`, then restores them. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    saved.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  try {
    return await fn();
  } finally {
    // In reverse: Windows' environment is case-insensitive, so for
    // { NO_PROXY, no_proxy } the second name saved the first one's new value,
    // and only undoing it first puts the original back.
    for (const [k, v] of [...saved].reverse()) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

const isZodSchemaLike = (v: unknown) =>
  typeof v === "object" && v !== null && typeof (v as { safeParse?: unknown }).safeParse === "function";

// Runs last (bottom of the file), once every helper below is initialised.
async function main(): Promise<never> {
  let importPath = bundlePath!;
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
  let mod: Record<string, any> = {};
  try {
    const absolute = /^([A-Za-z]:)?[\\/]/.test(importPath) ? importPath : join(Deno.cwd(), importPath);
    mod = await import(new URL(`file://${absolute.startsWith("/") ? "" : "/"}${absolute}`).href);
    check("import", true);
  } catch (err) {
    check("import", false, describeError(err));
    finish(undefined);
  }

  const KINDS = [
    ["model", "model"],
    ["behavior", "model"],
    ["vault", "vault"],
    ["datastore", "datastore"],
    ["report", "report"],
    ["webhook", "webhook"],
  ] as const;
  const found = KINDS.find(([key]) => typeof mod[key] === "object" && mod[key] !== null);
  check(
    "exports a primary kind (model/behavior/vault/datastore/report/webhook)",
    found !== undefined,
    Object.keys(mod).join(","),
  );
  if (!found) finish(undefined);
  const [exportKey, kind] = found!;
  const primary = mod[exportKey];

  // Swamp's adapter patterns (vault/datastore/webhook types, report names).
  const TYPE_PATTERN = /^@?[a-z0-9_-]+\/[a-z0-9_-]+$/;
  const REPORT_NAME_PATTERN = /^@?[a-z0-9_-]+\/[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;

  switch (kind) {
    case "model": {
      check("model.type", typeof primary.type === "string" && primary.type.startsWith("@"), String(primary.type));
      check("model.version", typeof primary.version === "string", String(primary.version));
      check("globalArguments is a zod schema", isZodSchemaLike(primary.globalArguments));
      const methods = Object.entries(primary.methods ?? {}) as [string, { execute?: unknown }][];
      check(
        "methods",
        methods.length > 0 && methods.every(([, m]) => typeof m.execute === "function"),
        `${methods.length}`,
      );
      if (primary.type === "@swamp/issue-lifecycle") await runIssueLifecycle(primary);
      if (primary.type === "@swamp/git") await runGit(primary);
      break;
    }
    case "vault":
    case "datastore":
    case "webhook": {
      check(`${kind}.type`, typeof primary.type === "string" && TYPE_PATTERN.test(primary.type), String(primary.type));
      check(
        `${kind}.name and description`,
        typeof primary.name === "string" && typeof primary.description === "string",
      );
      check(
        `${kind}.configSchema is a zod schema`,
        primary.configSchema === undefined || isZodSchemaLike(primary.configSchema),
      );
      if (kind !== "webhook") check(`${kind}.createProvider`, typeof primary.createProvider === "function");
      if (primary.type === "@swamp/1password") await runOnePassword(primary);
      if (primary.type === "@swamp/s3-datastore") await runS3(primary);
      if (primary.type === "@swamp/gcs-datastore") await runGcs(primary);
      break;
    }
    case "report": {
      check(
        "report.name",
        typeof primary.name === "string" && REPORT_NAME_PATTERN.test(primary.name),
        String(primary.name),
      );
      check("report.description", typeof primary.description === "string");
      check("report.scope", ["method", "model", "workflow"].includes(primary.scope), String(primary.scope));
      check("report.labels", primary.labels === undefined || Array.isArray(primary.labels));
      check("report.execute", typeof primary.execute === "function");
      if (String(primary.name).startsWith("@swamp/cfgmgmt-")) await runCfgmgmtReport(primary);
      break;
    }
  }
  finish(kind);
}

// ---------------------------------------------------------------------------
// @swamp/issue-lifecycle (Swamp's own extensions/)

// deno-lint-ignore no-explicit-any
async function runIssueLifecycle(model: any): Promise<void> {
  const tempDir = await Deno.makeTempDir({ prefix: "buno_bundle_run_" });
  try {
    await withEnv(
      { SWAMP_API_KEY: undefined, SWAMP_CLUB_URL: undefined, HOME: tempDir, XDG_CONFIG_HOME: tempDir },
      async () => {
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
        try {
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
          check("issue-lifecycle run", false, describeError(err));
        }
      },
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
}

// ---------------------------------------------------------------------------
// @swamp/git

async function onPath(cmd: string): Promise<boolean> {
  try {
    return (await new Deno.Command(cmd, { args: ["--version"], stdout: "null", stderr: "null" }).output()).success;
  } catch {
    return false;
  }
}

// deno-lint-ignore no-explicit-any
async function runGit(model: any): Promise<void> {
  if (!(await onPath("git"))) {
    check("git: no git on PATH (shape only)", true);
    return;
  }
  const repo = await Deno.makeTempDir({ prefix: "buno_bundle_git_" });
  // Next to the scratch repository, and named without going through it: a
  // `<repo>/../<name>.gitconfig` path stops resolving once the repository is
  // removed, and the file was then left behind in the temp directory.
  const globalConfig = `${repo}.gitconfig`;
  await Deno.writeTextFile(globalConfig, "");
  try {
    // The user's own git config (signing, hooks, templates) stays out.
    await withEnv({ GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" }, async () => {
      const init = await new Deno.Command("git", { args: ["init", "-q", "-b", "main"], cwd: repo }).output();
      if (!init.success) throw new Error(`git init failed: ${new TextDecoder().decode(init.stderr)}`);
      await Deno.writeTextFile(join(repo, "a b.txt"), "hello\n");
      const writes: { specName: string; name: string; data: Record<string, unknown> }[] = [];
      const ctx = {
        signal: new AbortController().signal,
        globalArgs: { repoPath: repo, authorName: "Buno Smoke", authorEmail: "smoke@example.invalid" },
        logger: { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {} },
        writeResource: (specName: string, name: string, data: Record<string, unknown>) => {
          writes.push({ specName, name, data });
          return Promise.resolve({ name, specName, version: 1 });
        },
        readResource: () => Promise.resolve(null),
      };
      const last = (spec: string) => writes.filter((w) => w.specName === spec).at(-1)?.data;
      await step("git status: an untracked file", async () => {
        await model.methods.status.execute({}, ctx);
        const s = last("statusResult") as { clean?: boolean; entries?: { status: string; path: string }[] } | undefined;
        if (s?.clean !== false || s.entries?.[0]?.status !== "??") return JSON.stringify(s);
      });
      await step("git commit: addAll with author", async () => {
        await model.methods.commit.execute({ message: "first commit", addAll: true }, ctx);
        const c = last("commitResult") as { sha?: string } | undefined;
        if (typeof c?.sha !== "string" || !/^[0-9a-f]{7,40}$/.test(c.sha)) return JSON.stringify(c);
      });
      await step("git status: clean after commit", async () => {
        await model.methods.status.execute({}, ctx);
        const s = last("statusResult") as { clean?: boolean } | undefined;
        if (s?.clean !== true) return JSON.stringify(s);
      });
      await step("git log: the commit, its author", async () => {
        await model.methods.log.execute({ maxCount: 1 }, ctx);
        const text = JSON.stringify(last("logResult"));
        if (!text.includes("first commit") || !text.includes("Buno Smoke")) return text;
      });
    });
  } catch (err) {
    check("git run", false, describeError(err));
  } finally {
    try {
      await Deno.remove(repo, { recursive: true });
    } finally {
      // Outside the scratch repository, so it goes even if that removal throws.
      await Deno.remove(globalConfig).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// @swamp/1password

// deno-lint-ignore no-explicit-any
async function runOnePassword(vault: any): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "buno_bundle_op_" });
  try {
    await step("1password: config schema rejects a relative token file", () => {
      try {
        vault.createProvider("v", { op_vault: "Private", op_service_account_token_file: "relative/token" });
      } catch {
        return;
      }
      return "accepted";
    });
    // No `op` on PATH: Deno.Command throws NotFound, which the vault reports.
    const empty = join(dir, "empty");
    await Deno.mkdir(empty);
    await withEnv({ PATH: empty }, async () => {
      await step("1password: get() without op reports it is not installed", async () => {
        const provider = vault.createProvider("v", { op_vault: "Private" });
        if (provider.getName?.() !== undefined && provider.getName() !== "v") return `getName: ${provider.getName()}`;
        try {
          await provider.get("db");
        } catch (err) {
          if (String((err as Error).message).includes("1Password CLI (op) is not installed")) return;
          return describeError(err);
        }
        return "get() resolved";
      });
    });
    if (isWindows) {
      check("1password: fake op (POSIX only)", true);
      return;
    }
    // A fake `op` that answers only when the token file's contents reached
    // its environment, as the vault passes them.
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    const op = join(bin, "op");
    await Deno.writeTextFile(
      op,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 2.31.0; exit 0; fi
if [ "$1" = "read" ] && [ "$2" = "op://Private/db/password" ] && [ "$OP_SERVICE_ACCOUNT_TOKEN" = "tok-123" ]; then printf 's3cr3t\\n'; exit 0; fi
echo "[ERROR] unexpected op call: $*" >&2
exit 1
`,
    );
    await Deno.chmod(op, 0o755);
    const tokenFile = join(dir, "token");
    await Deno.writeTextFile(tokenFile, "tok-123\n");
    await withEnv({ PATH: bin, OP_SERVICE_ACCOUNT_TOKEN: undefined }, async () => {
      const provider = vault.createProvider("v", {
        op_vault: "Private",
        op_service_account_token_file: tokenFile,
        read_retry_attempts: 1,
      });
      await step("1password: get() through a fake op with the token file", async () => {
        const value = await provider.get("db");
        if (value !== "s3cr3t") return JSON.stringify(value);
      });
      await step("1password: an op failure is an error", async () => {
        try {
          await provider.get("other/field");
        } catch (err) {
          if (String((err as Error).message).includes("unexpected op call")) return;
          return describeError(err);
        }
        return "get() resolved";
      });
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

// ---------------------------------------------------------------------------
// @swamp/s3-datastore and @swamp/gcs-datastore, against local fakes

interface FakeStore {
  objects: Map<string, Uint8Array>;
  requests: { method: string; path: string; auth: string | null }[];
}

async function withServer(
  handler: (req: Request, store: FakeStore) => Promise<Response> | Response,
  fn: (base: string, store: FakeStore) => Promise<void>,
): Promise<void> {
  const store: FakeStore = { objects: new Map(), requests: [] };
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const url = new URL(req.url);
    store.requests.push({
      method: req.method,
      path: url.pathname + url.search,
      auth: req.headers.get("authorization"),
    });
    try {
      return await handler(req, store);
    } catch (err) {
      return new Response(String(err), { status: 500 });
    }
  });
  try {
    // Requests go straight to the fake, whatever proxy the environment names.
    await withEnv(
      { NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
      () => fn(`http://127.0.0.1:${server.addr.port}`, store),
    );
  } finally {
    await server.shutdown();
  }
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Path-style S3: PUT/GET/HEAD/DELETE /<bucket>/<key>, GET /<bucket>?list-type=2. */
async function fakeS3(req: Request, store: FakeStore): Promise<Response> {
  const url = new URL(req.url);
  const [, bucket, ...rest] = url.pathname.split("/");
  const key = decodeURIComponent(rest.join("/"));
  const xml = (body: string, status = 200) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
      status,
      headers: { "content-type": "application/xml" },
    });
  const noKey = () =>
    xml(
      `<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${
        xmlEscape(key)
      }</Key></Error>`,
      404,
    );
  if (req.method === "GET" && !key && url.searchParams.get("list-type") === "2") {
    const prefix = url.searchParams.get("prefix") ?? "";
    const keys = [...store.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const contents = keys.map((k) =>
      `<Contents><Key>${xmlEscape(k)}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>"e"</ETag><Size>${
        store.objects.get(k)!.length
      }</Size><StorageClass>STANDARD</StorageClass></Contents>`
    ).join("");
    return xml(
      `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${
        xmlEscape(prefix)
      }</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
    );
  }
  if (req.method === "PUT" && key) {
    if (req.headers.get("if-none-match") === "*" && store.objects.has(key)) {
      return xml(
        `<Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>`,
        412,
      );
    }
    store.objects.set(key, new Uint8Array(await req.arrayBuffer()));
    return new Response(null, { status: 200, headers: { etag: `"e${store.objects.size}"` } });
  }
  if ((req.method === "GET" || req.method === "HEAD") && key) {
    const data = store.objects.get(key);
    if (!data) return req.method === "HEAD" ? new Response(null, { status: 404 }) : noKey();
    return new Response(req.method === "HEAD" ? null : data, {
      headers: { "content-length": String(data.length), etag: `"e"`, "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT" },
    });
  }
  if (req.method === "DELETE" && key) {
    store.objects.delete(key);
    return new Response(null, { status: 204 });
  }
  return xml(`<Error><Code>NotImplemented</Code><Message>${req.method} ${url.pathname}</Message></Error>`, 501);
}

/** The GCS JSON API: objects list/get (alt=media) and media uploads. */
async function fakeGcs(req: Request, store: FakeStore): Promise<Response> {
  const url = new URL(req.url);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const notFound = () => json({ error: { code: 404, message: "No such object" } }, 404);
  const meta = (name: string) => ({
    kind: "storage#object",
    name,
    size: String(store.objects.get(name)!.length),
    generation: "1",
    updated: "2026-01-01T00:00:00.000Z",
  });
  let m = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o$/);
  if (m && req.method === "GET") {
    const prefix = url.searchParams.get("prefix") ?? "";
    const items = [...store.objects.keys()].filter((k) => k.startsWith(prefix)).sort().map(meta);
    return json({ kind: "storage#objects", items });
  }
  m = url.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/);
  if (m && (req.method === "GET" || req.method === "HEAD")) {
    const name = decodeURIComponent(m[2]!);
    const data = store.objects.get(name);
    if (!data) return notFound();
    return url.searchParams.get("alt") === "media" ? new Response(data) : json(meta(name));
  }
  if (m && req.method === "DELETE") {
    store.objects.delete(decodeURIComponent(m[2]!));
    return new Response(null, { status: 204 });
  }
  m = url.pathname.match(/^\/upload\/storage\/v1\/b\/([^/]+)\/o$/);
  if (m && req.method === "POST" && url.searchParams.get("uploadType") === "media") {
    const name = url.searchParams.get("name") ?? "";
    if (url.searchParams.get("ifGenerationMatch") === "0" && store.objects.has(name)) {
      return json({ error: { code: 412, message: "Precondition Failed" } }, 412);
    }
    store.objects.set(name, new Uint8Array(await req.arrayBuffer()));
    return json(meta(name));
  }
  return json({ error: { code: 501, message: `${req.method} ${url.pathname}` } }, 501);
}

// deno-lint-ignore no-explicit-any
async function runDatastore(
  datastore: any,
  label: string,
  config: (base: string) => Record<string, unknown>,
  server: typeof fakeS3,
  signed: (auth: string | null) => boolean,
) {
  await step(`${label}: config schema rejects a 2-character bucket`, () => {
    try {
      datastore.createProvider({ ...config("http://127.0.0.1:1"), bucket: "ab" });
    } catch {
      return;
    }
    return "accepted";
  });
  const repoDir = await Deno.makeTempDir({ prefix: "buno_bundle_ds_" });
  try {
    await withServer(server, async (base, store) => {
      const provider = datastore.createProvider(config(base));
      await step(`${label}: resolveDatastorePath is <repo>/.swamp`, () => {
        const p = provider.resolveDatastorePath(repoDir);
        if (p !== join(repoDir, ".swamp") && p !== `${repoDir}/.swamp`) return p;
      });
      await step(`${label}: createLock(), inspect() of a free lock is null`, async () => {
        const lock = provider.createLock(join(repoDir, ".swamp"));
        if (typeof lock?.acquire !== "function" || typeof lock.release !== "function") return "not a DistributedLock";
        const info = await lock.inspect();
        if (info !== null) return JSON.stringify(info);
      });
      await step(`${label}: registerNamespace then listNamespaces`, async () => {
        await provider.registerNamespace(join(repoDir, ".swamp"), "team-a", "repo-1");
        await provider.registerNamespace(join(repoDir, ".swamp"), "team-a", "repo-1");
        const got = await provider.listNamespaces(join(repoDir, ".swamp"));
        if (JSON.stringify(got) !== JSON.stringify(["team-a"])) return JSON.stringify(got);
        const manifest = JSON.parse(new TextDecoder().decode([...store.objects.values()][0]));
        if (manifest.namespace !== "team-a" || manifest.repoId !== "repo-1") return JSON.stringify(manifest);
      });
      await step(`${label}: a namespace owned by another repo is refused`, async () => {
        try {
          await provider.registerNamespace(join(repoDir, ".swamp"), "team-a", "repo-2");
        } catch (err) {
          if (String((err as Error).message).includes("already registered by repo repo-1")) return;
          return describeError(err);
        }
        return "accepted";
      });
      await step(`${label}: requests were ${label === "s3" ? "SigV4-signed" : "unauthenticated (emulator)"}`, () => {
        if (store.requests.length === 0 || !store.requests.every((r) => signed(r.auth))) {
          return JSON.stringify(store.requests.slice(0, 3));
        }
      });
    });
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
}

// deno-lint-ignore no-explicit-any
async function runS3(datastore: any): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "buno_bundle_aws_" });
  try {
    // Static credentials only: no profile, config file or instance metadata.
    await withEnv({
      AWS_ACCESS_KEY_ID: "AKIABUNOSMOKE",
      AWS_SECRET_ACCESS_KEY: "buno-smoke-secret",
      AWS_SESSION_TOKEN: undefined,
      AWS_PROFILE: undefined,
      AWS_REGION: "us-east-1",
      AWS_CONFIG_FILE: join(dir, "config"),
      AWS_SHARED_CREDENTIALS_FILE: join(dir, "credentials"),
      AWS_EC2_METADATA_DISABLED: "true",
    }, async () => {
      const config = (base: string) => ({
        bucket: "buno-smoke",
        region: "us-east-1",
        endpoint: base,
        forcePathStyle: true,
      });
      await step("s3: replicaTarget() names the bucket, endpoint and path style", () => {
        const t = datastore.createProvider(config("http://127.0.0.1:9")).replicaTarget();
        const want = {
          type: "s3",
          bucket: "buno-smoke",
          prefix: "",
          region: "us-east-1",
          endpoint: "http://127.0.0.1:9",
          forcePathStyle: true,
        };
        if (JSON.stringify(t) !== JSON.stringify(want)) return JSON.stringify(t);
      });
      await runDatastore(
        datastore,
        "s3",
        config,
        fakeS3,
        (auth) => auth?.startsWith("AWS4-HMAC-SHA256 Credential=AKIABUNOSMOKE/") === true,
      );
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

// deno-lint-ignore no-explicit-any
async function runGcs(datastore: any): Promise<void> {
  await withEnv({ SWAMP_GCS_REQUEST_TIMEOUT_MS: undefined }, async () => {
    await runDatastore(
      datastore,
      "gcs",
      (base) => ({ bucket: "buno-smoke", apiEndpoint: base }),
      fakeGcs,
      (auth) => auth === null,
    );
  });
}

// ---------------------------------------------------------------------------
// @swamp/cfgmgmt-* reports (fake contexts from cfgmgmt/extensions/reports/*_test.ts)

const SECRETS = [
  "sudo-pw-123",
  "-----BEGIN PRIVATE KEY-----MIIsecret",
  "DB_PASSWORD=hunter2",
  "file-payload-secret",
  "ghp_tokenvalue",
];

function recordingLogger() {
  const lines: { level: string; message: string }[] = [];
  const at = (level: string) => (message: string) => lines.push({ level, message });
  return { lines, debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

const jsonRepository = (data: unknown) => ({
  getContent: () => Promise.resolve(new TextEncoder().encode(JSON.stringify(data))),
});

const NODE_INFO = {
  hostname: "web-1",
  os: "ubuntu",
  osVersion: "24.04",
  arch: "x86_64",
  kernel: "6.8.0",
  packageManagers: ["apt"],
  gatheredAt: "2026-10-27T00:00:00.000Z",
};

// deno-lint-ignore no-explicit-any
async function runCfgmgmtReport(report: any): Promise<void> {
  const includes = (text: string, ...needles: string[]) => {
    const missing = needles.filter((n) => !text.includes(n));
    return missing.length ? `missing ${JSON.stringify(missing)} in:\n${text.slice(0, 600)}` : undefined;
  };
  const noSecrets = (result: { markdown?: string; json?: unknown }) => {
    const rendered = String(result.markdown) + JSON.stringify(result.json);
    const leaked = SECRETS.filter((s) => rendered.includes(s));
    return leaked.length ? `leaked ${JSON.stringify(leaked)}` : undefined;
  };
  switch (report.name) {
    case "@swamp/cfgmgmt-state":
      await step("cfgmgmt-state: renders state, redacts secrets", async () => {
        const logger = recordingLogger();
        const result = await report.execute({
          modelType: "@swamp/cfgmgmt/certificate",
          modelId: "m-1",
          definition: { id: "d-1", name: "site-cert" },
          methodName: "apply",
          executionStatus: "succeeded",
          dataHandles: [{ name: "web-1", specName: "state", version: 2 }],
          dataRepository: jsonRepository({
            status: "applied",
            changes: ["deploy certificate"],
            error: null,
            timestamp: "2026-10-27T00:00:00.000Z",
            current: { certExists: true, env: [SECRETS[2]] },
          }),
          logger,
          globalArgs: {
            nodeHost: "web-1",
            becomePassword: SECRETS[0],
            keyContent: SECRETS[1],
            keyPath: "/etc/ssl/site.key",
            environment: [SECRETS[2]],
            content: SECRETS[3],
            repo: `https://deploy:${SECRETS[4]}@example.com/app.git`,
          },
          methodArgs: {},
        });
        return includes(
          result.markdown,
          "| **Status** | applied |",
          "- deploy certificate",
          "| certExists | true |",
          "| becomePassword | *** |",
          "| repo | https://***@example.com/app.git |",
        ) ?? noSecrets(result) ?? (result.json?.status === "applied" ? undefined : JSON.stringify(result.json));
      });
      break;
    case "@swamp/cfgmgmt-node-state":
      await step("cfgmgmt-node-state: renders facts, redacts secrets", async () => {
        const result = await report.execute({
          modelType: { raw: "@swamp/cfgmgmt/node" },
          modelId: "m-1",
          definition: { id: "d-1", name: "web-1" },
          methodName: "gather",
          executionStatus: "succeeded",
          dataHandles: [{ name: "web-1", specName: "info", version: 1 }],
          dataRepository: jsonRepository(NODE_INFO),
          logger: recordingLogger(),
          globalArgs: { hostname: "web-1", sshUser: "root", sudoPassword: SECRETS[0] },
          methodArgs: {},
        });
        return includes(
          result.markdown,
          "| **OS** | ubuntu 24.04 |",
          "| **Package Managers** | apt |",
          "| sudoPassword | *** |",
        ) ??
          noSecrets(result);
      });
      break;
    case "@swamp/cfgmgmt-workflow-summary":
      await step("cfgmgmt-workflow-summary: failed steps, facts and logs", async () => {
        const logger = recordingLogger();
        const result = await report.execute({
          workflowName: "fleet",
          workflowStatus: "failed",
          logger,
          dataRepository: jsonRepository(NODE_INFO),
          stepExecutions: [
            {
              jobName: "facts",
              stepName: "gather-web-1",
              modelName: "web-1",
              modelType: "@swamp/cfgmgmt/node",
              modelId: "m-1",
              methodName: "gather",
              status: "succeeded",
              dataHandles: [{ name: "web-1", specName: "info", version: 1 }],
            },
            {
              jobName: "converge",
              stepName: "apply-user",
              modelName: "alice",
              modelType: "@swamp/cfgmgmt/user",
              modelId: "m-2",
              methodName: "apply",
              status: "failed",
              error: "ssh: connect to host web-1 port 22: Connection refused",
            },
          ],
        });
        const logs = JSON.stringify(logger.lines.map((l) => l.message));
        return includes(
          result.markdown,
          "| web-1 | ubuntu | 24.04 |",
          "- **apply-user** (alice): ssh: connect to host web-1",
        ) ??
          (result.json?.summary?.failed === 1 ? undefined : JSON.stringify(result.json?.summary)) ??
          (logs ===
              JSON.stringify(["Summarising {stepCount} steps of {workflow}", "Summarised {workflow}: {failed} failed"])
            ? undefined
            : logs);
      });
      break;
  }
}

function finish(kind: string | undefined): never {
  const ok = checks.every((c) => c.ok);
  console.log(JSON.stringify({ bundle: bundlePath, mode, kind: kind ?? null, ok, checks }));
  Deno.exit(ok ? 0 : 1);
}

await main();
