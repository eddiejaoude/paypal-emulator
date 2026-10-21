import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { FAKE_PAYPAL_URL } from "./support/ports";
import type { SyncStatus } from "@/lib/sync-status";

/**
 * Keeping the dashboard fresh without anyone pressing Sync (#334).
 *
 * Two ways in, and this server is the one that has both: credentials, a
 * PayPal on loopback that answers syncs AND verify-webhook-signature, and a
 * registered tunnel webhook (playwright.config.ts, project "tunnel"). Its
 * STUDIO_RESUME_SYNC_DUE_MS is two seconds, so "overdue" is reachable
 * without the default five minute wait.
 *
 *   • A verified PAYMENT.CAPTURE.COMPLETED puts the payment on the Payments
 *     page, marked `confirmed`, with no sync: Transaction Search would not
 *     have it for up to three hours.
 *   • A tab coming back into view refreshes plans and webhook endpoints once
 *     they are overdue, and the run reads as automatic in Sync History.
 *
 * The emulator half, where no automatic PayPal call may happen at all, is in
 * sync-indicator.spec.ts on the offline server.
 *
 * @action syncDueOnResume
 */

const TUNNEL_HOST = "e2e-verify.trycloudflare.com";

async function payPalAnswers(request: APIRequestContext): Promise<void> {
  const res = await request.post(`${FAKE_PAYPAL_URL}/_mode`, {
    data: { mode: "SUCCESS" },
  });
  expect(res.ok()).toBe(true);
}

/** A signed-looking capture delivery naming its order, off the tunnel. */
function captureDelivery(eventId: string, orderId: string) {
  const now = new Date().toISOString();
  return {
    headers: {
      host: TUNNEL_HOST,
      "content-type": "application/json",
      "paypal-transmission-id": `tx-${eventId}`,
      "paypal-transmission-time": now,
      "paypal-transmission-sig": "ZmFrZS1zaWduYXR1cmU=",
      "paypal-cert-url":
        "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-E2E",
      "paypal-auth-algo": "SHA256withRSA",
    },
    data: JSON.stringify({
      id: eventId,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      create_time: now,
      resource: {
        id: `CAPTURE-${eventId}`,
        status: "COMPLETED",
        amount: { value: "42.50", currency_code: "USD" },
        seller_receivable_breakdown: {
          gross_amount: { value: "42.50", currency_code: "USD" },
          paypal_fee: { value: "1.98", currency_code: "USD" },
          net_amount: { value: "40.52", currency_code: "USD" },
        },
        supplementary_data: { related_ids: { order_id: orderId } },
        create_time: now,
        update_time: now,
      },
    }),
  };
}

/** Hide the page and bring it back, as switching tabs does. */
async function leaveAndReturn(page: Page): Promise<void> {
  for (const state of ["hidden", "visible"] as const) {
    await page.evaluate((next) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => next,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  }
}

async function lastSynced(
  request: APIRequestContext,
  type: string,
): Promise<string | null> {
  const status = (await (
    await request.get("/api/studio/sync-status")
  ).json()) as SyncStatus;
  return status.meta.find((m) => m.dataType === type)?.lastSynced ?? null;
}

test.describe("Keeping the dashboard fresh", () => {
  test("a verified capture event shows a confirmed payment without a sync", async ({
    page,
    request,
  }) => {
    await payPalAnswers(request);
    const eventId = `WH-FRESH-${Date.now()}`;
    const orderId = `9FRESH${Date.now()}`;

    const res = await request.post(
      "/api/webhooks/paypal",
      captureDelivery(eventId, orderId),
    );
    expect(res.status()).toBe(200);

    // Processing runs after the acknowledgement, so the row is waited for.
    await expect
      .poll(
        async () => {
          await page.goto("/dashboard/payments");
          return page.getByRole("row", { name: new RegExp(orderId) }).count();
        },
        { timeout: 15_000 },
      )
      .toBe(1);
    const row = page.getByRole("row", { name: new RegExp(orderId) });
    // The chip's word; its explanation follows it as visually hidden text.
    await expect(row.getByText(/^confirmed\b/)).toBeVisible();
    await expect(row).toContainText("COMPLETED");
  });

  test("a returning tab refreshes overdue plans and endpoints on its own", async ({
    page,
    request,
  }) => {
    await payPalAnswers(request);

    // The developer syncs once, by hand.
    await page.goto("/dashboard");
    // Only the labels this server shows while idle: "Sync" before anything
    // has synced, a relative time after (chipLabel, sync-indicator.tsx). It
    // is never offline or in the snapshot, and "Syncing…" is left out
    // because the chip is disabled while it shows and the test starts idle.
    // Its title is copy, not a contract: the never-synced and stale titles
    // say "Click to" with a capital, so a title match missed them (#992).
    await page
      .getByRole("button", { name: /^(Sync|Just now|\d+[mhd] ago)$/ })
      .click();
    await page.getByRole("button", { name: "Sync sandbox data" }).click();
    await expect(
      page.getByRole("button", { name: "Sync sandbox data" }),
    ).toBeEnabled({ timeout: 30_000 });
    const manual = await lastSynced(request, "plans");
    const transactions = await lastSynced(request, "transactions");
    expect(manual).not.toBeNull();

    // Coming back to the tab once plans are overdue syncs them, with nobody
    // pressing anything. Before they are due a return does nothing, which
    // is why this polls rather than returning once.
    await expect
      .poll(
        async () => {
          await leaveAndReturn(page);
          return lastSynced(request, "plans");
        },
        { timeout: 20_000, intervals: [1_000] },
      )
      .not.toBe(manual);
    // Transactions are never refreshed by a return.
    expect(await lastSynced(request, "transactions")).toBe(transactions);

    await page.goto("/dashboard/logs");
    const automatic = page
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: "Automatic" }) });
    await expect(automatic.first()).toBeVisible();
    await expect(automatic.first()).not.toContainText("Transactions:");
    await expect(
      page
        .getByRole("row")
        .filter({ has: page.getByRole("cell", { name: "Manual" }) })
        .first(),
    ).toContainText("Transactions:");
  });
});
