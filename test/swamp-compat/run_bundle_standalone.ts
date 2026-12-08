// Entry point of the compiled bundle harness: scripts/run-swamp-compat.ts
// builds it with `bun build --compile` and runs each extension bundle
// through the binary, as a Swamp binary loads extensions from disk.
// `buno/polyfill` resolves by self-reference, as consumers import it.

import "buno/polyfill";
import "./run_bundle.ts";
