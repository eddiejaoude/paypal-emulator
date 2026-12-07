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
import {
  expandConfig,
  isInMemoryConfig,
} from "../../node_modules/@libsql/core/lib-esm/config.js";
import { refusal, refuse } from "./data-dir-check";

export * from "../../node_modules/@libsql/client/lib-esm/node.js";

/**
 * The local file a libSQL config names, or null when it names no file at all
 * (`:memory:`, and the http/ws transports nothing local uses).
 *
 * Read through libSQL's own `expandConfig`, the call every entrypoint makes
 * before it opens anything, not from the url as written: it lowercases the
 * scheme and percent-decodes the path, so `file:<dir>/%2E%2E/x.db` opens
 * `<dir>/../x.db` and `FILE:` opens a file too. Reading the raw string judged
 * a path libSQL never opened (#1466). It also takes both spellings lib/db.ts
 * and the tests use, `file:/abs/path` and `file:///abs/path`.
 */
function localFile(config: Config): string | null {
  const expanded = expandConfig(config, true);
  if (expanded.scheme !== "file" || isInMemoryConfig(expanded)) return null;
  return expanded.path;
}

/**
 * Why this guard refuses `file`, or null when it may be opened. A path that
 * is itself a `file:` url is refused by its spelling: libSQL's native handle
 * opens with SQLite URI filenames on (which is how `file::memory:?cache=shared`
 * works as a path), so it reads that path as a second url and decodes it
 * again, while `refuse()` would resolve it as a relative name under the cwd
 * (review of #1478). Nothing in the tree needs the spelling: lib/db.ts and the
 * tests build `file:/abs/path` and `file:///abs/path`.
 */
function refuseFile(file: string): string | null {
  if (/^file:/i.test(file)) {
    return "its path is itself a file: url, which SQLite would read as a second url";
  }
  return refuse(file);
}

export function createClient(config: Config): Client {
  const file = localFile(config);
  const reason = file === null ? null : refuseFile(file);
  if (reason !== null) {
    throw refusal(`Refusing to open the database ${file}`, reason);
  }
  return openReal(config);
}
