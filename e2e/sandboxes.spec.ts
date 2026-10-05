import { readFileSync, writeFileSync } from "node:fs";
import { test, expect } from "./support/coverage-fixture";

/**
 * @action checkSandboxProfile
 * @action checkAllSandboxProfiles
 * @action syncSandboxProfile
 * @action syncAllSandboxProfiles
 */

const STATE_FILE = ".studio-sandbox/state.json";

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
  if (profiles.some((profile) => profile.id === "second-e2e")) return;
  profiles.push({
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
          credential_profiles: JSON.stringify(profiles),
        },
      },
      null,
      2,
    )}\n`,
  );
}

test.describe.configure({ mode: "serial" });

test.describe("Sandboxes comparison", () => {
  test.beforeAll(() => seedSecondProfile());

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

  test("checks all profiles and keeps independent outcomes", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandboxes");
    await page.getByRole("button", { name: "Check all sandboxes" }).click();
    await expect(
      page.getByText(/sandbox checks completed|All sandbox checks completed/),
    ).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(2);
    await expect(page.getByText(/^Checked /)).toHaveCount(2);
  });

  test("syncs a non-active profile without changing the active profile", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandboxes");
    const active = page
      .getByRole("article")
      .filter({ hasText: "Active sandbox" });
    await expect(active).toContainText("E2E sandbox");
    const second = page
      .getByRole("article")
      .filter({ hasText: "Second E2E sandbox" });
    await second.getByRole("button", { name: "Sync plans" }).click();
    await expect(second.getByText(/^Sync completed at /)).toBeVisible();
    await expect(active).toContainText("Active sandbox");
  });

  test("syncs all profiles without changing the active profile", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandboxes");
    await page.getByRole("button", { name: "Sync all sandboxes" }).click();
    await expect(
      page.getByText(/sandbox syncs completed|All sandbox syncs completed/),
    ).toBeVisible();
    await expect(
      page.getByRole("article").filter({ hasText: "Active sandbox" }),
    ).toContainText("E2E sandbox");
  });
});
