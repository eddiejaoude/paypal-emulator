import { readFileSync, statSync } from "node:fs";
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
 * The last case is the one that matters most: the profile list crosses to the
 * browser, and the secret must not cross with it. Asserted against the
 * server-rendered HTML, not against what the card chooses to display — a leak
 * would be in the payload long before it was on screen.
 *
 * Each test leaves the server as it found it: one profile, "E2E sandbox",
 * active. The sync spec on this same server asserts against that state.
 *
 * @action saveCredentialProfile
 * @action switchCredentialProfile
 * @action removeCredentialProfile
 * @action dismissLegacyImport
 */

/** This server's state file — the profiles, on disk, secrets included. */
const STATE_FILE = ".studio-sandbox/state.json";

/** The seeded profile, from playwright.config.ts. */
const SEEDED_LABEL = "E2E sandbox";

const ADDED_LABEL = "Second sandbox app";
const ADDED_CLIENT_ID = `AeSecondApp${"0".repeat(65)}4242`;
const ADDED_SECRET = `ESecondSecretMustNotRender${"0".repeat(50)}9999`;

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

    await profiles
      .getByRole("button", { name: `Delete sandbox profile ${ADDED_LABEL}` })
      .click();
    await expect(added).toHaveCount(0, { timeout: 15_000 });
    expect(storedProfiles().map((p) => p.label)).toEqual([SEEDED_LABEL]);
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

    // Leave the server as found.
    await profiles
      .getByRole("button", { name: `Delete sandbox profile ${ADDED_LABEL}` })
      .click();
    await expect(
      profiles.locator("[data-profile-id]").filter({ hasText: ADDED_LABEL }),
    ).toHaveCount(0, { timeout: 15_000 });
    expect(storedProfiles().map((p) => p.label)).toEqual([SEEDED_LABEL]);
  });
});
