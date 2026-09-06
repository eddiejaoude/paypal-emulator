import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { readFileSync } from "node:fs";
import {
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
  SAMPLE_PLAN_NAMES,
} from "@/lib/sample-ids";
import { MOCK, authed } from "./support/api";

/** A seeded order — the chaos tests only need a call that normally 200s. */
const SAMPLE_ORDER = SAMPLE_ORDERS.chenCaptured;

/**
 * The Settings page: how it frames missing credentials, the reset confirm,
 * the copy buttons, the redacted diagnostic bundle, and the credentials card
 * (#49) — token inspector, credential test, profiles.
 *
 * @action getDiagnosticBundle
 * @action testCredentials
 * @action saveCredentialProfile
 * @action switchCredentialProfile
 * @action removeCredentialProfile
 */
test.describe("Settings & subscriptions pages", () => {
  test("settings frames missing credentials as offline mode, not an error", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    await expect(
      page.getByText("Offline mode — no credentials needed"),
    ).toBeVisible();
    // Neutral chips, not red "Missing" warnings, for the supported state
    await expect(page.getByText("Not set").first()).toBeVisible();
    await expect(page.getByText("Missing", { exact: true })).not.toBeVisible();
    // Mode card names the mode this server is pinned to
    await expect(
      page.getByText("offline", { exact: true }).first(),
    ).toBeVisible();
  });

  test("the credential test exchanges a token and the inspector shows it", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");

    // Offline, the test targets the emulator's own token endpoint — Studio
    // lives under the rule it hands the developer, so the exchange is real.
    const inspector = page.getByTestId("token-inspector");
    await expect(inspector).toBeVisible();

    await page
      .getByTestId("test-credentials")
      .getByRole("button", { name: "Test credentials" })
      .click();

    await expect(
      page.getByText(/\.env\.local works against offline/),
    ).toBeVisible({ timeout: 30_000 });

    // The exchange is recorded like any other request, which is what puts it
    // in the inspector — with its scopes and expiry, never the token.
    await expect(inspector.getByText("200 · emulator").first()).toBeVisible();
    await expect(inspector.getByText(/left$/).first()).toBeVisible();
    await expect(inspector.getByText(/expires_in/).first()).toBeVisible();
    await expect(inspector).not.toContainText("access_token");
  });

  test("a credential profile can be added, activated and removed", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    const profiles = page.getByTestId("credential-profiles");

    // .env.local is the default profile, and it is active until told
    // otherwise. Addressed by its row rather than by the words ".env.local",
    // which the card's prose above the list uses too.
    const envRow = profiles.locator('[data-profile-id="env"]');
    await expect(envRow).toContainText(".env.local");
    await expect(envRow.getByText("active")).toBeVisible();

    await profiles.getByRole("button", { name: "Add profile" }).click();
    await profiles.getByLabel("Profile name").fill("E2E sandbox app");
    await profiles
      .getByLabel("Profile client ID")
      .fill("e2e-profile-client-id-4242");
    await profiles.getByLabel("Profile secret").fill("e2e-profile-secret");
    await profiles.getByRole("button", { name: "Save profile" }).click();

    // Stored in the data dir, masked on screen, and never echoed back.
    const added = profiles
      .locator("[data-profile-id]")
      .filter({ hasText: "E2E sandbox app" });
    await expect(added).toHaveCount(1, { timeout: 15_000 });
    await expect(added.getByText("e2e-pr••••••••4242")).toBeVisible();
    await expect(profiles).not.toContainText("e2e-profile-secret");

    await profiles
      .getByRole("button", { name: "Use credential profile E2E sandbox app" })
      .click();
    await expect(
      profiles.getByRole("button", {
        name: "Use credential profile .env.local",
      }),
    ).toBeVisible({ timeout: 15_000 });

    await profiles
      .getByRole("button", {
        name: "Delete credential profile E2E sandbox app",
      })
      .click();
    await expect(added).toHaveCount(0, { timeout: 15_000 });
    // Deleting the ACTIVE profile falls back to .env.local rather than
    // leaving Studio pointed at a profile that no longer exists.
    await expect(
      profiles.getByRole("button", {
        name: "Use credential profile .env.local",
      }),
    ).toHaveCount(0);
  });

  // The suite's Studio runs with PAYPAL_ENVIRONMENT=offline, and this row is
  // the one surface that must print that literal rather than the resolved
  // mode: the note beside it carries the resolved behaviour, and the snapshot
  // below it is meant to be pasted straight back into .env.local.
  test("settings reports the process's PAYPAL_ENVIRONMENT verbatim", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");

    const envRow = page.locator('[data-credential="PAYPAL_ENVIRONMENT"]');
    await expect(envRow.getByText("offline", { exact: true })).toBeVisible();
    await expect(envRow.getByText("sandbox", { exact: true })).toHaveCount(0);
    // The resolved behaviour belongs in the note, not in the value
    await expect(envRow).toContainText("the built-in emulator at");

    // The shareable snapshot must be paste-accurate, not the routed value.
    // Scoped to the snapshot block: the sidebar's lock tooltip names the
    // variable too.
    const snapshot = page
      .locator("pre")
      .filter({ hasText: "PAYPAL_ENVIRONMENT=" });
    await expect(snapshot).toContainText("PAYPAL_ENVIRONMENT=offline");
    await expect(snapshot).not.toContainText("PAYPAL_ENVIRONMENT=sandbox");

    await expect(
      page.getByText(/Read from the current process environment/),
    ).toBeVisible();
  });

  test("subscriptions page lists seeded plans and subscribers", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    await expect(
      page.getByText(SAMPLE_PLAN_NAMES.proMonthly).first(),
    ).toBeVisible();
    await expect(page.getByText(SAMPLE_EMAILS.chen).first()).toBeVisible();
  });

  test("reset all data requires explicit confirmation", async ({ page }) => {
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Reset all data" }).click();
    await expect(page.getByText(/This will permanently delete/)).toBeVisible();
    // Cancel — never actually destroy the seeded state mid-suite
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(
      page.getByText(/This will permanently delete/),
    ).not.toBeVisible();
  });

  test("the reset confirm takes focus to the safe choice and announces itself", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Reset all data" }).click();

    // The confirm REPLACES the button that opened it — focus used to fall to
    // <body>, and the warning was never announced at all.
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect(cancel).toBeFocused();
    await expect(
      page.getByRole("alert").filter({ hasText: /permanently delete/ }),
    ).toBeVisible();

    // Cancel — never actually destroy the seeded state mid-suite
    await cancel.click();
    await expect(
      page.getByText(/This will permanently delete/),
    ).not.toBeVisible();
  });

  test("copy buttons report the real clipboard result", async ({
    page,
    context,
  }) => {
    // Chromium can actually grant this, so the assertion below is about the
    // clipboard's contents — not about a label the button set optimistically.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/settings");

    await page.getByRole("button", { name: "Copy cURL" }).click();

    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toContain("curl -X POST");
    expect(clip).toContain("/v1/oauth2/token");
    expect(clip).toContain("grant_type=client_credentials");
  });

  /**
   * The bundle's whole promise is "you can read it before you send it", so
   * these drive the real preview and assert on the bytes it shows.
   */
  test("the diagnostic bundle is previewed in full, with its size", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Preview bundle" }).click();

    const preview = page.locator("pre[data-diagnostic-bundle]");
    await expect(preview).toBeVisible();

    const json = (await preview.textContent()) ?? "";
    expect(json).toContain('"schemaVersion": 1');
    expect(json).toContain('"config"');
    expect(json).toContain('"webhookDeliveries"');

    // Presence flags only — the value of a set variable never appears.
    expect(json).toContain('"PAYPAL_CLIENT_SECRET": false');

    // Nothing credential- or person-shaped, from a Studio that has just
    // served a page, seeded its samples and recorded its own API calls.
    expect(json).not.toContain("Bearer ");
    expect(json).not.toContain("client_secret");
    expect(json).not.toContain("@email.com");
    expect(json).not.toContain("rawBody");
    expect(json).not.toContain("headers");

    // The byte count is the file's size, next to the name it would be saved as.
    await expect(
      page.getByText(/paypal-studio-diagnostics-.*\.json · [\d,]+ bytes/),
    ).toBeVisible();
  });

  test("cancel discards the preview without downloading", async ({ page }) => {
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Preview bundle" }).click();

    const preview = page.locator("pre[data-diagnostic-bundle]");
    await expect(preview).toBeVisible();

    await page.getByRole("button", { name: "Cancel" }).click();

    await expect(preview).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Download bundle" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Preview bundle" }),
    ).toBeVisible();
  });

  test("download writes the previewed JSON to a named file", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Preview bundle" }).click();

    const preview = page.locator("pre[data-diagnostic-bundle]");
    await expect(preview).toBeVisible();
    const shown = (await preview.textContent()) ?? "";

    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download bundle" }).click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(
      /^paypal-studio-diagnostics-[\dT-]+Z\.json$/,
    );

    // What was saved is what was approved — same bytes, not a second build.
    const path = await download.path();
    const saved = readFileSync(path, "utf8");
    expect(saved.trim()).toBe(shown.trim());
    expect(JSON.parse(saved).schemaVersion).toBe(1);
  });
});

/**
 * Global chaos (#40). Three claims, none of which a screenshot could make:
 * the settings SURVIVE a reload, the emulator actually OBEYS them, and the
 * header says so while they are on.
 *
 * Every test here restores chaos to off before it finishes — this Studio is
 * shared with the rest of the suite, and a stray 100% error rate would fail
 * every spec that runs after it.
 *
 * @action updateChaosSettings
 */
test.describe("Chaos settings", () => {
  const STATUS = "chaos-status";

  async function setChaos(
    page: Page,
    values: { latency?: number; errors?: number; throttle?: number },
  ) {
    await page.goto("/dashboard/settings");
    await page.getByLabel("Added latency").fill(String(values.latency ?? 0));
    await page.getByLabel("Error rate").fill(String(values.errors ?? 0));
    await page.getByLabel("429 rate").fill(String(values.throttle ?? 0));
    // Apply is disabled when nothing changed — filling the values that are
    // already stored is a no-op, and clicking a disabled button would hang.
    const apply = page.getByRole("button", { name: "Apply chaos" });
    if (await apply.isEnabled()) await apply.click();
  }

  // Chaos outlives the tab, and this Studio is shared with the rest of the
  // suite — leave it off so no later spec inherits a flaky emulator.
  test.afterEach(async ({ page }) => {
    await setChaos(page, {});
    await expect(page.getByTestId(STATUS)).toContainText("Chaos off");
  });

  test("persists across a reload and clamps what it stored", async ({
    page,
  }) => {
    await setChaos(page, { latency: 120, errors: 500 });

    // 500% is not a rate: the form shows what the server actually stored.
    await expect(page.getByTestId(STATUS)).toContainText("+120ms · 100% 500s");
    await expect(page.getByLabel("Error rate")).toHaveValue("100");

    await page.reload();
    await expect(page.getByTestId(STATUS)).toContainText("+120ms · 100% 500s");
    await expect(page.getByLabel("Added latency")).toHaveValue("120");
  });

  test("warns in the header on every dashboard page while it is on", async ({
    page,
  }) => {
    await expect(page.getByTestId("chaos-chip")).toHaveCount(0);

    await setChaos(page, { throttle: 25 });
    await expect(page.getByTestId("chaos-chip")).toBeVisible();

    // Not just the page that set it — the chip rides the dashboard layout.
    await page.goto("/dashboard/payments");
    await expect(page.getByTestId("chaos-chip")).toContainText("25% 429s");
  });

  test("is applied to every emulated call, not just the money-moving ones", async ({
    page,
    request,
  }) => {
    await setChaos(page, { throttle: 100 });
    await expect(page.getByTestId(STATUS)).toContainText("100% 429s");

    // A read, which no magic amount could ever have failed.
    const read = await request.get(
      `${MOCK}/v2/checkout/orders/${SAMPLE_ORDER}`,
      {
        headers: await authed(request),
      },
    );
    expect(read.status()).toBe(429);
    expect(read.headers()["retry-after"]).toBe("1");
    const body = (await read.json()) as { name: string; message: string };
    expect(body.name).toBe("RATE_LIMIT_REACHED");
    expect(body.message).toContain("chaos settings");

    // Off again, and the same call succeeds — chaos is the only difference.
    await setChaos(page, {});
    await expect(page.getByTestId(STATUS)).toContainText("Chaos off");
    const after = await request.get(
      `${MOCK}/v2/checkout/orders/${SAMPLE_ORDER}`,
      { headers: await authed(request) },
    );
    expect(after.status()).toBe(200);
  });

  test("adds the configured latency to a call that still succeeds", async ({
    page,
    request,
  }) => {
    await setChaos(page, { latency: 1500 });

    const started = Date.now();
    const read = await request.get(
      `${MOCK}/v2/checkout/orders/${SAMPLE_ORDER}`,
      {
        headers: await authed(request),
      },
    );
    expect(read.status()).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
  });
});
