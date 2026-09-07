import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

/**
 * A throwaway `.studio` data directory for one unit-test file.
 *
 * Thirty test files opened a real SQLite database and each hand-rolled the
 * same five-line preamble: mkdtemp, point STUDIO_DATA_DIR at it, force the
 * mode, and register an afterAll to delete it. Copy-pasted, it drifted — some
 * files forgot STUDIO_FORWARD_URL and so ran with whatever the developer's
 * shell had exported, which silently turned `emitWebhook` from "record
 * in-process" into "POST to a real URL".
 *
 * Call it at module top level, before anything under test can run. It used
 * to be a hard requirement for the wrong reason: lib/db and lib/state-store
 * resolved their paths at module LOAD, so a data dir set even one statement
 * after an import that reached them was already too late, and the suite read
 * and wrote the developer's real `.studio` (#285). Those paths are resolved
 * per use now, so the deferred `await import(...)` most callers pair this
 * with is belt and braces rather than the load-bearing part.
 *
 * What still matters is that this runs before the first READ of the data
 * dir, not just the first database open: a client is cached per file, and
 * both guards refuse anything outside the directory this returns —
 * tests/stubs/libsql-guard.ts on the open, tests/stubs/env-flags-guard.ts on
 * the `dataDir()` call every `state.json` read goes through as well.
 *
 * Returns the directory, for the tests that assert against files on disk.
 */
export interface TempDataDirOptions {
  /**
   * Which of Studio's two modes the file runs in. `"offline"` (the usual
   * choice: the emulator-backed mode most stores are exercised in) pins it
   * with STUDIO_OFFLINE=1; `"sandbox"` and `null` both unpin it, leaving the
   * mode to fall out of whether a profile is stored. Omitted leaves whatever
   * the process already had.
   *
   * PAYPAL_ENVIRONMENT is not what decides this any more, and is deleted
   * whenever this option is passed: the only thing Studio still reads it for
   * is the live-intent boot refusal, so a value inherited from the
   * developer's shell would refuse the run rather than change the mode.
   */
  environment?: "offline" | "sandbox" | null;
  /**
   * `true` seeds ONE stored credential profile into `state.json` before the
   * modules under test load it — that is what puts Studio in a credentialed
   * mode now that `.env.local` is not a credential source. `false` leaves the
   * data dir empty (no profile reachable → offline is forced).
   *
   * Either value also deletes PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET. They
   * no longer authenticate anything, but `importLegacyEnvCredentials()` still
   * adopts them, so a pair exported in the developer's shell would otherwise
   * appear as an extra profile in whichever file happened to trigger a boot.
   */
  credentials?: boolean;
  /**
   * How many profiles `credentials: true` seeds (default 1, max 2). Two is
   * what a per-profile-database test needs: each profile has its own
   * `sandbox.<id>.db`, and "the files do not mix" is only assertable with
   * more than one of them. The FIRST is the active one, so a one-profile file
   * behaves identically either way.
   */
  profiles?: 1 | 2;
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

/** The id of the profile `credentials: true` seeds. */
export const TEST_PROFILE_ID = "test";

/** The label of the profile `credentials: true` seeds. */
export const TEST_PROFILE_LABEL = "Test sandbox";

/** The id of the SECOND profile, seeded only with `profiles: 2`. */
export const SECOND_PROFILE_ID = "test-two";

/** The label of that second profile. */
export const SECOND_PROFILE_LABEL = "Second sandbox";

/**
 * The SECOND profile's pair. A different app, which is the point: a test that
 * cares whose token or whose file a write used cannot tell two profiles apart
 * while they share credentials — and the webhook fake now answers by app
 * (see `tokenForClient` in webhook-ingest-harness).
 */
export const SECOND_CLIENT_ID = `${TEST_CLIENT_ID}-two`;
export const SECOND_CLIENT_SECRET = `${TEST_CLIENT_SECRET}-two`;

/** The database file basename a profile's data lives in (see lib/db.ts). */
export function sandboxDbFile(profileId: string): string {
  return `sandbox.${profileId}.db`;
}

/**
 * The seeded profiles, written straight to disk rather than through
 * `addCredentialProfile`: the helper runs before the modules under test are
 * imported, and importing the (server-only) profile store here would resolve
 * its data dir against the previous file's directory.
 */
function seedProfiles(dir: string, count: 1 | 2): void {
  const profile = {
    id: TEST_PROFILE_ID,
    label: TEST_PROFILE_LABEL,
    clientId: TEST_CLIENT_ID,
    secret: TEST_CLIENT_SECRET,
    createdAt: "2025-01-01T00:00:00.000Z",
    appId: null,
    lastTestedAt: null,
    lastTestOk: false,
    notes: null,
    accountEmail: null,
  };
  const second = {
    ...profile,
    id: SECOND_PROFILE_ID,
    label: SECOND_PROFILE_LABEL,
    clientId: SECOND_CLIENT_ID,
    secret: SECOND_CLIENT_SECRET,
  };
  const profiles = count === 2 ? [profile, second] : [profile];
  const state = {
    // "real", not null: a credentialed file is asking for sandbox mode, and
    // "no choice made yet" is not that.
    dataSource: "real",
    config: {
      credential_profiles: JSON.stringify(profiles),
      active_credential_profile: TEST_PROFILE_ID,
      // Mark the one-shot .env.local adoption as already done. A file that
      // boots instrumentation would otherwise import whatever pair the
      // developer's shell exported and end up with a second profile.
      legacy_env_import_done: "1",
    },
  };
  // 0600 for the same reason lib/state-store writes it that way: the file
  // holds a secret, even a fake one — and a harness that created it 0644
  // would make tests/unit/state-file-permissions.test.ts pass on its own
  // first write instead of on the store's.
  writeFileSync(
    join(dir, "state.json"),
    `${JSON.stringify(state, null, 2)}\n`,
    { mode: 0o600 },
  );
}

export function tempDataDir(
  label: string,
  options: TempDataDirOptions = {},
): string {
  const dir = mkdtempSync(`${tmpdir()}/studio-${label}-`);
  process.env.STUDIO_DATA_DIR = dir;

  if ("environment" in options) {
    delete process.env.PAYPAL_ENVIRONMENT;
    if (options.environment === "offline") process.env.STUDIO_OFFLINE = "1";
    else delete process.env.STUDIO_OFFLINE;
  }

  if (options.credentials !== undefined) {
    delete process.env.PAYPAL_CLIENT_ID;
    delete process.env.PAYPAL_CLIENT_SECRET;
    if (options.credentials) seedProfiles(dir, options.profiles ?? 1);
  }

  if (options.noForwardUrl) delete process.env.STUDIO_FORWARD_URL;

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  return dir;
}
