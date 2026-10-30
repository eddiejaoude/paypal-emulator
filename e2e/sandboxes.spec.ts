import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { focusByTab } from "./support/focus";
import { gotoDashboard, waitForShellHydrated } from "./support/navigation";
import { SANDBOX_FAKE_PAYPAL_URL } from "./support/ports";

/**
 * @action checkSandboxProfile
 * @action checkAllSandboxProfiles
 * @action syncSandboxProfile
 * @action syncAllSandboxProfiles
 * @action switchCredentialProfile
 */

const STATE_FILE = `${E2E_DATA_DIRS.sandbox}/state.json`;
const SECOND_DB = `${E2E_DATA_DIRS.sandbox}/sandbox.second-e2e.db`;
const SECOND_DB_WAL = `${SECOND_DB}-wal`;
const SECOND_DB_SHM = `${SECOND_DB}-shm`;
let originalState = "";

interface StoredState {
  config: Record<string, string>;
  [key: string]: unknown;
}

interface StoredProfile {
  id: string;
  label: string;
  clientId: string;
  secret: string;
  createdAt: string;
  appId: string | null;
  lastTestedAt: string | null;
  lastTestOk: boolean;
  notes: string | null;
  accountEmail: string | null;
}

function state(): StoredState {
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as StoredState;
}

function seedSecondProfile(): void {
  const current = state();
  const profiles = JSON.parse(
    current.config.credential_profiles ?? "[]",
  ) as StoredProfile[];
  const withoutSecond = profiles.filter(
    (profile) => profile.id !== "second-e2e",
  );
  withoutSecond.push({
    id: "second-e2e",
    label: "Second E2E sandbox",
    clientId: "test-client-id-two",
    secret: "test-secret-two",
    createdAt: "2026-10-05T09:00:00.000Z",
    appId: "APP-SECOND",
    lastTestedAt: "2026-10-05T09:00:00.000Z",
    lastTestOk: true,
    notes: "Synthetic comparison profile",
    accountEmail: "merchant-two@example.test",
  });
  writeFileSync(
    STATE_FILE,
    `${JSON.stringify(
      {
        ...current,
        config: {
          ...current.config,
          credential_profiles: JSON.stringify(withoutSecond),
        },
      },
      null,
      2,
    )}\n`,
  );
}

test.describe.configure({ mode: "serial" });

test.describe("Sandboxes comparison", () => {
  test.beforeAll(() => {
    originalState = readFileSync(STATE_FILE, "utf8");
    seedSecondProfile();
  });

  test.beforeEach(() => {
    seedSecondProfile();
    const current = readFileSync(STATE_FILE, "utf8");
    writeFileSync(STATE_FILE, `${current}\n`);
  });

  test.afterAll(async ({ request }) => {
    writeFileSync(STATE_FILE, originalState);
    rmSync(SECOND_DB, { force: true });
    rmSync(SECOND_DB_WAL, { force: true });
    rmSync(SECOND_DB_SHM, { force: true });
    await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
      data: { mode: "SUCCESS" },
    });
  });

  test("checks one profile and exposes a checked timestamp", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandboxes");
    const card = page.getByRole("article").filter({
      has: page.getByRole("heading", { name: "E2E sandbox", exact: true }),
    });
    await card.getByRole("button", { name: "Check PayPal" }).click();
    await expect(card.getByText(/^Checked /)).toBeVisible();
    await expect(card.getByText("Balances: remote-only")).toBeVisible();
  });

  test("Check PayPal keeps keyboard focus once the check settles", async ({
    page,
  }) => {
    await gotoDashboard(page, "/dashboard/sandboxes");
    const card = page.getByRole("article").filter({
      has: page.getByRole("heading", {
        name: "Second E2E sandbox",
        exact: true,
      }),
    });
    const check = card.getByRole("button", { name: "Check PayPal" });

    // From the keyboard: every action button disables while a check runs,
    // and Chromium drops a disabled control's focus to the body. The settle
    // hands it back, so the next Tab continues from this card rather than
    // from the top of the page (#921). An Enter that lands before hydration
    // reaches server markup with no handler and is lost (#920).
    await waitForShellHydrated(page);
    await focusByTab(page, check);
    await page.keyboard.press("Enter");
    await expect(card.getByText(/^Checked /)).toBeVisible();
    await expect(check).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      card.getByRole("button", { name: "Sync this sandbox" }),
    ).toBeFocused();
  });

  test("Open sandbox leaves keyboard focus on the card it opened", async ({
    page,
  }) => {
    await gotoDashboard(page, "/dashboard/sandboxes");
    const seeded = page.getByRole("article", {
      name: "E2E sandbox",
      exact: true,
    });
    const second = page.getByRole("article", {
      name: "Second E2E sandbox",
      exact: true,
    });
    const open = (card: typeof seeded) =>
      card.getByRole("button", { name: "Open sandbox" });
    await expect(second).toContainText("Stored sandbox");

    try {
      // Once the switch works, this card's Open sandbox stays disabled (it
      // is the active sandbox now), so focus cannot go back to the button.
      // It goes to the card, so the next Tab is the opened sandbox's first
      // action rather than the top of the page (#921). The Enter must land
      // on the hydrated button, not server markup (#920).
      await waitForShellHydrated(page);
      await focusByTab(page, open(second));
      await page.keyboard.press("Enter");
      await expect(second).toContainText("Active sandbox");
      await expect(open(second)).toBeDisabled();
      await expect(second).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(
        second.getByRole("button", { name: "Check PayPal" }),
      ).toBeFocused();

      // And back, from the keyboard: the seeded card is above, so Tab would
      // wrap past the page, and the button is focused directly instead.
      await open(seeded).focus();
      await page.keyboard.press("Enter");
      await expect(seeded).toContainText("Active sandbox");
      await expect(seeded).toBeFocused();
    } finally {
      // Through the same action, so the server's cached token and
      // registration follow the seeded profile again, not just the file.
      if (await open(seeded).isEnabled()) {
        await open(seeded).click();
        await expect(seeded).toContainText("Active sandbox");
      }
    }
  });

  test("checks all profiles and keeps one success beside one failure", async ({
    page,
    request,
  }) => {
    await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
      data: { mode: "SUCCESS", refuseClientId: "test-client-id-two" },
    });
    await page.goto("/dashboard/sandboxes");
    const active = page.getByRole("article").filter({
      has: page.getByRole("heading", { name: "E2E sandbox", exact: true }),
    });
    const second = page.getByRole("article").filter({
      has: page.getByRole("heading", {
        name: "Second E2E sandbox",
        exact: true,
      }),
    });
    await page.getByRole("button", { name: "Check all sandboxes" }).click();
    await expect(
      page.getByText("1 sandbox check completed and 1 failed.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByText(/^Checked /)).toHaveCount(1);
    await expect(page.getByText(/^Check failed:/)).toHaveCount(1);
    await expect(active.getByText(/^Checked /)).toBeVisible();
    const failure = second.getByText(/^Check failed:/);
    await expect(failure).toBeVisible();
    // The refusal in the reader's words (#826): the fix and a reference to
    // the terminal line, never PayPal's raw invalid_client JSON.
    await expect(failure).toContainText(
      "Add the sandbox again with + in the header.",
    );
    await expect(failure).toContainText(/under reference [0-9a-f]{8}\.$/);
    await expect(failure).not.toContainText("invalid_client");
    await expect(failure).not.toContainText("{");
    await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
      data: { mode: "SUCCESS" },
    });
  });

  test("syncs a non-active profile without changing the active profile", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandboxes");
    const active = page.getByRole("article").filter({
      has: page.getByRole("heading", { name: "E2E sandbox", exact: true }),
    });
    const second = page.getByRole("article").filter({
      has: page.getByRole("heading", {
        name: "Second E2E sandbox",
        exact: true,
      }),
    });
    await expect(active).toContainText("Active sandbox");
    await expect(second).toContainText("Stored sandbox");
    await second
      .getByRole("button", { name: "Sync Subscription plans" })
      .click();
    await expect(second.getByText(/^Sync completed at /)).toBeVisible();
    await expect(active).toContainText("Active sandbox");
    await expect(second).toContainText("Stored sandbox");
  });

  test("syncs all profiles without changing the active profile", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandboxes");
    const active = page.getByRole("article").filter({
      has: page.getByRole("heading", { name: "E2E sandbox", exact: true }),
    });
    const second = page.getByRole("article").filter({
      has: page.getByRole("heading", {
        name: "Second E2E sandbox",
        exact: true,
      }),
    });
    await expect(active).toContainText("Active sandbox");
    await expect(second).toContainText("Stored sandbox");
    await page.getByRole("button", { name: "Sync all sandboxes" }).click();
    await expect(
      page.getByText("All sandbox syncs completed.", { exact: true }),
    ).toBeVisible();
    await expect(active.getByText(/^Sync completed at /)).toBeVisible();
    await expect(second.getByText(/^Sync completed at /)).toBeVisible();
    await expect(active).toContainText("Active sandbox");
    await expect(second).toContainText("Stored sandbox");
  });
});
