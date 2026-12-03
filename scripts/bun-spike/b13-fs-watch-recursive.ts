/**
 * B13 — fs.watch({ recursive: true }) detects create/modify/remove in nested directories
 * (backing for Deno.watchFs). Bun has open bugs about dropped events during bursts.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { assert, check, done, info, row, sleep, tmpDir } from "./lib.ts";

row("b13", "fs.watch recursive (create/modify/remove in nested dirs)");

interface Ev {
  type: string;
  file: string;
  t: number;
}

function watchDir(dir: string) {
  const events: Ev[] = [];
  const t0 = performance.now();
  const w = watch(dir, { recursive: true }, (type, filename) => {
    events.push({ type, file: String(filename ?? "").split(sep).join("/"), t: Math.round(performance.now() - t0) });
  });
  return { events, close: () => w.close() };
}

const seenFor = (events: Ev[], rel: string) => events.filter((e) => e.file === rel || e.file.endsWith(`/${rel}`) || e.file === rel.split("/").pop());

check("nested create / modify / remove / rename", async () => {
  const dir = tmpDir("b13-");
  mkdirSync(join(dir, "pre", "deep"), { recursive: true });
  const w = watchDir(dir);
  await sleep(300);
  // create in a directory that existed before watching
  writeFileSync(join(dir, "pre", "deep", "a.txt"), "1");
  await sleep(300);
  // create a new nested directory, then a file inside it
  mkdirSync(join(dir, "new", "inner"), { recursive: true });
  await sleep(300);
  writeFileSync(join(dir, "new", "inner", "b.txt"), "1");
  await sleep(300);
  appendFileSync(join(dir, "pre", "deep", "a.txt"), "2");
  await sleep(300);
  renameSync(join(dir, "pre", "deep", "a.txt"), join(dir, "pre", "deep", "a2.txt"));
  await sleep(300);
  rmSync(join(dir, "new", "inner", "b.txt"));
  await sleep(500);
  w.close();
  const steps = {
    createInPreexistingNestedDir: seenFor(w.events, "pre/deep/a.txt").length > 0,
    createDirTree: seenFor(w.events, "new").length > 0 || seenFor(w.events, "new/inner").length > 0,
    createInNewNestedDir: seenFor(w.events, "new/inner/b.txt").length > 0,
    modify: seenFor(w.events, "pre/deep/a.txt").filter((e) => e.type === "change").length > 0,
    renameTarget: seenFor(w.events, "pre/deep/a2.txt").length > 0,
    remove: seenFor(w.events, "new/inner/b.txt").filter((e) => e.type === "rename").length >= 2, // create + remove
  };
  const missing = Object.entries(steps)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  assert(missing.length === 0, `all operations reported (missing: ${missing.join(", ")})`, { steps, events: w.events });
  return { steps, filenamesAreRelative: w.events.every((e) => !e.file.startsWith("/")), events: w.events };
});

check("burst: 200 files created quickly in a nested dir", async () => {
  const dir = tmpDir("b13-burst-");
  mkdirSync(join(dir, "x", "y"), { recursive: true });
  const w = watchDir(dir);
  await sleep(300);
  const N = 200;
  for (let i = 0; i < N; i++) writeFileSync(join(dir, "x", "y", `f${i}.txt`), String(i));
  await sleep(1500);
  w.close();
  const distinct = new Set(w.events.map((e) => e.file.split("/").pop()));
  const reported = [...Array(N).keys()].filter((i) => distinct.has(`f${i}.txt`)).length;
  return info({ created: N, filesReported: reported, totalEvents: w.events.length, note: "Deno.watchFs consumers in Swamp debounce and rescan; drops are tolerated if reported" });
});

await done();
