import { test, expect } from "./support/coverage-fixture";
import { authed, disputedCapture, MOCK } from "./support/api";

/**
 * The two adjudication buttons on the Disputes page — `adjudicateDispute`,
 * which no spec invoked (#73 §2.4). The emulator's adjudicate endpoint is
 * covered directly in disputes.spec.ts; what is asserted here is the pair of
 * dashboard buttons, the question each asks before it runs (#1193), and, for
 * BUYER_FAVOR, the consequence that makes it different from the seller-favour
 * settlement: the capture is refunded.
 *
 * @action adjudicateDispute
 */

test.describe("Dispute adjudication from the dashboard", () => {
  test("Win as seller settles the dispute and leaves the money captured", async ({
    page,
    request,
  }) => {
    const { captureId, disputeId } = await disputedCapture(request, {
      amount: "24.79",
    });

    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${disputeId}"]`);
    await expect(row.getByText("Needs response")).toBeVisible();

    await row.getByRole("button", { name: "Win as seller" }).click();
    await expect(
      row.getByText(
        "Settle in your favor? The dispute closes and the money stays captured.",
      ),
    ).toBeVisible();
    await row.getByRole("button", { name: "Yes, settle" }).click();

    await expect(row.getByText("Seller won")).toBeVisible();
    // The action reports the webhook it fired — the chip alone never says so.
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Settled in your favor");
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
    const { orderId, captureId, disputeId } = await disputedCapture(request, {
      amount: "25.79",
    });

    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${disputeId}"]`);
    await expect(row.getByText("Needs response")).toBeVisible();

    await row.getByRole("button", { name: "Buyer wins" }).click();
    await expect(
      row.getByText("Settle for the buyer? This refunds the capture."),
    ).toBeVisible();
    await row.getByRole("button", { name: "Yes, refund" }).click();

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

  test("Keep backs out of Buyer wins with the dispute still open and nothing refunded", async ({
    page,
    request,
  }) => {
    const { captureId, disputeId } = await disputedCapture(request, {
      amount: "26.79",
    });

    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${disputeId}"]`);
    await expect(row.getByText("Needs response")).toBeVisible();

    const trigger = row.getByRole("button", { name: "Buyer wins" });
    await trigger.click();
    const keep = row.getByRole("button", { name: "Keep" });
    await expect(keep).toBeFocused();
    await keep.click();

    await expect(trigger).toBeFocused();
    await expect(row.getByText("Needs response")).toBeVisible();
    // No adjudication ran: the capture is whole, so a refund still lands.
    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request) },
    );
    expect(refund.status()).toBe(201);
  });
});
