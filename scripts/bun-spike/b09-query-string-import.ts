/**
 * B9 — Swamp imports rebuilt extension bundles as `file:///…/bundle.js?h=<hash>` and expects a fresh
 * module per new query. Does Bun honor the query on file:// URLs and on path specifiers?
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assert, check, done, info, row, tmpDir } from "./lib.ts";

row("b09", "query-string dynamic import() (file:// URL vs path)");

const dir = tmpDir("b09-");

async function scenario(name: string, spec: (file: string, q: string) => string) {
  const file = join(dir, `${name}.js`);
  await Bun.write(file, "export const version = 1; export const instance = Math.random();");
  const a = await import(spec(file, "h=1"));
  const aAgain = await import(spec(file, "h=1"));
  await Bun.write(file, "export const version = 2; export const instance = Math.random();");
  const b = await import(spec(file, "h=2"));
  return {
    specifierExample: spec(file, "h=2").replace(dir, "<tmp>"),
    sameQueryCached: a === aAgain,
    newQueryFreshInstance: a !== b && a.instance !== b.instance,
    newQuerySeesRewrittenFile: b.version === 2,
    versions: [a.version, b.version],
  };
}

check("file:// URL with ?h= query", async () => {
  const r = await scenario("url", (f, q) => `${pathToFileURL(f).href}?${q}`);
  assert(r.newQueryFreshInstance && r.newQuerySeesRewrittenFile, "new query on file:// URL yields a fresh module with new contents", r);
  return r;
});

check("absolute path specifier with ?h= query", async () => {
  const r = await scenario("path", (f, q) => `${f}?${q}`);
  assert(r.newQueryFreshInstance && r.newQuerySeesRewrittenFile, "new query on a path specifier yields a fresh module with new contents", r);
  return r;
});

check("file:// URL with #fragment (alternative cache-buster)", async () => {
  const r = await scenario("frag", (f, q) => `${pathToFileURL(f).href}#${q}`);
  return info(r);
});

check("content-addressed file name (the fallback design)", async () => {
  const f1 = join(dir, "bundle-aaaa.js");
  const f2 = join(dir, "bundle-bbbb.js");
  await Bun.write(f1, "export const version = 1;");
  await Bun.write(f2, "export const version = 2;");
  const a = await import(pathToFileURL(f1).href);
  const b = await import(pathToFileURL(f2).href);
  assert(a.version === 1 && b.version === 2, "distinct names load distinct modules", { a: a.version, b: b.version });
  return { versions: [a.version, b.version] };
});

await done();
