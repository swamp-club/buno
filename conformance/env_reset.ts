/**
 * Evaluated before the polyfill by conformance/preload.ts. Upstream runs its
 * unit tests without `NO_COLOR` (tty_color_test.ts asserts `Deno.noColor` is
 * false in a child that inherits the environment), but buno's CI exports
 * `NO_COLOR=1` for readable logs, so the variable is removed here — before
 * `Deno.noColor` is read and before any test spawns a child.
 */
delete process.env.NO_COLOR;
