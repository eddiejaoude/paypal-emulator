import type { Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { MODE_LABEL } from "@/lib/mode-copy";
import { test, expect } from "./support/coverage-fixture";
import { readFileSync } from "node:fs";
import {
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
  SAMPLE_PLAN_NAMES,
} from "@/lib/sample-ids";
import { MOCK, authed } from "./support/api";
import { setChaos, settingsUrl } from "./support/settings";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";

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
      page.getByText(`${MODE_LABEL.offline}: no sandbox app needed`),
    ).toBeVisible();
    await expect(page.getByText("Missing", { exact: true })).not.toBeVisible();
    // The status bar says which sandbox app is selected. There is none.
    // Scoped by test id: the header chip carries similar wording, and an
    // unscoped match resolved to both and failed strict mode.
    await expect(
      page.getByTestId("verified-card").getByText("No sandbox", {
        exact: true,
      }),
    ).toBeVisible();
    // …and the API target this server is pinned to, in the same words the
    // sidebar control uses.
    await expect(
      page.getByText(MODE_LABEL.offline, { exact: true }).first(),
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

    // Offline, the test targets the emulator's own token endpoint — PayPal Emulator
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
    // credential PayPal Emulator does not use.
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

  test("Test credentials keeps keyboard focus once the test settles", async ({
    page,
  }) => {
    await page.goto(settingsUrl("sandbox"));
    const button = page
      .getByTestId("test-credentials")
      .getByRole("button", { name: "Test credentials" });

    // From the keyboard: the button disables itself while the exchange runs,
    // and Chromium drops a disabled control's focus to the body. The settle
    // hands it back, so the reader is still on the control the result is
    // about rather than at the top of the document (#963).
    await focusByTab(page, button);
    await page.keyboard.press("Enter");
    await expect(
      page.getByText(/offline emulator works against offline/),
    ).toBeVisible({ timeout: 30_000 });
    await expect(button).toBeFocused();
    // …and the result is announced without moving it: the sentence is in
    // the card's polite status region, the refusal's alert stays absent
    // (#1171).
    const card = page.getByTestId("test-credentials");
    await expect(card.getByRole("status")).toContainText(
      /offline emulator works against offline/,
    );
    await expect(card.getByRole("alert")).toHaveCount(0);
  });

  test("the forward target is a control on Webhooks & sync, and credentials are not env rows", async ({
    page,
  }) => {
    // Webhooks & sync, not Sandbox: the forward target sits with the proxy
    // it configures rather than a tab away from it.
    await page.goto(settingsUrl("webhooks"));

    // A field that takes the handler's URL, with the two buttons that change
    // it, rather than the read-only PAYPAL_EMULATOR_FORWARD_URL row every "Open
    // Settings" in PayPal Emulator used to land on (#1015). This server sets no
    // forward target, so nothing is locked.
    const field = page.getByLabel("Forward target URL");
    await expect(field).toBeEditable();
    await expect(field).toHaveValue("");
    await expect(
      page.getByRole("button", { name: "Save target" }),
    ).toBeEnabled();
    await expect(
      page.getByRole("button", { name: "Clear target" }),
    ).toBeEnabled();
    await expect(
      page.getByText("Not configured: events are stored but not forwarded"),
    ).toBeVisible();
    // Credentials are never environment-sourced: they live in a stored
    // profile, so no variable that used to carry them is named on this tab.
    // A page still echoing them would send a developer to edit a file
    // nothing reads.
    const panel = page.getByRole("tabpanel");
    for (const name of [
      "PAYPAL_CLIENT_ID",
      "PAYPAL_CLIENT_SECRET",
      "PAYPAL_ENVIRONMENT",
    ]) {
      await expect(panel).not.toContainText(name);
    }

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
    // already replaced `paypal-emulator.environment` — the literal PAYPAL_ENVIRONMENT
    // — with `offlinePinned` + `profileCount`. A bundle still declaring 2
    // would be describing a config table it no longer carries.
    expect(json).toContain('"schemaVersion": 3');
    expect(json).toContain('"profileCount"');
    expect(json).toContain('"config"');
    expect(json).toContain('"webhookDeliveries"');

    // Presence flags only — the value of a set variable never appears, and a
    // variable that is present but empty reads false.
    expect(json).toContain('"PAYPAL_EMULATOR_DATA_DIR": true');
    expect(json).toContain('"PAYPAL_ENVIRONMENT": false');

    // Nothing credential- or person-shaped, from a PayPal Emulator that has just
    // served a page, seeded its samples and recorded its own API calls.
    expect(json).not.toContain("Bearer ");
    expect(json).not.toContain("client_secret");
    expect(json).not.toContain("@email.com");
    expect(json).not.toContain("rawBody");
    expect(json).not.toContain("headers");

    // The byte count is the file's size, next to the name it would be saved as.
    await expect(
      page.getByText(/paypal-emulator-diagnostics-.*\.json · [\d,]+ bytes/),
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
      /^paypal-emulator-diagnostics-[\dT-]+Z\.json$/,
    );

    // What was saved is what was approved — same bytes, not a second build.
    const path = await download.path();
    const saved = readFileSync(path, "utf8");
    expect(saved.trim()).toBe(shown.trim());
    expect(JSON.parse(saved).schemaVersion).toBe(3);
  });
});

/**
 * The webhook forward target, set from Settings (#1015). This server runs
 * with PAYPAL_EMULATOR_FORWARD_URL empty, so the field is open; the locked half, with
 * the variable set, is in destructive.spec.ts, whose server sets it.
 *
 * The deliveries go to a listener this file starts on an ephemeral loopback
 * port, so "the next mock event reached the saved target" is asserted at the
 * far end rather than from PayPal Emulator's own account of it.
 *
 * @action saveForwardTarget
 */
test.describe("Webhook forward target", () => {
  let hook: Server;
  let hookUrl = "";
  const received: string[] = [];
  /** The control under test: Webhooks & sync has other live regions too. */
  const control = (page: Page) => page.getByTestId("forward-target-form");

  test.beforeAll(async () => {
    hook = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (req.method === "POST") {
          received.push(Buffer.concat(chunks).toString("utf8"));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    const listening = Promise.withResolvers<void>();
    hook.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = hook.address();
    if (address === null || typeof address === "string") {
      throw new Error("the test listener has no TCP port");
    }
    hookUrl = `http://127.0.0.1:${address.port}/api/webhooks/paypal`;
  });

  test.afterAll(async () => {
    const closed = Promise.withResolvers<void>();
    hook.close(() => closed.resolve());
    await closed.promise;
  });

  // The target outlives the test, and this PayPal Emulator is shared with the rest of
  // the suite: handler-coverage.spec.ts asserts the no-target zero-state, so
  // nothing here may leave one behind, pass or fail.
  test.afterEach(async ({ page }) => {
    await page.goto(settingsUrl("webhooks"));
    await page.getByRole("button", { name: "Clear target" }).click();
    await expect(page.getByText("Webhooks: off")).toBeVisible();
  });

  test("a saved target takes the next mock event with no restart, and the chip turns on", async ({
    page,
  }) => {
    await page.goto(settingsUrl("webhooks"));
    await expect(page.getByText("Webhooks: off")).toBeVisible();

    await page.getByLabel("Forward target URL").fill(hookUrl);
    await page.getByRole("button", { name: "Save target" }).click();
    await expect(control(page).getByRole("status")).toContainText(
      "Forward target saved",
    );
    // The header chip is server-rendered by the layout the save revalidated,
    // then probed: it names the target instead of "off".
    const host = new URL(hookUrl).host;
    await expect(page.getByText("Webhooks: off")).toHaveCount(0);
    await expect(page.getByText(host).first()).toBeVisible();
    await expect(page.getByText("Forward target, set below")).toBeVisible();

    const before = received.length;
    await page.goto("/dashboard/sandbox?tab=webhooks");
    await expect(page.getByText(`POSTing directly to`)).toContainText(hookUrl);
    await page
      .getByLabel("Event type")
      .selectOption("PAYMENT.CAPTURE.COMPLETED");
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(page.getByText("Delivered to forward URL.")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        received
          .slice(before)
          .some((body) => body.includes("PAYMENT.CAPTURE.COMPLETED")),
      )
      .toBe(true);

    // Health's check passes now, and says where the target came from.
    await page.goto("/dashboard/health");
    await expect(
      page.getByText(`Forwarding to: ${hookUrl} (set in Settings)`),
    ).toBeVisible();
  });

  /** [boundary, value]: each refused with nothing stored. */
  const REFUSED: ReadonlyArray<[string, string]> = [
    ["whitespace", "   "],
    ["an unparseable URL", "notaurl"],
    ["a non-http scheme", "ftp://localhost:3000/hook"],
    ["a non-loopback host", "http://192.168.1.20:3000/hook"],
  ];

  for (const [boundary, value] of REFUSED) {
    test(`refuses ${boundary}, announced and tied to the field, with nothing stored`, async ({
      page,
    }) => {
      await page.goto(settingsUrl("webhooks"));
      const field = page.getByLabel("Forward target URL");
      await field.fill(value);
      // Enter in the field, the likeliest keyboard path to a save.
      await field.press("Enter");

      const alert = control(page).getByRole("alert");
      await expect(alert).toBeVisible();
      await expect(field).toHaveAttribute("aria-invalid", "true");
      const errorId = await alert.getAttribute("id");
      expect(errorId).toBeTruthy();
      await expect(field).toHaveAttribute(
        "aria-describedby",
        new RegExp(`(^| )${errorId}( |$)`),
      );
      await expect(field).toBeFocused();

      // Nothing stored: a reload shows an empty field and the chip still off.
      await page.reload();
      await expect(page.getByLabel("Forward target URL")).toHaveValue("");
      await expect(page.getByText("Webhooks: off")).toBeVisible();
    });
  }

  test("keyboard only: field, save and clear are reachable and operable, and pass axe", async ({
    page,
  }) => {
    await page.goto(settingsUrl("webhooks"));
    const field = page.getByLabel("Forward target URL");
    const save = page.getByRole("button", { name: "Save target" });
    const clear = page.getByRole("button", { name: "Clear target" });

    // The pass starts where a keyboard user arriving on this tab is: on the
    // selected tab itself. Everything after it is Tab, Enter and Space.
    const tab = page.getByRole("tab", { name: "Webhooks & sync" });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await tab.focus();
    await focusByTab(page, field);
    await page.keyboard.type(hookUrl);
    await page.keyboard.press("Tab");
    await expect(save).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(control(page).getByRole("status")).toContainText(
      "Forward target saved",
    );
    await expect(page.getByText("Webhooks: off")).toHaveCount(0);

    await focusByTab(page, clear);
    await page.keyboard.press("Space");
    await expect(control(page).getByRole("status")).toContainText(
      "Forward target cleared",
    );
    await expect(page.getByText("Webhooks: off")).toBeVisible();
    await expect(field).toHaveValue("");

    // The refused state is the one with the most on screen: the alert, the
    // invalid field and its description.
    await field.fill("http://192.168.1.20:3000/hook");
    await field.press("Enter");
    await expect(control(page).getByRole("alert")).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      `${settingsUrl("webhooks")} with a refused forward target`,
    );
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
 * Every test here restores chaos to off before it finishes — this PayPal Emulator is
 * shared with the rest of the suite, and a stray 100% error rate would fail
 * every spec that runs after it.
 *
 * @action updateChaosSettings
 */
test.describe("Chaos settings", () => {
  const STATUS = "chaos-status";

  // Chaos outlives the tab, and this PayPal Emulator is shared with the rest of the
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
