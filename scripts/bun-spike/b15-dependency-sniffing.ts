/**
 * B15 — Swamp's production dependency set under Bun with `globalThis.Deno` installed.
 * Libraries that detect Deno switch to Deno code paths; find which `Deno.*` members they touch
 * (at import and in a cheap smoke call) and whether a partial Deno breaks them.
 *
 * Installs into <repo>/.cache/bun-spike/b15 (git-ignored). Needs the network; SKIPs without it.
 * Versions copied from ../swamp/deno.json "imports" (Swamp commit 98d02b89e, production entries only).
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { assert, check, done, info, repoRoot, row, run, runBun, Skip } from "./lib.ts";

row("b15", "Swamp dependency set under globalThis.Deno (members touched, breakage)");

/** name → npm spec (jsr packages through the npm.jsr.io @jsr scope). */
const DEPS: Record<string, string> = {
  "@cliffy/table": "npm:@jsr/cliffy__table@^1.0.1",
  "@cliffy/command": "npm:@jsr/cliffy__command@^1.0.1",
  "@std/fmt": "npm:@jsr/std__fmt@^1.0.10",
  "@std/cli": "npm:@jsr/std__cli@^1.0.29",
  "@std/fs": "npm:@jsr/std__fs@^1.0.23",
  "@std/jsonc": "npm:@jsr/std__jsonc@^1.0.3",
  "@std/path": "npm:@jsr/std__path@^1.1.4",
  "@std/semver": "npm:@jsr/std__semver@^1.0.8",
  "@std/streams": "npm:@jsr/std__streams@^1.1.0",
  "@std/tar": "npm:@jsr/std__tar@^0.1.10",
  "@std/yaml": "npm:@jsr/std__yaml@^1.1.0",
  "@logtape/logtape": "npm:@jsr/logtape__logtape@^2.0.7",
  zod: "^4.6.7",
  "@modelcontextprotocol/server": "2.4.0",
  fzf: "0.5.2",
  ink: "^6.8.0",
  "wrap-ansi": "9.0.2",
  react: "^19.2.5",
  "@aws-sdk/client-cloudcontrol": "^3.1042.0",
  "cel-js": "npm:@marcbachmann/cel-js@7.6.1",
  croner: "^9.1.0",
  marked: "^14.1.4",
  "marked-terminal": "^7.3.0",
  "@opentelemetry/api": "^1.9.1",
  "@opentelemetry/sdk-trace-base": "^1.30.1",
  "@opentelemetry/sdk-metrics": "^1.30.1",
  "@opentelemetry/sdk-logs": "^0.57.2",
  "@opentelemetry/api-logs": "^0.57.2",
  "@opentelemetry/otlp-transformer": "^0.57.2",
  "@opentelemetry/core": "^1.30.1",
  "@opentelemetry/context-async-hooks": "^1.30.1",
  "@opentelemetry/resources": "^1.30.1",
  "@opentelemetry/semantic-conventions": "1.28.0",
  "@vercel/beautiful-mermaid": "^0.1.5",
  yaml: "^2.9.0",
};

/** Import specifier (some jsr packages have no root export) and an optional cheap smoke call on `mod`. */
const PROBES: { spec: string; dep: string; smoke?: string }[] = [
  { dep: "@cliffy/table", spec: "@cliffy/table", smoke: `new mod.Table().body([["a", "b"]]).toString()` },
  { dep: "@cliffy/command", spec: "@cliffy/command", smoke: `new mod.Command().name("x").version("1").description("d").getHelp()` },
  { dep: "@std/fmt", spec: "@std/fmt/colors", smoke: `mod.red("x")` },
  { dep: "@std/cli", spec: "@std/cli", smoke: `mod.parseArgs(["--a", "1"])` },
  { dep: "@std/fs", spec: "@std/fs", smoke: `await mod.exists(".")` },
  { dep: "@std/jsonc", spec: "@std/jsonc", smoke: `mod.parse('{"a":1 /* c */}')` },
  { dep: "@std/path", spec: "@std/path", smoke: `mod.join("a", "b") + mod.resolve("x")` },
  { dep: "@std/semver", spec: "@std/semver", smoke: `mod.parse("1.2.3")` },
  { dep: "@std/streams", spec: "@std/streams", smoke: `await mod.toText(ReadableStream.from(["a"]).pipeThrough(new TextEncoderStream()))` },
  { dep: "@std/tar", spec: "@std/tar" },
  { dep: "@std/yaml", spec: "@std/yaml", smoke: `mod.parse("a: 1")` },
  { dep: "@logtape/logtape", spec: "@logtape/logtape", smoke: `mod.getLogger("x").info("hi")` },
  { dep: "zod", spec: "zod", smoke: `mod.z.string().parse("x")` },
  { dep: "@modelcontextprotocol/server", spec: "@modelcontextprotocol/server" },
  { dep: "fzf", spec: "fzf", smoke: `new mod.Fzf(["a", "b"]).find("a")` },
  { dep: "ink", spec: "ink" },
  { dep: "wrap-ansi", spec: "wrap-ansi", smoke: `mod.default("hello world", 5)` },
  { dep: "react", spec: "react", smoke: `mod.createElement("div")` },
  { dep: "@aws-sdk/client-cloudcontrol", spec: "@aws-sdk/client-cloudcontrol", smoke: `new mod.CloudControlClient({ region: "us-east-1" })` },
  { dep: "cel-js", spec: "cel-js" },
  { dep: "croner", spec: "croner", smoke: `{ const c = new mod.Cron("* * * * * *", { unref: true }, () => {}); await Bun.sleep(1100); c.stop(); }` },
  { dep: "marked", spec: "marked", smoke: `mod.marked.parse("# hi")` },
  { dep: "marked-terminal", spec: "marked-terminal", smoke: `{ const { Marked } = await import("marked"); new Marked(mod.markedTerminal()).parse("# hi **b**"); }` },
  { dep: "@opentelemetry/api", spec: "@opentelemetry/api", smoke: `mod.trace.getTracer("x")` },
  { dep: "@opentelemetry/sdk-trace-base", spec: "@opentelemetry/sdk-trace-base", smoke: `new mod.BasicTracerProvider()` },
  { dep: "@opentelemetry/sdk-metrics", spec: "@opentelemetry/sdk-metrics", smoke: `new mod.MeterProvider()` },
  { dep: "@opentelemetry/sdk-logs", spec: "@opentelemetry/sdk-logs", smoke: `new mod.LoggerProvider()` },
  { dep: "@opentelemetry/api-logs", spec: "@opentelemetry/api-logs" },
  { dep: "@opentelemetry/otlp-transformer", spec: "@opentelemetry/otlp-transformer" },
  { dep: "@opentelemetry/core", spec: "@opentelemetry/core", smoke: `mod.getEnv?.()` },
  { dep: "@opentelemetry/context-async-hooks", spec: "@opentelemetry/context-async-hooks", smoke: `new mod.AsyncLocalStorageContextManager().enable()` },
  { dep: "@opentelemetry/resources", spec: "@opentelemetry/resources", smoke: `mod.Resource?.default?.()` },
  { dep: "@opentelemetry/semantic-conventions", spec: "@opentelemetry/semantic-conventions" },
  { dep: "@vercel/beautiful-mermaid", spec: "@vercel/beautiful-mermaid" },
  { dep: "yaml", spec: "yaml", smoke: `mod.parse("a: 1")` },
];

const work = join(repoRoot, ".cache", "bun-spike", "b15");

/** Child: install a recording Proxy as globalThis.Deno (or nothing), import, smoke, report. */
const SNIFFER = `
import { Deno as seed } from ${JSON.stringify(join(repoRoot, "src", "deno.ts"))};
const [spec, mode, smokeB64] = process.argv.slice(2);
const smoke = smokeB64 ? Buffer.from(smokeB64, "base64").toString() : "";
const touched = {};
const rec = (path, missing, kind) => {
  const t = (touched[path] ??= { kinds: [], missing: false, count: 0 });
  t.count++;
  if (!t.kinds.includes(kind)) t.kinds.push(kind);
  if (missing) t.missing = true;
};
const osMap = { win32: "windows", darwin: "darwin", linux: "linux" };
const targetSuffix = { win32: "pc-windows-msvc", darwin: "apple-darwin", linux: "unknown-linux-gnu" };
const buildArch = process.arch === "arm64" ? "aarch64" : "x86_64";
const backing = {};
Object.defineProperties(backing, Object.getOwnPropertyDescriptors(seed));
// The seed's args getter would expose this sniffer's own argv (spec, mode, smoke) to the packages.
Object.defineProperty(backing, "args", { value: [], writable: true, enumerable: true, configurable: true });
Object.assign(backing, {
  version: { deno: "2.9.8", v8: "14.0.0", typescript: "5.9.2" },
  build: { os: osMap[process.platform] ?? process.platform, arch: buildArch, target: buildArch + "-" + (targetSuffix[process.platform] ?? "unknown"), standalone: false },
  pid: process.pid,
  noColor: !!process.env.NO_COLOR,
  execPath: () => process.execPath,
});
const wrapped = new WeakMap();
const unwrapped = new WeakMap();
function wrap(target, path) {
  if (wrapped.has(target)) return wrapped.get(target);
  const p = new Proxy(target, {
    get(t, key, r) {
      if (typeof key === "symbol") return Reflect.get(t, key, r);
      const full = path ? path + "." + key : key;
      const has = key in t;
      rec(full, !has, "get");
      const v = Reflect.get(t, key, t);
      return v !== null && (typeof v === "object" || typeof v === "function") ? wrap(v, full) : v;
    },
    has(t, key) {
      if (typeof key !== "symbol") rec((path ? path + "." : "") + key, !(key in t), "has");
      return key in t;
    },
    set(t, key, v) {
      if (typeof key !== "symbol") rec((path ? path + "." : "") + key, false, "set");
      t[key] = v;
      return true;
    },
    apply(t, thisArg, args) {
      rec(path + "()", false, "call");
      // Call with the real receiver: methods using private fields or internal slots reject a Proxy receiver.
      return Reflect.apply(t, unwrapped.get(thisArg) ?? thisArg, args);
    },
  });
  wrapped.set(target, p);
  unwrapped.set(p, target);
  return p;
}
if (mode === "deno") Object.defineProperty(globalThis, "Deno", { value: wrap(backing, ""), writable: true, configurable: true, enumerable: false });
const out = { spec, mode };
try {
  const mod = await import(spec);
  out.imported = true;
  if (smoke) {
    try {
      const fn = new Function("mod", "return (async () => { return " + (smoke.startsWith("{") ? "(async () => " + smoke + ")()" : smoke) + "; })()");
      await fn(mod);
      out.smoke = "ok";
    } catch (e) {
      out.smoke = "error: " + (e?.message ?? e);
    }
  }
} catch (e) {
  out.imported = false;
  out.importError = String(e?.message ?? e).slice(0, 300);
}
out.touched = touched;
console.log("SNIFF " + JSON.stringify(out));
process.exit(0);
`;

let installed: { ok: boolean; detail: unknown } | undefined;
async function install() {
  if (installed) return installed;
  mkdirSync(work, { recursive: true });
  await Bun.write(join(work, "package.json"), JSON.stringify({ name: "b15-swamp-deps", private: true, type: "module", dependencies: DEPS }, null, 2));
  await Bun.write(join(work, "bunfig.toml"), `[install.scopes]\n"@jsr" = "https://npm.jsr.io"\n`);
  await Bun.write(join(work, "sniff.ts"), SNIFFER);
  const r = await runBun(["install", "--no-save"], { cwd: work, timeoutMs: 300_000 });
  installed = { ok: r.exitCode === 0 && existsSync(join(work, "node_modules")), detail: { exit: r.exitCode, tail: (r.stdout + r.stderr).slice(-800) } };
  return installed;
}

interface Sniff {
  imported: boolean;
  importError?: string;
  smoke?: string;
  touched: Record<string, { kinds: string[]; missing: boolean; count: number }>;
}
const results: Record<string, { deno?: Sniff; none?: Sniff }> = {};

async function sniff(spec: string, mode: "deno" | "none", smoke?: string): Promise<Sniff> {
  const args = [join(work, "sniff.ts"), spec, mode, smoke ? Buffer.from(smoke).toString("base64") : ""];
  const r = await run([process.execPath, ...args], { cwd: work, timeoutMs: 30_000, env: { ...process.env, NO_COLOR: undefined, FORCE_COLOR: undefined } });
  const line = r.stdout.split("\n").find((l) => l.startsWith("SNIFF "));
  if (!line) return { imported: false, importError: `no output (exit ${r.exitCode}${r.timedOut ? ", timed out" : ""}): ${r.stderr.slice(-300)}`, touched: {} };
  return JSON.parse(line.slice(6));
}

check(
  "install Swamp's production dependencies (npm + jsr via npm.jsr.io)",
  async () => {
    const i = await install();
    if (!i.ok) throw new Skip(`install failed (network?): ${JSON.stringify(i.detail).slice(0, 400)}`);
    return { dir: work, packages: Object.keys(DEPS).length };
  },
  { timeoutMs: 320_000 },
);

check(
  "import + smoke each package with and without globalThis.Deno",
  async () => {
    const i = await install();
    if (!i.ok) throw new Skip("install failed");
    for (const p of PROBES) {
      results[p.spec] = { deno: await sniff(p.spec, "deno", p.smoke), none: await sniff(p.spec, "none", p.smoke) };
    }
    const brokenByDeno = Object.entries(results)
      .filter(([, r]) => r.none?.imported && (!r.deno?.imported || (r.none.smoke === "ok" && r.deno?.smoke !== "ok")))
      .map(([spec, r]) => ({ spec, importError: r.deno?.importError, smoke: r.deno?.smoke }));
    // Import or smoke failures without Deno too (e.g. Deno-only @std packages): not counted as broken by Deno,
    // but reported with the error seen under the partial Deno.
    const failsEitherWay = Object.entries(results)
      .filter(([, r]) => !r.none?.imported || (r.none.smoke !== undefined && r.none.smoke !== "ok"))
      .map(([spec, r]) => ({
        spec,
        withoutDeno: r.none?.imported ? r.none.smoke : r.none?.importError,
        withDeno: r.deno?.imported ? r.deno.smoke : r.deno?.importError,
      }));
    assert(brokenByDeno.length === 0, "no package breaks only because globalThis.Deno exists", { brokenByDeno });
    return { probed: PROBES.length, brokenByDeno, failsWithoutDenoToo: failsEitherWay };
  },
  { timeoutMs: 280_000 },
);

check("Deno members touched per package (missing = not in the seed+version/build backing)", async () => {
  if (Object.keys(results).length === 0) throw new Skip("no sniff results");
  const perPackage: Record<string, string[]> = {};
  const union: Record<string, { packages: string[]; missing: boolean }> = {};
  for (const [spec, r] of Object.entries(results)) {
    const t = r.deno?.touched ?? {};
    const keys = Object.keys(t).sort();
    if (keys.length) perPackage[spec] = keys.map((k) => `${k}${t[k]!.missing ? " (missing)" : ""} [${t[k]!.kinds.join(",")}]`);
    for (const k of keys) {
      const u = (union[k] ??= { packages: [], missing: false });
      u.packages.push(spec);
      if (t[k]!.missing) u.missing = true;
    }
  }
  const smokeDiffs = Object.fromEntries(
    Object.entries(results)
      .filter(([, r]) => r.deno?.smoke !== r.none?.smoke)
      .map(([spec, r]) => [spec, { withDeno: r.deno?.smoke, withoutDeno: r.none?.smoke }]),
  );
  return info({ membersTouched: union, perPackage, smokeDiffs, packagesTouchingDeno: Object.keys(perPackage).length });
});

await done();
