/**
 * The contract runner's own isolation, asserted from inside it.
 *
 * `npm run test:contract` is the one suite that carries real PayPal sandbox
 * credentials, so it is the one whose reach into local state is least
 * recoverable: `state.json` in the repository's real `.paypal-emulator` holds
 * credential profiles in plaintext, and `readState()` renames a file it
 * cannot parse aside. Until #304 this runner had none of the guards the
 * offline projects got from #285 and #286. The suite was pointed somewhere
 * safe by convention (`tempDataDir("contract", …)` in
 * paypal-sandbox.contract.ts) and nothing enforced it.
 *
 * Wiring in `vitest.contract.config.mts` is not evidence the guards are live:
 * an alias can be present and inert. So each of the three is provoked here,
 * one case per row of #304's table, and each asserts the refusal names the
 * path, the reason, the test and the file, because a guard that only throws
 * leaves the developer hunting.
 *
 * Three properties this file needs, and the reasons:
 *
 *   • it does NOT call `tempDataDir()`. It asserts refusals, so it wants the
 *     un-redirected state: `tests/setup.ts` points every test file at the
 *     quarantine directory before it loads, and that is the state a contract
 *     file which forgot `tempDataDir()` is really in.
 *   • it needs no credentials and makes no network call, so it runs (and
 *     fails) on a machine that skips the sandbox scenarios entirely.
 *   • nothing it does can write, INCLUDING when a guard is inert, which is
 *     the case it exists for. `openSync(…, "r")` cannot create, `dataDir()`
 *     only resolves a string, and the database path is inside a directory
 *     that does not exist: with the libSQL alias removed the real client
 *     refuses it instead of creating a file (found in review of #305, where
 *     a path directly under the temp root left a 0-byte database behind). A
 *     test whose failure mode damages the thing it protects would be worse
 *     than no test.
 */
import { describe, expect, it } from "vitest";
import { createClient } from "@libsql/client";
import { openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dataDir } from "@/lib/env-flags";

/** The one directory no test may touch, whatever this machine holds in it. */
const REAL_DATA_DIR = resolve(process.cwd(), ".paypal-emulator");

/** This file, as the refusal names it. */
const THIS_FILE = "data-dir-guards.contract.ts";

/**
 * The message of the error `provoke` threw, or "" when it threw nothing.
 *
 * A helper rather than three `try`/`catch` blocks: every case asserts four
 * things about the same message, and an assertion on "" is what reports a
 * guard that is wired but inert.
 */
function refusalFrom(provoke: () => unknown): string {
  try {
    provoke();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

describe("the contract runner's data directory guards", () => {
  it("refuses a read under the repository's real data directory", () => {
    // tests/setup.ts, reached through `setupFiles`: the process-wide
    // filesystem guard. Lexical and ahead of disk, so it holds on a machine
    // that has no `.paypal-emulator` at all.
    const target = join(REAL_DATA_DIR, "state.json");

    const message = refusalFrom(() => openSync(target, "r"));

    expect(message).toContain(target);
    expect(message).toContain("real data directory");
    expect(message).toContain("refuses a read under");
    expect(message).toContain(THIS_FILE);
  });

  it("refuses a database open outside the data directory in force", () => {
    // tests/stubs/libsql-guard.ts, reached through the anchored
    // `@libsql/client` alias. `tests/setup.ts` re-points PAYPAL_EMULATOR_DATA_DIR at
    // the quarantine before every file, so the directory in force here is
    // always the quarantine, whichever order the runner loads its two files
    // in, and the refusal is always the quarantine one.
    //
    // The parent directory is deliberately absent: see the header.
    const target = join(
      tmpdir(),
      "emulator-contract-guard-must-not-exist",
      "must-not-open.db",
    );

    const message = refusalFrom(() => createClient({ url: `file:${target}` }));

    expect(message).toContain(target);
    expect(message).toContain("quarantine directory");
    expect(message).toContain("refuses a database open outside");
    expect(message).toContain(THIS_FILE);
  });

  it("refuses dataDir() when it resolves to the real data directory", () => {
    // tests/stubs/env-flags-guard.ts, reached through the anchored
    // `@/lib/env-flags` alias. This is the half the open-side guard cannot
    // see: a `state.json` read opens no database, and it is the half that
    // renamed a developer's credential file aside in #285.
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;

    let message: string;
    try {
      process.env.PAYPAL_EMULATOR_DATA_DIR = REAL_DATA_DIR;
      message = refusalFrom(() => dataDir());
    } finally {
      if (original === undefined) delete process.env.PAYPAL_EMULATOR_DATA_DIR;
      else process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }

    expect(message).toContain(REAL_DATA_DIR);
    expect(message).toContain("throwaway one");
    expect(message).toContain("refuses dataDir()");
    expect(message).toContain(THIS_FILE);
  });
});
