import { readFileSync } from "node:fs";
import { type APIRequestContext, type Page } from "@playwright/test";
import { envBase } from "./support/snippet-card";
import {
  MINT_TOKEN_ACTION,
  MODE_LABEL,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";
import { PAYMENTS_V1_UPGRADE_GUIDE } from "@/lib/paypal-errors";
import { NO_FIXED_PRICE_EXPLANATION } from "@/lib/format";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { SANDBOX_FAKE_PAYPAL_URL } from "./support/ports";
import {
  expectNoSeriousA11yViolations,
  expectNoViolationsOfRule,
} from "./support/axe";
import { focusByTab, tabStops } from "./support/focus";
import { settingsUrl } from "./support/settings";
import { waitForSoftNavigation } from "./support/navigation";
import { openSyncPanel } from "./support/sync-chip";
import { at } from "@/tests/support/at";

/**
 * Sandbox mode against a PayPal that answers (#73 §2.4, §2.6).
 *
 * Everything here is dark on the offline server the rest of the suite runs on:
 * `syncAll`'s SUCCESS path (the exit from mock mode — rows written and the
 * data source flipped to "real"), `syncDataType`, the sync chip's error
 * banner, the three sandbox mutations no spec invoked, the refusals that
 * only exist when PayPal Emulator is NOT offline, and payment provenance end to end
 * (#331): an order the recording proxy observed hours before PayPal's
 * reporting API published it, and the same order once it did.
 *
 * The whole file is serial: it walks one PayPal Emulator through never-synced →
 * synced → back to samples → sandbox again, and each step is the next one's
 * precondition.
 *
 * @action syncAll
 * @action syncDataType
 * @action sandboxCreateOrder
 * @action sandboxAuthorizeOrder
 * @action sandboxVoidAuthorization
 * @action sandboxCreateSubscription
 * @action sandboxSimulateWebhook
 * @action sandboxFireMockWebhook
 * @action loadMockData
 * @action switchToSandbox
 * @action refundOrderAction
 * @action updateSyncDays
 * @action updateTransactionFilters
 * @action testCredentials
 * @action mintNewToken
 * @action updateWebhookEndpointEvents
 * @action removeObservedPayment
 * @action dismissCredentialHintFor
 * @route /api/paypal/[...path]
 */

// No retries (#952). A serial retry replays the file from its first test,
// "boots credentialed and never-synced", against the server the failed
// attempt left behind, and that precondition exists only on a server that
// has just booted: the data dir is wiped by the webServer command alone
// (playwright.config.ts, `paypalEmulatorServer`), so once the full sync below
// has run no later attempt can find it unsynced. From that point a retry
// could never pass, so it only reported every later failure as two more on
// this first test. The one case a retry could rescue, a failure before the
// full sync lands, is deliberately given up for that.
test.describe.configure({ mode: "serial", retries: 0 });

/** This server's state file — the data source and config, on disk. */
const STATE_FILE = `${E2E_DATA_DIRS.sandbox}/state.json`;

interface PayPalEmulatorState {
  dataSource: "mock" | "real" | null;
  config: Record<string, string>;
}

interface SyncStatus {
  meta: Array<{
    dataType: string;
    lastSynced: string | null;
    recordCount: number;
  }>;
  globalStatus: "never" | "stale" | "recent";
  syncDays: number;
  mode: string;
  hasProfiles: boolean;
}

async function syncStatus(request: APIRequestContext): Promise<SyncStatus> {
  const res = await request.get("/api/paypal-emulator/sync-status");
  expect(res.status()).toBe(200);
  return (await res.json()) as SyncStatus;
}

/** Point the fake at one behaviour for the next call. */
async function fakeMode(
  request: APIRequestContext,
  mode: "SUCCESS" | "TOKEN_ERROR" | "BAD_CREDENTIALS",
): Promise<void> {
  const res = await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
    data: { mode },
  });
  expect(res.ok()).toBe(true);
}

/**
 * Headers a developer's own app sends through the recording proxy. The bearer
 * is forwarded untouched and the fake does not check it; what matters is that
 * this is an ordinary server-side call, with no browser Origin, since one
 * would be refused at the proxy's gate.
 */
const PROXY_HEADERS = {
  authorization: "Bearer e2e-provenance",
  "content-type": "application/json",
};

/** The transaction_id the fake reports the observed order under (#331). */
const REPORTED_TXN_ID = "FAKE-TXN-OBSERVED";

/** The order the proxy observes, carried from one test to the next. */
let observedOrderId = "";

/**
 * One Overview figure, read by the label on its card (#329's hooks) rather
 * than by walking the DOM to the paragraph after it.
 */
async function statFigure(page: Page, label: string): Promise<number> {
  await page.goto("/dashboard");
  const value = page
    .locator(`[data-testid="stat-card"][data-label="${label}"]`)
    .getByTestId("stat-card-value");
  await expect(value).toBeVisible();
  return Number((await value.textContent())?.replace(/[^\d]/g, ""));
}

test.beforeAll(async ({ request }) => {
  await fakeMode(request, "SUCCESS");
});

// The fake is shared with the cassette project's PayPal Emulator, so the orders this
// file asks Transaction Search to report are put back afterwards rather than
// left standing for whatever runs next.
test.afterAll(async ({ request }) => {
  await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_reported-orders`, {
    data: { orders: [] },
  });
});

test.describe("Sandbox mode", () => {
  test("boots credentialed and never-synced", async ({ page, request }) => {
    await page.goto("/dashboard");
    await expect(page.getByTestId("env-badge")).toHaveText(MODE_LABEL.sandbox);

    const status = await syncStatus(request);
    expect(status.mode).toBe("sandbox");
    expect(status.hasProfiles).toBe(true);
    // The status crosses to the browser, so nothing derived from the
    // credential may ride along with it — the client-id fingerprint that used
    // to is gone with the probe it fed.
    expect(JSON.stringify(status)).not.toContain("test-client-id");
    expect(JSON.stringify(status)).not.toContain("test-secret");
    expect(status.globalStatus).toBe("never");
    expect(status.meta.every((m) => m.lastSynced === null)).toBe(true);

    // ...and the strip says so in those words, which it may only do while
    // that is true of every type. The mixed state a partial run leaves ("x
    // and y are synced, but not transactions") is asserted in
    // tests/unit/sync-coverage-copy.test.ts rather than here: reaching it
    // needs a per-type sync, and this file is serial, so a test that synced
    // one type would be re-running the case above against a database it had
    // itself changed.
    await expect(
      page.getByRole("region", { name: "Data source" }),
    ).toContainText("nothing synced yet");
  });

  test("a full sync writes PayPal's data and leaves mock mode", async ({
    page,
    request,
  }) => {
    test.slow();
    await page.goto("/dashboard");
    await openSyncPanel(page);

    // With credentials present, the offline-mode wording ("Reload samples")
    // must not be what this button says.
    const syncAll = page.getByRole("button", { name: SYNC_SANDBOX_ACTION });
    await expect(syncAll).toBeVisible();
    await syncAll.click();

    await expect
      .poll(async () => (await syncStatus(request)).globalStatus, {
        timeout: 60_000,
      })
      .toBe("recent");

    // 1. The data source flipped — this is the exit from mock mode, recorded
    //    where every store reads it from.
    const state = JSON.parse(
      readFileSync(STATE_FILE, "utf8"),
    ) as PayPalEmulatorState;
    expect(state.dataSource).toBe("real");

    // 2. Rows were written, and counted per type. Both Transaction Search
    //    rows land, including the fee row that shares its transaction id.
    const status = await syncStatus(request);
    const counts = Object.fromEntries(
      status.meta.map((m) => [m.dataType, m.recordCount]),
    );
    expect(counts.transactions).toBe(2);
    // The INACTIVE plan the fake also serves is filtered out by the sync; the
    // tiered one is ACTIVE and synced with its price unknown (#890).
    expect(counts.plans).toBe(2);
    expect(counts.webhook_endpoints).toBe(1);

    // 3. The pages render PayPal's data, not the sample set.
    await page.goto("/dashboard/payments");
    await expect(
      page.getByText("fake-buyer@sandbox.example.com").first(),
    ).toBeVisible();

    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText("Fake Sandbox Plan").first()).toBeVisible();
    await expect(page.getByText("Fake Retired Plan")).toHaveCount(0);

    // A tiered plan states no fixed price: its card says so in words and
    // never prints 0.00 of a currency PayPal did not name (#890).
    const tieredCard = page.locator("div.rounded-lg").filter({
      has: page.getByText("Fake Tiered Plan", { exact: true }),
    });
    const noFixedPrice = tieredCard.getByRole("button", {
      name: "No fixed price",
    });
    await expect(noFixedPrice).toBeVisible();
    await expect(tieredCard.getByText(/0\.00/)).toHaveCount(0);
    await expectNoSeriousA11yViolations(
      page,
      "subscriptions, a plan with no fixed price",
    );
    // Keyboard only: Tab reaches the words, which open the reason and tie it
    // to the button, and Escape closes it.
    await focusByTab(page, noFixedPrice);
    await expect(noFixedPrice).toBeFocused();
    await expect(noFixedPrice).toHaveAttribute("aria-expanded", "true");
    const panelId = await noFixedPrice.getAttribute("aria-describedby");
    await expect(page.locator(`[id="${panelId}"]`)).toHaveText(
      NO_FIXED_PRICE_EXPLANATION,
    );
    await page.keyboard.press("Escape");
    await expect(noFixedPrice).toHaveAttribute("aria-expanded", "false");

    await page.goto("/dashboard/webhooks");
    await expect(
      page.getByText("fake-app.example.com/api/webhooks/paypal").first(),
    ).toBeVisible();
  });

  test("a per-type sync refreshes only that type", async ({
    page,
    request,
  }) => {
    const before = await syncStatus(request);
    const stampFor = (status: SyncStatus, type: string) =>
      status.meta.find((m) => m.dataType === type)?.lastSynced ?? null;
    expect(stampFor(before, "plans")).not.toBeNull();

    await page.goto("/dashboard");
    await openSyncPanel(page);
    // The panel renders one row per entry of status.meta, in order, so the
    // plans row's button is at that entry's index. Per-type sync is ENABLED
    // here; offline it is refused, which is what sync-indicator.spec.ts pins.
    const plansIndex = before.meta.findIndex((m) => m.dataType === "plans");
    expect(plansIndex).toBeGreaterThanOrEqual(0);
    await expect(
      page.getByText("Subscription plans", { exact: true }),
    ).toBeVisible();
    const perType = page
      .getByRole("button", { name: "Sync", exact: true })
      .nth(plansIndex);
    await expect(perType).toBeEnabled();
    await perType.click();

    await expect
      .poll(async () => stampFor(await syncStatus(request), "plans"), {
        timeout: 60_000,
      })
      .not.toBe(stampFor(before, "plans"));

    // ...and nothing else moved: a "per-type" sync that re-synced everything
    // would be indistinguishable from the full sync.
    const after = await syncStatus(request);
    expect(stampFor(after, "transactions")).toBe(
      stampFor(before, "transactions"),
    );
    expect(stampFor(after, "webhook_endpoints")).toBe(
      stampFor(before, "webhook_endpoints"),
    );
  });

  test("a failed sync surfaces in the panel and Dismiss clears it", async ({
    page,
    request,
  }) => {
    test.slow();
    // PayPal refuses the token exchange: the failure a wrong secret produces.
    await fakeMode(request, "TOKEN_ERROR");
    try {
      await page.goto("/dashboard");
      await openSyncPanel(page);
      await page.getByRole("button", { name: SYNC_SANDBOX_ACTION }).click();

      const banner = page.getByText(/Token request failed|500|Sync failed/);
      await expect(banner.first()).toBeVisible({ timeout: 60_000 });

      await page.getByRole("button", { name: "Dismiss" }).click();
      await expect(page.getByRole("button", { name: "Dismiss" })).toHaveCount(
        0,
      );
    } finally {
      await fakeMode(request, "SUCCESS");
    }
  });

  test("a Transaction Search 403 names the token, and Mint a new token ends it (#1024)", async ({
    page,
    request,
  }) => {
    test.slow();
    // PayPal keeps handing out a token minted before the feature was
    // enabled: no reporting scope, and every reporting read is a 403.
    await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_stale-token`, {
      data: { stale: true },
    });
    try {
      await page.goto("/dashboard/payments");
      await openSyncPanel(page);
      await page.getByRole("button", { name: SYNC_SANDBOX_ACTION }).click();

      // The sync error names the case: the token lacks the scope, when it
      // was minted, and PayPal's cache. Not "wait a few minutes".
      const banner = page.getByRole("status").filter({
        hasText: "does not carry the reporting scope",
      });
      await expect(banner).toBeVisible({ timeout: 60_000 });
      await expect(banner).toContainText("(Europe/London)");
      await expect(banner).toContainText("up to nine hours");
      await expect(banner).not.toContainText("a few minutes");
      const mint = page.getByRole("button", { name: MINT_TOKEN_ACTION });
      await expect(mint).toBeVisible();

      // The issue's audit: /dashboard/payments with the sync error shown.
      await expectNoSeriousA11yViolations(
        page,
        "/dashboard/payments with the Transaction Search 403 shown",
      );

      // Keyboard only: from the sync button, Tab reaches the new control,
      // and Enter presses it.
      await page.getByRole("button", { name: SYNC_SANDBOX_ACTION }).focus();
      for (let step = 0; step < 20; step += 1) {
        if (await mint.evaluate((el) => el === document.activeElement)) break;
        await page.keyboard.press("Tab");
      }
      await expect(mint).toBeFocused();
      await page.keyboard.press("Enter");

      await expect(
        page.getByRole("status").filter({
          hasText: "the new one carries the reporting scope",
        }),
      ).toBeVisible({ timeout: 30_000 });
      await expect(mint).toHaveCount(0);
      // The control is gone, so focus lands on the next step: syncing again.
      const syncAll = page.getByRole("button", { name: SYNC_SANDBOX_ACTION });
      await expect(syncAll).toBeFocused();

      // PayPal was asked to end THAT token, with the app's own pair.
      const ended = (await (
        await request.get(`${SANDBOX_FAKE_PAYPAL_URL}/_terminations`)
      ).json()) as Array<{ authorization: string; body: string }>;
      expect(ended).toEqual([
        { authorization: "Basic", body: "token=FAKE-TOKEN-UNSCOPED" },
      ]);

      await page.keyboard.press("Enter");
      await expect
        .poll(
          async () =>
            (await syncStatus(request)).meta.find(
              (m) => m.dataType === "transactions",
            )?.recordCount,
          { timeout: 60_000 },
        )
        .toBe(2);

      // The call is on API Requests, with the bearer it ended masked.
      await page.goto("/dashboard/requests");
      await expect(
        page.getByText("/v1/oauth2/token/terminate").first(),
      ).toBeVisible();
      await expect(page.locator("body")).not.toContainText(
        "FAKE-TOKEN-UNSCOPED",
      );
    } finally {
      await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_stale-token`, {
        data: { stale: false },
      });
    }
  });

  test("the Subscriptions form creates a subscription at PayPal", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox?tab=subscriptions");
    // The plan list is the synced one, so this form is only usable because
    // the sync above worked.
    await page.getByLabel("Billing plan").selectOption("P-FAKE-ACTIVE");
    await page
      .getByLabel("Subscriber email")
      .fill("sandbox-spec@personal.example.com");
    await page.getByLabel("First name").fill("Sandbox");
    await page.getByLabel("Last name").fill("Spec");
    await page
      .getByRole("button", { name: "POST /v1/billing/subscriptions" })
      .click();

    await expect(page.getByText("201 Created").first()).toBeVisible({
      timeout: 30_000,
    });
    // PayPal's id is surfaced as a chip, and approval is still pending —
    // creating a subscription does not activate it.
    await expect(page.getByText(/I-FAKE\d+/).first()).toBeVisible();
    await expect(page.getByText("APPROVAL_PENDING").first()).toBeVisible();

    // The buyer is a real sandbox account on paypal.com, so approval stays
    // PayPal's link in a new tab rather than the local emulator overlay.
    await expect(page.getByText(/Have your sandbox buyer/)).toBeVisible();
    const approve = page.getByRole("link", { name: "approve it" });
    await expect(approve).toHaveAttribute("target", "_blank");
    await expect(approve).toHaveAttribute(
      "href",
      /^https:\/\/www\.sandbox\.paypal\.com\/webapps\/billing\/subscriptions\?ba_token=I-FAKE\d+$/,
    );
    await expect(
      page.getByRole("button", { name: "Approve as the buyer" }),
    ).toHaveCount(0);
  });

  test("an order's approve step is PayPal's link in a new tab, and no magic amounts", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    // PayPal's sandbox ignores the cents, so the emulator's chips are absent.
    await expect(
      page.getByRole("group", { name: "Emulator scenarios" }),
    ).toHaveCount(0);
    await page.getByLabel("Amount").fill("10.19");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    await expect(page.getByText("201 Created").first()).toBeVisible({
      timeout: 30_000,
    });

    await expect(page.getByText(/Have your sandbox buyer/)).toBeVisible();
    const approve = page.getByRole("link", { name: "approve it" });
    await expect(approve).toHaveAttribute("target", "_blank");
    await expect(approve).toHaveAttribute(
      "href",
      /^https:\/\/www\.sandbox\.paypal\.com\/checkoutnow\?token=/,
    );
    await expect(
      page.getByRole("button", { name: "Approve as the buyer" }),
    ).toHaveCount(0);
    // The console keeps PayPal's approve URL too: on the sandbox it is the
    // only route, unlike the emulator, where the chip is gone (#1091).
    const consoleApprove = page
      .getByRole("region", { name: "Response" })
      .getByRole("link", { name: /Open approval page/ });
    await expect(consoleApprove).toHaveAttribute("target", "_blank");
    await expect(consoleApprove).toHaveAttribute(
      "href",
      /^https:\/\/www\.sandbox\.paypal\.com\/checkoutnow\?token=/,
    );
  });

  test("an authorization can be voided, and only once", async ({ page }) => {
    await page.goto("/dashboard/sandbox");

    // Step 1 — an AUTHORIZE-intent order.
    await page.getByLabel("Amount").fill("64.00");
    await page.getByLabel("Intent").selectOption("AUTHORIZE");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    await expect(page.getByText("201 Created").first()).toBeVisible({
      timeout: 30_000,
    });

    // Step 2 — authorize it, which reserves the funds and hands back the id.
    await page
      .getByRole("button", { name: /orders\/\{id\}\/authorize/ })
      .click();
    await expect(page.getByLabel("Authorization ID")).toHaveValue(
      /^AUTH-FAKE-\d+$/,
      { timeout: 30_000 },
    );

    // Step 3 — void: the reserved funds are released, and a 204 is reported
    // as the success it is.
    await page.getByRole("button", { name: "Void authorization" }).click();
    await expect(page.getByText("204 No Content").first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByText(/Authorization voided: funds released\./),
    ).toBeVisible();

    // Voiding again is refused by PayPal — which is what proves the first
    // void actually happened rather than being reported optimistically.
    await page.getByRole("button", { name: "Void authorization" }).click();
    await expect(page.getByText(/422/).first()).toBeVisible({
      timeout: 30_000,
    });
  });

  test("the endpoint ping asks PayPal to deliver a simulated event", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/sandbox?tab=webhooks");

    // This section only exists because a registered endpoint was synced.
    await page
      .getByLabel("Event to deliver")
      .selectOption("PAYMENT.CAPTURE.COMPLETED");
    await page
      .getByLabel("Registered endpoint")
      .selectOption("WH-FAKE-ENDPOINT");
    await page
      .getByRole("button", { name: /Ping endpoint via PayPal/ })
      .click();

    await expect(page.getByText("202 Accepted").first()).toBeVisible({
      timeout: 30_000,
    });

    // What PayPal was ASKED, read from PayPal's side — the endpoint id, the
    // event type, and the resource_version the schema requires.
    const res = await request.get(`${SANDBOX_FAKE_PAYPAL_URL}/_simulations`);
    const simulations = (await res.json()) as Array<{
      webhook_id: string;
      event_type: string;
      resource_version: string;
    }>;
    expect(simulations.length).toBeGreaterThan(0);
    expect(simulations.at(-1)).toEqual({
      webhook_id: "WH-FAKE-ENDPOINT",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_version: expect.stringMatching(/^\d+\.\d+$/),
      raw: expect.any(String),
    });
  });

  test("names PayPal's sandbox as its target and carries PayPal's card tables, not the emulator's", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    // Credentials present and not offline: the calls really do leave for
    // PayPal's sandbox, and the page says so in both places (#6). Addressed
    // through the shared label, so a rewording is one edit in lib/mode-copy.
    await expect(page.getByTestId("test-lab-target")).toContainText(
      `Target: ${MODE_LABEL.sandbox}`,
    );
    await expect(page.getByTestId("console-target")).toHaveText(
      MODE_LABEL.sandbox,
    );
    // Every control that writes is enabled: there is no target PayPal Emulator can
    // reach that it may not write to.
    await expect(
      page.getByRole("button", {
        name: "POST /v2/checkout/orders",
        exact: true,
      }),
    ).toBeEnabled();

    // Scripted scenarios are offline-only, so this mode has four task tabs.
    const tabs = page.getByRole("tablist", { name: "Test Lab tasks" });
    await expect(tabs.getByRole("tab")).toHaveText([
      "Orders",
      "Subscriptions",
      "Webhooks",
      "Reference",
    ]);

    await tabs.getByRole("tab", { name: "Reference" }).click();
    await expect(
      page.getByRole("heading", { name: "Test Card Numbers" }),
    ).toBeVisible();
    await expect(page.getByText("CCREJECT-REFUSED")).toBeVisible();
    // Magic amounts are the emulator's mechanism — never claimed on real
    // sandbox, where those cents mean nothing.
    await expect(page.getByText(/Magic Amounts/)).toHaveCount(0);
  });

  test("Connect's step 3 keeps the step 1 base URL, and a call through it is still recorded", async ({
    page,
    request,
  }) => {
    // The first variant step 3 hands out is the recording proxy, unchanged
    // from step 1, because the proxy follows PayPal Emulator's API target: this
    // server is on the sandbox, so a call through it reaches the fake PayPal
    // and is recorded on the way (#1016).
    await page.goto("/dashboard/connect");
    const step1 = await envBase(page, ".env (your app)");
    await page
      .getByRole("tablist", { name: "Connect steps" })
      .getByRole("tab", { name: "3. Switch to sandbox" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Switch to PayPal's sandbox" }),
    ).toBeVisible();
    const step3 = await envBase(page, ".env (your app)");
    expect(new URL(step3).pathname).toBe("/api/paypal");
    expect(step3).toBe(step1);

    const res = await request.post(`${step3}/v1/oauth2/token?e2e-connect=1`, {
      headers: {
        authorization: `Basic ${Buffer.from("e2e-connect:e2e-connect").toString("base64")}`,
      },
      form: { grant_type: "client_credentials" },
    });
    expect(res.status()).toBe(200);
    await page.goto("/dashboard/requests");
    await expect(
      page
        .locator("tbody tr")
        .filter({ hasText: "/v1/oauth2/token?e2e-connect=1" })
        .first(),
    ).toBeVisible();
  });

  test("a Payments v1 call on the sandbox is chipped as legacy, and the chip is a keyboard link to the upgrade guide", async ({
    page,
    request,
  }) => {
    // On the sandbox a v1 payment call succeeds, so nothing but this chip
    // says PayPal is retiring the API (#1032). A sale is left alone:
    // subscription payments are still v1 sales in production. This server's
    // fake answers all three, and what it answers does not decide the chip.
    // The Orders v2 call is a read, so it writes no observed payment that a
    // later test here would have to count.
    const legacy = "/v1/payments/payment?e2e-legacy-chip=1";
    const sale = "/v1/payments/sale/8AB12345CD678901E?e2e-legacy-chip=1";
    const orders = "/v2/checkout/orders/ORDER-LEGACY-CHIP?e2e-legacy-chip=1";
    await request.post(`/api/paypal${legacy}`, {
      headers: PROXY_HEADERS,
      data: { intent: "sale", payer: { payment_method: "paypal" } },
    });
    await request.get(`/api/paypal${sale}`, { headers: PROXY_HEADERS });
    await request.get(`/api/paypal${orders}`, { headers: PROXY_HEADERS });

    await page.goto("/dashboard/requests");
    const rowFor = (path: string) =>
      page.locator("tbody tr").filter({ hasText: path }).first();
    // The visible ↗ is aria-hidden, so the name is the words plus the
    // new-tab note every external link here carries.
    const chipName = /^Legacy Payments v1\s*\(opens in a new tab\)$/;
    const chip = rowFor(legacy).getByRole("link", { name: chipName });
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute("href", PAYMENTS_V1_UPGRADE_GUIDE);
    // Absence is matched loosely, so a renamed chip cannot pass it by accident.
    await expect(
      rowFor(sale).getByRole("link", { name: /Legacy Payments v1/ }),
    ).toHaveCount(0);
    await expect(
      rowFor(orders).getByRole("link", { name: /Legacy Payments v1/ }),
    ).toHaveCount(0);

    // A sandbox 404 on a sale is a wrong id, which current subscription code
    // can hit: it keeps the id's explanation, not the migration advice.
    await rowFor(sale)
      .getByRole("button", { name: /Expand request GET/ })
      .click();
    const saleExplainer = page
      .locator("section", { hasText: "What this error means" })
      .first();
    await expect(
      saleExplainer.getByText("RESOURCE_NOT_FOUND", { exact: true }),
    ).toBeVisible();
    await expect(
      saleExplainer.getByText("Payments v1", { exact: true }),
    ).toHaveCount(0);

    // The chipped row selected (expanded), then audited as it stands.
    const expand = rowFor(legacy).getByRole("button", {
      name: /Expand request POST/,
    });
    await expand.click();
    const collapse = rowFor(legacy).getByRole("button", {
      name: /Collapse request POST/,
    });
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    // The detail panel fades in over 200ms, and an audit taken mid-fade
    // measures half-transparent text: wait for its transitions to end.
    // Transitions only, since an infinite animation elsewhere never does,
    // and settled rather than fulfilled, since a cancelled one has ended too.
    await page.evaluate(() =>
      Promise.allSettled(
        document
          .getAnimations()
          .filter((animation) => animation instanceof CSSTransition)
          .map((animation) => animation.finished),
      ),
    );
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with a Legacy Payments v1 row expanded",
    );

    // Keyboard only: Tab reaches the chip from the row's own control, shows
    // a focus ring, and Enter follows the link without toggling the row. The
    // guide is answered locally, so the test never reaches PayPal.
    await page.context().route(PAYMENTS_V1_UPGRADE_GUIDE, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<title>guide</title>",
      }),
    );
    await collapse.focus();
    await focusByTab(page, chip);
    await expect(chip).toBeFocused();
    await expect(chip).toHaveCSS("outline-style", "solid");
    const guide = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    expect((await guide).url()).toBe(PAYMENTS_V1_UPGRADE_GUIDE);
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
  });

  test("the mock-webhook simulator refuses with no forward URL", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox?tab=webhooks");
    // This server has no forward target, and the refusal has to say where
    // to set one rather than reporting a delivery that never left.
    await expect(
      page.getByText(
        /No forward target is set, so PayPal Emulator has nowhere/,
      ),
    ).toBeVisible();
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(
      page.getByText(/nowhere to deliver this event\. Set your handler's URL/),
    ).toBeVisible({ timeout: 30_000 });
  });

  test("the offline-only surfaces refuse while real data is shown", async ({
    page,
    request,
  }) => {
    // The buyer-approval interstitial: emulator-only, and it says so instead
    // of offering an Approve button that would drive the emulator.
    await page.goto("/approve?token=ORD-NOT-OFFLINE");
    await expect(
      page.getByText(/PayPal Emulator is showing real PayPal data/),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Approve payment" }),
    ).toHaveCount(0);

    // Dispute simulation: explained, not offered.
    await page.goto("/dashboard/disputes");
    await expect(
      page.getByText(/Dispute simulation is offline-only/),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Open dispute" }),
    ).toHaveCount(0);

    // Journeys generate simulated history, so their task is absent entirely.
    await page.goto("/dashboard/sandbox");
    await expect(page.getByRole("tab", { name: "Scenarios" })).toHaveCount(0);

    // The order actions refuse server-side, which is the half that matters:
    // hiding a button is not enforcement. Driven through MCP, the one caller
    // that can reach them in this mode.
    await page.goto("/dashboard");
    await page.getByRole("button", { name: "MCP off", pressed: false }).click();
    await expect(
      page.getByRole("button", { name: "MCP on", pressed: true }),
    ).toBeVisible();
    try {
      const res = await request.post("/api/mcp", {
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "refund_order",
            arguments: { orderId: "FAKE-TXN-0001" },
          },
        },
      });
      expect(res.status()).toBe(200);
      const body = (await res.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(body.result.isError).toBe(true);
      expect(at(body.result.content, 0).text).toMatch(/offline-only/);
    } finally {
      await page.goto("/dashboard");
      const on = page.getByRole("button", {
        name: "MCP on",
        pressed: true,
      });
      await on.waitFor();
      await on.click();
      await page.getByRole("button", { name: "Disable MCP endpoint" }).click();
      await expect(
        page.getByRole("button", { name: "MCP off", pressed: false }),
      ).toBeVisible();
    }
  });

  test("the Overview balance card shows what PayPal reported", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const card = page.getByTestId("balance-card");

    // Both currencies the account holds, each with its own available figure —
    // and no "emulator" label, because this one really came from the API.
    await expect(card.getByText("1750.25 USD")).toBeVisible();
    await expect(card.getByText("42.00 EUR")).toBeVisible();
    await expect(card.getByText(/1600\.25 available/)).toBeVisible();
    await expect(card.getByText(/150\.00 withheld/)).toBeVisible();
    await expect(card.getByText("emulator")).toHaveCount(0);
  });

  test("the credential test reads the token, and names the production-app mistake when PayPal refuses", async ({
    page,
    request,
  }) => {
    test.slow();
    await page.goto(settingsUrl("sandbox"));
    const panel = page.getByTestId("test-credentials");

    // A real exchange against the API base PayPal Emulator is pointed at: what PayPal
    // granted, not what the cache remembers. The card names the PROFILE the
    // pair came from — this server's seeded "E2E sandbox"
    // (e2e/support/reset-data-dir.mjs). It used to read ".env.local", the
    // implicit profile the environment pair got; that profile is gone, so a
    // card still saying so would be naming a credential source PayPal Emulator no
    // longer has.
    await panel.getByRole("button", { name: "Test credentials" }).click();
    await expect(
      page.getByText(/E2E sandbox works against sandbox/),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/for app APP-FAKE80W287665Y/)).toBeVisible();

    // The same exchange, read back by the inspector: the app it was for and
    // the scopes it granted, and never the token itself.
    const inspector = page.getByTestId("token-inspector");
    await expect(inspector.getByText("APP-FAKE80W287665Y").first()).toBeVisible(
      { timeout: 15_000 },
    );
    await expect(inspector.getByText("2 scopes").first()).toBeVisible();
    await expect(inspector).not.toContainText("FAKE-TOKEN");

    // Now the failure the issue is about: PayPal answers 401 invalid_client,
    // which is what a production app's credentials earn against the sandbox
    // host. The card must say so in words — that mistake is the commonest
    // cause of this exact 401, and it is the only way live credentials can
    // reach PayPal Emulator at all.
    await fakeMode(request, "BAD_CREDENTIALS");
    try {
      await page.reload();
      await page
        .getByTestId("test-credentials")
        .getByRole("button", { name: "Test credentials" })
        .click();

      const failure = page.getByTestId("test-credentials");
      // The refusal in the reader's words (#914): what happened, what to do,
      // and a reference to the terminal line that carries PayPal's answer.
      // Never the raw `401: PayPal POST … {"error":"invalid_client",…}`.
      const refusal = failure.getByRole("alert");
      await expect(refusal).toContainText(
        'PayPal refused the credentials in "E2E sandbox" (401)',
        { timeout: 30_000 },
      );
      await expect(refusal).toContainText(
        "Add the sandbox again with + in the header.",
      );
      await expect(refusal).toContainText(/under reference [0-9a-f]{8}\.$/);
      await expect(failure).not.toContainText("invalid_client");
      await expect(failure).not.toContainText("{");
      await expect(
        failure.getByText(/rejected the client credentials/),
      ).toBeVisible();
      await expect(
        failure.getByText(/credentials from a production app/),
      ).toBeVisible();
      await expect(failure.getByText(/Sandbox tab selected/)).toBeVisible();
    } finally {
      await fakeMode(request, "SUCCESS");
    }
  });

  test("Health asks PayPal on every run, and tells a refused pair from a missing answer", async ({
    page,
    request,
  }) => {
    test.slow();
    // The pass first, then the same page as PayPal's answer changes (#1023).
    // The fake's 60-second token is shorter than PayPal Emulator's five-minute expiry
    // margin, so nothing here is ever served from the token cache; the
    // warm-cache case is tests/unit/health-api-auth.test.ts's.
    await page.goto("/dashboard/health");
    await expect(
      page.getByText(/^Token exchange succeeded in \d+ms$/),
    ).toBeVisible({ timeout: 30_000 });

    await fakeMode(request, "TOKEN_ERROR");
    try {
      // PayPal failing on its side is not a verdict on the credentials: a
      // warning, PayPal's status page, and no word about the Client ID.
      await page.reload();
      await expect(
        page.getByText(
          /^PayPal answered the token request on .+ with 500, an error on its side, so PayPal Emulator could not check the credentials in "E2E sandbox"\./,
        ),
      ).toBeVisible({ timeout: 30_000 });
      await expect(
        page.getByRole("link", { name: "PayPal sandbox status" }),
      ).toHaveAttribute(
        "href",
        "https://www.paypal-status.com/product/sandbox",
      );
      await expect(page.getByText(/Client ID and Secret/)).toHaveCount(0);
      // Beside the status page, the check that asks PayPal on a press (#1192).
      await expect(
        page.getByRole("button", { name: "Check PayPal status" }),
      ).toBeVisible();

      // A refused pair is the credentials' fault, and the fix is the place
      // a sandbox app is added again.
      await fakeMode(request, "BAD_CREDENTIALS");
      await page.reload();
      await expect(
        page.getByText(
          'PayPal refused the credentials in "E2E sandbox" (401), so PayPal Emulator cannot read from or send to that sandbox with them.',
        ),
      ).toBeVisible({ timeout: 30_000 });
      const fix = page.getByRole("link", { name: "Open sandbox profiles" });
      await expect(fix).toHaveAttribute(
        "href",
        "/dashboard/settings?tab=sandbox#sandbox-profiles",
      );
      // A refused pair is not PayPal's outage, so no status check is offered.
      await expect(
        page.getByRole("button", { name: "Check PayPal status" }),
      ).toHaveCount(0);
      await expectNoSeriousA11yViolations(
        page,
        "/dashboard/health with a refused sandbox pair",
      );
      await focusByTab(page, fix);
      await expect(fix).toBeFocused();
    } finally {
      await fakeMode(request, "SUCCESS");
    }
  });

  test("a sandbox 5xx on API Requests links PayPal's status page, unfetched until followed (#1033)", async ({
    page,
    context,
    request,
  }) => {
    // The trace panel fades in (requests-client.tsx, motion-safe only), and
    // axe sampling mid-fade measures blended, lower-contrast text. Reduced
    // motion renders the same panel settled, which is what is audited.
    await page.emulateMedia({ reducedMotion: "reduce" });
    // The status page is unreachable for the whole test, as it is behind a
    // blocked network: the inspector has to render without it, and the only
    // request toward it may be the one following the link makes.
    const statusRequests: string[] = [];
    await context.route(/paypal-status\.com/, (route) => {
      statusRequests.push(route.request().url());
      return route.abort("blockedbyclient");
    });

    // PayPal's side failing: the developer's own token exchange, through
    // the recording proxy, answered 500.
    const outageId = `e2e-1033-outage-${Date.now()}`;
    await fakeMode(request, "TOKEN_ERROR");
    try {
      const exchange = await request.post("/api/paypal/v1/oauth2/token", {
        headers: {
          authorization: "Basic ZTJlLWNsaWVudDplMmUtc2VjcmV0",
          "content-type": "application/x-www-form-urlencoded",
          "paypal-request-id": outageId,
        },
        data: "grant_type=client_credentials",
      });
      expect(exchange.status()).toBe(500);
    } finally {
      await fakeMode(request, "SUCCESS");
    }

    await page.goto(
      `/dashboard/requests?requestId=${encodeURIComponent(outageId)}`,
    );
    await page
      .getByRole("button", { name: "Expand request POST /v1/oauth2/token" })
      .click();
    const explainer = page.locator("section", {
      hasText: "What this error means",
    });
    await expect(explainer.getByText("HTTP 500")).toBeVisible();
    // The name says where it goes before it is followed (#1033 acceptance).
    const statusLink = explainer.getByRole("link", {
      name: "PayPal sandbox status (opens in a new tab)",
    });
    await expect(statusLink).toHaveAttribute(
      "href",
      "https://www.paypal-status.com/product/sandbox",
    );
    await expect(statusLink).toHaveAttribute("target", "_blank");
    await expect(
      explainer.getByRole("link", {
        name: "PayPal docs (opens in a new tab)",
      }),
    ).toBeVisible();
    // "Check PayPal status" sits beside the link (#1192). It is never
    // pressed here: the suite never leaves the machine, and a press is the
    // only thing that reads PayPal's status feed.
    const checkStatus = explainer.getByRole("button", {
      name: "Check PayPal status",
    });
    await expect(checkStatus).toBeVisible();
    await expect(explainer.getByTestId("paypal-status-result")).toBeEmpty();
    expect(statusRequests).toEqual([]);

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with a failed sandbox row selected",
    );

    // Keyboard only: Tab reaches the link and then the button beside it,
    // Shift+Tab goes back, and Enter follows the link into a new tab.
    await focusByTab(page, statusLink);
    await expect(statusLink).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(checkStatus).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(statusLink).toBeFocused();
    const popup = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    // The new tab is where the first request toward the page comes from.
    const tab = await popup;
    await expect
      .poll(() => statusRequests)
      .toEqual(["https://www.paypal-status.com/product/sandbox"]);
    await tab.close();

    // Boundary: a 4xx on the same sandbox is the request's, not PayPal's.
    const missingId = `e2e-1033-missing-${Date.now()}`;
    const missing = await request.get(
      "/api/paypal/v1/billing/plans/P-E2E-1033-MISSING",
      { headers: { ...PROXY_HEADERS, "paypal-request-id": missingId } },
    );
    expect(missing.status()).toBe(404);
    await page.goto(
      `/dashboard/requests?requestId=${encodeURIComponent(missingId)}`,
    );
    await page
      .getByRole("button", {
        name: "Expand request GET /v1/billing/plans/P-E2E-1033-MISSING",
      })
      .click();
    await expect(
      explainer.getByText("RESOURCE_NOT_FOUND", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: /PayPal sandbox status/ }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Check PayPal status" }),
    ).toHaveCount(0);
  });

  test("the emulator's pair sent to the sandbox raises the hint and names itself in invalid_client (#1192)", async ({
    page,
    request,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const exchangeId = `e2e-1192-pair-${Date.now()}`;
    await fakeMode(request, "BAD_CREDENTIALS");
    try {
      const exchange = await request.post("/api/paypal/v1/oauth2/token", {
        headers: {
          authorization: `Basic ${Buffer.from("paypal-emulator-mock:paypal-emulator-mock").toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
          "paypal-request-id": exchangeId,
        },
        data: "grant_type=client_credentials",
      });
      expect(exchange.status()).toBe(401);
    } finally {
      await fakeMode(request, "SUCCESS");
    }

    const HINT =
      "Your app's last token request sent the emulator's paypal-emulator-mock client id to PayPal's sandbox, which refuses it. Put your sandbox app's client id and secret in your app's .env and restart it.";

    // The Overview, above the figures.
    await page.goto("/dashboard");
    await expect(
      page.getByTestId("credential-target-hint").getByRole("status"),
    ).toHaveText(HINT);

    // API Requests, and the row's explanation names the pair.
    await page.goto(
      `/dashboard/requests?requestId=${encodeURIComponent(exchangeId)}`,
    );
    const hint = page.getByTestId("credential-target-hint");
    await expect(hint.getByRole("status")).toHaveText(HINT);
    await page
      .getByRole("button", { name: "Expand request POST /v1/oauth2/token" })
      .click();
    const explainer = page.locator("section", {
      hasText: "What this error means",
    });
    await expect(
      explainer.getByText("invalid_client", { exact: true }),
    ).toBeVisible();
    await expect(
      explainer.getByText(
        "Your app sent PayPal Emulator's paypal-emulator-mock pair, which only the local emulator accepts.",
      ),
    ).toBeVisible();
    await expect(
      explainer.getByText(
        "Put your sandbox app's client id and secret in your app's .env, restart it, and mint a new token through the proxy.",
      ),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with the credentials hint shown",
    );

    // Keyboard only: Tab reaches Dismiss, Enter hides the hint and focus
    // lands on the page's main region rather than the document body.
    const dismiss = hint.getByRole("button", { name: "Dismiss" });
    await expect(dismiss).toHaveAttribute("data-hydrated", "true");
    await focusByTab(page, dismiss);
    await expect(dismiss).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("credential-target-hint")).toHaveCount(0);
    await expect(page.locator("#main")).toBeFocused();
    await page.goto("/dashboard");
    await expect(page.getByTestId("credential-target-hint")).toHaveCount(0);
  });

  test("a saved transaction filter is sent to PayPal on the next sync", async ({
    page,
    request,
  }) => {
    test.slow();
    // Start a fresh recording of the queries the fake receives.
    await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_searches`, { data: {} });

    await page.goto("/dashboard/payments");
    // Folded under a summary of what is stored (#1193): closed on load, and
    // a native <summary>, so Enter opens it and Space closes it again.
    const scope = page.getByText("PayPal sync scope: no PayPal-side filters");
    const filters = page.getByTestId("sync-filters");
    await expect(scope).toBeVisible();
    await expect(filters).toBeHidden();
    await scope.focus();
    await page.keyboard.press("Enter");
    await expect(filters).toBeVisible();
    await page.keyboard.press("Space");
    await expect(filters).toBeHidden();
    await scope.click();
    await filters.getByLabel("Transaction status").selectOption("S");
    await filters.getByLabel("Currency").selectOption("USD");
    await filters.getByRole("button", { name: "Save sync filters" }).click();
    await expect(filters.getByText("status S · currency USD")).toBeVisible({
      timeout: 15_000,
    });

    await page.goto("/dashboard");
    await openSyncPanel(page);
    await page.getByRole("button", { name: SYNC_SANDBOX_ACTION }).click();

    await expect
      .poll(
        async () => {
          const res = await request.get(`${SANDBOX_FAKE_PAYPAL_URL}/_searches`);
          return (await res.json()) as Array<{
            status: string | null;
            currency: string | null;
            keys: string[];
          }>;
        },
        { timeout: 60_000 },
      )
      .toContainEqual(
        expect.objectContaining({ status: "S", currency: "USD" }),
      );

    // The filter nobody set is ABSENT, not sent empty: PayPal reads
    // `transaction_type=` as a value and answers 400.
    const searches = (await (
      await request.get(`${SANDBOX_FAKE_PAYPAL_URL}/_searches`)
    ).json()) as Array<{ keys: string[] }>;
    expect(at(searches, 0).keys).not.toContain("transaction_type");

    // Leave the filters off for the tests that follow.
    await page.goto("/dashboard/payments");
    // The summary names the stored filters, so it proves the save landed.
    const storedScope = page.getByText(
      "PayPal sync scope: status S · currency USD",
    );
    await expect(storedScope).toBeVisible();
    await storedScope.click();
    const reset = page.getByTestId("sync-filters");
    await reset.getByLabel("Transaction status").selectOption("");
    await reset.getByLabel("Currency").selectOption("");
    await reset.getByRole("button", { name: "Save sync filters" }).click();
    await expect(reset.getByText("no PayPal-side filters")).toBeVisible({
      timeout: 15_000,
    });
  });

  test("editing an endpoint's events PATCHes PayPal and keeps the id", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/webhooks");
    const card = page.locator('[data-endpoint-id="WH-FAKE-ENDPOINT"]');
    await expect(card).toBeVisible();
    await expect(
      card.getByText("BILLING.SUBSCRIPTION.ACTIVATED", { exact: true }),
    ).toBeVisible();

    await card.getByRole("button", { name: /^Edit events for / }).click();
    await card
      .getByRole("checkbox", { name: "BILLING.SUBSCRIPTION.ACTIVATED" })
      .uncheck();
    await card.getByRole("button", { name: /^Save \d+ events$/ }).click();

    // What PayPal received is a JSON-patch `replace` on /event_types — the
    // only operation this endpoint supports.
    await expect
      .poll(
        async () => {
          const res = await request.get(
            `${SANDBOX_FAKE_PAYPAL_URL}/_webhook-patches`,
          );
          return (await res.json()) as Array<{
            id: string;
            patch: Array<{ op: string; path: string }>;
          }>;
        },
        { timeout: 30_000 },
      )
      .toContainEqual(
        expect.objectContaining({
          id: "WH-FAKE-ENDPOINT",
          patch: [
            expect.objectContaining({ op: "replace", path: "/event_types" }),
          ],
        }),
      );

    // Same id, one fewer subscription — the whole point of PATCH over
    // delete-and-recreate.
    await page.reload();
    const after = page.locator('[data-endpoint-id="WH-FAKE-ENDPOINT"]');
    await expect(after).toBeVisible();
    await expect(
      after.getByText("BILLING.SUBSCRIPTION.ACTIVATED", { exact: true }),
    ).toHaveCount(0);
    await expect(
      after.getByText("PAYMENT.CAPTURE.COMPLETED", { exact: true }),
    ).toBeVisible();
  });

  /**
   * Provenance, end to end (#323, #331).
   *
   * This is the only server where the whole arc is reachable: the proxy only
   * observes an order when PayPal Emulator is NOT offline, and a sync only succeeds
   * where PayPal answers. The two tests are one story in order — an order
   * seen ahead of PayPal, then the same order published by PayPal — and each
   * is the next one's precondition, which this file is serial for.
   */
  test("an order the proxy watched is listed at once, marked, and not counted", async ({
    page,
    request,
  }) => {
    const countedBefore = await statFigure(page, "Completed Payments");

    // The developer's own app, pointed at PayPal Emulator's recording proxy instead of
    // straight at PayPal. PayPal Emulator reads the order out of the answer it is
    // already forwarding: no second PayPal call, and no sync.
    const created = await request.post("/api/paypal/v2/checkout/orders", {
      headers: PROXY_HEADERS,
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
      },
    });
    expect(created.status()).toBe(201);
    // The fake's canned create answer, whose shape cassette.spec.ts pins too.
    const order = (await created.json()) as { id: string };
    observedOrderId = order.id;

    const captured = await request.post(
      `/api/paypal/v2/checkout/orders/${observedOrderId}/capture`,
      { headers: PROXY_HEADERS, data: {} },
    );
    expect(captured.status()).toBe(201);

    // Nothing was synced, and the payment is on the page anyway: that is the
    // whole point of observing it — Transaction Search would not report this
    // order for up to three hours.
    await page.goto("/dashboard/payments");
    const row = page.getByRole("row", { name: `Payment ${observedOrderId}` });
    await expect(row).toBeVisible();
    await expect(row).toContainText(/42\.00/);
    // The row says how PayPal Emulator came to have it. A hue on its own would say
    // nothing to most of the people who need to read this.
    await expect(row).toContainText("proxied");

    // It is a `kind: "order"` row, which offline carries the whole Orders v2
    // lifecycle. Not here: every one of those Server Actions refuses while
    // PayPal's sandbox is the target, because the capture id they send is
    // derived from the order id and addresses nothing at PayPal — so the
    // row says so instead of offering a Refund whose only answer is that
    // refusal (#335).
    await expect(
      row.getByRole("button", { name: /Refund|Capture|Authorize|Void|Settle/ }),
    ).toHaveCount(0);
    await expect(row).toContainText("emulator only");

    // The label describes PayPal Emulator's controls, not whether the sandbox order
    // is real. Its full explanation is reachable by hover and keyboard, and
    // the open tooltip remains valid for an automated accessibility scan.
    const emulatorOnly = row
      .getByTestId("emulator-only-note")
      .locator('[tabindex="0"]');
    const tooltip = page.getByTestId("emulator-only-tooltip");
    await emulatorOnly.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText("real in PayPal's sandbox");
    const tooltipBox = await tooltip.boundingBox();
    expect(tooltipBox).not.toBeNull();
    expect(tooltipBox!.y).toBeGreaterThanOrEqual(0);
    expect(tooltipBox!.y + tooltipBox!.height).toBeLessThanOrEqual(
      page.viewportSize()!.height,
    );
    await page.mouse.move(0, 0);
    await expect(tooltip).toBeHidden();
    await emulatorOnly.focus();
    await expect(emulatorOnly).toBeFocused();
    await expect(tooltip).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(tooltip).toBeHidden();
    await row.getByRole("button", { name: "Remove" }).focus();
    await emulatorOnly.focus();
    await expect(emulatorOnly).toBeFocused();
    await expect(tooltip).toBeVisible();
    // A whole-page audit: the tooltip trigger and its focused state are inside
    // the scan, and so is the payer-less customer cell, which used to be a
    // link with nothing to read (#552).
    await expectNoSeriousA11yViolations(
      page,
      "sandbox payment emulator-only tooltip",
    );
    // …and the figures did not move. An observation carries no PayPal fee
    // and is not the account's ledger, so counting it here would count the
    // same payment twice once PayPal publishes it.
    expect(await statFigure(page, "Completed Payments")).toBe(countedBefore);

    // The Overview's Recent Payments panel lists the same rows somewhere
    // else, directly under the figures that exclude them, which makes it
    // the one surface where an unmarked observation reads as settled money.
    // It shipped without the mark, and this is the assertion that missed it.
    await expect(
      page
        .getByRole("listitem")
        .filter({ hasText: observedOrderId })
        .filter({ hasText: "proxied" }),
    ).toHaveCount(1);
  });

  /**
   * The order observed above was never approved by a payer, so PayPal's
   * answer named no email and no name (lib/order-mapping.ts orderFromDetail).
   * Both payments surfaces say so in a word rather than offering a link with
   * nothing to read, which axe reports as `link-name` and a keyboard user
   * meets as a silent tab stop (#552).
   */
  test("a payment with no customer reads unknown, with no empty link", async ({
    page,
  }) => {
    expect(observedOrderId).not.toBe("");

    await page.goto("/dashboard/payments");
    const row = page.getByRole("row", { name: `Payment ${observedOrderId}` });
    await expect(row.getByText("unknown", { exact: true })).toBeVisible();
    await expect(row.getByRole("link", { name: "unknown" })).toHaveCount(0);
    await expectNoViolationsOfRule(page, "payments list", "link-name");
    // Keyboard only, through the row: every stop has something to read, and
    // the walk still reaches the row's last control.
    const listStops = await tabStops(
      page,
      row,
      row.getByRole("button", { name: /^Expand timeline for payment/ }),
    );
    expect(listStops).not.toContain("");
    expect(listStops).not.toContain("unknown");
    expect(listStops).toContain("Remove");

    await page.goto(
      `/dashboard/payments/${encodeURIComponent(observedOrderId)}`,
    );
    const main = page.getByRole("main");
    await expect(
      page
        .locator('[data-testid="stat-card"][data-label="Customer"]')
        .getByTestId("stat-card-value"),
    ).toHaveText("unknown");
    await expect(main.getByRole("link", { name: "unknown" })).toHaveCount(0);
    await expectNoViolationsOfRule(page, "payment detail", "link-name");
    await expectNoSeriousA11yViolations(page, "payment detail, no customer");
    const detailStops = await tabStops(
      page,
      main,
      main.getByRole("button", { name: "Copy PayPal Emulator row key" }),
    );
    expect(detailStops).not.toContain("");
    expect(detailStops).not.toContain("unknown");
  });

  /**
   * The same payer-less order everywhere else a payment names its customer
   * (#1003). The Overview's Recent payments printed an empty line for it,
   * the command palette's line opened on a bare separator, and the Test lab's
   * simulator picker left an empty segment between two. Each reads the label
   * the Payments list reads now (customerLabelFor).
   */
  test("a payment with no customer reads unknown on the Overview, in search and in the Test lab", async ({
    page,
  }) => {
    expect(observedOrderId).not.toBe("");

    await page.goto("/dashboard");
    const recent = page.locator(
      '[data-testid="overview-panel"][data-label="Recent Payments"]',
    );
    const row = recent.getByRole("link").filter({ hasText: observedOrderId });
    await expect(row.getByText("unknown", { exact: true })).toBeVisible();
    // Keyboard only: Tab reaches the row, and what it reads names the
    // customer in a word right after the order id.
    await focusByTab(page, row);
    await expect(row).toBeFocused();
    await expect(row).toHaveAccessibleName(
      new RegExp(`^${observedOrderId}\\s*unknown\\s`),
    );
    await expectNoSeriousA11yViolations(
      page,
      "overview, payment with no customer",
    );

    // The palette, opened from the keyboard the way search.spec.ts opens it:
    // the chord only works once the header trigger reports it is hydrated.
    await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
      "data-hydrated",
      "true",
    );
    await page.keyboard.press("Meta+k");
    await page
      .getByRole("combobox", { name: /Search pages/ })
      .fill(observedOrderId);
    await expect(
      page.getByRole("option").filter({ hasText: observedOrderId }),
    ).toContainText(/unknown · \$42\.00 · /);

    await page.goto("/dashboard/sandbox?tab=webhooks");
    const picker = page.getByRole("combobox", { name: /^Order/ });
    await expect(
      picker.getByRole("option", {
        name: new RegExp(observedOrderId.slice(-10)),
      }),
    ).toHaveText(/·\s+unknown\s+·\s+USD 42\.00$/);
  });

  /**
   * The same row carries the `proxied` mark, and the mark used to come out of
   * the id's width: at 1280 px the order id read `OR…` and the customer
   * `un…` (#1071). Each width is a boundary of the Overview's panel grid
   * (app/dashboard/page.tsx): 1280 is where three panels go across, so the
   * narrowest panel the row ever sits in on a desktop; 1024 is where two do;
   * 412 is the mobile project's Pixel 7 and 320 the narrowest reflow width.
   * "Readable" is measured, not eyeballed: a `truncate` line clips exactly
   * when its text is wider than its box. The fake's id is ten characters and
   * an Orders v2 id is seventeen, so the id line is also held to the width
   * of seventeen characters in its own computed font: a squeeze that still
   * fits `ORD-FAKE-1` but would cut a real order id fails here.
   */
  test("a proxied order's id and customer stay readable beside the mark on the Overview", async ({
    page,
  }) => {
    expect(observedOrderId).not.toBe("");

    await page.goto("/dashboard");
    const row = page
      .locator('[data-testid="overview-panel"][data-label="Recent Payments"]')
      .getByRole("link")
      .filter({ hasText: observedOrderId });
    await expect(row).toContainText("proxied");
    const id = row.getByText(observedOrderId, { exact: true });
    const customer = row.getByText("unknown", { exact: true });

    for (const width of [1280, 1024, 412, 320]) {
      await page.setViewportSize({ width, height: 839 });
      for (const [name, line] of [
        ["order id", id],
        ["customer", customer],
      ] as const) {
        await expect(line).toBeVisible();
        const box = await line.evaluate((el) => {
          // A hidden probe in the line's own font, so the floor follows
          // whatever font the row renders rather than a hard-coded pixel
          // count. A monospace digit is as wide as any id character.
          const font = getComputedStyle(el);
          const probe = document.createElement("span");
          probe.textContent = "0".repeat(17);
          Object.assign(probe.style, {
            position: "absolute",
            visibility: "hidden",
            whiteSpace: "pre",
            fontFamily: font.fontFamily,
            fontSize: font.fontSize,
            fontWeight: font.fontWeight,
            letterSpacing: font.letterSpacing,
          });
          document.body.append(probe);
          const need = probe.getBoundingClientRect().width;
          probe.remove();
          return { client: el.clientWidth, scroll: el.scrollWidth, need };
        });
        expect(
          box.scroll,
          `the ${name} is clipped at ${width} px: ${box.scroll} px of text in a ${box.client} px box`,
        ).toBeLessThanOrEqual(box.client);
        if (name === "order id") {
          expect(
            box.client,
            `the order id's box at ${width} px is ${box.client} px, short of the ${box.need} px a seventeen-character Orders v2 id needs`,
          ).toBeGreaterThanOrEqual(box.need);
        }
      }
    }
    // The scan at the narrowest width, where the row is tightest.
    await expectNoSeriousA11yViolations(
      page,
      "overview, proxied row at 320 px",
    );
  });

  test("PayPal publishing the order supersedes the observation and counts it", async ({
    page,
    request,
  }) => {
    test.slow();
    expect(observedOrderId).not.toBe("");
    const countedBefore = await statFigure(page, "Completed Payments");
    const before = await syncStatus(request);
    const syncedAt =
      before.meta.find((m) => m.dataType === "transactions")?.lastSynced ??
      null;

    // Three hours later, in one call: Transaction Search now reports that
    // order as settled money, tied to it the only way PayPal ties them —
    // paypal_reference_id with type ODR.
    const reported = await request.post(
      `${SANDBOX_FAKE_PAYPAL_URL}/_reported-orders`,
      {
        data: {
          orders: [
            {
              id: observedOrderId,
              value: "42.00",
              currency: "USD",
              transactionId: REPORTED_TXN_ID,
            },
          ],
        },
      },
    );
    expect(reported.ok()).toBe(true);

    await page.goto("/dashboard");
    await openSyncPanel(page);
    await page.getByRole("button", { name: SYNC_SANDBOX_ACTION }).click();
    await expect
      .poll(
        async () =>
          (await syncStatus(request)).meta.find(
            (m) => m.dataType === "transactions",
          )?.lastSynced ?? null,
        { timeout: 60_000 },
      )
      .not.toBe(syncedAt);

    await page.goto("/dashboard/payments");
    // The observation is gone rather than sitting beside its own reporting
    // row: one payment, one row, whichever way PayPal Emulator heard about it.
    await expect(
      page.getByRole("row", { name: `Payment ${observedOrderId}` }),
    ).toHaveCount(0);

    const row = page.getByRole("row", { name: `Payment ${REPORTED_TXN_ID}` });
    await expect(row).toBeVisible();
    // Same payment, now PayPal's own record of it: it names the order it
    // settles, and the mark is gone — which is how a developer reads
    // "PayPal has caught up" without being told.
    await expect(row).toContainText(`order ${observedOrderId}`);
    await expect(row).not.toContainText("proxied");

    // Counted exactly once, now that it is the ledger's.
    expect(await statFigure(page, "Completed Payments")).toBe(
      countedBefore + 1,
    );
  });

  test("an observation PayPal will never report can be removed", async ({
    page,
    request,
  }) => {
    // The third state in the arc (#339): a payment PayPal Emulator observed that no
    // sync of THIS profile can ever supersede, because Transaction Search
    // is never going to report it. The proxy relays the developer's own
    // bearer, so an order belonging to another sandbox app lands here the
    // same way and stays marked for good. Before this the only way to clear
    // one row was Settings, Maintenance, Danger zone, Reset all data, which
    // empties the environment.
    const countedBefore = await statFigure(page, "Completed Payments");

    const created = await request.post("/api/paypal/v2/checkout/orders", {
      headers: PROXY_HEADERS,
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
      },
    });
    expect(created.status()).toBe(201);
    // The fake's canned create answer, the same shape the first test reads.
    const order = (await created.json()) as { id: string };
    const stranded = order.id;
    expect(stranded).not.toBe(observedOrderId);

    // The capture answer is the one that carries the amount, so it is the
    // one that becomes a row.
    const captured = await request.post(
      `/api/paypal/v2/checkout/orders/${stranded}/capture`,
      { headers: PROXY_HEADERS, data: {} },
    );
    expect(captured.status()).toBe(201);

    await page.goto("/dashboard/payments");
    const row = page.getByRole("row", { name: `Payment ${stranded}` });
    await expect(row).toContainText("proxied");

    // Two presses, because there is no undo: the first asks, and it says
    // what removal does and does not do before the second one runs.
    const remove = row.getByRole("button", { name: "Remove" });
    await expect(remove).toBeVisible();
    await remove.click();
    await expect(row).toContainText("PayPal has not reported this payment");
    await row.getByRole("button", { name: "Yes, remove" }).click();

    await expect(
      page.getByRole("row", { name: `Payment ${stranded}` }),
    ).toHaveCount(0);

    // Scoped to the row it was pressed on: PayPal's own record of the
    // earlier payment is untouched, and it is still the only counted one.
    await expect(
      page.getByRole("row", { name: `Payment ${REPORTED_TXN_ID}` }),
    ).toBeVisible();
    expect(await statFigure(page, "Completed Payments")).toBe(countedBefore);

    // The same control on the payment's own page, where the removed row IS
    // the page: it navigates to the list rather than letting the next render
    // redirect there with a notice blaming a sync.
    const second = await request.post("/api/paypal/v2/checkout/orders", {
      headers: PROXY_HEADERS,
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
      },
    });
    const secondOrder = (await second.json()) as { id: string };
    await request.post(
      `/api/paypal/v2/checkout/orders/${secondOrder.id}/capture`,
      { headers: PROXY_HEADERS, data: {} },
    );

    await page.goto(`/dashboard/payments/${secondOrder.id}`);
    await page.getByRole("button", { name: "Remove" }).click();
    await page.getByRole("button", { name: "Yes, remove" }).click();

    await waitForSoftNavigation(page, /\/dashboard\/payments$/);
    // No notice: the developer knows what they did, and nothing blames a
    // sync for it.
    await expect(page.getByText(/isn't in the current dataset/)).toHaveCount(0);
    await expect(
      page.getByRole("row", { name: `Payment ${secondOrder.id}` }),
    ).toHaveCount(0);
  });

  test("Settings can restore the samples, and Sandbox can be re-entered", async ({
    page,
  }) => {
    await page.goto(settingsUrl("webhooks"));

    // The window save works in sandbox mode too, and this is the only server
    // where the restore button below is enabled — it needs synced data.
    const days = page.locator('input[type="number"][max="31"]');
    await days.fill("9");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();

    const restore = page.getByRole("button", { name: "Load sample data" });
    await expect(restore).toBeEnabled();
    await restore.click();
    // It confirms before acting. The confirm strip itself is the invariant —
    // not its sentence, which no longer promises a deletion because the
    // switch deletes nothing (the sandbox file is left untouched, as the
    // re-entry at the end of this test proves).
    const confirm = page.getByRole("button", {
      name: "Yes, restore sample data",
    });
    await expect(confirm).toBeVisible();

    // The confirmation and the sidebar paint in one commit (#934). The badge
    // is read in the page, by the mutation that paints "Sample data
    // restored.", because any later read, a wait included, would pass a
    // confirmation that outran the layout: that is the bug. It painted over a
    // badge still reading "PayPal sandbox" and a toggle still offering the
    // emulator, so a click in that window switched to the emulator a second
    // time, the badge check below passed on the stale badge, and the
    // subscriptions page showed the samples.
    //
    // The promise is wrapped in an object and kept as a handle because
    // `evaluate` and `evaluateHandle` await a promise they are handed back:
    // returned bare, it would block here, before the click that settles it.
    // The `toBeVisible` below is what bounds the later `at.badge` read: the
    // promise only settles on the mutation that paints the confirmation, so
    // a restore that never confirms fails there rather than hanging here.
    const atConfirmation = await page.evaluateHandle(() => ({
      badge: new Promise<string>((resolve) => {
        const observer = new MutationObserver(() => {
          if (!document.body.textContent?.includes("Sample data restored")) {
            return;
          }
          observer.disconnect();
          resolve(
            document.querySelector('[data-testid="env-badge"]')?.textContent ??
              "no badge",
          );
        });
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          characterData: true,
        });
      }),
    }));
    await confirm.click();

    await expect(page.getByText(/Sample data restored/)).toBeVisible({
      timeout: 30_000,
    });
    expect(await atConfirmation.evaluate((at) => at.badge)).toBe(
      MODE_LABEL.offline,
    );
    const afterMock = JSON.parse(
      readFileSync(STATE_FILE, "utf8"),
    ) as PayPalEmulatorState;
    expect(afterMock.dataSource).toBe("mock");
    // The window survived the mode change — it is shared settings, not
    // per-environment data.
    expect(afterMock.config.sync_days).toBe("9");

    // Back to Sandbox from the sidebar toggle: non-destructive, and the
    // synced data is still there because it lives in its own file.
    await page.getByTestId("env-toggle").click();
    await expect(page.getByTestId("env-badge")).toHaveText(MODE_LABEL.sandbox, {
      timeout: 30_000,
    });
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText("Fake Sandbox Plan").first()).toBeVisible();
  });

  test("the mock Log in with PayPal page answers only offline (#983)", async ({
    page,
  }) => {
    // Whatever the request says, on the sandbox target the consent page
    // explains itself and offers no choice, so no synthetic identity can be
    // handed to an app while PayPal Emulator shows real PayPal data.
    await page.goto(
      "/connect?flowEntry=static&client_id=any-app&response_type=code" +
        "&scope=openid&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcb&state=s",
    );
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Log in with PayPal is offline only",
      }),
    ).toBeVisible();
    await expect(page.getByRole("button")).toHaveCount(0);
    await expect(page).toHaveURL(/\/connect\?/);
    await expectNoSeriousA11yViolations(page, "/connect on the sandbox target");
  });
});
