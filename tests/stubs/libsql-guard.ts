/**
 * The libSQL client the unit and component suites get, with one assertion
 * wrapped around `createClient`: the file being opened has to live inside the
 * throwaway data directory the test file redirected `STUDIO_DATA_DIR` to.
 *
 * This exists because a green suite was not evidence of an isolated one. Both
 * `lib/state-store.ts` and `lib/db.ts` resolved the data dir into a
 * module-level constant, so any static import chain that reached them froze
 * it at the developer's real `.studio` before a test could redirect it — and
 * ESM hoists imports above every statement, so `tempDataDir()` on line one is
 * still too late. The suite then read and WROTE the developer's live
 * database: `getSyncRunTotals` only added rows, but the same binding is used
 * by tests that DELETE, and Studio's `.studio/` holds subscriber rows that
 * arrive only from webhook deliveries and can never be re-fetched. It
 * surfaced as one arithmetic failure on one machine and passed everywhere
 * else, which is the worst possible way for a data-integrity bug to present
 * itself (#285).
 *
 * So the paths are lazy now, and this makes the property that was assumed
 * ASSERTED: the next module that freezes a path, or the next test file that
 * opens a database without a temp data dir, fails here with the path it tried
 * to open and the test that tried it.
 *
 * Wired in as a `resolve.alias` in vitest.config.ts rather than as a
 * `vi.mock` in a setup file, deliberately. Two unit files
 * (tests/unit/bounded-reads.test.ts, tests/unit/db-bootstrap.test.ts) mock
 * `@libsql/client` themselves to record statements, and a per-file mock
 * REPLACES one registered in a setup file — the two files exercising the most
 * database machinery would have been the two the guard could not see. An
 * alias is resolution, not mocking: their `vi.importActual` lands here too,
 * so their recorders wrap the guarded client instead of escaping it.
 *
 * `@libsql/client/node` is the real package under a specifier the alias does
 * not match (it is anchored to the exact id), and is the same build the alias
 * intercepts — so nothing about the client itself changes here.
 */
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { createClient as openReal } from "@libsql/client/node";
import type { Client, Config } from "@libsql/client/node";
import { expect } from "vitest";

export * from "@libsql/client/node";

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

/** Where a test file's databases are allowed to be, or a refusal to say why. */
function refuse(file: string): string | null {
  const dir = process.env.STUDIO_DATA_DIR;
  if (!dir) {
    return (
      "no STUDIO_DATA_DIR is set, so this opened whatever `.studio` the " +
      "process happened to be pointed at, which is the developer's real " +
      "one. Call tempDataDir() at the top of the test file"
    );
  }
  // The temp root, not just "inside STUDIO_DATA_DIR": a test that pointed the
  // variable at `.studio` itself would otherwise pass its own check.
  const root = resolve(tmpdir());
  const target = resolve(dir);
  if (target !== root && !target.startsWith(root + sep)) {
    return `STUDIO_DATA_DIR is ${target}, which is not under ${root}. A unit test's data directory must be a throwaway one (tempDataDir())`;
  }
  const path = resolve(file);
  if (path !== target && !path.startsWith(target + sep)) {
    return `it is outside the test's data directory ${target}`;
  }
  return null;
}

export function createClient(config: Config): Client {
  const file = localFile(config.url);
  const reason = file === null ? null : refuse(file);
  if (reason !== null) {
    const { currentTestName, testPath } = expect.getState();
    throw new Error(
      `Refusing to open the database ${file}: ${reason}.\n` +
        `  Opened by: ${currentTestName ?? "(module scope)"} in ${testPath ?? "(unknown file)"}\n` +
        "  A unit test may only touch a temporary data directory. See " +
        "tests/stubs/libsql-guard.ts and issue #285.",
    );
  }
  return openReal(config);
}
