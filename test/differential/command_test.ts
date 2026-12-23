// Deno.Command, Deno.ChildProcess, Deno.spawn*: stdio defaults, status,
// environment, cwd, errors, signals, collectors, subclassing.
//
// Children are POSIX shell commands; the suite is skipped on Windows.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
  errorShape,
} from "./_assert.ts";
import { runScript } from "./_child.ts";

const ignore = Deno.build.os === "windows";
const dec = new TextDecoder();
const enc = new TextEncoder();

function sh(script: string, options: Deno.CommandOptions = {}) {
  return new Deno.Command("sh", { args: ["-c", script], ...options });
}

Deno.test({ name: "output() collects stdout/stderr and status", ignore }, async () => {
  const out = await sh("printf out; printf err >&2; exit 3").output();
  assertEquals([out.success, out.code, out.signal], [false, 3, null]);
  assertStrictEquals(dec.decode(out.stdout), "out");
  assertStrictEquals(dec.decode(out.stderr), "err");
  assert(out.stdout instanceof Uint8Array);
});

Deno.test({ name: "outputSync() matches output()", ignore }, () => {
  const out = sh("printf hi").outputSync();
  assertEquals([out.success, out.code, out.signal, dec.decode(out.stdout)], [true, 0, null, "hi"]);
});

Deno.test({ name: "output() defaults stdin to null", ignore }, async () => {
  const out = await sh("cat; echo done").output();
  assertStrictEquals(dec.decode(out.stdout), "done\n");
});

Deno.test({ name: "unpiped outputs throw on access", ignore }, async () => {
  const out = await sh("true", { stdout: "null", stderr: "null" }).output();
  assertEquals(errorShape(() => out.stdout), ["TypeError", "Cannot get 'stdout': 'stdout' is not piped"]);
  assertEquals(errorShape(() => out.stderr), ["TypeError", "Cannot get 'stderr': 'stderr' is not piped"]);
});

Deno.test({ name: "piped stdin is rejected by output()", ignore }, () => {
  const msg = "Piped stdin is not supported for this function, use 'Deno.Command.spawn()' instead";
  assertEquals(errorShape(() => sh("true", { stdin: "piped" }).outputSync()), ["TypeError", msg]);
  assertThrows(() => sh("true", { stdin: "piped" }).output(), TypeError, msg);
});

Deno.test({ name: "a missing executable throws NotFound", ignore }, () => {
  assertEquals(errorShape(() => new Deno.Command("buno-no-such-binary").outputSync()), [
    "NotFound",
    "Failed to spawn 'buno-no-such-binary': entity not found",
  ]);
  assertThrows(() => new Deno.Command("buno-no-such-binary").spawn(), Deno.errors.NotFound);
  assertThrows(() => new Deno.Command("buno-no-such-binary").output(), Deno.errors.NotFound);
});

Deno.test({ name: "a missing cwd throws NotFound from spawn()", ignore }, () => {
  const cwd = `${Deno.cwd()}/buno-no-such-dir`;
  const [cls, msg] = errorShape(() => sh("true", { cwd }).spawn());
  assertStrictEquals(cls, "NotFound");
  assert(msg.endsWith(`: No such cwd '${cwd}'`), msg);
});

Deno.test({ name: "env, clearEnv, and Deno.env changes reach the child", ignore }, async () => {
  Deno.env.set("BUNO_DIFF_PARENT", "parent");
  try {
    const a = await sh('printf "%s|%s" "$BUNO_DIFF_PARENT" "$EXTRA"', { env: { EXTRA: "x" } }).output();
    assertStrictEquals(dec.decode(a.stdout), "parent|x");
    const b = await sh('printf "%s|%s" "$BUNO_DIFF_PARENT" "$EXTRA"').output();
    assertStrictEquals(dec.decode(b.stdout), "parent|");
    const c = await new Deno.Command("/bin/sh", {
      args: ["-c", 'printf "%s|%s" "$BUNO_DIFF_PARENT" "$EXTRA"'],
      clearEnv: true,
      env: { EXTRA: "y" },
    }).output();
    assertStrictEquals(dec.decode(c.stdout), "|y");
  } finally {
    Deno.env.delete("BUNO_DIFF_PARENT");
  }
  const d = await sh('printf "%s" "${BUNO_DIFF_PARENT-unset}"').output();
  assertStrictEquals(dec.decode(d.stdout), "unset");
});

Deno.test({ name: "cwd accepts a string or URL", ignore }, async () => {
  const dir = Deno.realPathSync(Deno.makeTempDirSync());
  try {
    const a = await sh("pwd", { cwd: dir }).output();
    assertStrictEquals(dec.decode(a.stdout).trim(), dir);
    const b = await sh("pwd", { cwd: new URL(`file://${dir}`) }).output();
    assertStrictEquals(dec.decode(b.stdout).trim(), dir);
  } finally {
    Deno.removeSync(dir);
  }
});

Deno.test({ name: "signal death reports 128 + signo", ignore }, async () => {
  const out = await sh("kill -9 $$").output();
  assertEquals([out.success, out.code, out.signal], [false, 137, "SIGKILL"]);
});

Deno.test({ name: "status is a null-prototype object", ignore }, async () => {
  const child = sh("exit 0", { stdout: "null" }).spawn();
  const status = await child.status;
  assertStrictEquals(Object.getPrototypeOf(status), null);
  assertEquals(Object.keys(status), ["success", "code", "signal"]);
});

Deno.test({ name: "spawn: piped stdin/stdout round trip and collectors", ignore }, async () => {
  const child = new Deno.Command("cat", { stdin: "piped", stdout: "piped", stderr: "null" }).spawn();
  assert(child instanceof Deno.ChildProcess);
  assert(Number.isInteger(child.pid));
  const w = child.stdin.getWriter();
  await w.write(enc.encode('{"a":'));
  await w.write(enc.encode("1}"));
  await w.close();
  assertEquals(await child.stdout.json(), { a: 1 });
  assertEquals([(await child.status).code], [0]);
  assertEquals(errorShape(() => child.stderr), ["TypeError", "Cannot get 'stderr': 'stderr' is not piped"]);
});

Deno.test({ name: "spawn: stdout.text(), bytes(), and output()", ignore }, async () => {
  const a = sh("printf abc", { stdout: "piped" }).spawn();
  assertStrictEquals(await a.stdout.text(), "abc");
  await a.status;
  const b = sh("printf xyz", { stdout: "piped" }).spawn();
  assertEquals([...(await b.stdout.bytes())], [120, 121, 122]);
  await b.status;
  const c = sh("printf o; printf e >&2", { stdout: "piped", stderr: "piped" }).spawn();
  const out = await c.output();
  assertEquals([dec.decode(out.stdout), dec.decode(out.stderr), out.code], ["o", "e", 0]);
});

// A child can open its piped output again by name: it is a pipe, not a socket.
const reopens = "echo direct; echo again > /dev/stdout; echo e1 >&2; echo e2 > /dev/stderr; echo last";
const reopened = ["direct\nagain\nlast\n", "e1\ne2\n", 0];
const shape = (o: Deno.CommandOutput) => [dec.decode(o.stdout), dec.decode(o.stderr), o.code];

Deno.test({ name: "piped output: the child can open /dev/stdout and /dev/stderr", ignore }, async () => {
  assertEquals(shape(await sh(reopens).output()), reopened);
  assertEquals(shape(sh(reopens).outputSync()), reopened);
  assertEquals(shape(await sh(reopens, { stdout: "piped", stderr: "piped" }).spawn().output()), reopened);
});

Deno.test({ name: "piped output: /proc/self/fd/1", ignore: Deno.build.os !== "linux" }, async () => {
  const script = "echo a > /proc/self/fd/1; readlink /proc/self/fd/1 /proc/self/fd/2 | sed 's/:.*//'";
  const expected = ["a\npipe\npipe\n", "", 0];
  assertEquals(shape(await sh(script).output()), expected);
  assertEquals(shape(sh(script).outputSync()), expected);
});

Deno.test({ name: "piped output: more than a pipe holds, on both streams at once", ignore }, async () => {
  const big = "head -c 1000000 /dev/zero >&2 & head -c 3000000 /dev/zero; wait; exit 4";
  const sizes = (o: Deno.CommandOutput) => [o.stdout.length, o.stderr.length, o.code, o.stdout.every((b) => b === 0)];
  assertEquals(sizes(await sh(big).output()), [3000000, 1000000, 4, true]);
  assertEquals(sizes(sh(big).outputSync()), [3000000, 1000000, 4, true]);
});

Deno.test({ name: "outputSync(): one piped stream, a signal death, a missing command", ignore }, () => {
  const out = sh("printf e >&2", { stdout: "null" }).outputSync();
  assertStrictEquals(dec.decode(out.stderr), "e");
  assertThrows(() => out.stdout, TypeError);
  const killed = sh("printf x; kill -9 $$").outputSync();
  assertEquals([killed.success, killed.code, killed.signal, dec.decode(killed.stdout)], [false, 137, "SIGKILL", "x"]);
  assertThrows(() => new Deno.Command("buno_no_such_command").outputSync(), Deno.errors.NotFound);
});

Deno.test({ name: "outputSync() works while Promise.prototype.then and array iteration are replaced", ignore }, () => {
  sh("true").outputSync(); // Loads what it needs.
  const then = Promise.prototype.then;
  const iterator = Array.prototype[Symbol.iterator];
  let got: unknown;
  Promise.prototype.then = Array.prototype[Symbol.iterator] = (() => {
    throw new Error("replaced");
  }) as never;
  try {
    const { stdout, signal } = sh("printf x; kill -9 $$").outputSync();
    got = `${stdout.length} ${signal}`;
  } catch (e) {
    got = e;
  } finally {
    Promise.prototype.then = then;
    Array.prototype[Symbol.iterator] = iterator;
  }
  assertStrictEquals(got, "1 SIGKILL");
});

Deno.test({ name: "output() and outputSync(): detached is ignored, spawn() honors it", ignore: Deno.build.os !== "linux" }, async () => {
  // The fifth field is the process group: the child's own when it is detached.
  const own = ["-c", "read -r _ _ _ _ group _ < /proc/$$/stat; [ $group = $$ ] && echo own || echo ours"];
  const command = new Deno.Command("sh", { args: own, detached: true, stdout: "piped" });
  assertStrictEquals(dec.decode(command.outputSync().stdout), "ours\n");
  assertStrictEquals(dec.decode((await command.output()).stdout), "ours\n");
  assertStrictEquals(await command.spawn().stdout.text(), "own\n");
});

Deno.test({ name: "an empty cwd is the current directory", ignore }, async () => {
  const command = new Deno.Command("pwd", { cwd: "", stdout: "piped" });
  const here = `${Deno.cwd()}\n`;
  assertStrictEquals(dec.decode(command.outputSync().stdout), here);
  assertStrictEquals(dec.decode((await command.output()).stdout), here);
  assertStrictEquals(await command.spawn().stdout.text(), here);
});

Deno.test({ name: "cancelling stdout ends a child that keeps writing", ignore }, async () => {
  const child = new Deno.Command("yes", { stdout: "piped", stderr: "null" }).spawn();
  const reader = child.stdout.getReader();
  assert((await reader.read()).value!.length > 0);
  await reader.cancel();
  assertStrictEquals((await child.status).success, false);
  // Cancelled before any read.
  const other = new Deno.Command("yes", { stdout: "piped", stderr: "null" }).spawn();
  await other.stdout.cancel();
  assertStrictEquals((await other.status).success, false);
});

Deno.test({ name: "unref() lets the process exit while the child's output is read", ignore }, async () => {
  const run = async (read: string, wait = "") => {
    const { stdout, stderr } = await runScript(`
      const child = new Deno.Command("sh", { args: ["-c", "echo first; sleep 0.5; echo second; sleep 9"], stdout: "piped", stderr: "piped" }).spawn();
      const show = ({ value }) => console.log(value === undefined ? "end" : new TextDecoder().decode(value).trim());
      ${read}
      child.unref();
      ${wait}
      console.log("main done");`);
    return stdout + stderr;
  };
  const started = performance.now();
  assertStrictEquals(await run("child.output();"), "main done\n");
  assertStrictEquals(await run("child.stderr.text();"), "main done\n");
  // Bun's own sockets, used elsewhere, hold the event loop once something was read.
  if (Deno.build.os === "linux") {
    const reader = "const reader = child.stdout.getReader(); show(await reader.read()); reader.read().then(show);";
    assertStrictEquals(await run(reader), "first\nmain done\n");
    // Output still arrives for as long as something else runs.
    const wait = "await new Promise((r) => setTimeout(r, 1000));";
    assertStrictEquals(await run(reader, wait), "first\nsecond\nmain done\n");
  }
  assert(performance.now() - started < 8000, "a child held the process");
});

Deno.test({ name: "ref() after unref() waits for the output again", ignore }, async () => {
  const { stdout } = await runScript(`
    const child = new Deno.Command("sh", { args: ["-c", "sleep 0.3; echo late"], stdout: "piped" }).spawn();
    child.stdout.text().then((text) => console.log(text.trim()));
    child.unref();
    child.ref();`);
  assertStrictEquals(stdout, "late\n");
});

Deno.test({ name: "stdout in small pieces: a byte stream reader, then text()", ignore }, async () => {
  const child = sh("printf abc; sleep 0.1; printf defg", { stdout: "piped" }).spawn();
  const reader = child.stdout.getReader({ mode: "byob" });
  let text = "";
  for (let i = 0; i < 5; i++) text += dec.decode((await reader.read(new Uint8Array(1))).value);
  reader.releaseLock();
  assertEquals([text, await child.stdout.text()], ["abcde", "fg"]);
});

Deno.test({ name: "cancelling stdout while a read waits", ignore }, async () => {
  const child = sh("sleep 0.3; echo a; echo b; echo c", { stdout: "piped" }).spawn();
  const reader = child.stdout.getReader();
  const read = reader.read();
  await reader.cancel("why");
  assertEquals(await read, { done: true, value: undefined });
  assertStrictEquals((await child.status).success, false);
});

Deno.test({ name: "kill, then kill after exit", ignore }, async () => {
  const child = sh("sleep 10", { stdout: "null", stderr: "null" }).spawn();
  child.kill();
  const status = await child.status;
  assertEquals([status.success, status.code, status.signal], [false, 143, "SIGTERM"]);
  assertEquals(errorShape(() => child.kill()), ["TypeError", "Child process has already terminated"]);
});

Deno.test({ name: "an abort signal kills the child", ignore }, async () => {
  const ac = new AbortController();
  const child = sh("sleep 10", { stdout: "null", stderr: "null", signal: ac.signal }).spawn();
  ac.abort();
  const status = await child.status;
  assertStrictEquals(status.signal, "SIGTERM");
});

Deno.test({ name: "await using disposes (kills) the child", ignore }, async () => {
  let child: Deno.ChildProcess;
  {
    await using c = sh("sleep 10", { stdout: "null", stderr: "null" }).spawn();
    child = c;
  }
  const status = await child.status;
  assertStrictEquals(status.success, false);
});

Deno.test({ name: "Command is subclassable (awaitedCommand)", ignore }, async () => {
  class Awaited extends Deno.Command {
    override async output() {
      const out = await super.output();
      return out;
    }
  }
  const out = await new Awaited("sh", { args: ["-c", "printf sub"] }).output();
  assertStrictEquals(dec.decode(out.stdout), "sub");
});

Deno.test({ name: "spawn, spawnAndWait, spawnAndWaitSync", ignore }, async () => {
  const child = Deno.spawn("sh", ["-c", "exit 0"], { stdout: "null" });
  assertStrictEquals((await child.status).success, true);
  const out = await Deno.spawnAndWait("sh", ["-c", "printf a"]);
  assertStrictEquals(dec.decode(out.stdout), "a");
  const outSync = Deno.spawnAndWaitSync("sh", { args: ["-c", "printf b"] });
  assertStrictEquals(dec.decode(outSync.stdout), "b");
  await assertRejects(async () => {
    // deno-lint-ignore no-explicit-any
    await (Deno.spawnAndWait as any)("sh", ["-c", "true"], { args: ["x"] });
  }, TypeError);
});

Deno.test({ name: "env values must be strings", ignore }, () => {
  for (
    const [value, kind] of [[undefined, "undefined"], [1, "Number"], [null, "null"], [true, "Boolean"]] as [unknown, string][]
  ) {
    const command = sh("true", { env: { KEY: value as string } });
    const expected = ["TypeError", `serde_v8 error: invalid type; expected: string, got: ${kind}`];
    assertEquals(errorShape(() => command.spawn()), expected);
    assertEquals(errorShape(() => command.outputSync()), expected);
  }
});

Deno.test({ name: "a collected stream stays locked: output() twice, text() twice", ignore }, async () => {
  const child = sh("printf x", { stdout: "piped", stderr: "piped" }).spawn();
  assertStrictEquals(dec.decode((await child.output()).stdout), "x");
  assertEquals([child.stdout.locked, child.stderr.locked], [true, true]);
  await assertRejects(() => child.output(), TypeError, "Cannot collect output: 'stdout' is locked");
  const other = sh("printf y", { stdout: "piped", stderr: "null" }).spawn();
  assertStrictEquals(await other.stdout.text(), "y");
  assertStrictEquals(other.stdout.locked, true);
  await assertRejects(() => other.stdout.text(), TypeError, "ReadableStream is locked");
  await other.status;
});

Deno.test({ name: "a relative command path is spawned, and reported, as an absolute path", ignore }, () => {
  const [name, message] = errorShape(() => new Deno.Command("./buno_no_such_command").spawn());
  assertStrictEquals(name, "NotFound");
  assert(message.startsWith(`Failed to spawn '${Deno.cwd()}/buno_no_such_command': `), message);
});

// `deno run` / `deno eval` children of Deno.execPath(): under buno that is
// bun, and buno runs such children with its polyfill and import plugin
// (src/deno_cli.ts). Same output and exit code as Deno's own children.

function denoChild(args: string[], options: Deno.CommandOptions = {}) {
  return new Deno.Command(Deno.execPath(), { args, env: { NO_COLOR: "1" }, ...options });
}

function withTempDir(fn: (dir: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const dir = Deno.realPathSync(Deno.makeTempDirSync({ prefix: "buno_deno_child_" }));
    try {
      await fn(dir);
    } finally {
      Deno.removeSync(dir, { recursive: true });
    }
  };
}

function evalFilesIn(dir: string): string[] {
  const names: string[] = [];
  for (const e of Deno.readDirSync(dir)) if (e.name.startsWith("$deno$eval")) names.push(e.name);
  return names;
}

Deno.test({
  name: "Deno.execPath() run: the child has Deno, its args and its exit code",
  ignore,
  fn: withTempDir(async (dir) => {
    Deno.writeTextFileSync(
      `${dir}/child.ts`,
      'const n: number = 5;\nconsole.log(JSON.stringify([typeof Deno, Deno.args, Deno.mainModule.endsWith("/child.ts")]));\nDeno.exit(n);\n',
    );
    const out = await denoChild(["run", "--allow-read", "--allow-env=HOME", "--quiet", `${dir}/child.ts`, "a", "b c", "-A"]).output();
    assertEquals([out.code, dec.decode(out.stdout), dec.decode(out.stderr)], [
      5,
      '["object",["a","b c","-A"],true]\n',
      "",
    ]);
    // A relative script is relative to the child's cwd; outputSync() and spawn() alike.
    const sync = denoChild(["run", "--no-check", "child.ts", "x"], { cwd: dir }).outputSync();
    assertEquals([sync.code, dec.decode(sync.stdout)], [5, '["object",["x"],true]\n']);
    const child = denoChild(["run", "-A", "child.ts"], { cwd: dir, stdout: "piped", stderr: "piped" }).spawn();
    const spawned = await child.output();
    assertEquals([spawned.code, dec.decode(spawned.stdout)], [5, '["object",[],true]\n']);
  }),
});

Deno.test({
  name: "Deno.execPath() run: the child finds deno.json from its main module's directory",
  ignore,
  fn: withTempDir(async (dir) => {
    Deno.mkdirSync(`${dir}/app`);
    Deno.writeTextFileSync(`${dir}/app/deno.json`, JSON.stringify({ imports: { mylib: "./lib.ts" } }));
    Deno.writeTextFileSync(`${dir}/app/lib.ts`, 'export const v: string = "from the import map";\n');
    Deno.writeTextFileSync(`${dir}/app/main.ts`, 'import { v } from "mylib";\nconsole.log(v);\n');
    const out = await denoChild(["run", "-A", "app/main.ts"], { cwd: dir }).output();
    assertEquals([out.code, dec.decode(out.stdout), dec.decode(out.stderr)], [0, "from the import map\n", ""]);
  }),
});

Deno.test({
  name: "Deno.execPath() eval: TypeScript module code with top-level await and Deno.args",
  ignore,
  fn: withTempDir(async (dir) => {
    const code = "const n: number = await Promise.resolve(2);\nconsole.log(JSON.stringify([n, Deno.args]));\n" +
      "if (Deno.args.length) Deno.exit(7);";
    const out = await denoChild(["eval", "-q", code, "a", "b"], { cwd: dir }).output();
    assertEquals([out.code, dec.decode(out.stdout), dec.decode(out.stderr)], [7, '[2,["a","b"]]\n', ""]);
    const sync = denoChild(["eval", code], { cwd: dir }).outputSync();
    assertEquals([sync.code, dec.decode(sync.stdout)], [0, "[2,[]]\n"]);
    const child = denoChild(["eval", code, "x"], { cwd: dir, stdout: "piped", stderr: "null" }).spawn();
    assertEquals([(await child.status).code, await child.stdout.text()], [7, '[2,["x"]]\n']);
    assertEquals(evalFilesIn(dir), []);
  }),
});

Deno.test({
  name: "Deno.execPath() eval: --print, and imports relative to the cwd",
  ignore,
  fn: withTempDir(async (dir) => {
    const printed = await denoChild(["eval", "-p", "1 + 1"], { cwd: dir }).output();
    assertEquals([printed.code, dec.decode(printed.stdout)], [0, "2\n"]);
    Deno.writeTextFileSync(`${dir}/x.ts`, 'export const v: string = "relative";\n');
    const out = await denoChild(["eval", 'import { v } from "./x.ts"; console.log(v);'], { cwd: dir }).output();
    assertEquals([out.code, dec.decode(out.stdout), dec.decode(out.stderr)], [0, "relative\n", ""]);
    assertEquals(evalFilesIn(dir), []);
  }),
});
