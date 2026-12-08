// Runs a script in a fresh process of the current runtime: `deno run -A`
// under Deno, `bun --preload ./src/polyfill.ts` under Bun. Used for behavior
// that ends or crashes the process (Deno.exit, uncaught errors, unload).
//
// Imports nothing, like _assert.ts.

export const isBun = "Bun" in globalThis;

function fromFileUrl(url: URL): string {
  const p = decodeURIComponent(url.pathname);
  return Deno.build.os === "windows" ? p.replace(/^\/([A-Za-z]:)/, "$1").replaceAll("/", "\\") : p;
}

const polyfill = fromFileUrl(new URL("../../src/polyfill.ts", import.meta.url));

export interface ChildResult {
  code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export async function runScript(
  source: string,
  env: Record<string, string> = {},
  denoFlags: string[] = [],
  scriptArgs: string[] = [],
): Promise<ChildResult> {
  const dir = await Deno.makeTempDir({ prefix: "buno_diff_" });
  const file = `${dir}/script.ts`;
  try {
    await Deno.writeTextFile(file, source);
    const args = isBun
      ? ["--preload", polyfill, file, ...scriptArgs]
      : ["run", "-A", "--quiet", ...denoFlags, file, ...scriptArgs];
    const out = await new Deno.Command(Deno.execPath(), {
      args,
      env: { NO_COLOR: "1", ...env },
    }).output();
    const dec = new TextDecoder();
    return {
      code: out.code,
      signal: out.signal,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

export interface RunChildOptions {
  /** Script arguments (Deno.args). */
  args?: string[];
  /** Added to the environment (NO_COLOR=1 unless `unset` names it). */
  env?: Record<string, string>;
  /** Variables removed from the inherited environment. */
  unset?: string[];
  /** Kills the child after this long (`timedOut` is then true). */
  timeoutMs?: number;
}

/**
 * Like runScript(), with script arguments, a controlled environment, stdin
 * closed (so no stream is a terminal) and a timeout for processes that
 * might not end on their own.
 */
export async function runChild(
  source: string,
  options: RunChildOptions = {},
): Promise<ChildResult & { timedOut: boolean }> {
  const dir = await Deno.makeTempDir({ prefix: "buno_diff_" });
  const file = `${dir}/script.ts`;
  const env: Record<string, string> = { ...Deno.env.toObject(), NO_COLOR: "1", ...options.env };
  for (const k of options.unset ?? []) delete env[k];
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, options.timeoutMs ?? 30_000);
  try {
    await Deno.writeTextFile(file, source);
    const args = isBun ? ["--preload", polyfill, file] : ["run", "-A", "--quiet", file];
    const out = await new Deno.Command(Deno.execPath(), {
      args: [...args, ...(options.args ?? [])],
      env,
      clearEnv: true,
      stdin: "null",
      signal: ac.signal,
    }).output();
    const dec = new TextDecoder();
    return {
      code: out.code,
      signal: out.signal,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    await Deno.remove(dir, { recursive: true });
  }
}

export interface SpawnedScript {
  child: Deno.ChildProcess;
  /** Resolves with the next line the child writes to stdout. */
  line(): Promise<string>;
  /** Writes a line to the child's stdin. */
  send(text: string): Promise<void>;
  /** Closes stdin, waits for the child, and removes its script. */
  finish(): Promise<Deno.CommandStatus>;
}

/** Starts a long-lived script with piped stdin/stdout, for line-by-line handshakes. */
export async function spawnScript(source: string, args: string[] = []): Promise<SpawnedScript> {
  const dir = await Deno.makeTempDir({ prefix: "buno_diff_" });
  const file = `${dir}/script.ts`;
  await Deno.writeTextFile(file, source);
  const child = new Deno.Command(Deno.execPath(), {
    args: isBun ? ["--preload", polyfill, file, ...args] : ["run", "-A", "--quiet", file, ...args],
    env: { NO_COLOR: "1" },
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const writer = child.stdin.getWriter();
  let buf = "";
  return {
    child,
    async line() {
      while (!buf.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`child exited before a line (buffered: ${JSON.stringify(buf)})`);
        buf += value;
      }
      const i = buf.indexOf("\n");
      const out = buf.slice(0, i);
      buf = buf.slice(i + 1);
      return out;
    },
    async send(text: string) {
      await writer.write(new TextEncoder().encode(`${text}\n`));
    },
    async finish() {
      await writer.close().catch(() => {});
      const status = await child.status;
      await reader.cancel().catch(() => {});
      await Deno.remove(dir, { recursive: true });
      return status;
    },
  };
}
