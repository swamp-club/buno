// Probe for test/bun-only/standalone.test.ts. The test runs it twice per
// mode, as a `bun build --compile` executable (with worker.ts as a second
// entry point) and from source (`bun probe.ts`), and compares. One mode per
// `Deno.args[0]`; each prints one JSON line.
//
// Imports buno the way a Swamp binary does: the polyfill first, bundled.

import "../../../../src/polyfill.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installDenoGlobal } from "../../../../src/index.ts";

const os = Deno.build.os;
const LIBC = os === "windows" ? "ucrtbase.dll" : os === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
const enc = new TextEncoder();
const dec = new TextDecoder();
const print = (value: unknown) => console.log(JSON.stringify(value));

/** How this program re-invokes itself: the binary alone, or bun plus this file (as Swamp's swamp_invocation.ts does). */
const self = (): string[] => (Deno.build.standalone ? [] : [fileURLToPath(Deno.mainModule)]);

function message<T>(worker: Worker): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker timed out")), 15_000);
    worker.onmessage = (event) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(event.data as T);
    };
    worker.onerror = (event) => {
      clearTimeout(timer);
      event.preventDefault();
      worker.terminate();
      reject(new Error(`worker error: ${event.message}`));
    };
  });
}

function blobWorker(source: string): Worker {
  return new Worker(URL.createObjectURL(new Blob([source], { type: "application/javascript" })), { type: "module" });
}

const [mode, ...rest] = Deno.args;
switch (mode) {
  case "info":
    print({
      args: Deno.args,
      same: Deno.args === Deno.args,
      execPath: Deno.execPath(),
      mainModule: Deno.mainModule,
      importMetaMain: import.meta.main,
      build: Deno.build,
    });
    break;

  case "child": {
    // The re-invoked binary: echoes what it was given, then exits 3.
    const stdin = rest[0] === "--stdin" ? await new Response(Deno.stdin.readable).text() : null;
    console.error("child-stderr");
    print({
      args: rest,
      standalone: Deno.build.standalone,
      env: Deno.env.get("BUNO_PROBE") ?? null,
      cwd: Deno.cwd(),
      stdin,
    });
    Deno.exit(3);
    break;
  }

  case "command": {
    const [cwd, ...tricky] = rest;
    const output = await new Deno.Command(Deno.execPath(), {
      args: [...self(), "child", ...tricky],
      cwd,
      env: { BUNO_PROBE: "env-ok" },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const spawned = new Deno.Command(Deno.execPath(), {
      args: [...self(), "child", "--stdin"],
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const writer = spawned.stdin.getWriter();
    await writer.write(enc.encode("from the parent"));
    await writer.close();
    const [status, spawnedOut] = await Promise.all([spawned.status, new Response(spawned.stdout).text()]);
    const bun = await new Deno.Command(Deno.execPath(), {
      args: ["--version"],
      env: { BUN_BE_BUN: "1" },
      stdout: "piped",
    }).output();
    print({
      output: {
        code: output.code,
        success: output.success,
        stdout: JSON.parse(dec.decode(output.stdout)),
        stderr: dec.decode(output.stderr).trim(),
      },
      spawned: { code: status.code, success: status.success, stdout: JSON.parse(spawnedOut) },
      bunBeBun: dec.decode(bun.stdout).trim(),
    });
    break;
  }

  case "import": {
    // Modules written after the build, outside the binary.
    const dir = await Deno.makeTempDir({ prefix: "buno-standalone-import-" });
    try {
      await Deno.writeTextFile(join(dir, "dep.js"), `export const dep = "sibling";`);
      await Deno.writeTextFile(
        join(dir, "mod.js"),
        `import { dep } from "./dep.js";
         export const value = dep;
         export const standalone = Deno.build.standalone;
         export const tmp = typeof Deno.makeTempDirSync;
         export const meta = import.meta.url;`,
      );
      const url = pathToFileURL(join(dir, "mod.js")).href;
      const m = await import(url);
      const again = await import(url);
      print({
        value: m.value,
        standalone: m.standalone,
        tmp: m.tmp,
        // Bun reports the real path (macOS: /var → /private/var).
        meta: Deno.realPathSync(fileURLToPath(m.meta)) === Deno.realPathSync(join(dir, "mod.js")),
        sameNamespace: m === again,
      });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
    break;
  }

  case "b9": {
    // Swamp rebuilds an extension bundle in place and re-imports it in the
    // same process (src/domain/extensions/extension_loader.ts
    // bundleImportUrl): `toFileUrl(path).href + "?fp=…&h=<sha256>"`.
    const dir = await Deno.makeTempDir({ prefix: "buno-standalone-b9-" });
    try {
      const bundle = join(dir, "bundle.js");
      const sha = (s: string) => createHash("sha256").update(s).digest("hex");
      const version = async (spec: string) => ((await import(spec)) as { version: number }).version;
      const write = async (v: number) => {
        const js = `export const version = ${v};`;
        await Deno.writeTextFile(bundle, js);
        return js;
      };
      const swampUrl = (js: string) => `${pathToFileURL(bundle).href}?fp=src1&h=${sha(js)}`;
      const swamp1 = await version(swampUrl(await write(1)));
      const swamp2 = await version(swampUrl(await write(2)));
      // The workarounds: a plain path with a query, and a content-addressed name.
      const path3 = await version(`${bundle}?h=${sha(await write(3))}`);
      const path4 = await version(`${bundle}?h=${sha(await write(4))}`);
      const named = join(dir, `bundle-${sha("v5").slice(0, 12)}.js`);
      await Deno.writeTextFile(named, `export const version = 5;`);
      const named5 = await version(pathToFileURL(named).href);
      const spec = `${bundle}?h=same`;
      const sameNamespace = (await import(spec)) === (await import(spec));
      print({ swamp1, swamp2, path3, path4, named5, sameNamespace });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
    break;
  }

  case "ffi": {
    const lib = Deno.dlopen(LIBC, {
      abs: { parameters: ["i32"], result: "i32", nonblocking: true },
      llabs: { parameters: ["i64"], result: "i64" },
    });
    try {
      print({ nonblocking: await lib.symbols.abs(-42), sync: String(lib.symbols.llabs(-(2n ** 40n))) });
    } finally {
      lib.close();
    }
    break;
  }

  case "worker-entry":
    // An entry point embedded with `bun build --compile probe.ts worker.ts`.
    print(await message(new Worker(new URL("./worker.ts", import.meta.url).href, { type: "module" })));
    break;

  case "worker-blob": {
    // Swamp's own Worker shape (base_files_owner_index.ts): a Blob-URL module.
    const state = await message<unknown>(blobWorker(
      `postMessage({ deno: typeof Deno, state: globalThis[Symbol.for("buno.workerState")] ?? null });`,
    ));
    print(state);
    break;
  }

  case "worker-blob-preload": {
    installDenoGlobal({ force: true, workerPreload: rest[0] });
    print(
      await message(blobWorker(`
      const lib = Deno.dlopen(${
        JSON.stringify(LIBC)
      }, { abs: { parameters: ["i32"], result: "i32", nonblocking: true } });
      postMessage({
        deno: typeof Deno,
        args: Deno.args,
        hasMainModule: "mainModule" in Deno,
        standalone: Deno.build.standalone,
        nonblocking: await lib.symbols.abs(-7),
      });
    `)),
    );
    break;
  }

  case "lazy": {
    // Subsystems src/deno.ts loads with a literal require() on first use.
    const out: Record<string, unknown> = {};
    const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, () => new Response("served"));
    out.serve = await (await fetch(`http://127.0.0.1:${server.addr.port}/`)).text();
    await server.shutdown();
    const dir = await Deno.makeTempDir({ prefix: "buno-standalone-lazy-" });
    try {
      const file = await Deno.open(join(dir, "lock"), { create: true, write: true });
      await file.lock(true);
      await file.unlock();
      file.close();
      out.lock = "ok";
      const watcher = Deno.watchFs(dir);
      const target = join(dir, "watched.txt");
      const timer = setTimeout(() => watcher.close(), 10_000);
      setTimeout(() => Deno.writeTextFileSync(target, "x"), 100);
      for await (const event of watcher) {
        if (event.paths.some((p) => p.endsWith("watched.txt"))) {
          out.watchFs = "event";
          break;
        }
      }
      clearTimeout(timer);
      watcher.close();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
    out.inspect = Deno.inspect({ a: [1, "b"] });
    out.connect = await (async () => {
      const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
      const accepted = listener.accept();
      const conn = await Deno.connect({ hostname: "127.0.0.1", port: (listener.addr as Deno.NetAddr).port });
      (await accepted).close();
      conn.close();
      listener.close();
      return "ok";
    })();
    print(out);
    break;
  }

  default:
    console.error(`unknown mode: ${mode}`);
    Deno.exit(2);
}
