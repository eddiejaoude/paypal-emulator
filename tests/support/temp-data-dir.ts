import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll } from "vitest";

/**
 * A throwaway `.studio` data directory for one unit-test file.
 *
 * Thirty test files opened a real SQLite database and each hand-rolled the
 * same five-line preamble: mkdtemp, point STUDIO_DATA_DIR at it, force the
 * mode by setting/clearing PAYPAL_ENVIRONMENT and the credential pair, and
 * register an afterAll to delete it. Copy-pasted, it drifted — some files
 * forgot STUDIO_FORWARD_URL and so ran with whatever the developer's shell
 * had exported, which silently turned `emitWebhook` from "record in-process"
 * into "POST to a real URL".
 *
 * MUST be called at module top level, before the modules under test are
 * imported: lib/db and lib/state-store resolve their file paths at module
 * load, so a data dir set inside `beforeAll` arrives too late. That is why
 * every caller pairs this with a deferred `await import(...)`.
 *
 * Returns the directory, for the tests that assert against files on disk.
 */
export interface TempDataDirOptions {
  /**
   * What PAYPAL_ENVIRONMENT should say. `"offline"` is the usual choice (the
   * emulator-backed mode most stores are exercised in); `null` DELETES it, so
   * the mode falls out of the credential check alone. Omitted leaves whatever
   * the process already had.
   */
  environment?: "offline" | "sandbox" | "live" | null;
  /**
   * `false` deletes both PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET (no
   * account reachable → offline is forced); `true` sets the test pair, which
   * is what puts Studio in a credentialed mode. Omitted leaves them alone.
   */
  credentials?: boolean;
  /**
   * Delete STUDIO_FORWARD_URL. Set this whenever the file exercises webhook
   * emission: with no forward target `emitWebhook` records into Studio's own
   * feed in-process instead of trying to POST anywhere.
   */
  noForwardUrl?: boolean;
}

/** The credential pair a credentialed test runs with. Never a real one. */
export const TEST_CLIENT_ID = "test-client-id";
export const TEST_CLIENT_SECRET = "test-secret";

export function tempDataDir(
  label: string,
  options: TempDataDirOptions = {},
): string {
  const dir = mkdtempSync(`${tmpdir()}/studio-${label}-`);
  process.env.STUDIO_DATA_DIR = dir;

  if ("environment" in options) {
    if (options.environment === null) delete process.env.PAYPAL_ENVIRONMENT;
    else if (options.environment !== undefined) {
      process.env.PAYPAL_ENVIRONMENT = options.environment;
    }
  }

  if (options.credentials === true) {
    process.env.PAYPAL_CLIENT_ID = TEST_CLIENT_ID;
    process.env.PAYPAL_CLIENT_SECRET = TEST_CLIENT_SECRET;
  } else if (options.credentials === false) {
    delete process.env.PAYPAL_CLIENT_ID;
    delete process.env.PAYPAL_CLIENT_SECRET;
  }

  if (options.noForwardUrl) delete process.env.STUDIO_FORWARD_URL;

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  return dir;
}
