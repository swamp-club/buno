import { id as cel } from "cel-js";
import { id as react } from "react";
import { id as jsxRuntime } from "react/jsx-runtime";
import { id as stdPath } from "@std/path";
import { id as stdPosix } from "@std/path/posix";
import { greet } from "greet";
import { a } from "./scoped/a.ts";
import { b } from "./scoped/deeper/b.ts";
import { util as plain } from "#util/plain.ts";
import { util as special } from "#util/special.ts";
import { thing } from "mixed/deep/thing.ts";
import { existsSync } from "fs-alias";
import { lib } from "@fixture/lib";
import { lib as libAlias } from "lib-alias";
import { scoring } from "@fixture/scoring";
import { source } from "@fixture/scoring/source";
import { id as fallbackNpm } from "npm:fallback-npm@3/sub";
import { id as jsrTool } from "jsr:@fix/tool@1/extra";
import { tsx } from "./generic.tsx";
import { mts } from "./helper.mts";
import legacy from "./legacy.js";
import { strings } from "./strings.ts";
import type { Unused } from "npm:does-not-exist@1";

type _T = Unused;
const dynamic = await import("@fixture/scoring/source");
const dynamicNpm = await import("npm:fallback-npm@3");

console.log(JSON.stringify({
  cel,
  react,
  jsxRuntime,
  stdPath,
  stdPosix,
  greet,
  a,
  b,
  plain,
  special,
  thing,
  fsAlias: typeof existsSync,
  lib,
  libAlias,
  scoring,
  source,
  fallbackNpm,
  jsrTool,
  tsx,
  mts,
  legacy: (legacy as { legacy: string }).legacy,
  strings,
  dynamic: dynamic.source,
  dynamicNpm: dynamicNpm.id,
}));
