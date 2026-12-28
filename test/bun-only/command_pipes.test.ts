// The pipes buno gives a child on Linux (src/pipe.ts): descriptors are closed
// again (and not too early), unref() still lets the process exit, and
// outputSync() falls back to Bun.spawnSync in a long loop.

import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const linux = process.platform === "linux";

/** Runs `code` in its own process, so other tests' descriptors do not count. */
async function run(code: string) {
  const p = Bun.spawn([process.execPath, "--preload", join(repo, "src/polyfill.ts"), "-e", code], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, exit };
}

const prelude = `
  import { readdirSync, readlinkSync } from "node:fs";
  const open = () => readdirSync("/proc/self/fd").length;
  const pipes = () => readdirSync("/proc/self/fd").filter((f) => { try { return readlinkSync("/proc/self/fd/" + f).startsWith("pipe:"); } catch { return false; } }).length;
  const sh = (s, o) => new Deno.Command("sh", { args: ["-c", s], ...o });
  await sh("true").output();
  Bun.spawnSync(["true"]); // Its own event loop's descriptors stay open.
  await Bun.sleep(20);
`;

describe.skipIf(!linux)("child output pipes", () => {
  test("are closed after output(), a read to the end, a cancel, and a failed spawn", async () => {
    const r = await run(`${prelude}
      const before = pipes();
      const got = [];
      // Bun closes its duplicate of a descriptor on another thread, a moment after the read ends.
      const check = async (name) => { for (let i = 0; i < 50 && pipes() > before; i++) await Bun.sleep(10); got.push([name, pipes() - before]); };
      for (let i = 0; i < 20; i++) await sh("echo a; echo b >&2").output();
      await check("output");
      for (let i = 0; i < 20; i++) { const c = sh("echo a", { stdout: "piped" }).spawn(); await c.stdout.text(); await c.status; }
      await check("text");
      for (let i = 0; i < 20; i++) { const c = sh("echo a", { stdout: "piped" }).spawn(); await c.stdout.cancel(); await c.status; }
      await check("cancel");
      for (let i = 0; i < 20; i++) { try { new Deno.Command("/no/such/command").outputSync(); } catch {} try { new Deno.Command("/no/such/command").output(); } catch {} }
      await check("failed");
      for (let i = 0; i < 20; i++) for (const m of ["output", "outputSync"]) { try { sh("true", { stdin: "bogus" })[m](); } catch {} }
      await check("invalid option");
      let threw = 0;
      const piped = { stdin: "piped", stdout: "piped", stderr: "piped" };
      for (let i = 0; i < 20; i++) for (const c of [new Deno.Command("/no/such/command", piped), sh("true", { ...piped, stdin: "bogus" })]) { try { c.spawn(); } catch { threw++; } }
      await check("failed spawn(), " + threw);
      for (let i = 0; i < 20; i++) sh("echo a").outputSync();
      await check("sync");
      console.log(JSON.stringify(got));`);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([["output", 0], ["text", 0], ["cancel", 0], ["failed", 0], ["invalid option", 0], ["failed spawn(), 40", 0], ["sync", 0]]);
  });

  // The first reader in a process takes some milliseconds. Made after the
  // child was spawned, one that exited within them (ssh, for a host it cannot
  // resolve) was gone before the caller had its stdin: BrokenPipe.
  test("are being read before spawn() starts the child", async () => {
    const r = await run(`
      const { Readable } = require("node:stream");
      const calls = [];
      const { fromWeb } = Readable;
      Readable.fromWeb = (...args) => (calls.push("reader"), fromWeb(...args));
      const { spawn } = Bun;
      Bun.spawn = (...args) => (calls.push("spawn"), spawn(...args));
      const c = new Deno.Command("cat", { stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
      const w = c.stdin.getWriter();
      await w.write(new TextEncoder().encode("hello"));
      await w.close();
      console.log(JSON.stringify([calls, new TextDecoder().decode((await c.output()).stdout)]));`);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([["reader", "reader", "spawn"], "hello"]);
  });

  test("are closed when the child ends, though nobody has read its output yet", async () => {
    const r = await run(`${prelude}
      const before = pipes();
      const children = [];
      for (let i = 0; i < 20; i++) { const c = sh("echo a; echo b >&2", { stdout: "piped", stderr: "piped" }).spawn(); children.push(c); await c.status; }
      for (let i = 0; i < 50 && pipes() > before; i++) await Bun.sleep(10);
      console.log(JSON.stringify([pipes() - before, await children[0].stdout.text(), await children[1].stderr.text()]));`);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([0, "a\n", "b\n"]);
  });

  test("a background writer is not killed once nobody can read its output, and its pipes are closed", async () => {
    // It outlives the child, whose ChildProcess is then collected. 300 KB is more than a pipe holds.
    const r = await run(`${prelude}
      const dir = Deno.makeTempDirSync();
      const before = pipes();
      const start = async (i) => {
        const c = sh("{ sh -c 'echo a; sleep 0.4; head -c 300000 /dev/zero; echo b >&2'; echo $? > " + dir + "/" + i + "; } &", { stdout: "piped", stderr: "piped" }).spawn();
        if (i % 2) { const reader = c.stdout.getReader(); await reader.read(); reader.releaseLock(); }
        await c.status;
      };
      for (let i = 0; i < 10; i++) await start(i);
      for (let i = 0; i < 10; i++) { Bun.gc(true); await Bun.sleep(5); }
      await Bun.sleep(500);
      for (let i = 0; i < 100 && (readdirSync(dir).length < 10 || pipes() > before); i++) { Bun.gc(true); await Bun.sleep(10); }
      const codes = readdirSync(dir).map((f) => Deno.readTextFileSync(dir + "/" + f).trim());
      Deno.removeSync(dir, { recursive: true });
      console.log(JSON.stringify([codes, pipes() - before]));`);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([Array(10).fill("0"), 0]);
  });

  test("a terminated Worker leaves none open", async () => {
    const r = await run(`${prelude}
      const code = \`
        globalThis.children = [1, 2, 3, 4].map(() => new Deno.Command("sleep", { args: ["1"], stdout: "piped", stderr: "piped" }).spawn());
        postMessage("up");
      \`;
      const url = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
      const before = pipes();
      const worker = new Worker(url, { type: "module" });
      await new Promise((r, reject) => { worker.onmessage = r; worker.onerror = (e) => reject(e.message); });
      const during = pipes() - before;
      worker.terminate();
      for (let i = 0; i < 50 && pipes() > before; i++) await Bun.sleep(10);
      console.log(JSON.stringify([during, pipes() - before]));
      process.exit(0);`);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([8, 0]);
  });

  test("are read when the process has no descriptor left", async () => {
    const code = `
      import { closeSync, openSync } from "node:fs";
      const child = new Deno.Command("sh", { args: ["-c", "echo a; sleep 0.1; echo b; echo c >&2"], stdout: "piped", stderr: "piped" }).spawn();
      const files = [];
      try { for (;;) files.push(openSync("/dev/null")); } catch {}
      const got = [await child.stdout.text().catch(String), await child.stderr.text().catch(String)];
      files.forEach((f) => closeSync(f));
      console.log(JSON.stringify([...got, (await child.status).code]));`;
    const p = Bun.spawn(["sh", "-c", 'ulimit -n 100; exec "$@"', "sh", process.execPath, "--preload", join(repo, "src/polyfill.ts"), "-e", code], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect([stdout, stderr]).toEqual([`["a\\nb\\n","c\\n",0]\n`, ""]);
  });

  test("do not take the place of a closed stdin, which Bun would not read as a pipe", async () => {
    // `prelude` has loaded all that a command needs; those files could take descriptor 0 too.
    const r = await run(`${prelude}
      require("node:fs").closeSync(0);
      const child = sh("echo a; sleep 0.1; echo b", { stdin: "null", stdout: "piped" }).spawn();
      console.log(JSON.stringify(await Promise.race([child.stdout.text(), Bun.sleep(3000).then(() => "hangs")])));
      process.exit(0);`);
    expect(r).toEqual({ stdout: `"a\\nb\\n"\n`, stderr: "", exit: 0 });
  });

  test("outputSync() in a long loop holds a bounded number of descriptors and stays right", async () => {
    const r = await run(`${prelude}
      const before = open();
      let wrong = 0, most = 0;
      for (let i = 0; i < 400; i++) {
        const o = sh("echo " + i + "; exit " + (i % 7)).outputSync();
        if (new TextDecoder().decode(o.stdout) !== i + "\\n" || o.code !== i % 7) wrong++;
        most = Math.max(most, open() - before);
      }
      await Bun.sleep(50);
      console.log(JSON.stringify({ wrong, bounded: most <= 140, after: open() - before }));`);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({ wrong: 0, bounded: true, after: 0 });
  });

  test("a stream being read holds one descriptor", async () => {
    const r = await run(`${prelude}
      const before = pipes();
      const running = Array.from({ length: 10 }, () => sh("sleep 0.5; echo a; echo b >&2").output());
      await Bun.sleep(100);
      const held = pipes() - before;
      const texts = (await Promise.all(running)).map((o) => new TextDecoder().decode(o.stdout) + new TextDecoder().decode(o.stderr));
      console.log(JSON.stringify([held, new Set(texts).size, texts[0]]));`);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([20, 1, "a\nb\n"]);
  });

  // bash, not sh: dash (Ubuntu's sh) does not pass an ignored SIGCHLD on.
  test.skipIf(!Bun.which("bash"))("outputSync() where the system reaps children throws an error that can be caught", async () => {
    const code = `
      try { new Deno.Command("true").outputSync(); } catch (e) { console.log(e.message); }
      await Bun.sleep(50);
      console.log("still here");`;
    const p = Bun.spawn(["bash", "-c", `trap '' CHLD; exec "$@"`, "bash", process.execPath, "--preload", join(repo, "src/polyfill.ts"), "-e", code], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect([stdout, stderr]).toEqual(["No child processes (os error 10)\nstill here\n", ""]);
  });

  test("outputSync() in a long loop does not run out of a low descriptor limit", async () => {
    const code = `
      let right = 0;
      for (let i = 0; i < 150; i++) if (new Deno.Command("echo", { args: ["a"] }).outputSync().stdout.length === 2) right++;
      console.log(right);`;
    const p = Bun.spawn(["sh", "-c", 'ulimit -n 100; exec "$@"', "sh", process.execPath, "--preload", join(repo, "src/polyfill.ts"), "-e", code], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect([stdout, stderr]).toEqual(["150\n", ""]);
  });

  test("unref() lets the process exit while the child runs", async () => {
    const start = performance.now();
    const r = await run(`${prelude}
      const c = sh("sleep 5", { stdout: "piped", stderr: "piped" }).spawn();
      c.unref();
      console.log("done");`);
    expect(r).toEqual({ stdout: "done\n", stderr: "", exit: 0 });
    expect(performance.now() - start).toBeLessThan(4000);
  });

  test("a child does not inherit the pipes of another", async () => {
    const r = await run(`${prelude}
      const a = sh("sleep 1", { stdout: "piped", stderr: "piped" }).spawn();
      const o = await sh("ls /proc/self/fd | wc -l").output();
      console.log(Number(new TextDecoder().decode(o.stdout)));
      a.kill();
      await a.status;`);
    expect(r.stderr).toBe("");
    // 0, 1, 2 and the directory ls reads.
    expect(Number(r.stdout)).toBe(4);
  });
});
