import { createErrorsNamespace } from "./errors.ts";
import { test } from "./test.ts";

export interface DenoEnv {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  has(key: string): boolean;
  toObject(): Record<string, string>;
}

export const env: DenoEnv = {
  get(key: string): string | undefined {
    return process.env[key];
  },
  set(key: string, value: string): void {
    process.env[key] = value;
  },
  delete(key: string): void {
    delete process.env[key];
  },
  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(process.env, key) &&
      process.env[key] !== undefined;
  },
  toObject(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  },
};

export const Deno = {
  get args(): string[] {
    return Bun.argv.slice(2);
  },
  cwd(): string {
    return process.cwd();
  },
  exit(code?: number): never {
    process.exit(code);
  },
  env,
  errors: createErrorsNamespace(),
  test,
};

export type DenoShim = typeof Deno;

export function installDenoGlobal(options?: { force?: boolean }): DenoShim {
  const globalObj = globalThis as Record<string, unknown>;
  if (options?.force || !("Deno" in globalObj)) {
    Object.defineProperty(globalObj, "Deno", {
      value: Deno,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  return globalObj.Deno as DenoShim;
}
