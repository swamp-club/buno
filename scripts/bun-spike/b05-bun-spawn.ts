/**
 * B5 — Bun.spawn behaviors needed for Deno.Command / ChildProcess.
 *  - detached child outliving its parent (Swamp telemetry sender, Litestream supervisor)
 *  - exit status after signal death
 *  - pre-aborted AbortSignal (compare with Deno's measured behavior, recorded in the check)
 */
import { join } from "node:path";
import { assert, check, done, info, platform, row, runBun, sleep, Skip, tmpDir } from "./lib.ts";

row("b05", "Bun.spawn (detached, signal exit status, pre-aborted signal)");

const dir = tmpDir("b05-");
const sleeper = [process.execPath, "-e", "setTimeout(() => {}, 60_000)"];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

check(
  "detached child outlives its parent",
  async () => {
    const pidFile = join(dir, "grandchild.pid");
    const intermediate = join(dir, "intermediate.ts");
    await Bun.write(
      intermediate,
      `const p = Bun.spawn(${JSON.stringify(sleeper)}, { detached: true, stdio: ["ignore", "ignore", "ignore"] });
       p.unref();
       await Bun.write(${JSON.stringify(pidFile)}, String(p.pid));
       process.exit(0);`,
    );
    const r = await runBun([intermediate], { timeoutMs: 10_000 });
    assert(r.exitCode === 0, "intermediate exited cleanly", r);
    const pid = Number(await Bun.file(pidFile).text());
    await sleep(500);
    const survived = alive(pid);
    let pgid: string | undefined;
    if (!platform.windows) {
      const ps = Bun.spawnSync(["ps", "-o", "pgid=,sid=", "-p", String(pid)]);
      pgid = ps.stdout.toString().trim();
    }
    if (survived) process.kill(pid, "SIGKILL");
    assert(survived, "detached grandchild still running after parent exit", { pid });
    return { pid, survived, intermediateExitMs: r.ms, pgidSid: pgid, ownProcessGroup: pgid ? pgid.split(/\s+/)[0] === String(pid) : undefined };
  },
  { timeoutMs: 20_000 },
);

check("non-detached child is killed with its parent? (observation)", async () => {
  const pidFile = join(dir, "attached.pid");
  const intermediate = join(dir, "attached.ts");
  await Bun.write(
    intermediate,
    `const p = Bun.spawn(${JSON.stringify(sleeper)}, { stdio: ["ignore", "ignore", "ignore"] });
     await Bun.write(${JSON.stringify(pidFile)}, String(p.pid));
     process.exit(0);`,
  );
  await runBun([intermediate], { timeoutMs: 10_000 });
  const pid = Number(await Bun.file(pidFile).text());
  await sleep(500);
  const survived = alive(pid);
  if (survived) process.kill(pid, "SIGKILL");
  return info({ attachedChildSurvivesParentExit: survived });
});

check("exit status after signal death", async () => {
  if (platform.windows) throw new Skip("platform: POSIX signals");
  const p = Bun.spawn(sleeper, { stdio: ["ignore", "ignore", "ignore"] });
  await sleep(200);
  p.kill("SIGTERM");
  const exited = await p.exited;
  const r = { exitedValue: exited, exitCode: p.exitCode, signalCode: p.signalCode, killed: p.killed };
  const k = Bun.spawn(sleeper, { stdio: ["ignore", "ignore", "ignore"] });
  await sleep(200);
  k.kill(9);
  const kExited = await k.exited;
  const sync = Bun.spawnSync([process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"]);
  assert(p.signalCode === "SIGTERM", "signalCode reports SIGTERM", r);
  return {
    sigterm: r,
    sigkill: { exitedValue: kExited, exitCode: k.exitCode, signalCode: k.signalCode },
    spawnSyncSelfTerm: { exitCode: sync.exitCode, signalCode: sync.signalCode, success: sync.success },
    note: "Deno ChildProcess.status → { success:false, code: 128+signo, signal: 'SIGTERM' }; shim derives code from signalCode",
  };
});

check("pre-aborted AbortSignal", async () => {
  const signal = AbortSignal.abort();
  let syncThrow: string | null = null;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    proc = Bun.spawn(sleeper, { signal, stdio: ["ignore", "ignore", "ignore"] });
  } catch (e) {
    syncThrow = `${(e as Error).name}: ${(e as Error).message}`;
  }
  let afterSpawn: unknown = null;
  if (proc) {
    const exited = await Promise.race([proc.exited, sleep(3000).then(() => "still running")]);
    afterSpawn = { exited, exitCode: proc.exitCode, signalCode: proc.signalCode, killed: proc.killed };
    if (exited === "still running") proc.kill("SIGKILL");
  }
  // abort while running
  const ac = new AbortController();
  const running = Bun.spawn(sleeper, { signal: ac.signal, stdio: ["ignore", "ignore", "ignore"] });
  await sleep(200);
  ac.abort();
  const runningExit = await Promise.race([running.exited, sleep(3000).then(() => "still running")]);
  return info({
    preAborted: syncThrow ? { threwSynchronously: syncThrow } : { spawned: afterSpawn },
    abortWhileRunning: { exited: runningExit, signalCode: running.signalCode },
    // Measured on Deno 2.9.8 (Linux): with an already-aborted signal, Command#spawn() starts the child and
    // ignores the signal (status { success: true, code: 0 }); Command#output() starts it and kills it with
    // SIGTERM ({ code: 143, signal: "SIGTERM" }). Neither throws.
    denoBaseline: { spawn: "ignores pre-aborted signal, child runs to completion", output: "child killed: code 143, signal SIGTERM" },
    note: syncThrow
      ? "Bun throws synchronously; the shim must catch it and emulate Deno (spawn then kill, never throw)"
      : "Bun does not throw; compare the spawned child's fate above with the Deno baseline",
  });
});

await done();
