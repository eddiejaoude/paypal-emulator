import { type APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed, MOCK } from "./support/api";

/**
 * The two adjudication buttons on the Disputes page — `adjudicateDispute`,
 * which no spec invoked (#73 §2.4). The emulator's adjudicate endpoint is
 * covered directly in disputes.spec.ts; what is asserted here is the pair of
 * dashboard buttons and, for BUYER_FAVOR, the consequence that makes it
 * different from the seller-favour settlement: the capture is refunded.
 *
 * @action adjudicateDispute
 */

/** A captured order that disputes itself: the emulator's .79 amounts do. */
async function disputedCapture(
  request: APIRequestContext,
  amount: string,
): Promise<{ orderId: string; captureId: string; disputeId: string }> {
  const create = await request.post(`${MOCK}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  const { id: orderId } = (await create.json()) as { id: string };
  await request.get(`${MOCK}/approve?token=${orderId}`);
  const capture = await request.post(
    `${MOCK}/v2/checkout/orders/${orderId}/capture`,
    { headers: await authed(request) },
  );
  expect(capture.status()).toBe(201);
  const captureId = orderId.replace(/^ORD-/, "CAP-");

  let disputeId = "";
  await expect(async () => {
    const list = await request.get(`${MOCK}/v1/customer/disputes`, {
      headers: await authed(request),
    });
    const { items } = (await list.json()) as {
      items: Array<{
        dispute_id: string;
        disputed_transactions: Array<{ seller_transaction_id: string }>;
      }>;
    };
    const found = items.find((d) =>
      d.disputed_transactions.some(
        (t) => t.seller_transaction_id === captureId,
      ),
    );
    expect(found).toBeTruthy();
    disputeId = found?.dispute_id ?? "";
  }).toPass({ timeout: 5_000 });

  return { orderId, captureId, disputeId };
}

test.describe("Dispute adjudication from the dashboard", () => {
  test("Win as seller settles the dispute and leaves the money captured", async ({
    page,
    request,
  }) => {
    const { captureId, disputeId } = await disputedCapture(request, "24.79");

    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${disputeId}"]`);
    await expect(row.getByText("Needs response")).toBeVisible();

    await row.getByRole("button", { name: "Win as seller" }).click();

    await expect(row.getByText("Seller won")).toBeVisible();
    // The action reports the webhook it fired — the chip alone never says so.
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Settled in your favour");
    await expect(announced).toContainText("CUSTOMER.DISPUTE.RESOLVED sent");

    // Seller won, so the capture is untouched and still refundable.
    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request) },
    );
    expect(refund.status()).toBe(201);
  });

  test("Buyer wins settles the dispute, refunds the capture, and links the row", async ({
    page,
    request,
  }) => {
    const { orderId, captureId, disputeId } = await disputedCapture(
      request,
      "25.79",
    );

    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${disputeId}"]`);
    await expect(row.getByText("Needs response")).toBeVisible();

    await row.getByRole("button", { name: "Buyer wins" }).click();

    await expect(row.getByText("Buyer won")).toBeVisible();
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Settled for the buyer");
    await expect(announced).toContainText("CUSTOMER.DISPUTE.RESOLVED sent");
    // A resolution in the buyer's favour moves money on the payment, so the
    // confirmation offers it: the dispute knows which order it is against,
    // and the developer's next question is what the row looks like now.
    await expect(
      announced.getByRole("link", { name: "View payment" }),
    ).toHaveAttribute("href", `/dashboard/payments/${orderId}`);

    // The refund is real: the capture cannot be refunded a second time.
    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request) },
    );
    expect(refund.status()).toBe(422);

    // ...and the resolution is terminal — the row offers no further action.
    await expect(row.getByRole("button", { name: "Buyer wins" })).toHaveCount(
      0,
    );
  });
});
