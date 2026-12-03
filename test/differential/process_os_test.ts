// Process, OS, signals: values, shapes, and measured error messages.

import { assert, assertEquals, assertStrictEquals, assertThrows, errorShape } from "./_assert.ts";
import { runScript } from "./_child.ts";

const unix = Deno.build.os !== "windows";

Deno.test("pid, ppid, execPath", () => {
  assert(Number.isInteger(Deno.pid) && Deno.pid > 0);
  assert(Number.isInteger(Deno.ppid) && Deno.ppid > 0);
  assert(Deno.pid !== Deno.ppid);
  const exe = Deno.execPath();
  assert(exe.length > 0);
  assert(Deno.statSync(exe).isFile, exe);
});

Deno.test("cwd and chdir (string and URL)", () => {
  const original = Deno.cwd();
  const dir = Deno.realPathSync(Deno.makeTempDirSync());
  try {
    Deno.chdir(dir);
    assertStrictEquals(Deno.cwd(), dir);
    Deno.chdir(original);
    Deno.chdir(new URL(`file://${unix ? "" : "/"}${dir.replaceAll("\\", "/")}`));
    assertStrictEquals(Deno.cwd(), dir);
  } finally {
    Deno.chdir(original);
    Deno.removeSync(dir);
  }
  assertStrictEquals(Deno.cwd(), original);
});

Deno.test("chdir to a missing directory throws NotFound with the op and path", () => {
  const missing = `${Deno.cwd()}/buno-no-such-dir`;
  if (unix) {
    assertEquals(errorShape(() => Deno.chdir(missing)), [
      "NotFound",
      `No such file or directory (os error 2): chdir '${missing}'`,
    ]);
  } else {
    assertThrows(() => Deno.chdir(missing), Deno.errors.NotFound);
  }
});

Deno.test("exitCode: default, assignment, validation", () => {
  assertStrictEquals(Deno.exitCode, 0);
  try {
    Deno.exitCode = 3;
    assertStrictEquals(Deno.exitCode, 3);
    // deno-lint-ignore no-explicit-any
    assertEquals(errorShape(() => (Deno.exitCode = "a" as any)), [
      "TypeError",
      "Exit code must be a number, got: a (string)",
    ]);
    assertStrictEquals(Deno.exitCode, 3);
    assertEquals(errorShape(() => (Deno.exitCode = 1.5))[0], "RangeError");
  } finally {
    Deno.exitCode = 0;
  }
  assertStrictEquals(Deno.exitCode, 0);
});

Deno.test("Deno.exit uses exitCode when no code is given", async () => {
  const r = await runScript(`Deno.exitCode = 7; Deno.exit();`);
  assertStrictEquals(r.code, 7);
  const r2 = await runScript(`Deno.exitCode = 7; Deno.exit(2);`);
  assertStrictEquals(r2.code, 2);
  const r3 = await runScript(`Deno.exitCode = 5;`);
  assertStrictEquals(r3.code, 5);
});

Deno.test({ name: "uid, gid, umask", ignore: !unix }, () => {
  assert(Number.isInteger(Deno.uid()));
  assert(Number.isInteger(Deno.gid()));
  const prev = Deno.umask(0o027);
  try {
    assertStrictEquals(Deno.umask(), 0o027);
  } finally {
    Deno.umask(prev);
  }
});

Deno.test("kill: invalid signal and missing process", () => {
  assertEquals(errorShape(() => Deno.kill(Deno.pid, "SIGFOO" as Deno.Signal)), ["TypeError", "Invalid signal: SIGFOO"]);
  if (unix) {
    assertEquals(errorShape(() => Deno.kill(2 ** 22 - 3, "SIGTERM")), ["NotFound", "ESRCH: No such process"]);
    Deno.kill(Deno.pid, 0 as unknown as Deno.Signal);
  }
});

Deno.test({ name: "signal listeners: forbidden signals", ignore: !unix }, () => {
  for (const sig of ["SIGKILL", "SIGSTOP", "SIGILL", "SIGFPE", "SIGSEGV"] as const) {
    assertEquals(errorShape(() => Deno.addSignalListener(sig, () => {})), [
      "TypeError",
      `Binding to signal '${sig}' is not allowed`,
    ]);
  }
  assertEquals(errorShape(() => Deno.addSignalListener("SIGFOO" as Deno.Signal, () => {})), [
    "TypeError",
    "Invalid signal: SIGFOO",
  ]);
});

Deno.test({ name: "signal listeners receive signals and can be removed", ignore: !unix }, async () => {
  let calls = 0;
  let args = -1;
  const listener = (...a: unknown[]) => {
    calls++;
    args = a.length;
  };
  Deno.addSignalListener("SIGUSR2", listener);
  try {
    Deno.kill(Deno.pid, "SIGUSR2");
    for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assertStrictEquals(calls, 1);
    assertStrictEquals(args, 0, "listeners are called with no arguments");
  } finally {
    Deno.removeSignalListener("SIGUSR2", listener);
  }
  // Removing an unregistered listener is a no-op.
  Deno.removeSignalListener("SIGUSR2", listener);
});

Deno.test("hostname, osRelease, osUptime, loadavg", () => {
  assert(Deno.hostname().length > 0);
  assert(Deno.osRelease().length > 0);
  const up = Deno.osUptime();
  assert(Number.isInteger(up) && up > 0, String(up));
  const la = Deno.loadavg();
  assertStrictEquals(la.length, 3);
  assert(la.every((n) => typeof n === "number" && n >= 0));
});

Deno.test("networkInterfaces is a flat array with Deno's keys", () => {
  const list = Deno.networkInterfaces();
  assert(Array.isArray(list) && list.length > 0);
  for (const ni of list) {
    assertEquals(Object.keys(ni), ["family", "name", "address", "netmask", "scopeid", "cidr", "mac"]);
    assert(ni.family === "IPv4" || ni.family === "IPv6");
    if (ni.family === "IPv4") assertStrictEquals(ni.scopeid, null);
  }
  assert(list.some((ni) => ni.address === "127.0.0.1" || ni.address === "::1"));
});

Deno.test("memoryUsage and systemMemoryInfo shapes", () => {
  const m = Deno.memoryUsage();
  assertEquals(Object.keys(m), ["rss", "heapTotal", "heapUsed", "external"]);
  assert(m.rss > 0);
  const s = Deno.systemMemoryInfo();
  assertEquals(Object.keys(s), ["total", "free", "available", "buffers", "cached", "swapTotal", "swapFree"]);
  assert(s.total > 0 && s.total >= s.free);
});

Deno.test("args and mainModule types", () => {
  assert(Array.isArray(Deno.args));
  assert(Deno.args.every((a) => typeof a === "string"));
  assertStrictEquals(typeof Deno.mainModule, "string");
});

Deno.test("args and mainModule in a script", async () => {
  const r = await runScript(
    `console.log(JSON.stringify(Deno.args)); console.log(Deno.mainModule.startsWith("file://") && Deno.mainModule.endsWith("/script.ts"));`,
  );
  // runScript passes no script arguments.
  assertStrictEquals(r.stdout, "[]\ntrue\n");
});
