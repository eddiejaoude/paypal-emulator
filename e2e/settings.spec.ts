import type { Page } from "@playwright/test";
import { MODE_LABEL } from "@/lib/mode-copy";
import { test, expect } from "./support/coverage-fixture";
import { readFileSync } from "node:fs";
import {
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
  SAMPLE_PLAN_NAMES,
} from "@/lib/sample-ids";
import { MOCK, authed } from "./support/api";
import { settingsUrl } from "./support/settings";

/** A seeded order — the chaos tests only need a call that normally 200s. */
const SAMPLE_ORDER = SAMPLE_ORDERS.chenCaptured;

/**
 * The Settings page on the OFFLINE server: how it frames having no sandbox
 * stored, the reset confirm, the copy buttons, the redacted diagnostic
 * bundle, and the credentials card's read-only halves (#49) — the token
 * inspector and the credential test.
 *
 * Each test opens the TAB that mounts the section it is about — Sandbox for
 * the profiles card and the cURL snippet, Maintenance for the bundle and the
 * danger zone — because the page mounts one tab's sections and no more, so a
 * bare /dashboard/settings would put "Preview bundle" out of reach.
 *
 * Adding, switching and deleting a profile is NOT here: saving one runs a
 * real sandbox token exchange, and this server has no PayPal to answer it.
 * e2e/credential-profiles.spec.ts drives that against the sandbox project's
 * fake.
 *
 * @action getDiagnosticBundle
 * @action testCredentials
 */
test.describe("Settings & subscriptions pages", () => {
  test("settings frames having no sandbox as offline mode, not an error", async ({
    page,
  }) => {
    await page.goto(settingsUrl("sandbox"));
    // A fully supported state, so it gets the violet offline framing rather
    // than a warning that contradicts the offline banner one screen up.
    await expect(
      page.getByText(`${MODE_LABEL.offline} — no sandbox app needed`),
    ).toBeVisible();
    await expect(page.getByText("Missing", { exact: true })).not.toBeVisible();
    // The status bar says which sandbox is active. There is none. Scoped to
    // the card by test id: the header's sandbox chip carries the identical
    // "No sandbox" wording since #274 phase 4, and an unscoped match resolved
    // to both and failed strict mode.
    await expect(page.getByText("Offline emulator")).toBeVisible();
    await expect(
      page.getByTestId("verified-card").getByText("No sandbox", {
        exact: true,
      }),
    ).toBeVisible();
    // Mode card names the mode this server is pinned to
    await expect(
      page.getByText("offline", { exact: true }).first(),
    ).toBeVisible();
    // The profiles card offers the one fix, and says what happens meanwhile.
    await expect(page.getByTestId("credential-profiles")).toContainText(
      "No sandbox stored",
    );
  });

  test("the credential test exchanges a token and the inspector shows it", async ({
    page,
  }) => {
    await page.goto(settingsUrl("sandbox"));

    // Offline, the test targets the emulator's own token endpoint — Studio
    // lives under the rule it hands the developer, so the exchange is real.
    const inspector = page.getByTestId("token-inspector");
    await expect(inspector).toBeVisible();

    await page
      .getByTestId("test-credentials")
      .getByRole("button", { name: "Test credentials" })
      .click();

    // "offline emulator" is the profile name the test reports when there is
    // no stored sandbox: offline, the emulator's own pair is what the
    // dashboard authenticates with, so testing anything else would test a
    // credential Studio does not use.
    await expect(
      page.getByText(/offline emulator works against offline/),
    ).toBeVisible({ timeout: 30_000 });

    // The exchange is recorded like any other request, which is what puts it
    // in the inspector — with its scopes and expiry, never the token.
    await expect(inspector.getByText("200 · emulator").first()).toBeVisible();
    await expect(inspector.getByText(/left$/).first()).toBeVisible();
    await expect(inspector.getByText(/expires_in/).first()).toBeVisible();
    await expect(inspector).not.toContainText("access_token");
  });

  test("the environment card lists only what Studio still reads from it", async ({
    page,
  }) => {
    // Webhooks & sync, not Sandbox: the card holds exactly one row and that
    // row is the webhook forward target, so it sits with the proxy it
    // configures rather than a tab away from it.
    await page.goto(settingsUrl("webhooks"));

    // Credentials are never environment-sourced: they live in a stored
    // profile, so the rows that used to print PAYPAL_CLIENT_ID,
    // PAYPAL_CLIENT_SECRET and PAYPAL_ENVIRONMENT are gone and the card says
    // so — a page still echoing those would send a developer to edit a file
    // nothing reads.
    await expect(
      page.getByText(/Credentials are not on this list any more/),
    ).toBeVisible();
    await expect(
      page.locator('[data-credential="PAYPAL_CLIENT_ID"]'),
    ).toHaveCount(0);
    await expect(
      page.locator('[data-credential="PAYPAL_CLIENT_SECRET"]'),
    ).toHaveCount(0);
    await expect(
      page.locator('[data-credential="PAYPAL_ENVIRONMENT"]'),
    ).toHaveCount(0);

    // The one variable that is still a setting.
    await expect(
      page.locator('[data-credential="STUDIO_FORWARD_URL"]'),
    ).toBeVisible();

    // And no paste-me-back-into-.env.local snapshot of any of it: the one
    // snippet on this page is the cURL on the Sandbox tab that proves a pair
    // by hand.
    await page.goto(settingsUrl("sandbox"));
    await expect(
      page.locator("pre").filter({ hasText: "PAYPAL_CLIENT_ID=" }),
    ).toHaveCount(0);
    await expect(
      page.locator("pre").filter({ hasText: "PAYPAL_ENVIRONMENT=" }),
    ).toHaveCount(0);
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
    await page.goto(settingsUrl("maintenance"));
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
    await page.goto(settingsUrl("maintenance"));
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
    await page.goto(settingsUrl("sandbox"));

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
    await page.goto(settingsUrl("maintenance"));
    await page.getByRole("button", { name: "Preview bundle" }).click();

    const preview = page.locator("pre[data-diagnostic-bundle]");
    await expect(preview).toBeVisible();

    const json = (await preview.textContent()) ?? "";
    // Revision 3 (lib/diagnostics.ts): the credential pair left `config` when
    // credentials stopped being environment-sourced, after revision 2 had
    // already replaced `studio.environment` — the literal PAYPAL_ENVIRONMENT
    // — with `offlinePinned` + `profileCount`. A bundle still declaring 2
    // would be describing a config table it no longer carries.
    expect(json).toContain('"schemaVersion": 3');
    expect(json).toContain('"profileCount"');
    expect(json).toContain('"config"');
    expect(json).toContain('"webhookDeliveries"');

    // Presence flags only — the value of a set variable never appears, and a
    // variable that is present but empty reads false.
    expect(json).toContain('"STUDIO_DATA_DIR": true');
    expect(json).toContain('"PAYPAL_ENVIRONMENT": false');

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
    await page.goto(settingsUrl("maintenance"));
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
    await page.goto(settingsUrl("maintenance"));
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
    expect(JSON.parse(saved).schemaVersion).toBe(3);
  });
});

/**
 * Global chaos (#40). Three claims, none of which a screenshot could make:
 * the settings SURVIVE a reload, the emulator actually OBEYS them, and the
 * header says so while they are on.
 *
 * Chaos is on the Testing tab. The chip's `#chaos` deep link into it, and
 * the tabs themselves, are e2e/settings-tabs.spec.ts.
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
    await page.goto(settingsUrl("testing"));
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
