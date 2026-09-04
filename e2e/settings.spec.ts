import { test, expect } from "./support/coverage-fixture";
import { readFileSync } from "node:fs";
import { SAMPLE_EMAILS, SAMPLE_PLAN_NAMES } from "@/lib/sample-ids";

/**
 * The Settings page: how it frames missing credentials, the reset confirm,
 * the copy buttons, and the redacted diagnostic bundle.
 *
 * @action getDiagnosticBundle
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
    // Mode card shows offline (violet), never a green "live"
    await expect(
      page.getByText("offline", { exact: true }).first(),
    ).toBeVisible();
  });

  // The suite's Studio runs with PAYPAL_ENVIRONMENT=offline, which is exactly
  // the value getEnvironment() cannot represent — so this is the case where a
  // resolved-value display would silently print "sandbox" instead.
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
