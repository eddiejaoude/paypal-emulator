/**
 * Wipe a Studio data dir before a server boots, and optionally seed it with a
 * credential profile.
 *
 * Both halves have to happen HERE, in the webServer command, rather than in
 * globalSetup: Playwright boots web servers before globalSetup runs, and
 * deleting the SQLite file under a live connection poisons every later write
 * (SQLITE_READONLY_DBMOVED).
 *
 * The seed is where a credential lives: a credential comes from a stored
 * profile and from nowhere else, so a "credentialed" server is one whose
 * `state.json` holds one profile — and a server that is NOT given one boots
 * into the first-run wizard, which is how every spec on it would fail with an
 * unexpected redirect to /setup.
 *
 *   node e2e/support/reset-data-dir.mjs <dataDir> [clientId] [secret]
 *
 * With no pair, the dir is left empty: zero profiles, no data source chosen.
 * Combine that with STUDIO_OFFLINE=1 for an offline server, or leave it unset
 * for the one server whose subject IS the first-run gate.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SEEDED_PROFILE_ID, SEEDED_PROFILE_LABEL } from "./seeded-profile.mjs";

const [dataDir, clientId, secret] = process.argv.slice(2);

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
