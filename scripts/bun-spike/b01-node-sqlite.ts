/**
 * B1 — `node:sqlite` covers Swamp datastore v3's usage.
 * Modeled on ../swamp/src/infrastructure/datastore_v3/* and persistence/catalog_store.ts.
 */
import { existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { assert, check, done, errMsg, info, row, tmpDir } from "./lib.ts";

row("b01", "node:sqlite (Swamp datastore v3 surface)");

const dir = tmpDir("b01-");
const dbPath = join(dir, "commits.db");

function sqliteError(fn: () => unknown): { message: string; code: unknown; errcode: unknown; errstr: unknown } | null {
  try {
    fn();
    return null;
  } catch (e) {
    const err = e as { message: string; code?: unknown; errcode?: unknown; errstr?: unknown };
    return { message: err.message, code: err.code, errcode: err.errcode, errstr: err.errstr };
  }
}

check("open + multi-statement exec (trigger, upsert)", () => {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT, op TEXT);
    CREATE TRIGGER kv_ins AFTER INSERT ON kv BEGIN
      INSERT INTO log (k, op) VALUES (NEW.k, 'ins');
    END;
    CREATE TRIGGER kv_upd AFTER UPDATE ON kv BEGIN
      INSERT INTO log (k, op) VALUES (NEW.k, 'upd');
    END;
    INSERT INTO kv (k, v) VALUES ('a', '1');
    INSERT INTO kv (k, v) VALUES ('a', '2') ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated = updated + 1;
  `);
  const kv = db.prepare("SELECT k, v, updated FROM kv").all();
  const log = db.prepare("SELECT op FROM log ORDER BY id").all().map((r) => (r as { op: string }).op);
  db.close();
  assert(JSON.stringify(kv) === JSON.stringify([{ k: "a", v: "2", updated: 1 }]), "upsert result", kv);
  assert(log.join(",") === "ins,upd", "trigger log", log);
  return { kv, log };
});

check("PRAGMAs used by Swamp", () => {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout=5000");
  const busy = db.prepare("PRAGMA busy_timeout").get() as Record<string, unknown>;
  const before = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string } | undefined;
  if (before?.journal_mode !== "wal") db.exec("PRAGMA journal_mode=WAL");
  const after = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
  db.exec("PRAGMA synchronous=FULL");
  const syncFull = db.prepare("PRAGMA synchronous").get();
  db.exec("PRAGMA synchronous=NORMAL");
  const syncNormal = db.prepare("PRAGMA synchronous").get();
  db.exec("PRAGMA wal_autocheckpoint=0");
  const autockpt = db.prepare("PRAGMA wal_autocheckpoint").get();
  const ckpt = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  const uv0 = db.prepare("PRAGMA user_version").get() as { user_version: number };
  db.exec(`PRAGMA user_version=${uv0.user_version + 7}`);
  const uv1 = db.prepare("PRAGMA user_version").get() as { user_version: number };
  db.exec("PRAGMA temp_store=MEMORY");
  const tableInfo = db.prepare("PRAGMA table_info(kv)").all().map((r) => (r as { name: string }).name);
  const tvf = db.prepare("SELECT name FROM pragma_table_info('kv')").all().map((r) => (r as { name: string }).name);
  const integrity = db.prepare("PRAGMA integrity_check").all();
  const quick = db.prepare("PRAGMA quick_check").get();
  const pages = db.prepare("PRAGMA page_count").get();
  db.close();
  assert(after.journal_mode === "wal", "journal_mode=WAL", after);
  assert(uv1.user_version === uv0.user_version + 7, "user_version round trip", { uv0, uv1 });
  assert(tableInfo.join(",") === "k,v,updated" && tvf.join(",") === "k,v,updated", "table_info", { tableInfo, tvf });
  assert(JSON.stringify(integrity) === JSON.stringify([{ integrity_check: "ok" }]), "integrity_check", integrity);
  return { busy, before, after, syncFull, syncNormal, autockpt, ckpt, uv0, uv1, quick, pages };
});

check("transactions, savepoints, isTransaction", () => {
  const db = new DatabaseSync(dbPath);
  const states: Record<string, boolean> = {};
  states.idle = db.isTransaction;
  db.exec("BEGIN IMMEDIATE");
  states.afterBeginImmediate = db.isTransaction;
  db.exec("INSERT INTO kv (k, v) VALUES ('tx1', 'x')");
  db.exec("SAVEPOINT group_commit");
  db.exec("INSERT INTO kv (k, v) VALUES ('sp1', 'x')");
  db.exec("ROLLBACK TO group_commit");
  db.exec("RELEASE group_commit");
  states.afterRelease = db.isTransaction;
  db.exec("COMMIT");
  states.afterCommit = db.isTransaction;
  db.exec("BEGIN");
  db.exec("INSERT INTO kv (k, v) VALUES ('tx2', 'x')");
  db.exec("ROLLBACK");
  states.afterRollback = db.isTransaction;
  const keys = db.prepare("SELECT k FROM kv ORDER BY k").all().map((r) => (r as { k: string }).k);
  db.close();
  assert(!states.idle && states.afterBeginImmediate && states.afterRelease && !states.afterCommit && !states.afterRollback, "isTransaction states", states);
  assert(keys.includes("tx1") && !keys.includes("sp1") && !keys.includes("tx2"), "savepoint/rollback effects", keys);
  return { states, keys };
});

check("statement API: cached reuse, run/get/all/iterate", () => {
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE seq (id INTEGER PRIMARY KEY AUTOINCREMENT, ns TEXT, part TEXT, txn TEXT)");
  const insert = db.prepare("INSERT INTO seq (ns, part, txn) VALUES (?, ?, ?)");
  const results = [insert.run("n", "p", "t1"), insert.run("n", "p", "t2"), insert.run("n", "q", "t3")];
  const byNumbered = db.prepare("SELECT id FROM seq WHERE ns = ?1 AND (part = ?2 OR txn = ?2 OR ?1 = 'x')");
  const numbered = byNumbered.all("n", "p");
  const none = db.prepare("SELECT id AS seq FROM seq WHERE txn = ?").get("missing") as { seq?: number } | undefined;
  const iterated: unknown[] = [];
  for (const r of db.prepare("SELECT txn FROM seq WHERE ns = ? ORDER BY id").iterate("n")) iterated.push((r as { txn: string }).txn);
  db.close();
  const r0 = results[0]!;
  assert("changes" in r0 && "lastInsertRowid" in r0, "run() result shape", r0);
  assert(none === undefined, "get() on no row returns undefined", none);
  assert(numbered.length === 2, "?1/?2 reuse", numbered);
  assert(iterated.join(",") === "t1,t2,t3", "iterate()", iterated);
  return {
    runResults: results,
    changesType: typeof r0.changes,
    lastInsertRowidType: typeof r0.lastInsertRowid,
    numbered,
    getNoRow: none ?? "undefined",
    seqFallback: (none as { seq?: number } | undefined)?.seq ?? 0,
  };
});

check("setReadBigInts + bigint round trip (> 2^53)", () => {
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE big (id INTEGER PRIMARY KEY, n INTEGER)");
  const big = 2n ** 62n + 12345n;
  db.prepare("INSERT INTO big (id, n) VALUES (?, ?)").run(1, big);
  const plain = db.prepare("SELECT n FROM big WHERE id = 1");
  const plainErr = sqliteError(() => plain.get());
  const sel = db.prepare("SELECT id, n FROM big");
  sel.setReadBigInts(true);
  const rows = sel.all() as { id: bigint; n: bigint }[];
  // Rebind the bigints read back (Swamp's row-copy path).
  const ins = db.prepare("INSERT INTO big (id, n) VALUES (?, ?)");
  ins.run(rows[0]!.id + 1n, rows[0]!.n);
  const copy = db.prepare("SELECT n FROM big WHERE id = 2");
  copy.setReadBigInts(true);
  const copied = (copy.get() as { n: bigint }).n;
  db.close();
  assert(typeof rows[0]!.n === "bigint" && rows[0]!.n === big, "read bigints", rows);
  assert(copied === big, "bigint rebind round trip", copied);
  return { idType: typeof rows[0]!.id, value: rows[0]!.n, readWithoutBigInts: plainErr ?? "no error (value lost precision?)" };
});

check("bind null/number/bigint/string/Uint8Array; BLOB read back", () => {
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE vals (a, b, c, d, e)");
  const blob = new Uint8Array([0, 1, 2, 250, 255]);
  db.prepare("INSERT INTO vals VALUES (?, ?, ?, ?, ?)").run(null, 1.5, 42n, "s", blob);
  const r = db.prepare("SELECT a, b, c, d, e, typeof(e) AS te, randomblob(16) AS rb FROM vals").get() as Record<string, unknown>;
  db.close();
  const e = r.e as Uint8Array;
  assert(r.a === null && r.b === 1.5 && r.c === 42 && r.d === "s", "scalar round trip", r);
  assert(e instanceof Uint8Array && Array.from(e).join(",") === "0,1,2,250,255", "BLOB as Uint8Array", { ctor: (r.e as object)?.constructor?.name });
  return { blobCtor: e.constructor.name, typeofE: r.te, randomblobCtor: (r.rb as object).constructor.name };
});

check("error shape (errcode, code, message)", () => {
  const db = new DatabaseSync(dbPath);
  const syntax = sqliteError(() => db.exec("SELEC nope"));
  const constraint = sqliteError(() => db.exec("INSERT INTO kv (k, v) VALUES ('a', NULL)"));
  const prepConstraint = sqliteError(() => db.prepare("INSERT INTO kv (k, v) VALUES (?, NULL)").run("z"));
  db.close();
  let ro: DatabaseSync;
  try {
    ro = new DatabaseSync(dbPath, { readOnly: true });
  } catch (e) {
    // macOS CI (Bun links the system SQLite there): readOnly open of the WAL database failed.
    const exists = (ext: string) => existsSync(dbPath + ext);
    assert(false, "readOnly open of a closed WAL database succeeds", {
      error: String(e),
      walExists: exists("-wal"),
      shmExists: exists("-shm"),
      syntax,
      constraint,
      prepConstraint,
    });
  }
  const walState = { walExists: existsSync(`${dbPath}-wal`), shmExists: existsSync(`${dbPath}-shm`) };
  let roRead: unknown;
  try {
    roRead = ro.prepare("SELECT count(*) AS n FROM kv").get();
  } catch (e) {
    // macOS CI: Bun links the system SQLite there, and a readOnly connection to a WAL database
    // with no other connection open fails on its first read. Probe the query_only workaround.
    ro.close();
    // Guarded so a failure here is recorded alongside readError instead of replacing it.
    let workaround: unknown;
    let rw: DatabaseSync | undefined;
    try {
      rw = new DatabaseSync(dbPath);
      rw.exec("PRAGMA query_only = ON");
      const queryOnlyWrite = sqliteError(() => rw!.exec("INSERT INTO kv (k, v) VALUES ('qo', 'x')"));
      const queryOnlyRead = sqliteError(() => rw!.prepare("SELECT count(*) AS n FROM kv").get()) ?? "read ok";
      workaround = { queryOnlyWrite, queryOnlyRead };
    } catch (we) {
      workaround = { error: errMsg(we) };
    } finally {
      try {
        rw?.close();
      } catch {
        // already closed
      }
    }
    assert(false, "readOnly connection can read a closed WAL database", {
      readError: errMsg(e),
      ...walState,
      workaround,
    });
  }
  const readOnlyWrite = sqliteError(() => ro.exec("INSERT INTO kv (k, v) VALUES ('ro', 'x')"));
  ro.close();
  assert(readOnlyWrite && /readonly/i.test(readOnlyWrite.message), "readOnly write rejected", readOnlyWrite);
  assert(readOnlyWrite.code === "ERR_SQLITE_ERROR", "code === ERR_SQLITE_ERROR", readOnlyWrite);
  return {
    syntax,
    constraint,
    prepConstraint,
    readOnlyWrite,
    readOnlyErrcodeIs8: typeof readOnlyWrite.errcode === "number" && (readOnlyWrite.errcode & 0xff) === 8,
    roRead,
    ...walState,
  };
});

check("double close throws; close → rename → reopen", () => {
  const db = new DatabaseSync(dbPath);
  db.close();
  const second = sqliteError(() => db.close());
  const moved = join(dir, "moved.db");
  renameSync(dbPath, moved);
  for (const ext of ["-wal", "-shm"]) {
    try {
      renameSync(dbPath + ext, moved + ext);
    } catch {
      // may not exist after a clean close
    }
  }
  const re = new DatabaseSync(moved);
  const n = re.prepare("SELECT count(*) AS n FROM kv").get();
  re.close();
  renameSync(moved, dbPath);
  for (const ext of ["-wal", "-shm"]) {
    try {
      renameSync(moved + ext, dbPath + ext);
    } catch {
      // ignore
    }
  }
  assert(second !== null, "second close() throws", second);
  return { secondClose: second, rowsAfterReopen: n };
});

check("ATTACH DATABASE (Swamp avoids it under Deno; observe Bun)", () => {
  const db = new DatabaseSync(dbPath);
  const other = join(dir, "other.db");
  const err = sqliteError(() => {
    db.exec(`ATTACH DATABASE '${other.replaceAll("'", "''")}' AS other`);
    db.exec("CREATE TABLE other.t (x); INSERT INTO other.t VALUES (1);");
  });
  let cross: unknown = null;
  if (!err) cross = db.prepare("SELECT (SELECT count(*) FROM main.kv) AS main_rows, (SELECT count(*) FROM other.t) AS other_rows").get();
  db.close();
  return info({ attachAllowed: err === null, error: err, cross });
});

check("Atomics.wait on the main thread (sqlite_wal.ts retry sleep)", () => {
  const start = performance.now();
  const r = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const ms = performance.now() - start;
  assert(r === "timed-out" && ms >= 45, "Atomics.wait blocks for the timeout", { r, ms });
  return { result: r, ms: Math.round(ms) };
});

const lockHolder = (path: string, holdMs: number) => `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(path)});
db.exec("PRAGMA busy_timeout=5000");
db.exec("BEGIN IMMEDIATE");
db.exec("INSERT INTO kv (k, v) VALUES ('child-' || abs(random()), 'x') ON CONFLICT DO NOTHING");
console.log("LOCKED");
await Bun.sleep(${holdMs});
db.exec("COMMIT");
db.close();
`;

async function holdLockInChild(holdMs: number): Promise<{ exited: Promise<number> }> {
  // Start the child and wait until it reports holding the write lock.
  const file = join(dir, `holder-${holdMs}.ts`);
  await Bun.write(file, lockHolder(dbPath, holdMs));
  const proc = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  let buf = "";
  while (!buf.includes("LOCKED")) {
    const { value, done: eof } = await reader.read();
    if (eof) throw new Error(`lock holder exited early: ${await new Response(proc.stderr).text()}`);
    buf += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  // Wrapped: returning the bare promise from an async fn would wait for exit.
  return { exited: proc.exited };
}

check(
  "cross-process busy_timeout waits for BEGIN IMMEDIATE holder",
  async () => {
    const { exited } = await holdLockInChild(1500);
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout=5000");
    const start = performance.now();
    const err = sqliteError(() => db.exec("BEGIN IMMEDIATE; INSERT INTO kv (k, v) VALUES ('parent', 'x') ON CONFLICT DO NOTHING; COMMIT;"));
    const waited = Math.round(performance.now() - start);
    db.close();
    await exited;
    assert(err === null, "write succeeded after waiting", err);
    assert(waited >= 1000, "write actually waited for the lock", { waited });
    return { waitedMs: waited };
  },
  { timeoutMs: 20_000 },
);

check(
  "busy_timeout expires with 'database is locked' (and errcode)",
  async () => {
    const { exited } = await holdLockInChild(2500);
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout=300");
    const start = performance.now();
    const err = sqliteError(() => db.exec("BEGIN IMMEDIATE"));
    const waited = Math.round(performance.now() - start);
    // journal_mode switch while another connection holds the write lock (sqlite_wal.ts retry case)
    db.exec("PRAGMA busy_timeout=0");
    const modeErr = sqliteError(() => db.exec("PRAGMA journal_mode=DELETE"));
    db.close();
    await exited;
    assert(err && /database is locked/i.test(err.message), "busy error message", err);
    return { waitedMs: waited, busyError: err, journalModeSwitchUnderLock: modeErr ?? "succeeded" };
  },
  { timeoutMs: 20_000 },
);

await done();
