/**
 * A corrupt `state.json` must not present as a fresh install.
 *
 * `readState()` used to catch ENOENT and a JSON parse failure identically and
 * return the empty state, silently. Since Phase 2 that file is the ONLY place
 * a PayPal credential lives, and the empty state is what arms the first-run
 * wizard, so one hand-edited trailing comma — in a file the README and
 * SECURITY.md both name — destroyed every stored profile:
 *
 *   1. `readState()` swallows the parse error and answers "nothing chosen";
 *   2. `firstRunUnanswered()` is therefore true, and /dashboard redirects to
 *      /setup — the developer's sandbox has apparently vanished;
 *   3. they press "Start offline instead", which writes
 *      `{ dataSource: "mock", config: {} }` over the top. Profile secrets,
 *      the active selection, `studio_tunnel_webhook_ids` and
 *      `legacy_env_import_done` are all gone, with no copy anywhere.
 *
 * A missing file IS a fresh install; a file that exists but cannot be read is
 * a developer's secrets. The two are separated now: the unreadable file is
 * moved aside to `state.json.corrupt-<timestamp>` and the reason is printed
 * before anything can overwrite it. Studio still boots (this runs inside the
 * database-file resolver, where throwing would take the whole app down), but
 * the bytes survive and can be renamed back.
 *
 * The inner `credential_profiles` list has the same hole on a WRITE path, and
 * its own guard: degrading to `[]` and serialising that back is a delete, so
 * the writers refuse instead.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

const dir = tempDataDir("state-file-corruption", {
  environment: null,
  credentials: false,
});
const STATE_FILE = join(dir, "state.json");

// Deferred: lib/state-store resolves its file path at module load.
const { firstRunUnanswered, setDataSource, UNREADABLE_PROFILE_LIST_MESSAGE } =
  await import("@/lib/state-store");
const { addCredentialProfile } = await import("@/lib/credential-profiles");

const SECRET = "EPrivateSecret000000000000000000000000001234";

/** A stored profile, as `state.json` really holds it. */
const PROFILE = {
  id: "marketplace",
  label: "Marketplace",
  clientId: "AeXampleClientId0000000000000000000000007890",
  secret: SECRET,
  createdAt: "2025-01-01T00:00:00.000Z",
  appId: "APP-80W284485P519543T",
  lastTestedAt: "2025-01-01T00:00:00.000Z",
  lastTestOk: true,
  notes: null,
  accountEmail: null,
};

/**
 * A valid state file carrying one profile, then broken the way the reviewer's
 * example breaks it: a trailing comma left by a hand edit.
 */
function writeCorruptStateFile(): string {
  const valid = JSON.stringify(
    {
      dataSource: "real",
      config: {
        credential_profiles: JSON.stringify([PROFILE]),
        active_credential_profile: "marketplace",
        studio_tunnel_webhook_ids: '["WH-OWNED-BY-STUDIO"]',
        legacy_env_import_done: "1",
      },
    },
    null,
    2,
  );
  const corrupt = `${valid.replace(/\}\s*$/, ",\n}")}\n`;
  writeFileSync(STATE_FILE, corrupt, { mode: 0o600 });
  return corrupt;
}

/** Every `state.json.corrupt-*` the store has moved aside. */
function preservedFiles(): string[] {
  return readdirSync(dir).filter((f) => f.startsWith("state.json.corrupt-"));
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("an unreadable state.json", () => {
  it("is moved aside with its secrets intact before anything overwrites it", async () => {
    const corrupt = writeCorruptStateFile();

    // The read that the dashboard layout's gate performs. Studio does not
    // throw here on purpose — `readState` runs on every database-file
    // resolution — so the file has to be rescued rather than defended.
    expect(firstRunUnanswered()).toBe(true);

    // Rescued at the moment it was found unreadable, NOT at the moment
    // something tried to write: by the time the wizard's escape hatch runs,
    // the developer's bytes are already safe under a second name.
    const [preserved] = preservedFiles();
    expect(preserved).toBeDefined();
    expect(preserved).toMatch(
      /^state\.json\.corrupt-\d{4}-\d{2}-\d{2}T[\d-]+Z$/,
    );
    expect(readFileSync(join(dir, preserved!), "utf8")).toBe(corrupt);

    // Loud, not silent. A file that vanished without a word is the whole
    // reason this was worth fixing.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("could not be read as JSON"),
    );

    // Now the thing that used to destroy it: "Start offline instead".
    await setDataSource("mock");

    // Studio carries on — the escape hatch still works, so a corrupt file
    // does not brick the dashboard.
    expect(JSON.parse(readFileSync(STATE_FILE, "utf8"))).toMatchObject({
      dataSource: "mock",
    });

    // …and the profile survived it. Exactly one preserved copy, still
    // holding the secret and the tunnel-ownership record.
    expect(preservedFiles()).toEqual([preserved]);
    const rescued = readFileSync(join(dir, preserved!), "utf8");
    expect(rescued).toContain(SECRET);
    expect(rescued).toContain("WH-OWNED-BY-STUDIO");
  });

  it("refuses a profile write when the stored list itself is unreadable", async () => {
    // Outer JSON fine, inner list truncated — a write path that degraded to
    // `[]` here would serialise the new profile ALONE over the top, deleting
    // pairs that fixing one character would have brought back.
    const stored = '[{"id":"marketplace","clientId":"AeXample","secret":"';
    writeFileSync(
      STATE_FILE,
      `${JSON.stringify(
        { dataSource: "real", config: { credential_profiles: stored } },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const result = await addCredentialProfile({
      label: "Second app",
      clientId: "AeSecondClientId000000000000000000000007890",
      secret: "ESecondSecret00000000000000000000000001234",
    });

    expect(result).toEqual({ error: UNREADABLE_PROFILE_LIST_MESSAGE });
    // The unreadable text is still there to be fixed by hand — untouched,
    // not replaced by a list holding only the profile that was just refused.
    expect(
      JSON.parse(readFileSync(STATE_FILE, "utf8")).config.credential_profiles,
    ).toBe(stored);
  });
});
