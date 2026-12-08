// Workers have the Deno namespace: module and Blob-URL workers, file locks
// shared across threads (as Swamp's commits_db_gate_test.ts does), nested
// workers, Worker's own shape, and the process state a Worker inherits
// (args, mainModule, build.standalone). node:worker_threads threads are not
// covered: buno gives them no launch state, a documented known difference
// (src/process.ts WorkerLaunchState).

import { assert, assertEquals, assertStrictEquals } from "./_assert.ts";
import { runScript } from "./_child.ts";

function blobWorker(source: string): { worker: Worker; url: string } {
  const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
  return { worker: new Worker(url, { type: "module" }), url };
}

function nextMessage<T>(worker: Worker, send?: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data as T);
    worker.onerror = (event) => {
      event.preventDefault();
      reject(new Error(`worker error: ${event.message}`));
    };
    if (send !== undefined) worker.postMessage(send);
  });
}

Deno.test("worker: a Blob-URL worker has the Deno namespace", async () => {
  const { worker, url } = blobWorker(`
    postMessage({
      type: typeof Deno,
      readFile: typeof Deno.readTextFileSync,
      pid: Deno.pid,
      os: Deno.build.os,
      inspect: Deno.inspect({ a: 1 }),
      sameNamespaceShape: Object.getOwnPropertyDescriptor(globalThis, "Deno")?.writable,
    });
  `);
  try {
    const got = await nextMessage<Record<string, unknown>>(worker);
    assertEquals(got, {
      type: "object",
      readFile: "function",
      pid: Deno.pid,
      os: Deno.build.os,
      inspect: "{ a: 1 }",
      sameNamespaceShape: false,
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
});

Deno.test("worker: a module-file worker reads files through Deno", async () => {
  const dir = Deno.makeTempDirSync();
  try {
    Deno.writeTextFileSync(`${dir}/data.txt`, "from the worker");
    const script = `${dir}/worker.js`;
    Deno.writeTextFileSync(script, `postMessage(Deno.readTextFileSync(${JSON.stringify(`${dir}/data.txt`)}));`);
    const worker = new Worker(new URL(`file://${script.replaceAll("\\", "/").replace(/^(?=[A-Za-z]:)/, "/")}`), { type: "module" });
    try {
      assertStrictEquals(await nextMessage<string>(worker), "from the worker");
    } finally {
      worker.terminate();
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("worker: file locks conflict across threads", async () => {
  const path = Deno.makeTempFileSync();
  const { worker, url } = blobWorker(`
    let shared;
    self.onmessage = (event) => {
      const [command, path] = event.data;
      if (command === "share") {
        shared = Deno.openSync(path, { read: true, write: true });
        shared.lockSync(false);
        postMessage("held");
      } else {
        shared?.close();
        shared = undefined;
        const probe = Deno.openSync(path, { read: true });
        const won = probe.tryLockSync(true);
        probe.close();
        postMessage(won ? "exclusive" : "refused");
      }
    };
  `);
  const main = Deno.openSync(path, { read: true, write: true });
  try {
    main.lockSync(false);
    assertStrictEquals(await nextMessage(worker, ["share", path]), "held");
    assertStrictEquals(main.tryLockSync(true), false);
    main.lockSync(false);
    assertStrictEquals(await nextMessage(worker, ["try", path]), "refused");
    main.unlockSync();
    assertStrictEquals(await nextMessage(worker, ["try", path]), "exclusive");
  } finally {
    main.close();
    worker.terminate();
    URL.revokeObjectURL(url);
    Deno.removeSync(path);
  }
});

Deno.test("worker: a nested worker has the Deno namespace too", async () => {
  const inner = `postMessage(typeof Deno + ":" + typeof Deno.env.get);`;
  const { worker, url } = blobWorker(`
    const url = URL.createObjectURL(new Blob([${JSON.stringify(inner)}], { type: "application/javascript" }));
    const nested = new Worker(url, { type: "module" });
    nested.onmessage = (event) => { postMessage(event.data); nested.terminate(); };
  `);
  try {
    assertStrictEquals(await nextMessage(worker), "object:function");
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
});

Deno.test("worker: Worker keeps its name, instanceof and prototype methods", () => {
  const { worker, url } = blobWorker(`self.onmessage = () => {};`);
  try {
    assert(worker instanceof Worker);
    assert(worker instanceof EventTarget);
    assertStrictEquals(Worker.name, "Worker");
    for (const method of ["postMessage", "terminate"]) {
      assertStrictEquals(typeof (worker as unknown as Record<string, unknown>)[method], "function", method);
    }
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
});

// What a Worker inherits from the process (measured on Deno 2.9.8, Linux,
// from source and `deno compile`): its `Deno.args` are the command-line
// arguments, not the main thread's (shifted) array, in nested Workers too;
// `Deno.build.standalone` is the process's; and its namespace has no
// `mainModule`. Under Bun a Worker's own argv is `[bun, <blob: URL>]` and
// `Bun.main` the blob URL, so buno carries the process's state across
// (src/process.ts WorkerLaunchState). test/bun-only/standalone.test.ts
// checks `standalone: true` inside a compiled binary.
const ARGS = ["drop", "a b", "é", "--flag", "-e", "x", "--", ""];

Deno.test("worker: a worker's Deno.args are the process's arguments and it has no mainModule", async () => {
  const inner = `postMessage({
    args: Deno.args,
    same: Deno.args === Deno.args,
    hasMainModule: "mainModule" in Deno,
    mainModule: typeof Deno.mainModule,
    standalone: Deno.build.standalone,
  });`;
  const outer = `
    const nested = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(inner)}], { type: "application/javascript" })), { type: "module" });
    nested.onmessage = (event) => {
      postMessage({
        args: Deno.args,
        hasMainModule: "mainModule" in Deno,
        standalone: Deno.build.standalone,
        nested: event.data,
      });
      nested.terminate();
    };
  `;
  const r = await runScript(
    `
    const before = [...Deno.args];
    Deno.args.shift();
    const url = URL.createObjectURL(new Blob([${JSON.stringify(outer)}], { type: "application/javascript" }));
    const worker = new Worker(url, { type: "module" });
    worker.onmessage = (event) => {
      console.log(JSON.stringify({
        before,
        main: Deno.args,
        mainModule: Deno.mainModule === new URL(import.meta.url).href,
        standalone: Deno.build.standalone,
        worker: event.data,
      }));
      worker.terminate();
    };
    `,
    {},
    [],
    ARGS,
  );
  assertStrictEquals(r.stderr, "");
  assertStrictEquals(r.code, 0);
  assertEquals(JSON.parse(r.stdout), {
    before: ARGS,
    main: ARGS.slice(1),
    mainModule: true,
    standalone: false,
    worker: {
      args: ARGS,
      hasMainModule: false,
      standalone: false,
      nested: { args: ARGS, same: true, hasMainModule: false, mainModule: "undefined", standalone: false },
    },
  });
});

// Each thread changes its own `Deno.args` only (measured on Deno 2.9.8: the
// main thread's push reaches no Worker; a worker's push persists in that
// worker, and a Worker it starts afterwards still gets the process's
// arguments). The checks fail if buno ever builds a Worker's launch state
// from a thread's live `Deno.args` instead of the launch-time copy.
Deno.test("worker: changes to Deno.args stay on the thread that made them", async () => {
  const inner = `postMessage(Deno.args);`;
  const outer = `
    const own = Deno.args;
    own.push("from-worker");
    const nested = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(inner)}], { type: "application/javascript" })), { type: "module" });
    nested.onmessage = (event) => {
      postMessage({ own: Deno.args, same: Deno.args === own, last: Deno.args.at(-1), nested: event.data });
      nested.terminate();
    };
  `;
  const r = await runScript(
    `
    Deno.args.push("from-main");
    const web = await new Promise((resolve) => {
      const worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(outer)}], { type: "application/javascript" })), { type: "module" });
      worker.onmessage = (event) => { resolve(event.data); worker.terminate(); };
    });
    console.log(JSON.stringify({ main: Deno.args, web }));
    `,
    {},
    [],
    ARGS,
  );
  assertStrictEquals(r.stderr, "");
  assertStrictEquals(r.code, 0);
  assertEquals(JSON.parse(r.stdout), {
    main: [...ARGS, "from-main"],
    web: { own: [...ARGS, "from-worker"], same: true, last: "from-worker", nested: ARGS },
  });
});
