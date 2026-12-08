import { format } from "node:util";

/**
 * The line Node's console prints for one call: `util.format` over its
 * arguments. A test asserts on this, not on `call[0]`, so it checks what the
 * developer at the terminal reads rather than the format string the source
 * happens to pass (#1485).
 */
export function printed(args: readonly unknown[]): string {
  return format(...args);
}
