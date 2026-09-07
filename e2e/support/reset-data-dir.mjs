/**
 * Wipe a Studio data dir before a server boots, and optionally seed it with a
 * credential profile.
 *
 * Both halves have to happen HERE, in the webServer command, rather than in
 * globalSetup: Playwright boots web servers before globalSetup runs, and
 * deleting the SQLite file under a live connection poisons every later write
 * (SQLITE_READONLY_DBMOVED).
 *
 * The seed is what replaced PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET in the
 * server environment. Credentials are stored profiles now, so a server that
 * used to be "credentialed" by two environment variables is credentialed by a
 * `state.json` holding one profile — and a server that is NOT given one boots
 * into the first-run wizard, which is how every spec on it would fail with an
 * unexpected redirect to /setup.
 *
 *   node e2e/support/reset-data-dir.mjs <dataDir> [clientId] [secret] [--legacy-notice]
 *
 * With no pair, the dir is left empty: zero profiles, no data source chosen.
 * Combine that with STUDIO_OFFLINE=1 for an offline server, or leave it unset
 * for the one server whose subject IS the first-run gate.
 *
 * `--legacy-notice` marks the ".env.local credentials were imported" notice as
 * still pending, which is the state `importLegacyEnvCredentials()` leaves
 * behind on the one boot that adopts a pair. Seeded rather than produced,
 * because producing it needs the pair in the server's own environment — and
 * then the imported profile, not the seeded one, would be the active
 * credential.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SEEDED_PROFILE_ID, SEEDED_PROFILE_LABEL } from "./seeded-profile.mjs";

const args = process.argv.slice(2);
const legacyNotice = args.includes("--legacy-notice");
const [dataDir, clientId, secret] = args.filter((a) => !a.startsWith("--"));

if (!dataDir) {
  console.error("reset-data-dir: a data directory is required");
  process.exit(1);
}

rmSync(dataDir, { recursive: true, force: true });

if (!clientId || !secret) process.exit(0);

mkdirSync(dataDir, { recursive: true });

const profile = {
  id: SEEDED_PROFILE_ID,
  label: SEEDED_PROFILE_LABEL,
  clientId,
  secret,
  createdAt: "2026-01-01T00:00:00.000Z",
  appId: null,
  lastTestedAt: null,
  lastTestOk: false,
  notes: null,
  accountEmail: null,
};

const state = {
  // Left unchosen on purpose. With a profile stored and STUDIO_OFFLINE unset,
  // `envForDataSource(null)` already resolves to sandbox, and leaving the
  // choice null is what keeps env-switch.spec.ts's Offline ⇄ Sandbox round
  // trip starting from the state a fresh credentialed Studio really has.
  dataSource: null,
  config: {
    credential_profiles: JSON.stringify([profile]),
    active_credential_profile: profile.id,
    // The one-shot .env.local adoption is marked done: a developer running
    // the suite with a real pair exported in their shell must not have it
    // imported as a second profile on every server that boots.
    legacy_env_import_done: "1",
    ...(legacyNotice ? { legacy_env_import_notice: "1" } : {}),
  },
};

// 0600 at creation, exactly as lib/state-store writes it: the file holds a
// secret, and a harness that created it world-readable would be teaching the
// wrong thing on every developer's machine.
writeFileSync(
  join(dataDir, "state.json"),
  `${JSON.stringify(state, null, 2)}\n`,
  { mode: 0o600 },
);
