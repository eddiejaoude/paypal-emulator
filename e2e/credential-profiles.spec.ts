import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { APIRequestContext, Locator } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { SANDBOX_FAKE_PAYPAL_URL } from "./support/ports";
import { settingsUrl } from "./support/settings";

/**
 * The sandbox-profile surfaces (#274) — the Settings card and the header
 * switcher: adding, switching and forgetting the credentials PayPal Emulator
 * authenticates with.
 *
 * The card is on Settings' Sandbox tab, so every navigation here names it —
 * the server-rendered-HTML case included, because the secret it looks for
 * could only travel in a payload the page actually renders.
 *
 * Rides the sandbox project because saving a profile runs a REAL sandbox token
 * exchange before it persists anything, and this is the one server with a
 * PayPal that can answer it. On the offline server the same form would dial
 * api-m.sandbox.paypal.com, which is not something a test suite may do. It is
 * also the only server in the suite with a profile to switch BETWEEN once a
 * second one is added, which is why the header switcher's populated states
 * are proven here rather than on the surfaces server the axe project uses.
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
 * active, UNTESTED, with its database file. The sync spec on this same server
 * asserts against that state, and the refused-profile test below is the one
 * that has to put a state file back by hand: `recordCredentialTest` only ever
 * writes a verdict forward, so a recorded refusal cannot be un-recorded
 * through the UI.
 *
 * @action saveCredentialProfile
 * @action switchCredentialProfile
 * @action removeCredentialProfile
 * @action revealCredentialProfile
 * @action testCredentials
 */

/** This server's data dir — the state file and one SQLite file per profile. */
const DATA_DIR = E2E_DATA_DIRS.sandbox;

/** The profiles, on disk, secrets included. */
const STATE_FILE = `${DATA_DIR}/state.json`;

/** The seeded profile, from playwright.config.ts — label, and the pair. */
const SEEDED_LABEL = "E2E sandbox";
const SEEDED_CLIENT_ID = "test-client-id";
const SEEDED_SECRET = "test-secret";

const ADDED_LABEL = "Second sandbox app";
const ADDED_CLIENT_ID = `AeSecondApp${"0".repeat(65)}4242`;
const ADDED_SECRET = `ESecondSecretMustNotRender${"0".repeat(50)}9999`;
/** The business sandbox account the added app belongs to, in PayPal's shape. */
const ADDED_ACCOUNT_EMAIL = "sb-47ktz29@business.example.com";
const HEADER_LABEL = "Header sandbox app";
const HEADER_CLIENT_ID = `AeHeaderApp${"0".repeat(65)}7777`;
const HEADER_SECRET = `EHeaderSecretMustNotRender${"0".repeat(50)}8888`;

/**
 * The id the FIRST profile added under that label gets: the label, slugged.
 * A second one gets `-2`, because a profile id names a database file and
 * deleting a profile keeps that file — so an id whose file is still on disk
 * is taken, stored profile or not. Re-using it would hand one PayPal
 * account's subscribers to another (see lib/credential-profiles).
 */
const ADDED_ID = "second-sandbox-app";

/**
 * A profile the browser can be shown and the server can then be made to
 * forget: the "on screen but not on disk" state a delete in another tab
 * leaves behind, and the only state a refused SWITCH is reachable from
 * without a PayPal call. Its `lastTestedAt` + `lastTestOk: false` also make
 * it the refused-by-PayPal row, so the menu's red treatment is on screen for
 * the axe audit at the same time.
 */
const GHOST_PROFILE = {
  id: "ghost",
  label: "Ghost sandbox",
  clientId: `AeGhostApp${"0".repeat(66)}3333`,
  secret: `EGhostSecretMustNotRender${"0".repeat(51)}4444`,
  createdAt: "2026-01-01T00:00:00.000Z",
  appId: "APP-FAKEGHOST8834",
  lastTestedAt: "2026-04-02T09:10:11.000Z",
  lastTestOk: false,
  notes: "Deleted from another tab while the menu was open",
  accountEmail: "sb-ghost@business.example.com",
};

interface StoredProfile {
  id: string;
  label: string;
  secret: string;
  accountEmail: string | null;
}

function storedProfiles(): StoredProfile[] {
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
    config: Record<string, string>;
  };
  const raw = state.config.credential_profiles;
  return raw ? (JSON.parse(raw) as StoredProfile[]) : [];
}

/**
 * Put a profile list back on disk, leaving the rest of the state alone. By
 * hand because no action can produce the state the refusal test needs — a row
 * the open menu still shows for a profile the server can no longer find — and
 * `readState` is mtime-cached, so the very next request sees the change.
 */
function writeStoredProfiles(profiles: readonly unknown[]): void {
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
    config: Record<string, string>;
  };
  state.config.credential_profiles = JSON.stringify(profiles);
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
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
    .getByRole("button", { name: `Delete sandbox app ${label}` })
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

/**
 * The persisted offline/sandbox choice. Read from disk rather than inferred
 * from the UI: the claim is that adding a sandbox from the header does not
 * touch it, and only the file can settle that.
 */
function storedDataSource(): unknown {
  return (
    JSON.parse(readFileSync(STATE_FILE, "utf8")) as { dataSource: unknown }
  ).dataSource;
}

/**
 * Point this project's fake PayPal at one answer for the next exchange. The
 * refused state is only reachable through a REAL refusal — `lastTestOk: false`
 * is written by `recordCredentialTest`, and nothing else writes it — so the
 * only honest way to test it is to make PayPal say no.
 */
async function fakeMode(
  request: APIRequestContext,
  mode: "SUCCESS" | "BAD_CREDENTIALS",
): Promise<void> {
  const res = await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
    data: { mode },
  });
  expect(res.ok()).toBe(true);
}

test.describe.configure({ mode: "serial" });

test.describe("Sandbox apps", () => {
  test("a second sandbox is added, activated, and forgotten again", async ({
    page,
  }) => {
    await page.goto(settingsUrl("sandbox"));
    const profiles = page.getByTestId("credential-profiles");

    // The seeded profile is the active one until told otherwise.
    const seeded = profiles.locator('[data-profile-id="e2e"]');
    await expect(seeded).toContainText(SEEDED_LABEL);
    await expect(seeded.getByText("active")).toBeVisible();

    await profiles.getByRole("button", { name: "Add sandbox app" }).click();
    const form = profiles.getByTestId("credential-profile-form");
    await form.getByLabel("Name").fill(ADDED_LABEL);
    await form.getByLabel("Client ID").fill(ADDED_CLIENT_ID);
    await form.getByLabel("Secret").fill(ADDED_SECRET);
    await form
      .getByLabel("Sandbox account email (optional)")
      .fill(ADDED_ACCOUNT_EMAIL);
    await form.getByRole("button", { name: "Add sandbox app" }).click();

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
    // The optional account email is stored and shown on the row's identity
    // card, beside the app it belongs to (#1029).
    await expect(added.getByTitle(ADDED_ACCOUNT_EMAIL)).toHaveText(
      ADDED_ACCOUNT_EMAIL,
    );

    // A profile added from Settings becomes ACTIVE (the developer just typed
    // it) without moving the offline/sandbox choice, which is already theirs.
    await expect(added.getByText("active")).toBeVisible();
    await expect(
      profiles.getByRole("button", {
        name: `Use sandbox app ${SEEDED_LABEL}`,
      }),
    ).toBeVisible();

    // Switch back, then forget the addition — leaving the server as found.
    await profiles
      .getByRole("button", { name: `Use sandbox app ${SEEDED_LABEL}` })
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
    await page.goto(settingsUrl("sandbox"));
    const profiles = page.getByTestId("credential-profiles");

    await profiles.getByRole("button", { name: "Add sandbox app" }).click();
    const form = profiles.getByTestId("credential-profile-form");
    await form.getByLabel("Name").fill(ADDED_LABEL);
    await form.getByLabel("Client ID").fill(ADDED_CLIENT_ID);
    await form.getByLabel("Secret").fill(ADDED_SECRET);
    // Whitespace only in the optional email: the save still goes through,
    // and no email is stored (#1029).
    await form.getByLabel("Sandbox account email (optional)").fill("   ");
    await form.getByRole("button", { name: "Add sandbox app" }).click();
    await expect(
      profiles.locator("[data-profile-id]").filter({ hasText: ADDED_LABEL }),
    ).toHaveCount(1, { timeout: 30_000 });

    // It really is on disk in plain text — that is why the file is 0600 and
    // why none of it may travel.
    const onDisk = storedProfiles().find((p) => p.label === ADDED_LABEL);
    expect(onDisk?.secret).toBe(ADDED_SECRET);
    expect(onDisk?.accountEmail).toBeNull();
    expect(statSync(STATE_FILE).mode & 0o777).toBe(0o600);

    // The server-rendered HTML of the page that lists profiles. Checked at
    // the payload level: `listProfileSummaries()` is what crosses the
    // boundary, and a `secret` field added to it would ship the credential to
    // every open tab whether or not anything rendered it.
    const settingsHtml = await (
      await request.get(settingsUrl("sandbox"))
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

  test("Show credentials hands the stored pair back, on request and not before", async ({
    page,
    context,
    request,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    // Installed before the load so the panel's own timer is the fake one: the
    // minute it hides itself after is asserted below, and waiting it out for
    // real would put a minute on every run of this suite.
    await page.clock.install();
    await page.goto(settingsUrl("sandbox"));
    const row = page
      .locator("[data-profile-id]")
      .filter({ hasText: SEEDED_LABEL });

    // Nothing is revealed until it is asked for, and the payload that renders
    // the row carries neither half of the pair — the test above proves that
    // for the HTML; this is the same claim about the panel.
    await expect(row.getByTestId("credential-reveal")).toHaveCount(0);
    const reveal = row.getByRole("button", {
      name: `Show credentials for ${SEEDED_LABEL}`,
    });
    await expect(reveal).toHaveAttribute("aria-expanded", "false");

    await reveal.click();
    const panel = row.getByTestId("credential-reveal");
    await expect(panel).toContainText(SEEDED_CLIENT_ID);
    await expect(panel).toContainText(SEEDED_SECRET);

    // The chip writes the secret itself, not the mask beside it.
    await panel
      .getByRole("button", { name: `Copy secret for ${SEEDED_LABEL}` })
      .click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      SEEDED_SECRET,
    );
    await panel
      .getByRole("button", { name: `Copy client ID for ${SEEDED_LABEL}` })
      .click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      SEEDED_CLIENT_ID,
    );

    // axe sees only what is on screen, and the a11y project's server stores
    // no profile, so the revealed panel can only be audited here.
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/settings?tab=sandbox with a profile's credentials revealed",
    );

    // Hiding puts it away again, and the reveal is per press: a reload starts
    // from hidden, so a tab left open is not a tab with a secret in it.
    await row
      .getByRole("button", { name: `Hide credentials for ${SEEDED_LABEL}` })
      .click();
    await expect(row.getByTestId("credential-reveal")).toHaveCount(0);
    const html = await (await request.get(settingsUrl("sandbox"))).text();
    expect(html).not.toContain(SEEDED_SECRET);

    // The minute is real, and it is the half of this nobody would notice
    // breaking: a developer who walks away never presses Hide.
    await reveal.click();
    await expect(row.getByTestId("credential-reveal")).toHaveCount(1);
    await page.clock.fastForward("01:05");
    await expect(row.getByTestId("credential-reveal")).toHaveCount(0);
    await expect(reveal).toHaveAttribute("aria-expanded", "false");
  });

  test("a reveal for a profile the server has forgotten says so in the row", async ({
    page,
  }) => {
    // The stale-tab case, reached the way the switcher's is (below): a row the
    // browser can still see for a profile the server can no longer find,
    // which is what a delete in another tab leaves behind. Written straight
    // into the state file, because no action produces "on screen but not on
    // disk" at all.
    const savedState = readFileSync(STATE_FILE, "utf8");
    try {
      writeStoredProfiles([...storedProfiles(), GHOST_PROFILE]);
      await page.goto(settingsUrl("sandbox"));
      const ghostRow = page.locator('[data-profile-id="ghost"]');
      await expect(ghostRow).toBeVisible();

      // Gone from disk, still on screen.
      writeStoredProfiles(storedProfiles().filter((p) => p.id !== "ghost"));
      await ghostRow
        .getByRole("button", {
          name: `Show credentials for ${GHOST_PROFILE.label}`,
        })
        .click();

      await expect(ghostRow.getByRole("alert")).toHaveText(
        'No credential profile named "ghost".',
        { timeout: 15_000 },
      );
      // Nothing is revealed on the failure path: an empty pair with a copy
      // chip on it would put two empty strings on the clipboard.
      await expect(ghostRow.getByTestId("credential-reveal")).toHaveCount(0);
    } finally {
      writeFileSync(STATE_FILE, savedState);
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${profileDbPath("ghost")}${suffix}`, { force: true });
      }
    }
  });

  test("the delete confirmation defaults to keeping the data, and Cancel keeps everything", async ({
    page,
  }) => {
    await page.goto(settingsUrl("sandbox"));
    const profiles = page.getByTestId("credential-profiles");
    const seeded = profiles.locator('[data-profile-id="e2e"]');

    await profiles
      .getByRole("button", { name: `Delete sandbox app ${SEEDED_LABEL}` })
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

  test("the header switcher shows each app's identity, adds one and switches between them", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    const face = page.getByRole("button", { name: /^Sandbox app:/ });
    const menu = page.getByRole("menu", { name: "Sandbox apps" });
    // Retried: a click before hydration is swallowed, as elsewhere in this
    // suite.
    const open = async () => {
      await expect(async () => {
        await face.click();
        await expect(menu).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
    };

    // The harness (e2e/support/reset-data-dir.mjs) wrote the pair into
    // `state.json` with no token exchange behind it, which is the only way a
    // profile reaches PayPal Emulator unverified — the "+" below proves a pair before
    // storing it. So the header must NOT present the seeded one as verified.
    await expect(face).toHaveAccessibleName(
      new RegExp(`${SEEDED_LABEL}, credentials not verified yet`),
    );
    await open();

    const seeded = menu.locator('[data-profile-id="e2e"]');
    await expect(seeded.getByRole("menuitemradio")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // Label, masked client id, app_id and the verified verdict — the identity
    // a developer needs before switching. maskClientId("test-client-id").
    await expect(seeded).toContainText("test-c••••••••t-id");
    await expect(seeded).toContainText("not reported");
    await expect(seeded).toContainText("never");
    await expectNoSeriousA11yViolations(
      page,
      "the sandbox switcher menu with a profile listed",
    );

    // The "+" opens the shared form in a sheet. It activates what it saves
    // and nothing else: the offline/sandbox choice stays the developer's.
    const dataSourceBefore = storedDataSource();
    await menu.getByRole("menuitem", { name: "Add sandbox app" }).click();
    const sheet = page.getByRole("dialog", { name: "Add a sandbox app" });
    const form = sheet.getByTestId("credential-profile-form");
    await form.getByLabel("Name").fill(HEADER_LABEL);
    await form.getByLabel("Client ID").fill(HEADER_CLIENT_ID);
    await form.getByLabel("Secret").fill(HEADER_SECRET);
    await form.getByRole("button", { name: "Add sandbox app" }).click();

    // PayPal accepted it, so the sheet closes and the header names the app
    // PayPal Emulator is now authenticated as — with the tick the exchange earned.
    await expect(sheet).toHaveCount(0, { timeout: 30_000 });
    await expect(face).toHaveAccessibleName(
      new RegExp(`${HEADER_LABEL}, credentials verified with PayPal`),
    );
    expect(storedDataSource()).toBe(dataSourceBefore);

    // Switching back happens through the same activate action the Settings
    // card uses, and the whole shell follows: the sidebar badge is read from
    // the active profile on the server.
    await open();
    // The row the save added carries the app_id the exchange reported.
    await expect(
      menu.locator("[data-profile-id]").filter({ hasText: HEADER_LABEL }),
    ).toContainText("APP-FAKE80W287665Y");
    await menu
      .getByRole("menuitemradio", {
        name: new RegExp(`^Use sandbox app ${SEEDED_LABEL},`),
      })
      .click();
    await expect(face).toHaveAccessibleName(
      new RegExp(`${SEEDED_LABEL}, credentials not verified yet`),
      { timeout: 15_000 },
    );
    await expect(page.locator("aside")).toContainText("sandbox ?");

    // Leave the server as found. Delete is the confirm strip since phase 3,
    // so this goes through the helper rather than one click — and it ticks
    // the data box, because activating this profile opened its own
    // `sandbox.<id>.db` and nothing later re-claims it.
    await page.goto(settingsUrl("sandbox"));
    const profiles = page.getByTestId("credential-profiles");
    const headerDb = profileDbPath(storedIdFor(HEADER_LABEL));
    await deleteProfile(profiles, HEADER_LABEL, { deleteData: true });
    await expect(
      profiles.locator("[data-profile-id]").filter({ hasText: HEADER_LABEL }),
    ).toHaveCount(0, { timeout: 15_000 });
    expect(storedProfiles().map((p) => p.label)).toEqual([SEEDED_LABEL]);
    expect(existsSync(headerDb)).toBe(false);
  });

  test("a refused profile says the same thing in the chip, the rail and the Settings card", async ({
    page,
    request,
  }) => {
    // The three surfaces used to disagree about exactly this profile: the
    // header chip read ✗ in red while the rail read `sandbox ?` in amber,
    // under a tooltip telling the developer to run the Test credentials that
    // had just failed. The rail derived its badge from `lastTestOk` alone and
    // had no `failed` state to land in. One recorded refusal, three surfaces,
    // one answer.
    const savedState = readFileSync(STATE_FILE, "utf8");
    try {
      await fakeMode(request, "BAD_CREDENTIALS");
      await page.goto(settingsUrl("sandbox"));
      await page.getByRole("button", { name: "Test credentials" }).click();

      // The explainer's `invalid_client` entry, which only renders once the
      // exchange has come back refused — so the recorded write has happened
      // by the time the reload asks the three surfaces what they think.
      await expect(
        page.getByText(
          "The OAuth token exchange rejected the client credentials.",
        ),
      ).toBeVisible({ timeout: 30_000 });
      await page.reload();

      const row = page
        .getByTestId("credential-profiles")
        .locator('[data-profile-id="e2e"]');
      await expect(row).toContainText("failed,");
      await expect(row).not.toContainText("never");

      const rail = page.locator("aside");
      await expect(rail).toContainText("sandbox ✗");
      await expect(rail).not.toContainText("sandbox ?");
      await expect(
        rail.getByRole("link", { name: /^Settings/ }),
      ).toHaveAttribute("title", /refused by PayPal/);
      await expect(
        rail.getByRole("link", { name: /^Settings/ }),
      ).not.toHaveAttribute("title", /never verified/);

      const face = page.getByRole("button", { name: /^Sandbox app:/ });
      await expect(face).toHaveAccessibleName(
        new RegExp(`${SEEDED_LABEL}, credentials refused by PayPal`),
      );
      await expect(face).toContainText("✗");
    } finally {
      // Back to the untested pair the rest of this file and the sync spec on
      // this server expect. `recordCredentialTest` only ever writes forward,
      // so the timestamp it stamped can only be taken off from the file.
      writeFileSync(STATE_FILE, savedState);
      await fakeMode(request, "SUCCESS");
    }

    await page.goto("/dashboard");
    await expect(
      page.getByRole("button", { name: /^Sandbox app:/ }),
    ).toHaveAccessibleName(
      new RegExp(`${SEEDED_LABEL}, credentials not verified yet`),
    );
    await expect(page.locator("aside")).toContainText("sandbox ?");
  });

  test("a refused switch names its app, stays on screen and keeps the menu valid for axe", async ({
    page,
  }) => {
    // The refusal is the only state of this panel that renders a
    // `role="alert"`, and a `role="menu"` may own nothing but menu items — an
    // alert rendered inside the chosen row was a critical
    // `aria-required-children` on the menu, the very violation the identity
    // `dl` is kept outside the menu for. The audit of the merely-open menu
    // (above, and in e2e/a11y.spec.ts) cannot see it, so it is reached here.
    //
    // Reached the way a developer reaches it: a row the browser can still see
    // for a profile the server can no longer find, which is what a delete in
    // another tab leaves behind. Written straight into the state file both
    // times — the form would spend a real token exchange on a profile this
    // test immediately takes away, and no action produces "on screen but not
    // on disk" at all.
    const savedState = readFileSync(STATE_FILE, "utf8");
    try {
      writeStoredProfiles([...storedProfiles(), GHOST_PROFILE]);
      await page.goto("/dashboard");
      // The settled page, heading included: /dashboard streams its content, so
      // an audit that only waited for the menu still reports the skeleton's
      // missing <h1> against a page that has one (e2e/a11y.spec.ts, #99).
      await expect(page.locator("main")).toBeVisible();
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

      const face = page.getByRole("button", { name: /^Sandbox app:/ });
      const menu = page.getByRole("menu", { name: "Sandbox apps" });
      await expect(async () => {
        await face.click();
        await expect(menu).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      const ghostRow = menu.locator('[data-profile-id="ghost"]');
      await expect(ghostRow).toBeVisible();

      // The panel settled before the click (#636). Clicked mid-entry, the row
      // is "not stable" while the panel slides in, and Playwright's retries
      // then force-scroll it into view. At 1280x720 the rail makes the
      // document taller than the window, so that scroll moved the document to
      // its end and carried the header, and the refusal pinned under it, out
      // of the viewport: a scroll no developer's click makes. The poll lists
      // the running animations by name, so a timeout says which one held the
      // panel rather than how many.
      await expect
        .poll(() =>
          page.getByTestId("sandbox-menu").evaluate((panel) =>
            panel
              .getAnimations({ subtree: true })
              .filter((animation) => animation.playState === "running")
              .map((animation) =>
                animation instanceof CSSAnimation
                  ? animation.animationName
                  : animation instanceof CSSTransition
                    ? animation.transitionProperty
                    : animation.id,
              ),
          ),
        )
        .toEqual([]);

      // Gone from disk, still on screen.
      writeStoredProfiles(storedProfiles().filter((p) => p.id !== "ghost"));
      await ghostRow.getByRole("menuitemradio").click();

      // Named after the app it refused, and pinned above the scrolling list
      // where a long list cannot carry it away. Not inside the row: at the
      // foot of the panel it was 260px from the choice that raised it, and
      // inside the row it was a forbidden child of the menu.
      const refusal = page
        .getByTestId("sandbox-menu")
        .getByRole("alert")
        .filter({ hasText: "No credential profile named" });
      await expect(refusal).toHaveText(
        `${GHOST_PROFILE.label}: No credential profile named "ghost".`,
        { timeout: 15_000 },
      );
      await expect(menu.getByRole("alert")).toHaveCount(0);
      await expect(refusal).toBeInViewport();
      await expectNoSeriousA11yViolations(
        page,
        "the sandbox switcher menu showing a refusal",
      );
    } finally {
      writeFileSync(STATE_FILE, savedState);
      // Nothing should have opened it — the switch never got past the lookup
      // — but a file named after a profile that no longer exists would be
      // handed to the next profile slugged "ghost".
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${profileDbPath("ghost")}${suffix}`, { force: true });
      }
    }
  });

  test("the switcher is operable from the keyboard alone", async ({ page }) => {
    await page.goto("/dashboard");

    const face = page.getByRole("button", { name: /^Sandbox app:/ });
    const menu = page.getByRole("menu", { name: "Sandbox apps" });

    // ArrowDown opens the menu ON the first row: an open menu that left focus
    // on the trigger would have nothing for the arrows to move.
    await expect(async () => {
      await face.focus();
      await page.keyboard.press("ArrowDown");
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await expect(
      menu.locator('[data-profile-id="e2e"]').getByRole("menuitemradio"),
    ).toBeFocused();

    // Down again wraps onto the "+", the last item; Escape closes and hands
    // focus back to the control that opened it.
    await page.keyboard.press("ArrowDown");
    await expect(
      menu.getByRole("menuitem", { name: "Add sandbox app" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(face).toBeFocused();

    // And the sheet: opened from the keyboard, focus inside it, Escape out and
    // back onto the face. The menu row that opened it is gone by then, so a
    // sheet that simply re-focused "whatever was focused before" left a
    // keyboard user on <body>, at the top of the document.
    await page.keyboard.press("ArrowUp");
    await expect(
      menu.getByRole("menuitem", { name: "Add sandbox app" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    const sheet = page.getByRole("dialog", { name: "Add a sandbox app" });
    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByRole("button", { name: "Close add sandbox app" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(face).toBeFocused();
    // Nothing was added by looking at the form.
    expect(storedProfiles().map((p) => p.label)).toEqual([SEEDED_LABEL]);
  });
});
