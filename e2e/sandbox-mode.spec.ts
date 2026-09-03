import { readFileSync } from "node:fs";
import { type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { SANDBOX_FAKE_PAYPAL_URL } from "./support/ports";

/**
 * Sandbox mode against a PayPal that answers (#73 §2.4, §2.6).
 *
 * Everything here is dark on the offline server the rest of the suite runs on:
 * `syncAll`'s SUCCESS path (the exit from mock mode — rows written and the
 * data source flipped to "real"), `syncDataType`, the sync chip's error
 * banner, the three sandbox mutations no spec invoked, and the refusals that
 * only exist when Studio is NOT offline.
 *
 * The whole file is serial: it walks one Studio through never-synced →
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
 */

test.describe.configure({ mode: "serial" });

/** This server's state file — the data source and config, on disk. */
const STATE_FILE = ".studio-sandbox/state.json";

interface StudioState {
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
  hasCredentials: boolean;
  clientIdFingerprint: string | null;
}

async function syncStatus(request: APIRequestContext): Promise<SyncStatus> {
  const res = await request.get("/api/studio/sync-status");
  expect(res.status()).toBe(200);
  return (await res.json()) as SyncStatus;
}

/** Point the fake at one behaviour for the next call. */
async function fakeMode(
  request: APIRequestContext,
  mode: "SUCCESS" | "TOKEN_ERROR",
): Promise<void> {
  const res = await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
    data: { mode },
  });
  expect(res.ok()).toBe(true);
}

/** Open the sync chip's panel, whatever state its label is in. */
async function openSyncPanel(page: Page): Promise<void> {
  await page.goto("/dashboard");
  // Every label the chip can carry: idle, mid-sync, offline, or a relative
  // time once something has synced.
  const chip = page
    .getByRole("button", {
      name: /^(Sync|Syncing…|Mock data|Never|Just now|\d+[mhd] ago)$/,
    })
    .first();
  await expect(chip).toBeVisible();
  if ((await chip.getAttribute("aria-expanded")) !== "true") await chip.click();
  await expect(page.getByText("PayPal Sync", { exact: true })).toBeVisible();
}

test.beforeAll(async ({ request }) => {
  await fakeMode(request, "SUCCESS");
});

test.describe("Sandbox mode", () => {
  test("boots credentialed and never-synced", async ({ page, request }) => {
    await page.goto("/dashboard");
    await expect(page.getByTestId("env-badge")).toHaveText("Sandbox");

    const status = await syncStatus(request);
    expect(status.mode).toBe("sandbox");
    expect(status.hasCredentials).toBe(true);
    // A fingerprint, not the id: the setup wizard compares it to what was
    // typed, so it has to be present and it has to be a window, not the key.
    expect(status.clientIdFingerprint).toBeTruthy();
    expect(status.clientIdFingerprint).not.toContain("test-client-id");
    expect(status.globalStatus).toBe("never");
    expect(status.meta.every((m) => m.lastSynced === null)).toBe(true);
  });

  test("a full sync writes PayPal's data and leaves mock mode", async ({
    page,
    request,
  }) => {
    test.slow();
    await openSyncPanel(page);

    // With credentials present, the offline-mode wording ("Reload samples")
    // must not be what this button says.
    const syncAll = page.getByRole("button", { name: "Sync all" });
    await expect(syncAll).toBeVisible();
    await syncAll.click();

    await expect
      .poll(async () => (await syncStatus(request)).globalStatus, {
        timeout: 60_000,
      })
      .toBe("recent");

    // 1. The data source flipped — this is the exit from mock mode, recorded
    //    where every store reads it from.
    const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as StudioState;
    expect(state.dataSource).toBe("real");

    // 2. Rows were written, and counted per type. Both Transaction Search
    //    rows land, including the fee row that shares its transaction id.
    const status = await syncStatus(request);
    const counts = Object.fromEntries(
      status.meta.map((m) => [m.dataType, m.recordCount]),
    );
    expect(counts.transactions).toBe(2);
    // The INACTIVE plan the fake also serves is filtered out by the sync.
    expect(counts.plans).toBe(1);
    expect(counts.webhook_endpoints).toBe(1);

    // 3. The pages render PayPal's data, not the sample set.
    await page.goto("/dashboard/payments");
    await expect(
      page.getByText("fake-buyer@sandbox.example.com").first(),
    ).toBeVisible();

    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText("Fake Sandbox Plan").first()).toBeVisible();
    await expect(page.getByText("Fake Retired Plan")).toHaveCount(0);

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

    await openSyncPanel(page);
    // The panel renders one row per entry of status.meta, in order, so the
    // plans row's button is at that entry's index. Per-type sync is ENABLED
    // here; offline it is refused, which is what sync-indicator.spec.ts pins.
    const plansIndex = before.meta.findIndex((m) => m.dataType === "plans");
    expect(plansIndex).toBeGreaterThanOrEqual(0);
    await expect(page.getByText("Subscription Plans")).toBeVisible();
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
    // would be indistinguishable from Sync all.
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
      await openSyncPanel(page);
      await page.getByRole("button", { name: "Sync all" }).click();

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

  test("the Subscriptions form creates a subscription at PayPal", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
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
      page.getByText(/Authorization voided — funds released\./),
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
    await page.goto("/dashboard/sandbox");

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

  test("names PayPal Sandbox as its target and carries PayPal's card tables, not the emulator's", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    // Credentials present and not offline: the calls really do leave for
    // PayPal's sandbox, and the page says so in both places (#6).
    await expect(page.getByTestId("test-lab-target")).toContainText(
      "Target: PayPal Sandbox",
    );
    await expect(page.getByTestId("console-target")).toHaveText(
      "PayPal Sandbox",
    );
    // Nothing is disabled here — the live gate is the only thing that locks
    // controls, and this is not live.
    await expect(page.getByTestId("live-writes-locked")).toHaveCount(0);
    await expect(
      page.getByRole("button", {
        name: "POST /v2/checkout/orders",
        exact: true,
      }),
    ).toBeEnabled();

    // Journeys are offline-only, so the rail is one item shorter here.
    const rail = page.getByRole("navigation", { name: "Test Lab sections" });
    await expect(
      rail.getByRole("link", { name: "Scripted scenarios" }),
    ).toHaveCount(0);

    await rail.getByRole("link", { name: "Reference" }).click();
    await expect(
      page.getByRole("heading", { name: "Test Card Numbers" }),
    ).toBeVisible();
    await expect(page.getByText("CCREJECT-REFUSED")).toBeVisible();
    // Magic amounts are the emulator's mechanism — never claimed on real
    // sandbox, where those cents mean nothing.
    await expect(page.getByText(/Magic Amounts/)).toHaveCount(0);
  });

  test("the mock-webhook simulator refuses with no forward URL", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    // This server has STUDIO_FORWARD_URL unset, and the refusal has to name
    // the variable rather than reporting a delivery that never left.
    await expect(
      page.getByText(/Set .*STUDIO_FORWARD_URL.* in your/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(
      page.getByText(/No STUDIO_FORWARD_URL configured/),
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
      page.getByText(/Studio is showing real PayPal data/),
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

    // Journeys generate simulated history, so they are absent entirely.
    await page.goto("/dashboard/sandbox");
    await expect(
      page.getByRole("button", { name: /Scripted scenarios/ }),
    ).toHaveCount(0);

    // The order actions refuse server-side, which is the half that matters:
    // hiding a button is not enforcement. Driven through MCP, the one caller
    // that can reach them in this mode.
    await page.goto("/dashboard");
    await page
      .getByRole("button", { name: "MCP endpoint", pressed: false })
      .click();
    await expect(
      page.getByRole("button", { name: "MCP endpoint", pressed: true }),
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
      expect(body.result.content[0].text).toMatch(/offline-only/);
    } finally {
      await page.goto("/dashboard");
      const on = page.getByRole("button", {
        name: "MCP endpoint",
        pressed: true,
      });
      await on.waitFor();
      await on.click();
      await page.getByRole("button", { name: "Disable MCP endpoint" }).click();
      await expect(
        page.getByRole("button", { name: "MCP endpoint", pressed: false }),
      ).toBeVisible();
    }
  });

  test("Settings can restore the samples, and Sandbox can be re-entered", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");

    // The window save works in sandbox mode too, and this is the only server
    // where the restore button below is enabled — it needs synced data.
    const days = page.locator('input[type="number"][max="31"]');
    await days.fill("9");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();

    const restore = page.getByRole("button", { name: "Load mock data" });
    await expect(restore).toBeEnabled();
    await restore.click();
    // Destructive-sounding, so it confirms first and says what it clears.
    await expect(
      page.getByText(/This will clear all synced PayPal data/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Yes, restore mock data" }).click();

    await expect(page.getByText(/Mock data restored/)).toBeVisible({
      timeout: 30_000,
    });
    const afterMock = JSON.parse(
      readFileSync(STATE_FILE, "utf8"),
    ) as StudioState;
    expect(afterMock.dataSource).toBe("mock");
    // The window survived the mode change — it is shared settings, not
    // per-environment data.
    expect(afterMock.config.sync_days).toBe("9");

    // Back to Sandbox from the sidebar toggle: non-destructive, and the
    // synced data is still there because it lives in its own file.
    await page.getByTestId("env-toggle").click();
    await expect(page.getByTestId("env-badge")).toHaveText("Sandbox", {
      timeout: 30_000,
    });
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText("Fake Sandbox Plan").first()).toBeVisible();
  });
});
