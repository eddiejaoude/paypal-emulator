import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * Disputes: the .79 self-disputing capture, the Customer Disputes v1
 * emulator surface (list/get/accept-claim/adjudicate), and the Disputes
 * page's simulate + resolve flows.
 *
 * @action simulateDispute
 * @action acceptClaim
 */

const MOCK = "/api/mock";

async function capturedOrder(
  request: APIRequestContext,
  amount: string,
): Promise<string> {
  const create = await request.post(`${MOCK}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  const { id } = (await create.json()) as { id: string };
  await request.get(`${MOCK}/approve?token=${id}`);
  const capture = await request.post(
    `${MOCK}/v2/checkout/orders/${id}/capture`,
    { headers: await authed(request) },
  );
  expect(capture.status()).toBe(201);
  return id;
}

interface WireDispute {
  dispute_id: string;
  status: string;
  dispute_life_cycle_stage: string;
  reason: string;
  dispute_outcome?: { outcome_code: string };
  disputed_transactions: Array<{ seller_transaction_id: string }>;
}

async function disputeForOrder(
  request: APIRequestContext,
  orderId: string,
): Promise<WireDispute | undefined> {
  const list = await request.get(`${MOCK}/v1/customer/disputes`, {
    headers: await authed(request),
  });
  expect(list.status()).toBe(200);
  const { items } = (await list.json()) as { items: WireDispute[] };
  const captureId = orderId.replace(/^ORD-/, "CAP-");
  return items.find((d) =>
    d.disputed_transactions.some((t) => t.seller_transaction_id === captureId),
  );
}

test.describe("Disputes API", () => {
  test(".79 captures succeed and then dispute themselves", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request, "20.79");

    await expect(async () => {
      const dispute = await disputeForOrder(request, orderId);
      expect(dispute).toBeTruthy();
      expect(dispute?.status).toBe("WAITING_FOR_SELLER_RESPONSE");
      expect(dispute?.dispute_life_cycle_stage).toBe("INQUIRY");
    }).toPass({ timeout: 5_000 });
  });

  test("accept-claim resolves buyer-favour and refunds the capture", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request, "21.79");
    let disputeId = "";
    await expect(async () => {
      const dispute = await disputeForOrder(request, orderId);
      expect(dispute).toBeTruthy();
      disputeId = dispute?.dispute_id ?? "";
    }).toPass({ timeout: 5_000 });

    const accept = await request.post(
      `${MOCK}/v1/customer/disputes/${disputeId}/accept-claim`,
      { headers: await authed(request) },
    );
    expect(accept.status()).toBe(200);

    const detail = await request.get(
      `${MOCK}/v1/customer/disputes/${disputeId}`,
      { headers: await authed(request) },
    );
    const resolved = (await detail.json()) as WireDispute;
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.dispute_outcome?.outcome_code).toBe(
      "RESOLVED_BUYER_FAVOUR",
    );

    // The capture was refunded — a second refund attempt fails accordingly
    const refundAgain = await request.post(
      `${MOCK}/v2/payments/captures/${orderId.replace(/^ORD-/, "CAP-")}/refund`,
      { headers: await authed(request) },
    );
    expect(refundAgain.status()).toBe(422);

    // Resolution is terminal
    const acceptAgain = await request.post(
      `${MOCK}/v1/customer/disputes/${disputeId}/accept-claim`,
      { headers: await authed(request) },
    );
    expect(acceptAgain.status()).toBe(422);
  });

  test("adjudicate settles seller-favour without refunding", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request, "22.79");
    let disputeId = "";
    await expect(async () => {
      const dispute = await disputeForOrder(request, orderId);
      expect(dispute).toBeTruthy();
      disputeId = dispute?.dispute_id ?? "";
    }).toPass({ timeout: 5_000 });

    const adjudicate = await request.post(
      `${MOCK}/v1/customer/disputes/${disputeId}/adjudicate`,
      {
        headers: await authed(request),
        data: { adjudication_outcome: "SELLER_FAVOR" },
      },
    );
    // 200 with a link to the dispute, as the Customer Disputes v1 reference
    // documents for adjudicate (the emulator used to answer 204).
    expect(adjudicate.status()).toBe(200);
    expect(
      ((await adjudicate.json()) as { links: Array<{ rel: string }> }).links[0]
        .rel,
    ).toBe("self");

    const detail = await request.get(
      `${MOCK}/v1/customer/disputes/${disputeId}`,
      { headers: await authed(request) },
    );
    const resolved = (await detail.json()) as WireDispute;
    expect(resolved.dispute_outcome?.outcome_code).toBe(
      "RESOLVED_SELLER_FAVOUR",
    );

    // Seller won — the payment stays captured and refundable
    const order = await request.get(`${MOCK}/v2/checkout/orders/${orderId}`, {
      headers: await authed(request),
    });
    expect(((await order.json()) as { status: string }).status).toBe(
      "COMPLETED",
    );

    // Bad outcome values are rejected
    const bad = await request.post(
      `${MOCK}/v1/customer/disputes/${disputeId}/adjudicate`,
      {
        headers: await authed(request),
        data: { adjudication_outcome: "COIN_FLIP" },
      },
    );
    // Already resolved wins over validation here; unknown disputes 404
    expect([400, 422]).toContain(bad.status());
    const missing = await request.get(
      `${MOCK}/v1/customer/disputes/PP-D-NOPE`,
      { headers: await authed(request) },
    );
    expect(missing.status()).toBe(404);
  });
});

test.describe("Disputes page", () => {
  test("lists seeded disputes with honest status chips", async ({ page }) => {
    await page.goto("/dashboard/disputes");
    const openRow = page.locator('tr[id="PP-D-SAMPLE-01"]');
    await expect(openRow.getByText("Needs response")).toBeVisible();
    const resolvedRow = page.locator('tr[id="PP-D-SAMPLE-02"]');
    await expect(resolvedRow.getByText("Buyer won")).toBeVisible();
  });

  test("simulate form opens a dispute; accept-claim resolves it from the row", async ({
    page,
    request,
  }) => {
    const orderId = await capturedOrder(request, "23.00");

    await page.goto("/dashboard/disputes");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: orderId.replace(/^ORD-/, "CAP-") })
      .first();

    // Re-drive the whole form inside the retry: a pre-hydration change on a
    // controlled select gets wiped when React hydrates.
    await expect(async () => {
      await page.getByLabel("Captured payment").selectOption(orderId);
      await page
        .getByLabel("Reason")
        .selectOption("MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED");
      await page.getByRole("button", { name: "Open dispute" }).click();
      await expect(row.getByText("Needs response")).toBeVisible({
        timeout: 2_000,
      });
    }).toPass({ timeout: 10_000 });
    await expect(row.getByText("Not as described").first()).toBeVisible();

    // Accept the claim (confirmed) — buyer wins, capture refunded
    await row.getByRole("button", { name: "Accept claim" }).click();
    await expect(row.getByText("Accept — refunds the buyer?")).toBeVisible();
    await row.getByRole("button", { name: "Yes, accept" }).click();
    await expect(row.getByText("Buyer won")).toBeVisible();
    // Resolving a dispute fires CUSTOMER.DISPUTE.RESOLVED; the chip alone
    // never says so, and screen-reader users got nothing at all before.
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Claim accepted, buyer refunded");
    await expect(announced).toContainText("CUSTOMER.DISPUTE.RESOLVED sent");

    // The refund is real: the capture can no longer be refunded again.
    // (The order-level wire status stays COMPLETED, as in production —
    // refunds live on the capture.)
    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${orderId.replace(/^ORD-/, "CAP-")}/refund`,
      { headers: await authed(request) },
    );
    expect(refund.status()).toBe(422);
  });
});
