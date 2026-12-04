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
): Promise<ChildResult> {
  const dir = await Deno.makeTempDir({ prefix: "buno_diff_" });
  const file = `${dir}/script.ts`;
  try {
    await Deno.writeTextFile(file, source);
    const args = isBun ? ["--preload", polyfill, file] : ["run", "-A", "--quiet", ...denoFlags, file];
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
