// Probe table for the Swamp dependency sweep (scripts/run-swamp-deps.ts, B15).
//
// Every package in swamp_deps.json has at least one probe. A probe imports
// `spec` (a bare specifier, resolved from the sweep's install directory, the
// way Swamp resolves its import map) and runs `smoke(mod, ctx)`, which
// returns a JSON-able value. The runner runs each probe under
// `bun --preload buno/polyfill`, under bare Bun, and under `deno run` as the
// reference, and compares the value, stdout, stderr and exit code between
// buno and Deno. Probes with `pty: true` also run under a pseudo-terminal on
// Linux and macOS, where color and terminal-width detection differ.
//
// The smokes go past imports: they take the code paths that sniff
// `globalThis.Deno` (chalk's vendored supports-color reads `Deno.args`,
// environment reads `Deno.version.deno`, croner calls `Deno.unrefTimer`,
// logtape disposes sinks on `unload` and formats with `Deno.inspect`, cliffy
// reads `Deno.args` and `Deno.noColor` and calls an unbound `Deno.exit`), and
// the Deno APIs Swamp drives through @std/fs and @std/tar. (cliffy's
// getColumns(), which calls `Deno.consoleSize()`, is only reached from
// @cliffy/prompt, which Swamp does not use; contracts_test.ts covers it.)
//
// This file runs on both runtimes and imports nothing. It must not be named
// `*_test.ts`: scripts/run-swamp-compat.ts runs every `*_test.ts` under
// test/swamp-compat/ as a contract.

// deno-lint-ignore-file no-explicit-any

export interface Ctx {
  /** A fresh temporary directory (the runner replaces its path with `<tmp>`). */
  tmp: string;
  /** Imports a bare specifier from the install directory. */
  imp: (spec: string) => Promise<any>;
}

export interface Probe {
  /** Bare specifier imported from the install directory. Its package must be in swamp_deps.json. */
  spec: string;
  /** Exercises the module; the returned value is compared across runtimes. */
  smoke?: (mod: any, ctx: Ctx) => unknown;
  /** Extra environment for the child (NO_COLOR, FORCE_COLOR and CI are otherwise removed). */
  env?: Record<string, string>;
  /** Extra script arguments (they follow the probe name in Deno.args and process.argv). */
  args?: string[];
  /** Also run under a pseudo-terminal (Linux and macOS). */
  pty?: boolean;
  /** The smoke ends the process itself (cliffy's `Deno.exit`) with this exit code. */
  exits?: number;
  /** The child does not exit explicitly: the process has to end on its own. */
  liveness?: boolean;
  /** Why the probe exists, when it is not obvious. */
  note?: string;
}

/** Captures what `fn` writes with console.log. */
async function captureLog(fn: () => unknown): Promise<string> {
  const orig = console.log;
  let out = "";
  console.log = (...args: unknown[]) => {
    out += args.join(" ") + "\n";
  };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return out;
}

/**
 * Call before scheduling a `* * * * * *` Cron. croner computes its first
 * delay as `next - now` from two clock reads with its pattern matcher
 * between them (cold, that takes 5 to 25 ms on Bun 1.4.5, more under load).
 * When a second boundary falls in that gap the delay is negative, and both
 * runtimes then print a TimeoutNegativeWarning with the process id to
 * stderr, on whichever run lost the race: an intermittent stderr difference
 * (measured: 2 to 3% of the buno runs of these probes). A warm matcher and
 * some distance from the boundary close the gap.
 */
async function clearOfSecondBoundary(m: any): Promise<void> {
  new m.Cron("* * * * * *").nextRun(); // no callback: nothing is scheduled
  while (1000 - (Date.now() % 1000) < 250) await new Promise((r) => setTimeout(r, 300));
}

export const PROBES: Record<string, Probe> = {
  // --- @cliffy/* --------------------------------------------------------------
  "cliffy-command": {
    spec: "@cliffy/command",
    smoke: async (m) => {
      const seen: unknown[] = [];
      const cmd = new m.Command().name("x").version("1.0.0").description("d")
        .globalOption("-v, --verbose", "verbose")
        .command("sub <name:string>", "a sub").option("--count <n:number>", "n")
        .action((o: any, n: string) => {
          seen.push(o, n);
        })
        .reset().noExit();
      await cmd.parse(["sub", "abc", "--count", "3", "-v"]);
      return { seen, help: cmd.getHelp().length > 0 };
    },
  },
  "cliffy-completions": {
    spec: "@cliffy/command/completions",
    smoke: async (m, { imp }) => {
      const { Command } = await imp("@cliffy/command");
      const out = await captureLog(() =>
        new Command().name("x").command("completions", new m.CompletionsCommand()).noExit()
          .parse(["completions", "bash"])
      );
      return out.includes("complete");
    },
  },
  "cliffy-help-exit": {
    note: "--help prints the help (colored on a TTY) and ends with an unbound Deno.exit(0)",
    spec: "@cliffy/command",
    pty: true,
    exits: 0,
    smoke: async (m) => {
      await new m.Command().name("x").version("1.0.0")
        .description("A description long enough to be wrapped when the terminal is narrower than it is, so the width matters.")
        .option("-f, --foo <v:string>", "foo opt").command("sub", "a sub").parse(["--help"]);
      return "not-exited";
    },
  },
  "cliffy-error-exit": {
    note: "an unknown option prints a red console.error and ends with Deno.exit(2)",
    spec: "@cliffy/command",
    pty: true,
    exits: 2,
    smoke: async (m) => {
      await new m.Command().name("x").option("--a", "a").parse(["--bogus"]);
      return "not-exited";
    },
  },
  "cliffy-version-exit": {
    spec: "@cliffy/command",
    exits: 0,
    smoke: async (m) => {
      await new m.Command().name("x").version("9.9.9").parse(["--version"]);
      return "not-exited";
    },
  },
  "cliffy-default-args": {
    note: "parse() without arguments reads Deno.args, which must not include the runtime or script path",
    spec: "@cliffy/command",
    smoke: async (m) => {
      const r = await new m.Command().name("x").arguments("[...rest:string]").noExit().parse();
      return r.args;
    },
  },
  "cliffy-table": {
    spec: "@cliffy/table",
    pty: true,
    smoke: (m) => new m.Table().header(["a", "b"]).body([["1", "2"]]).border(true).toString(),
  },
  "cliffy-table-nocolor": {
    spec: "@cliffy/table",
    env: { NO_COLOR: "1" },
    smoke: (m) => new m.Table().header(["a"]).body([["1"]]).border(true).toString(),
  },

  // --- @std/* -----------------------------------------------------------------
  "std-assert": {
    spec: "@std/assert",
    smoke: (m) => {
      m.assertEquals({ a: [1, new Map([["k", 1]])] }, { a: [1, new Map([["k", 1]])] });
      try {
        m.assertEquals({ a: 1 }, { a: 2 });
        return "no-throw";
      } catch (e: any) {
        // The diff goes through Deno.inspect when a Deno global exists.
        return { name: e.name, isAssertionError: e instanceof m.AssertionError, lines: e.message.split("\n").length };
      }
    },
  },
  "std-fmt-colors": {
    spec: "@std/fmt/colors",
    pty: true,
    smoke: (m) => ({ red: m.red("x"), enabled: m.getColorEnabled() }),
  },
  "std-fmt-colors-nocolor": {
    note: "@std/fmt/colors reads Deno.noColor",
    spec: "@std/fmt/colors",
    env: { NO_COLOR: "1" },
    smoke: (m) => ({ red: m.red("x"), enabled: m.getColorEnabled() }),
  },
  "std-cli": {
    spec: "@std/cli",
    smoke: async (m, { imp }) => {
      const uw = await imp("@std/cli/unicode-width");
      return { args: m.parseArgs(["--a", "1", "-b"]), w: uw.unicodeWidth("日本") };
    },
  },
  "std-fs": {
    spec: "@std/fs",
    smoke: async (m, { tmp }) => {
      const d = `${tmp}/fs`;
      await m.ensureDir(`${d}/a/b`);
      await m.ensureFile(`${d}/a/b/f.txt`);
      await m.copy(`${d}/a`, `${d}/c`);
      await m.move(`${d}/c`, `${d}/e`);
      const walked: string[] = [];
      for await (const e of m.walk(d)) walked.push(e.path.slice(d.length).replaceAll("\\", "/"));
      const globbed: string[] = [];
      for await (const e of m.expandGlob("**/*.txt", { root: d })) globbed.push(e.name);
      await m.emptyDir(`${d}/e`);
      let symlink: string;
      try {
        await m.ensureSymlink(`${d}/a/b/f.txt`, `${d}/link`);
        symlink = "ok";
      } catch (e: any) {
        // Windows without symlink privilege: must fail the same way on both runtimes.
        symlink = `${e?.constructor?.name}`;
      }
      return {
        exists: await m.exists(`${d}/a/b/f.txt`),
        existsSync: m.existsSync(`${d}/nope`),
        walked: walked.sort(),
        globbed: globbed.sort(),
        symlink,
        eol: m.EOL?.length,
      };
    },
  },
  "std-fs-errors": {
    spec: "@std/fs",
    smoke: async (m, { tmp }) => {
      const out: Record<string, string> = {};
      const f = `${tmp}/file`;
      await Deno.writeTextFile(f, "x");
      const tryIt = async (k: string, fn: () => unknown) => {
        try {
          await fn();
          out[k] = "ok";
        } catch (e: any) {
          out[k] = `${e?.constructor?.name}:${e instanceof (Deno as any).errors.AlreadyExists}:${
            e instanceof (Deno as any).errors.NotFound
          }`;
        }
      };
      await tryIt("ensureDirOnFile", () => m.ensureDir(f));
      await tryIt("moveOverExisting", async () => {
        await Deno.writeTextFile(`${tmp}/g`, "y");
        await m.move(`${tmp}/g`, f);
      });
      await tryIt("copyMissing", () => m.copy(`${tmp}/missing`, `${tmp}/dst`));
      await tryIt("copyOverExisting", async () => {
        await Deno.writeTextFile(`${tmp}/h`, "y");
        await m.copy(`${tmp}/h`, f);
      });
      await tryIt("copyPreserve", () => m.copy(f, `${tmp}/p`, { preserveTimestamps: true }));
      await tryIt("ensureLink", () => m.ensureLink(f, `${tmp}/hl`));
      await tryIt("emptyDirMissing", () => m.emptyDir(`${tmp}/new/deep`));
      await tryIt("walkMissing", async () => {
        for await (const _ of m.walk(`${tmp}/nope`)) { /* empty */ }
      });
      await tryIt("expandGlobSync", () => [...m.expandGlobSync("*", { root: tmp })]);
      await tryIt("walkSyncSkip", () => [...m.walkSync(tmp, { skip: [/p$/] })]);
      return out;
    },
  },
  "std-jsonc": { spec: "@std/jsonc", smoke: (m) => m.parse('{"a":1 /* c */,}') },
  "std-path": {
    spec: "@std/path",
    smoke: (m) => ({ abs: m.isAbsolute(m.resolve("x")), j: m.join("a", "b") === `a${m.SEPARATOR}b` }),
  },
  "std-semver": { spec: "@std/semver", smoke: (m) => m.format(m.increment(m.parse("1.2.3"), "minor")) },
  "std-streams": {
    spec: "@std/streams",
    smoke: async (m) => {
      const lines = await Array.fromAsync(ReadableStream.from(["a\nb", "\nc"]).pipeThrough(new m.TextLineStream()));
      return { lines, text: await m.toText(ReadableStream.from(["x", "y"])) };
    },
  },
  "std-tar": {
    spec: "@std/tar",
    smoke: async (m) => {
      const data = new TextEncoder().encode("hello");
      const tar = ReadableStream.from([{
        type: "file",
        path: "a.txt",
        size: data.length,
        readable: ReadableStream.from([data]),
      }]).pipeThrough(new m.TarStream());
      const out: string[] = [];
      for await (const e of tar.pipeThrough(new m.UntarStream())) {
        out.push(e.path);
        await e.readable?.cancel();
      }
      return out;
    },
  },
  "std-tar-fs": {
    note: "TarStream from Deno.open files and UntarStream to Deno.create files, the way Swamp packs extensions",
    spec: "@std/tar",
    smoke: async (m, { tmp }) => {
      await Deno.writeTextFile(`${tmp}/a.txt`, "hello");
      const st = await Deno.stat(`${tmp}/a.txt`);
      const f = await Deno.open(`${tmp}/a.txt`);
      const tarFile = await Deno.create(`${tmp}/x.tar`);
      await ReadableStream.from([
        { type: "directory", path: "d" },
        { type: "file", path: "d/a.txt", size: st.size, readable: f.readable },
      ]).pipeThrough(new m.TarStream()).pipeTo(tarFile.writable);
      const names: string[] = [];
      for await (const e of (await Deno.open(`${tmp}/x.tar`)).readable.pipeThrough(new m.UntarStream())) {
        names.push(`${e.path}:${e.header.typeflag}`);
        if (e.readable) await e.readable.pipeTo((await Deno.create(`${tmp}/out-${names.length}`)).writable);
      }
      return { names, back: await Deno.readTextFile(`${tmp}/out-2`) };
    },
  },
  "std-yaml": { spec: "@std/yaml", smoke: (m) => m.stringify(m.parse("a: 1\nb: [x, y]")) },

  // --- @logtape/logtape -------------------------------------------------------
  logtape: {
    spec: "@logtape/logtape",
    smoke: async (m) => {
      const recs: string[] = [];
      await m.configure({
        reset: true,
        sinks: { r: (r: any) => recs.push(r.message.map(String).join("")) },
        loggers: [{ category: ["x"], lowestLevel: "debug", sinks: ["r"] }, { category: ["logtape", "meta"], sinks: [] }],
      });
      m.getLogger(["x"]).info("hi {v}", { v: 1 });
      await m.reset();
      return recs;
    },
  },
  "logtape-format": {
    note: "with a Deno global logtape formats values with Deno.inspect(v, { strAbbreviateSize: Infinity, iterableLimit: Infinity })",
    spec: "@logtape/logtape",
    smoke: (m) => {
      class Foo {
        a = 1;
        b = { c: [1, 2, 3] };
      }
      const long = "y".repeat(300);
      const rec = {
        category: ["a", "b"],
        level: "info",
        rawMessage: "v",
        timestamp: 0,
        message: [
          "v ",
          { x: 1, y: "s", z: [1, { q: null }] },
          " ",
          new Map([["k", 1]]),
          " ",
          new Set([1]),
          " ",
          new Foo(),
          " ",
          Array.from({ length: 120 }, (_, i) => i),
          " ",
          { long },
          "",
        ],
        properties: {},
      };
      return {
        text: m.getTextFormatter({ timestamp: "none" })(rec),
        ansi: m.getAnsiColorFormatter({ timestamp: "none" })(rec),
      };
    },
  },
  "logtape-console": {
    note: "getConsoleSink + text formatter to the real console, as Swamp's logger.ts does (warn goes to console.warn)",
    spec: "@logtape/logtape",
    pty: true,
    smoke: async (m) => {
      await m.configure({
        reset: true,
        sinks: { c: m.getConsoleSink({ formatter: m.getTextFormatter({ timestamp: "none" }) }) },
        loggers: [{ category: ["x"], lowestLevel: "debug", sinks: ["c"] }, { category: ["logtape", "meta"], sinks: [] }],
      });
      m.getLogger(["x"]).info("hello {v}", { v: { a: [1, 2] } });
      m.getLogger(["x"]).warn("careful {v}", { v: new Map([["k", 1]]) });
      await m.reset();
      return "ok";
    },
  },
  "logtape-console-error": {
    note: "error records go to console.error, which Bun colors red on a TTY (known difference F1)",
    spec: "@logtape/logtape",
    pty: true,
    smoke: async (m) => {
      await m.configure({
        reset: true,
        sinks: { c: m.getConsoleSink({ formatter: m.getTextFormatter({ timestamp: "none" }) }) },
        loggers: [{ category: ["x"], lowestLevel: "debug", sinks: ["c"] }, { category: ["logtape", "meta"], sinks: [] }],
      });
      m.getLogger(["x"]).error("failed {v}", { v: 1 });
      await m.reset();
      return "ok";
    },
  },
  "logtape-stream": {
    spec: "@logtape/logtape",
    smoke: async (m) => {
      const chunks: string[] = [];
      const s = m.getStreamSink(
        new WritableStream({
          write(c) {
            chunks.push(new TextDecoder().decode(c));
          },
        }),
        { formatter: m.getTextFormatter({ timestamp: "none" }) },
      );
      s({ category: ["x"], level: "info", message: ["m"], rawMessage: "m", timestamp: 0, properties: {} });
      await s[Symbol.asyncDispose]?.();
      return chunks;
    },
  },
  "logtape-unload-dispose": {
    note: "with \"Deno\" in globalThis logtape disposes sinks on `unload`, which must fire on a natural exit",
    spec: "@logtape/logtape",
    liveness: true,
    smoke: async (m) => {
      const sink: any = () => {};
      sink[Symbol.dispose] = () => console.log("DISPOSED-SYNC");
      const asink: any = () => {};
      asink[Symbol.asyncDispose] = () => {
        console.log("DISPOSED-ASYNC");
        return Promise.resolve();
      };
      await m.configure({
        sinks: { s: sink, a: asink },
        loggers: [{ category: ["x"], sinks: ["s", "a"] }, { category: ["logtape", "meta"], sinks: [] }],
      });
      m.getLogger(["x"]).info("x");
      return "configured";
    },
  },
  "logtape-unload-exit": {
    note: "and on Deno.exit()",
    spec: "@logtape/logtape",
    exits: 3,
    smoke: async (m) => {
      const sink: any = () => {};
      sink[Symbol.dispose] = () => console.log("DISPOSED-ON-EXIT");
      await m.configure({
        sinks: { s: sink },
        loggers: [{ category: ["x"], sinks: ["s"] }, { category: ["logtape", "meta"], sinks: [] }],
      });
      Deno.exit(3);
    },
  },

  // --- npm packages that sniff Deno ------------------------------------------
  chalk: {
    note: "chalk's vendored supports-color reads hasFlag() over Deno.args when a Deno global exists",
    spec: "chalk",
    pty: true,
    smoke: (m) => ({ level: m.default.level, stderr: m.chalkStderr.level }),
  },
  "chalk-flag": {
    note: "--color=256 among the script arguments (Deno.args) sets level 2 even without a TTY",
    spec: "chalk",
    args: ["--color=256"],
    smoke: (m) => m.default.level,
  },
  "chalk-flag-terminator": {
    note: "a flag after `--` is ignored, so Deno.args must keep the `--`",
    spec: "chalk",
    args: ["--", "--color=256"],
    smoke: (m) => m.default.level,
  },
  "chalk-force": { spec: "chalk", env: { FORCE_COLOR: "2" }, smoke: (m) => m.default.level },
  environment: {
    note: "isDeno = globalThis.Deno?.version?.deno !== undefined (reached through ink's ansi-escapes)",
    spec: "environment",
    smoke: (m) => ({ isDeno: m.isDeno, isNode: m.isNode, isBun: m.isBun, isBrowser: m.isBrowser }),
  },
  croner: {
    spec: "croner",
    smoke: async (m) => {
      await clearOfSecondBoundary(m);
      const ran = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), 5000);
        new m.Cron("* * * * * *", { maxRuns: 1 }, () => {
          clearTimeout(t);
          resolve(true);
        });
      });
      return { ran, next: typeof new m.Cron("0 0 * * *").nextRun()?.getTime() };
    },
  },
  "croner-unref-exit": {
    note: "an unref'd job (croner calls Deno.unrefTimer on each timeout) must not keep the process alive",
    spec: "croner",
    liveness: true,
    smoke: async (m) => {
      await clearOfSecondBoundary(m);
      new m.Cron("* * * * * *", { unref: true }, () => {});
      return "scheduled";
    },
  },
  "marked-terminal": {
    note: "bundles chalk's supports-color and environment",
    spec: "marked-terminal",
    pty: true,
    smoke: async (m, { imp }) => {
      const { Marked } = await imp("marked");
      return new Marked(m.markedTerminal()).parse("# hi **b** `c`\n\n```js\nconst a = 1\n```\n");
    },
  },
  ink: {
    spec: "ink",
    smoke: async (m, { imp }) => {
      const React = await imp("react");
      const { PassThrough } = await import("node:stream");
      const out: any = new PassThrough();
      out.columns = 40;
      out.rows = 10;
      out.isTTY = true;
      let s = "";
      out.on("data", (c: Uint8Array) => {
        s += new TextDecoder().decode(c);
      });
      const inst = m.render(React.createElement(m.Text, null, "hey"), { stdout: out, debug: true, patchConsole: false });
      inst.unmount();
      await inst.waitUntilExit();
      return s.includes("hey");
    },
  },
  "ink-stdout": {
    note: "ink.render to the real process.stdout, ended by useApp().exit() and awaited with waitUntilExit(), " +
      "as Swamp's TUIs do (input_file_select.tsx): colors, cursor codes and width on a PTY",
    spec: "ink",
    pty: true,
    smoke: async (m, { imp }) => {
      const React = await imp("react");
      const h = React.createElement;
      function App() {
        const { exit } = m.useApp();
        // Exit after the first frame, as on a key press.
        React.useEffect(() => void setTimeout(() => exit(), 20), []);
        return h(m.Box, { borderStyle: "round", width: 30 }, h(m.Text, { color: "green", bold: true }, "swamp"));
      }
      await m.render(h(App), { patchConsole: false }).waitUntilExit();
      return { columns: process.stdout.columns ?? null, isTTY: process.stdout.isTTY ?? false };
    },
  },
  "ink-exit-on-mount": {
    note: "an app that exits in its first effect, before render() returns. ink resolves waitUntilExit() from a " +
      "process.stdout.write('', cb) callback, which Bun runs synchronously (Node and Deno run it later), so on Bun " +
      "the exit is lost and waitUntilExit() never settles (known difference F2)",
    spec: "ink",
    smoke: async (m, { imp }) => {
      const React = await imp("react");
      function App() {
        const { exit } = m.useApp();
        React.useEffect(() => exit(), []);
        return React.createElement(m.Text, null, "bye");
      }
      // Raced against a timer: on Bun an unsettled top-level await hangs the process instead of failing.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        m.render(React.createElement(App), { patchConsole: false }).waitUntilExit().then(() => true),
        new Promise((r) => (timer = setTimeout(() => r(false), 2000))),
      ]);
      clearTimeout(timer);
      return { settled };
    },
  },
  "ink-testing-library": {
    spec: "ink-testing-library",
    smoke: async (m, { imp }) => {
      const React = await imp("react");
      const { Text, Box } = await imp("ink");
      const r = m.render(React.createElement(Box, null, React.createElement(Text, { color: "red" }, "hello")));
      const frame = r.lastFrame();
      r.unmount();
      return frame;
    },
  },
  jiti: {
    note: "import only: jiti is not in Swamp's runtime set (dashboard tooling, via @tailwindcss/node)",
    spec: "jiti",
    smoke: (m) => typeof m.createJiti,
  },

  // --- the rest of the runtime set --------------------------------------------
  "aws-cloudcontrol": {
    spec: "@aws-sdk/client-cloudcontrol",
    smoke: async (m) => {
      const c = new m.CloudControlClient({ region: "us-east-1", credentials: { accessKeyId: "a", secretAccessKey: "b" } });
      const r = await c.config.region();
      const ua = await c.config.defaultUserAgentProvider?.();
      c.destroy();
      return {
        r,
        ua: Array.isArray(ua) ? ua.map((p: any) => p[0]).filter((s: string) => /^(lang|md)\//.test(s)) : null,
      };
    },
  },
  "babel-parser": {
    spec: "@babel/parser",
    smoke: (m) => m.parse("const a = 1", { sourceType: "module" }).program.body.length,
  },
  "beautiful-mermaid": { spec: "@vercel/beautiful-mermaid", smoke: (m) => Object.keys(m).sort().slice(0, 5) },
  "cel-js": { spec: "cel-js", smoke: (m) => String((m.evaluate ?? m.default?.evaluate)("1 + 2 == 3")) },
  "fast-check": {
    spec: "fast-check",
    smoke: (m) => {
      m.assert(m.property(m.integer(), m.integer(), (a: number, b: number) => a + b === b + a), { seed: 1, numRuns: 50 });
      return "ok";
    },
  },
  "fast-json-patch": {
    note: "import only in Swamp (mapped in deno.json, imported nowhere)",
    spec: "fast-json-patch",
    smoke: (m) => m.applyPatch({ a: 1 }, [{ op: "add", path: "/b", value: 2 }]).newDocument,
  },
  fzf: { spec: "fzf", smoke: (m) => new m.Fzf(["apple", "banana"]).find("ap").map((r: any) => r.item) },
  marked: { spec: "marked", smoke: (m) => m.marked.parse("# hi") },
  "mcp-server": {
    spec: "@modelcontextprotocol/server",
    smoke: (m) => Object.keys(m).filter((k) => /Server|Transport/.test(k)).sort(),
  },
  "mcp-roundtrip": {
    note: "an initialize request through WebStandardStreamableHTTPServerTransport",
    spec: "@modelcontextprotocol/server",
    smoke: async (m, { imp }) => {
      const z = (await imp("zod")).z;
      const server = new m.McpServer({ name: "t", version: "1.0.0" });
      server.registerTool?.(
        "echo",
        { description: "e", inputSchema: { s: z.string() } },
        ({ s }: any) => ({ content: [{ type: "text", text: s }] }),
      );
      const t = new m.WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(t);
      const res = await t.handleRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: m.LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "c", version: "1" } },
          }),
        }),
      );
      const body = await res.json();
      await server.close();
      return { status: res.status, name: body?.result?.serverInfo?.name };
    },
  },
  "otel-api": { spec: "@opentelemetry/api", smoke: (m) => typeof m.trace.getTracer("x").startSpan },
  "otel-api-logs": { spec: "@opentelemetry/api-logs", smoke: (m) => typeof m.logs.getLogger },
  "otel-async-hooks": {
    spec: "@opentelemetry/context-async-hooks",
    smoke: async (m, { imp }) => {
      const api = await imp("@opentelemetry/api");
      const cm = new m.AsyncLocalStorageContextManager().enable();
      const k = api.createContextKey("k");
      const v = await cm.with(api.ROOT_CONTEXT.setValue(k, 7), async () => {
        await null;
        return cm.active().getValue(k);
      });
      cm.disable();
      return v;
    },
  },
  "otel-core": { spec: "@opentelemetry/core", smoke: (m) => ({ env: typeof m.getEnv?.(), hr: m.hrTime().length }) },
  "otel-logs": { spec: "@opentelemetry/sdk-logs", smoke: (m) => typeof new m.LoggerProvider().getLogger("x").emit },
  "otel-metrics": {
    spec: "@opentelemetry/sdk-metrics",
    smoke: (m) => typeof new m.MeterProvider().getMeter("x").createCounter,
  },
  "otel-otlp-transformer": { spec: "@opentelemetry/otlp-transformer", smoke: (m) => Object.keys(m).length > 0 },
  "otel-resources": {
    spec: "@opentelemetry/resources",
    smoke: async (m) => {
      const r = m.Resource.default();
      const d = await m.detectResources({
        detectors: [m.envDetectorSync, m.processDetectorSync, m.hostDetectorSync, m.osDetectorSync].filter(Boolean),
      });
      await d.waitForAsyncAttributes?.();
      const a = d.attributes;
      return {
        sdk: r.attributes["telemetry.sdk.language"],
        os: a["os.type"],
        hasHost: !!a["host.name"],
        pid: typeof a["process.pid"],
      };
    },
  },
  "otel-semconv": { spec: "@opentelemetry/semantic-conventions", smoke: (m) => m.ATTR_SERVICE_NAME },
  "otel-trace": {
    spec: "@opentelemetry/sdk-trace-base",
    smoke: async (m) => {
      const exp = new m.InMemorySpanExporter();
      const p = new m.BasicTracerProvider({ spanProcessors: [new m.SimpleSpanProcessor(exp)] });
      p.getTracer("x").startSpan("s").end();
      await p.forceFlush();
      return exp.getFinishedSpans().length;
    },
  },
  react: {
    spec: "react/jsx-runtime",
    smoke: (m) => m.jsx("b", { children: "x" }).type,
  },
  "react-dom-server": {
    note: "import only in Swamp (mapped in deno.json, imported nowhere)",
    spec: "react-dom/server",
    smoke: async (m, { imp }) => m.renderToString((await imp("react")).createElement("b", null, "x")),
  },
  "wrap-ansi": { spec: "wrap-ansi", smoke: (m) => m.default("hello world", 5) },
  yaml: { spec: "yaml", smoke: (m) => m.stringify(m.parse("a: 1")) },
  zod: { spec: "zod", smoke: (m) => m.z.object({ a: m.z.string() }).safeParse({ a: 1 }).success },
};

/** The package a bare specifier belongs to (`@scope/name/sub` → `@scope/name`). */
export function packageOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}
