// Workers have the Deno namespace: module and Blob-URL workers, file locks
// shared across threads (as Swamp's commits_db_gate_test.ts does), nested
// workers, and Worker's own shape.

import { assert, assertEquals, assertStrictEquals } from "./_assert.ts";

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
