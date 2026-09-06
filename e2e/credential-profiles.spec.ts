import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import type { Locator } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";

/**
 * The Settings sandbox-profile card (#274) — adding, switching and forgetting
 * the credentials Studio authenticates with, plus the upgrade notice that
 * tells a developer their `.env.local` pair has moved.
 *
 * Rides the sandbox project because saving a profile runs a REAL sandbox token
 * exchange before it persists anything, and this is the one server with a
 * PayPal that can answer it. On the offline server the same form would dial
 * api-m.sandbox.paypal.com, which is not something a test suite may do.
 *
 * The secret case is the one that matters most: the profile list crosses to
 * the browser, and the secret must not cross with it. Asserted against the
 * server-rendered HTML, not against what the card chooses to display — a leak
 * would be in the payload long before it was on screen.
 *
 * Forgetting a profile is two clicks and a checkbox (phase 3): the credential
 * goes, the profile's `sandbox.<id>.db` stays unless the box is ticked. Both
 * branches are exercised here, on the file itself rather than on the wording,
 * because the rows a wrong default would destroy — subscribers, which arrive
 * by webhook and have no list API — cannot be synced back.
 *
 * Each test leaves the server as it found it: one profile, "E2E sandbox",
 * active, with its database file. The sync spec on this same server asserts
 * against that state.
 *
 * @action saveCredentialProfile
 * @action switchCredentialProfile
 * @action removeCredentialProfile
 * @action dismissLegacyImport
 */

/** This server's data dir — the state file and one SQLite file per profile. */
const DATA_DIR = ".studio-sandbox";

/** The profiles, on disk, secrets included. */
const STATE_FILE = `${DATA_DIR}/state.json`;

/** The seeded profile, from playwright.config.ts. */
const SEEDED_LABEL = "E2E sandbox";

const ADDED_LABEL = "Second sandbox app";
const ADDED_CLIENT_ID = `AeSecondApp${"0".repeat(65)}4242`;
const ADDED_SECRET = `ESecondSecretMustNotRender${"0".repeat(50)}9999`;

/**
 * The id the FIRST profile added under that label gets: the label, slugged.
 * A second one gets `-2`, because a profile id names a database file and
 * deleting a profile keeps that file — so an id whose file is still on disk
 * is taken, stored profile or not. Re-using it would hand one PayPal
 * account's subscribers to another (see lib/credential-profiles).
 */
const ADDED_ID = "second-sandbox-app";

interface StoredProfile {
  id: string;
  label: string;
  secret: string;
}

function storedProfiles(): StoredProfile[] {
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
    config: Record<string, string>;
  };
  const raw = state.config.credential_profiles;
  return raw ? (JSON.parse(raw) as StoredProfile[]) : [];
}

/** Where a profile's rows live. One file per profile since #274 phase 3. */
function profileDbPath(id: string): string {
  return `${DATA_DIR}/sandbox.${id}.db`;
}

/**
 * The stored id of a profile, by the label it was added under. Throws rather
 * than handing back `undefined`, so a caller naming its database file cannot
 * end up with "sandbox.undefined.db" and an assertion that proves nothing.
 */
function storedIdFor(label: string): string {
  const id = storedProfiles().find((p) => p.label === label)?.id;
  if (!id) throw new Error(`no stored profile labelled "${label}"`);
  return id;
}

/**
 * Forget a profile through the confirm strip that guards the Delete button.
 *
 * Delete is two clicks, not one: the strip carries the "also delete its data"
 * checkbox, and it is off unless this asks for it. Everything a sandbox file
 * holds can be synced again except its subscribers — PayPal has no
 * list-subscribers API, so those rows only ever arrived by webhook — which is
 * why the destructive half is opt-in and the button says which one it is.
 */
async function deleteProfile(
  profiles: Locator,
  label: string,
  { deleteData = false }: { deleteData?: boolean } = {},
): Promise<void> {
  const row = profiles.locator("[data-profile-id]").filter({ hasText: label });
  await profiles
    .getByRole("button", { name: `Delete sandbox profile ${label}` })
    .click();
  if (deleteData) {
    await row.getByRole("checkbox", { name: /Also delete its data/ }).check();
  }
  await row
    .getByRole("button", {
      name: deleteData ? "Yes, delete profile and data" : "Yes, delete profile",
    })
    .click();
}

test.describe.configure({ mode: "serial" });

test.describe("Sandbox profiles", () => {
  test("the imported-credentials notice can be dismissed for good", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");

    // Studio stopped reading PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET in this
    // release, so the notice exists to ask for the DELETION of those two
    // lines, not to announce the import.
    const notice = page.getByText(/\.env\.local credentials were imported/);
    await expect(notice).toBeVisible();
    await expect(page.getByText(/secret in a file for nothing/)).toBeVisible();

    await page.getByRole("button", { name: "Done" }).click();
    await expect(notice).toHaveCount(0, { timeout: 15_000 });

    // Persisted, not just hidden: a reload must not bring it back.
    await page.reload();
    await expect(
      page.getByText(/\.env\.local credentials were imported/),
    ).toHaveCount(0);
    // Dismissing the reminder is not undoing the import.
    expect(storedProfiles()).toHaveLength(1);
  });

  test("a second sandbox is added, activated, and forgotten again", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    const profiles = page.getByTestId("credential-profiles");

    // The seeded profile is the active one until told otherwise.
    const seeded = profiles.locator('[data-profile-id="e2e"]');
    await expect(seeded).toContainText(SEEDED_LABEL);
    await expect(seeded.getByText("active")).toBeVisible();

    await profiles.getByRole("button", { name: "Add sandbox" }).click();
    const form = profiles.getByTestId("credential-profile-form");
    await form.getByLabel("Name").fill(ADDED_LABEL);
    await form.getByLabel("Client ID").fill(ADDED_CLIENT_ID);
    await form.getByLabel("Secret").fill(ADDED_SECRET);
    await form.getByRole("button", { name: "Add sandbox" }).click();

    // PayPal accepted it, so it is stored — masked on screen, and carrying
    // the app id the exchange reported.
    const added = profiles
      .locator("[data-profile-id]")
      .filter({ hasText: ADDED_LABEL });
    await expect(added).toHaveCount(1, { timeout: 30_000 });
    await expect(added.getByText("AeSeco••••••••4242")).toBeVisible();
    await expect(added).toContainText("APP-FAKE80W287665Y");
    // Proven, not merely stored: the save only happens after a token.
    await expect(added).toContainText("yes,");

    // A profile added from Settings becomes ACTIVE (the developer just typed
    // it) without moving the offline/sandbox choice, which is already theirs.
    await expect(added.getByText("active")).toBeVisible();
    await expect(
      profiles.getByRole("button", {
        name: `Use sandbox profile ${SEEDED_LABEL}`,
      }),
    ).toBeVisible();

    // Switch back, then forget the addition — leaving the server as found.
    await profiles
      .getByRole("button", { name: `Use sandbox profile ${SEEDED_LABEL}` })
      .click();
    await expect(seeded.getByText("active")).toBeVisible({ timeout: 15_000 });

    // Activating it opened its own SQLite file, which is the whole point of
    // per-profile databases: two sandbox apps never share a dataset.
    const addedDb = profileDbPath(storedIdFor(ADDED_LABEL));
    expect(storedIdFor(ADDED_LABEL)).toBe(ADDED_ID);
    await expect
      .poll(() => existsSync(addedDb), { timeout: 15_000 })
      .toBe(true);

    await deleteProfile(profiles, ADDED_LABEL);
    await expect(added).toHaveCount(0, { timeout: 15_000 });
    expect(storedProfiles().map((p) => p.label)).toEqual([SEEDED_LABEL]);
    // The credential is forgotten; the DATA is not. Nothing was ticked, and
    // an untickable delete would have destroyed subscribers PayPal cannot
    // hand back a second time.
    expect(existsSync(addedDb)).toBe(true);
  });

  test("no secret reaches the browser, in the card or in the HTML", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/settings");
    const profiles = page.getByTestId("credential-profiles");

    await profiles.getByRole("button", { name: "Add sandbox" }).click();
    const form = profiles.getByTestId("credential-profile-form");
    await form.getByLabel("Name").fill(ADDED_LABEL);
    await form.getByLabel("Client ID").fill(ADDED_CLIENT_ID);
    await form.getByLabel("Secret").fill(ADDED_SECRET);
    await form.getByRole("button", { name: "Add sandbox" }).click();
    await expect(
      profiles.locator("[data-profile-id]").filter({ hasText: ADDED_LABEL }),
    ).toHaveCount(1, { timeout: 30_000 });

    // It really is on disk in plain text — that is why the file is 0600 and
    // why none of it may travel.
    const onDisk = storedProfiles().find((p) => p.label === ADDED_LABEL);
    expect(onDisk?.secret).toBe(ADDED_SECRET);
    expect(statSync(STATE_FILE).mode & 0o777).toBe(0o600);

    // The server-rendered HTML of the page that lists profiles. Checked at
    // the payload level: `listProfileSummaries()` is what crosses the
    // boundary, and a `secret` field added to it would ship the credential to
    // every open tab whether or not anything rendered it.
    const settingsHtml = await (
      await request.get("/dashboard/settings")
    ).text();
    expect(settingsHtml).not.toContain(ADDED_SECRET);
    expect(settingsHtml).not.toContain("test-secret");
    expect(settingsHtml).not.toContain('"secret"');
    // The full client id does not travel either — only the mask does.
    expect(settingsHtml).not.toContain(ADDED_CLIENT_ID);
    expect(settingsHtml).toContain("AeSeco••••••••4242");

    // Same for the wizard, which renders the same form.
    const setupHtml = await (await request.get("/setup")).text();
    expect(setupHtml).not.toContain(ADDED_SECRET);
    expect(setupHtml).not.toContain("test-secret");

    // Nothing in the live DOM either, including the input the secret was
    // typed into — the form clears itself on success.
    await expect(page.locator("body")).not.toContainText(ADDED_SECRET);

    // Re-adding the label did NOT re-claim the file the previous case kept:
    // that file belongs to the account added there, and handing it to a
    // different PayPal app would mix two accounts' subscribers with nothing
    // on screen to say so. A new id, and therefore a new file.
    const reAddedId = storedIdFor(ADDED_LABEL);
    expect(reAddedId).not.toBe(ADDED_ID);
    const addedDb = profileDbPath(reAddedId);
    expect(addedDb).not.toBe(profileDbPath(ADDED_ID));

    // Leave the server as found, data dir included: this delete is the one
    // that ticks "also delete its data", and the kept file from the previous
    // case has no profile to delete it through any more, so it goes by hand.
    await deleteProfile(profiles, ADDED_LABEL, { deleteData: true });
    await expect(
      profiles.locator("[data-profile-id]").filter({ hasText: ADDED_LABEL }),
    ).toHaveCount(0, { timeout: 15_000 });
    expect(storedProfiles().map((p) => p.label)).toEqual([SEEDED_LABEL]);
    expect(existsSync(addedDb)).toBe(false);
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${profileDbPath(ADDED_ID)}${suffix}`, { force: true });
    }
  });

  test("the delete confirmation defaults to keeping the data, and Cancel keeps everything", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    const profiles = page.getByTestId("credential-profiles");
    const seeded = profiles.locator('[data-profile-id="e2e"]');

    await profiles
      .getByRole("button", { name: `Delete sandbox profile ${SEEDED_LABEL}` })
      .click();

    // Off, and it has to stay off: a sandbox file's subscribers arrived by
    // webhook and PayPal has no API to hand them back, so the destructive
    // half of Delete is only ever reached deliberately.
    await expect(
      seeded.getByRole("checkbox", { name: /Also delete its data/ }),
    ).not.toBeChecked();

    // Cancel is the button focus lands on, so Enter on an accidental Delete
    // backs out rather than confirming.
    const cancel = seeded.getByRole("button", { name: "Cancel" });
    await expect(cancel).toBeFocused();
    await cancel.click();

    await expect(cancel).toHaveCount(0);
    await expect(seeded.getByText("active")).toBeVisible();
    expect(storedProfiles().map((p) => p.label)).toEqual([SEEDED_LABEL]);
    expect(existsSync(profileDbPath("e2e"))).toBe(true);
  });
});
