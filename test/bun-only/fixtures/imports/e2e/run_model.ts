// Imports a Swamp-style extension (source or bundle), runs one method and
// prints its result as JSON, with the module's `greeting` export if any.
//
//   bun [--preload …/imports.ts] run_model.ts <module> <method> [argsJson] [globalArgsJson]

const [modulePath, method, argsJson = "{}", globalArgsJson = "{}"] = Bun.argv.slice(2);
if (!modulePath || !method) {
  console.error("usage: run_model.ts <module> <method> [argsJson] [globalArgsJson]");
  process.exit(2);
}
const mod = await import(modulePath);
const m = mod.model?.methods?.[method];
if (typeof m?.execute !== "function") throw new Error(`${modulePath}: no method ${method}`);
const args = m.arguments ? await m.arguments.parseAsync(JSON.parse(argsJson)) : JSON.parse(argsJson);
const globalArgs = await mod.model.globalArguments.parseAsync(JSON.parse(globalArgsJson));
const result = await m.execute(args, { globalArgs });
console.log(JSON.stringify({ type: mod.model.type, result, greeting: mod.greeting }));
