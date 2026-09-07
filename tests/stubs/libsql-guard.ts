/**
 * The libSQL client the unit and component suites get, with one assertion
 * wrapped around `createClient`: the file being opened has to live inside the
 * throwaway data directory the test file redirected `STUDIO_DATA_DIR` to.
 *
 * This exists because a green suite was not evidence of an isolated one —
 * tests/stubs/data-dir-check.ts holds the full story and the predicate both
 * guards share. This half catches the open; tests/stubs/env-flags-guard.ts
 * catches the `dataDir()` resolution that leads to one, and also the reads
 * and writes that never open a database at all (`state.json`).
 *
 * Kept as its own guard rather than folded into the env-flags one: not every
 * open goes through `dataDir()` (a test may build a url itself, and
 * `data-dir-isolation.test.ts` does exactly that), and this one names the
 * FILE, which is what a developer needs when a path is frozen somewhere up
 * the chain.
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
import { createClient as openReal } from "@libsql/client/node";
import type { Client, Config } from "@libsql/client/node";
import { refusal, refuse } from "./data-dir-check";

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

export function createClient(config: Config): Client {
  const file = localFile(config.url);
  const reason = file === null ? null : refuse(file);
  if (reason !== null) {
    throw refusal(`Refusing to open the database ${file}`, reason);
  }
  return openReal(config);
}
