// Imports both extensions in one process and prints what each saw: the
// sources (through the buno/imports runtime plugin) with no arguments, or
// two bundles given as arguments.

const [a, b] = Bun.argv.length > 3 ? [Bun.argv[2]!, Bun.argv[3]!] : ["./ext_a.ts", "./ext_b.ts"];
const modA = await import(a);
const modB = await import(b);
console.log(JSON.stringify({
  a: { lodash: modA.lodash, semver: modA.semver },
  b: { lodash: modB.lodash, semver: modB.semver },
}));
