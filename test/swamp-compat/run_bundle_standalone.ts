// Entry point of the compiled bundle harness: scripts/run-swamp-compat.ts
// builds it with `bun build --compile` and runs each extension bundle
// through the binary, as a Swamp binary loads extensions from disk.
// `@swamp-club/buno/polyfill` resolves by self-reference, as consumers import it.

import "@swamp-club/buno/polyfill";
import "./run_bundle.ts";
