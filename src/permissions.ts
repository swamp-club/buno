/**
 * `Deno.permissions`, `Deno.Permissions`, `Deno.PermissionStatus`
 * (item 46 §3.8, Tier 3).
 *
 * An in-memory policy, **not a security boundary**: every descriptor is
 * `"granted"` unless `installDenoGlobal({ permissions })` supplies a policy;
 * `revoke` moves a descriptor to `"prompt"` (a whole permission, such as
 * `{ name: "read" }`, with every descriptor of that name), `request` back to
 * `"granted"` (unless the policy denies it), as an interactive Deno does when
 * every prompt is answered "y" (granting a path also covers paths under it).
 * Non-interactive Deno denies every prompt instead. As in Deno, revoking a
 * single descriptor does nothing while the whole permission is granted (the
 * default, like `--allow-read`); otherwise it drops each grant covering it.
 * A function policy is consulted per descriptor, so its grants are revoked
 * per descriptor, and `partial` is always false (Deno sets it when a granted
 * permission has denied descriptors). Validation, status caching (one
 * `PermissionStatus` per descriptor key, a `change` event when its state
 * changes), and the illegal-constructor checks follow Deno 2.9.8's
 * runtime/js/10_permissions.js.
 */

import { resolve, sep } from "node:path";

import { pathFromURL } from "./errors.ts";

export type PermissionState = "granted" | "denied" | "prompt";
export type PermissionName = "read" | "write" | "net" | "env" | "sys" | "run" | "ffi" | "import";

export interface PermissionDescriptor {
  name: PermissionName;
  path?: string | URL;
  host?: string;
  variable?: string;
  kind?: string;
  command?: string | URL;
}

/**
 * Test policy: per permission name, `true`/`"granted"` (default), `false`/
 * `"denied"`, `"prompt"`, or a function deciding per descriptor.
 */
export type PermissionPolicy = Partial<
  Record<PermissionName, boolean | PermissionState | ((desc: PermissionDescriptor) => PermissionState)>
>;

const permissionNames: readonly PermissionName[] = ["read", "write", "net", "env", "sys", "run", "ffi", "import"];

const SYS_KINDS = new Set([
  "loadavg",
  "hostname",
  "osRelease",
  "osUptime",
  "networkInterfaces",
  "systemMemoryInfo",
  "uid",
  "gid",
  "cpus",
  "homedir",
  "getegid",
  "username",
  "statfs",
  "getPriority",
  "setPriority",
  "userInfo",
  "inspector",
]);

const illegalConstructorKey = Symbol("illegalConstructorKey");

interface RawStatus {
  state: PermissionState;
  partial: boolean;
  status?: PermissionStatus;
}

export class PermissionStatus extends EventTarget {
  #status: RawStatus;
  onchange: ((this: PermissionStatus, ev: Event) => unknown) | null = null;

  constructor(...args: unknown[]) {
    const [status = null, key = null] = args;
    if (key !== illegalConstructorKey) {
      throw new TypeError("Illegal constructor");
    }
    super();
    this.#status = status as RawStatus;
  }

  get state(): PermissionState {
    return this.#status.state;
  }

  get partial(): boolean {
    return this.#status.partial;
  }

  override dispatchEvent(event: Event): boolean {
    let dispatched = super.dispatchEvent(event);
    if (dispatched && this.onchange) {
      this.onchange.call(this, event);
      dispatched = !event.defaultPrevented;
    }
    return dispatched;
  }

  [Symbol.for("Deno.customInspect")](inspect: (v: unknown, o?: unknown) => string, options?: unknown): string {
    const object: Record<string, unknown> = { state: this.state, onchange: this.onchange };
    if (this.partial) object.partial = this.partial;
    return `${this.constructor.name} ${inspect(object, options)}`;
  }
}

function isValidDescriptor(desc: unknown): desc is PermissionDescriptor {
  return typeof desc === "object" && desc !== null &&
    permissionNames.includes((desc as { name?: PermissionName }).name as PermissionName);
}

function validate(desc: PermissionDescriptor): void {
  if (desc.name === "net" || desc.name === "import") {
    if (desc.host !== undefined) checkHost(desc.host);
  } else if (desc.name === "sys") {
    if (desc.kind !== undefined && !SYS_KINDS.has(desc.kind)) {
      throw new TypeError(`unknown system info kind "${desc.kind}"`);
    }
  }
}

function checkHost(host: string): void {
  if (host.includes("://")) {
    throw new URIError(`invalid value '${host}': URLs are not supported, only domains and IPs`);
  }
  // `host[:port]`, IPv6 in brackets.
  const m = /^(\[[0-9A-Fa-f:.]+\]|[^:/\s[\]]+)(?::(\d{1,5}))?$/.exec(host);
  if (!m) throw new URIError(`invalid host '${host}': invalid char found in FQDN`);
  if (m[2] !== undefined && Number(m[2]) > 65535) throw new URIError(`invalid port in '${host}'`);
}

function formDescriptor(desc: PermissionDescriptor): void {
  if (desc.name === "read" || desc.name === "write" || desc.name === "ffi") {
    if (desc.path !== undefined) desc.path = pathFromURL(desc.path);
  } else if (desc.name === "run") {
    if (desc.command !== undefined) desc.command = pathFromURL(desc.command);
  }
}

function cacheKey(desc: PermissionDescriptor): string {
  let key: string = desc.name;
  if ((desc.name === "read" || desc.name === "write" || desc.name === "ffi") && "path" in desc) {
    key += `-${String(desc.path)}&`;
  } else if ((desc.name === "net" || desc.name === "import") && "host" in desc) {
    key += `-${desc.host}&`;
  } else if (desc.name === "run" && desc.command) {
    key += `-${String(desc.command)}&`;
  } else if (desc.name === "env" && desc.variable) {
    key += `-${desc.variable}&`;
  } else if (desc.name === "sys" && desc.kind) {
    key += `-${desc.kind}&`;
  } else {
    key += "$";
  }
  return key;
}

/** Builds a `Deno.permissions` object over an optional policy. */
export class Permissions {
  constructor(...args: unknown[]) {
    if (args[0] !== illegalConstructorKey) {
      throw new TypeError("Illegal constructor");
    }
  }

  query(desc: PermissionDescriptor): Promise<PermissionStatus> {
    try {
      return Promise.resolve(this.querySync(desc));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  querySync(desc: PermissionDescriptor): PermissionStatus {
    return operate(this, desc, "query", "is not a valid permission name");
  }

  revoke(desc: PermissionDescriptor): Promise<PermissionStatus> {
    try {
      return Promise.resolve(this.revokeSync(desc));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  revokeSync(desc: PermissionDescriptor): PermissionStatus {
    return operate(this, desc, "revoke", "is not a valid permission name");
  }

  request(desc: PermissionDescriptor): Promise<PermissionStatus> {
    try {
      return Promise.resolve(this.requestSync(desc));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  requestSync(desc: PermissionDescriptor): PermissionStatus {
    return operate(this, desc, "request", "is not a valid permission name.");
  }
}

interface PolicyState {
  policy: PermissionPolicy;
  overrides: Map<string, PermissionState>;
  cache: Map<string, RawStatus>;
}

const states = new WeakMap<Permissions, PolicyState>();

function policyState(desc: PermissionDescriptor, s: PolicyState): PermissionState {
  const rule = s.policy[desc.name];
  if (typeof rule === "function") return rule(desc);
  if (rule === false || rule === "denied") return "denied";
  if (rule === "prompt") return "prompt";
  return "granted";
}

/**
 * Whether the whole permission is granted (Deno's `granted_global`): by a
 * granted rule (`--allow-read`) unless revoked, or by a `request` of it.
 */
function wholeGranted(name: PermissionName, s: PolicyState): boolean {
  const override = s.overrides.get(`${name}$`);
  if (override !== undefined) return override === "granted";
  const rule = s.policy[name];
  return rule === undefined || rule === true || rule === "granted";
}

/**
 * State of a descriptor, following Deno 2.9.8's permission model: a denial
 * always wins; a granted whole permission covers every descriptor; otherwise
 * a descriptor is granted by the policy (unless the whole permission was
 * revoked) or by a `request` of it or of a descriptor covering it (a parent
 * path, a host without port).
 */
function descriptorState(desc: PermissionDescriptor, key: string, s: PolicyState): PermissionState {
  const base = policyState(desc, s);
  if (base === "denied") return "denied";
  const own = s.overrides.get(key);
  if (own !== undefined) return own;
  if (wholeGranted(desc.name, s)) return "granted";
  if (coveredByGrant(s, desc)) return "granted";
  return s.overrides.get(`${desc.name}$`) === "prompt" ? "prompt" : base;
}

function operate(
  self: Permissions,
  desc: PermissionDescriptor,
  op: "query" | "revoke" | "request",
  invalidSuffix: string,
): PermissionStatus {
  if (!isValidDescriptor(desc)) {
    throw new TypeError(`The provided value "${(desc as { name?: string } | null | undefined)?.name}" ${invalidSuffix}`);
  }
  formDescriptor(desc);
  const s = states.get(self)!;
  // Deno checks `sys` kinds and `net`/`import` hosts only when the whole
  // permission is not granted (with `--allow-sys`/`-A` anything is granted).
  if (!wholeGranted(desc.name, s)) validate(desc);
  const key = cacheKey(desc);
  const whole = `${desc.name}$`;
  if (key === whole) {
    const base = policyState(desc, s);
    if (op === "revoke" && base !== "denied") {
      // Deno clears the global grant and every per-descriptor grant; denials stay.
      s.overrides.set(whole, "prompt");
      clearDescriptorOverrides(s, desc.name);
    } else if (op === "request" && base !== "denied") {
      if (base === "granted" && typeof s.policy[desc.name] !== "function") s.overrides.delete(whole);
      else s.overrides.set(whole, "granted");
      clearDescriptorOverrides(s, desc.name);
    }
    return cache(s, key, { state: s.overrides.get(whole) ?? base, partial: false });
  }
  if (op === "revoke" && !wholeGranted(desc.name, s)) {
    // Under a granted whole permission Deno ignores a descriptor revoke.
    // Otherwise it drops every grant covering the descriptor (the same or a
    // parent path, a host without port); grants beneath it stay.
    for (const [k, v] of [...s.overrides]) {
      if (v === "granted" && grantCovers(k, desc)) s.overrides.delete(k);
    }
    // A function policy's grant is per descriptor: revoke that descriptor.
    if (typeof s.policy[desc.name] === "function" && descriptorState(desc, key, s) === "granted") {
      s.overrides.set(key, "prompt");
    }
  } else if (op === "request") {
    const state = descriptorState(desc, key, s);
    if (state === "prompt") s.overrides.set(key, "granted");
  }
  return cache(s, key, { state: descriptorState(desc, key, s), partial: false });
}

/** Whether a descriptor granted by `request` covers `desc`. */
function coveredByGrant(s: PolicyState, desc: PermissionDescriptor): boolean {
  for (const [k, v] of s.overrides) {
    if (v === "granted" && grantCovers(k, desc)) return true;
  }
  return false;
}

/**
 * Deno's `stronger_than`: whether the descriptor behind cache key `grantKey`
 * covers `desc`. A path covers itself and the paths under it; a host without
 * port covers every port of it; other values cover only themselves.
 */
function grantCovers(grantKey: string, desc: PermissionDescriptor): boolean {
  const prefix = `${desc.name}-`;
  if (!grantKey.startsWith(prefix) || !grantKey.endsWith("&")) return false;
  const granted = grantKey.slice(prefix.length, -1);
  const descKey = cacheKey(desc);
  if (grantKey === descKey) return true;
  switch (desc.name) {
    case "read":
    case "write":
    case "ffi": {
      if (desc.path === undefined) return false;
      const target = resolvePath(desc.path);
      const base = resolvePath(granted);
      return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
    }
    case "net":
    case "import": {
      if (desc.host === undefined) return false;
      return !hasPort(granted) && hostname(desc.host) === granted;
    }
    default:
      return false;
  }
}

function hasPort(host: string): boolean {
  return /:\d+$/.test(host) && (!host.startsWith("[") || host.includes("]:"));
}

function hostname(host: string): string {
  return hasPort(host) ? host.slice(0, host.lastIndexOf(":")) : host;
}

function resolvePath(p: string | URL): string {
  const str = String(p);
  return resolve(str.startsWith("file:") ? pathFromURL(str) : str);
}

/** Drops every per-descriptor override of a permission. */
function clearDescriptorOverrides(s: PolicyState, name: PermissionName): void {
  const prefix = `${name}-`;
  for (const k of [...s.overrides.keys()]) {
    if (k.startsWith(prefix)) s.overrides.delete(k);
  }
}

function cache(s: PolicyState, key: string, raw: RawStatus): PermissionStatus {
  const cached = s.cache.get(key);
  if (cached) {
    if (cached.state !== raw.state || cached.partial !== raw.partial) {
      cached.state = raw.state;
      cached.partial = raw.partial;
      cached.status!.dispatchEvent(new Event("change", { cancelable: false }));
    }
    return cached.status!;
  }
  raw.status = new PermissionStatus(raw, illegalConstructorKey);
  s.cache.set(key, raw);
  return raw.status;
}

export function createPermissions(policy: PermissionPolicy = {}): Permissions {
  const p = new Permissions(illegalConstructorKey);
  states.set(p, { policy, overrides: new Map(), cache: new Map() });
  return p;
}
