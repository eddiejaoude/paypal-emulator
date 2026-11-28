/**
 * The libSQL client every suite gets — unit, component, and since #304 the
 * sandbox contract runner — with one assertion
 * wrapped around `createClient`: the file being opened has to live inside the
 * throwaway data directory the test file redirected `PAYPAL_EMULATOR_DATA_DIR` to.
 *
 * This exists because a green suite was not evidence of an isolated one.
 * tests/stubs/data-dir-check.ts holds the full story and the predicates every
 * guard shares. This half catches native database opens. The process-wide
 * filesystem guard cannot see libSQL's native SQLite handle, while the
 * env-flags guard catches `dataDir()` before application code reaches either.
 *
 * Kept as its own guard because not every database open goes through
 * `dataDir()`: a test may build a URL itself, and
 * `data-dir-isolation.test.ts` does exactly that. This guard names the file,
 * which is what a developer needs when a path is frozen somewhere upstream.
 *
 * Wired in as a `resolve.alias` in vitest.config.mts and, since #304, in
 * vitest.contract.config.mts, rather than as a `vi.mock` in a setup file,
 * deliberately. Two unit files
 * (tests/unit/bounded-reads.test.ts, tests/unit/db-bootstrap.test.ts) mock
 * `@libsql/client` themselves to record statements, and a per-file mock
 * REPLACES one registered in a setup file — the two files exercising the most
 * database machinery would have been the two the guard could not see. An
 * alias is resolution, not mocking: their `vi.importActual` lands here too,
 * so their recorders wrap the guarded client instead of escaping it.
 *
 * The config aliases every entrypoint that can open a local file: `.`,
 * `/node`, and the `/sqlite3` one they both delegate a `file:` url to. That
 * last one is the native handle itself, invisible to the filesystem guard,
 * so an import of it would otherwise have been the one local open nothing
 * checked; it lands here rather than on its own implementation, which is
 * indistinguishable for the `file:` urls that are the only thing it accepts.
 * This stub reaches the installed implementation by file path so its own
 * import cannot resolve back here.
 *
 * What no guard here can see: `libsql`, the native driver underneath, opened
 * directly. It is not a dependency of this project (package.json has
 * `@libsql/client` alone) and its own import from inside node_modules is
 * never processed by Vite, so there is nothing to alias. Adding a second
 * database driver means adding an alias beside these.
 */
import {
  createClient as openReal,
  type Client,
  type Config,
} from "../../node_modules/@libsql/client/lib-esm/node.js";
import { refusal, refuse } from "./data-dir-check";

export * from "../../node_modules/@libsql/client/lib-esm/node.js";

/**
 * The local file a libSQL url names, or null when it names no file at all
 * (`:memory:`, and the http/ws transports nothing local uses).
 */
function localFile(url: string): string | null {
  if (!url.startsWith("file:")) return null;
  const rest = url.slice("file:".length);
  // Both spellings reach libSQL: `file:/abs/path` (what lib/db.ts builds by
  // concatenation) and the url form `file:///abs/path`.
  return rest.startsWith("//") ? rest.replace(/^\/\/[^/]*/, "") : rest;
}

export function createClient(config: Config): Client {
  const file = localFile(config.url);
  const reason = file === null ? null : refuse(file);
  if (reason !== null) {
    throw refusal(`Refusing to open the database ${file}`, reason);
  }
  return openReal(config);
}
