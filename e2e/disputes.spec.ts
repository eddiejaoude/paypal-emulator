import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed, capturedOrder } from "./support/api";
import { focusByTab } from "./support/focus";
import { SAMPLE_DISPUTES } from "@/lib/sample-ids";
import { at } from "@/tests/support/at";

/**
 * Disputes: the .79 self-disputing capture, the Customer Disputes v1
 * emulator surface (list/get/accept-claim/adjudicate), and the Disputes
 * page's simulate + resolve flows.
 *
 * @action simulateDispute
 * @action acceptClaim
 */

interface WireDispute {
  dispute_id: string;
  status: string;
  dispute_life_cycle_stage: string;
  dispute_state: string;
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
    const orderId = await capturedOrder(request, { amount: "20.79" });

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
    const orderId = await capturedOrder(request, { amount: "21.79" });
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
    const orderId = await capturedOrder(request, { amount: "22.79" });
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
      at(
        ((await adjudicate.json()) as { links: Array<{ rel: string }> }).links,
        0,
      ).rel,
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
    if (process.env.PW_PR_EVIDENCE === "1") {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await page.goto("/dashboard/disputes");
    const openRow = page.locator(`tr[id="${SAMPLE_DISPUTES.needsResponse}"]`);
    const openStatus = openRow.getByRole("button", {
      name: "Needs response",
      exact: true,
    });
    await expect(openStatus).toBeVisible();
    const resolvedRow = page.locator(`tr[id="${SAMPLE_DISPUTES.buyerWon}"]`);
    await expect(resolvedRow.getByText("Buyer won")).toBeVisible();

    await focusByTab(page, openStatus);
    await expect(openStatus).toBeFocused();
    await expect(openStatus).toHaveAttribute("aria-expanded", "true");
    if (process.env.PW_PR_EVIDENCE === "1") {
      await page.screenshot({
        path: "test-results/pr-evidence/after/dispute-status-explanation.png",
      });
    }
  });

  test("Escape dismisses a dispute form and restores trigger focus", async ({
    page,
  }) => {
    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${SAMPLE_DISPUTES.needsResponse}"]`);
    const offer = row.getByRole("button", { name: "Offer", exact: true });

    await focusByTab(page, offer);
    await expect(offer).toBeFocused();
    await offer.press("Enter");
    const amount = row.getByLabel("Offer amount");
    await expect(amount).toBeFocused();
    await amount.press("Escape");

    await expect(offer).toBeFocused();
    await expect(amount).toHaveCount(0);
  });

  test("simulate form opens a dispute; accept-claim resolves it from the row", async ({
    page,
    request,
  }) => {
    const orderId = await capturedOrder(request, { amount: "23.00" });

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
    await expect(
      row.getByText("Accept the claim? This refunds the buyer."),
    ).toBeVisible();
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

/**
 * The full offline dispute story an integration has to survive: an inquiry
 * answered with a message and proof of fulfilment, escalated to a claim,
 * reviewed and settled — with the documented statuses and the
 * CUSTOMER.DISPUTE.UPDATED delivery behind every move.
 */
test.describe("Dispute lifecycle over the API", () => {
  test("inquiry → message → escalate → evidence → resolved", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request, { amount: "26.79" });
    const captureId = orderId.replace(/^ORD-/, "CAP-");

    // Tracking first, which is what wins the case later: the capture's
    // seller protection moves from PARTIALLY_ELIGIBLE to ELIGIBLE.
    const beforeTracking = await request.get(
      `${MOCK}/v2/payments/captures/${captureId}`,
      { headers: await authed(request) },
    );
    expect(
      (
        (await beforeTracking.json()) as {
          seller_protection: { status: string };
        }
      ).seller_protection.status,
    ).toBe("PARTIALLY_ELIGIBLE");

    const track = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/track`,
      {
        headers: await authed(request),
        data: {
          capture_id: captureId,
          tracking_number: "443844607820",
          carrier: "FEDEX",
        },
      },
    );
    expect(track.status()).toBe(201);
    const afterTracking = await request.get(
      `${MOCK}/v2/payments/captures/${captureId}`,
      { headers: await authed(request) },
    );
    expect(
      (
        (await afterTracking.json()) as {
          seller_protection: { status: string };
        }
      ).seller_protection.status,
    ).toBe("ELIGIBLE");

    let disputeId = "";
    await expect(async () => {
      const dispute = await disputeForOrder(request, orderId);
      expect(dispute).toBeTruthy();
      disputeId = dispute?.dispute_id ?? "";
    }).toPass({ timeout: 5_000 });
    const base = `${MOCK}/v1/customer/disputes/${disputeId}`;

    async function detail(): Promise<
      WireDispute & {
        links: Array<{ rel: string }>;
        evidences?: unknown[];
        messages?: unknown[];
      }
    > {
      const res = await request.get(base, { headers: await authed(request) });
      expect(res.status()).toBe(200);
      return (await res.json()) as WireDispute & {
        links: Array<{ rel: string }>;
      };
    }

    // An inquiry awaiting the merchant offers every response.
    const opened = await detail();
    expect(opened.dispute_life_cycle_stage).toBe("INQUIRY");
    expect(opened.links.map((link) => link.rel)).toEqual([
      "self",
      "accept-claim",
      "provide-evidence",
      "send-message",
      "make-offer",
      "escalate",
    ]);

    const message = await request.post(`${base}/send-message`, {
      headers: await authed(request),
      data: { message: "FedEx shows this delivered and signed for." },
    });
    expect(message.status()).toBe(200);
    const messaged = await detail();
    expect(messaged.status).toBe("WAITING_FOR_BUYER_RESPONSE");
    expect(messaged.messages).toHaveLength(1);

    const escalate = await request.post(`${base}/escalate`, {
      headers: await authed(request),
      data: { note: "The buyer has not responded." },
    });
    expect(escalate.status()).toBe(200);
    const claim = await detail();
    expect(claim.dispute_life_cycle_stage).toBe("CHARGEBACK");
    expect(claim.status).toBe("WAITING_FOR_SELLER_RESPONSE");
    // A claim is PayPal's to decide: no messaging, no offers.
    expect(claim.links.map((link) => link.rel)).toEqual([
      "self",
      "accept-claim",
      "provide-evidence",
    ]);

    // Evidence as PayPal specifies it: multipart, JSON in the `input` part,
    // one part per document — and the document is recorded, not stored.
    const evidence = await request.post(`${base}/provide-evidence`, {
      headers: await authed(request),
      multipart: {
        input: {
          name: "input.json",
          mimeType: "application/json",
          buffer: Buffer.from(
            JSON.stringify({
              evidences: [
                {
                  evidence_type: "PROOF_OF_FULFILLMENT",
                  evidence_info: {
                    tracking_info: [
                      {
                        carrier_name: "FEDEX",
                        tracking_number: "443844607820",
                      },
                    ],
                  },
                  notes: "Delivered and signed for.",
                },
              ],
            }),
          ),
        },
        file1: {
          name: "label.pdf",
          mimeType: "application/pdf",
          buffer: Buffer.from("not a real pdf"),
        },
      },
    });
    expect(evidence.status()).toBe(200);

    const reviewed = await detail();
    expect(reviewed.status).toBe("UNDER_REVIEW");
    expect(reviewed.dispute_state).toBe("UNDER_PAYPAL_REVIEW");
    expect(reviewed.evidences).toMatchObject([
      {
        evidence_type: "PROOF_OF_FULFILLMENT",
        source: "SUBMITTED_BY_SELLER",
        documents: [{ name: "label.pdf" }],
      },
    ]);

    // PayPal decides for the merchant, and the money stays captured.
    const settled = await request.post(`${base}/adjudicate`, {
      headers: await authed(request),
      data: { adjudication_outcome: "SELLER_FAVOR" },
    });
    expect(settled.status()).toBe(200);
    const resolved = await detail();
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.dispute_outcome?.outcome_code).toBe(
      "RESOLVED_SELLER_FAVOUR",
    );
    expect(resolved.links.map((link) => link.rel)).toEqual(["self"]);

    const refundable = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
      { headers: await authed(request) },
    );
    expect(refundable.status()).toBe(201);
  });

  test("an offer the buyer accepts refunds exactly the offer", async ({
    request,
  }) => {
    const orderId = await capturedOrder(request, { amount: "27.79" });
    let disputeId = "";
    await expect(async () => {
      const dispute = await disputeForOrder(request, orderId);
      expect(dispute).toBeTruthy();
      disputeId = dispute?.dispute_id ?? "";
    }).toPass({ timeout: 5_000 });
    const base = `${MOCK}/v1/customer/disputes/${disputeId}`;

    const offer = await request.post(`${base}/make-offer`, {
      headers: await authed(request),
      data: {
        note: "Ten back and keep it.",
        offer_type: "REFUND",
        offer_amount: { currency_code: "USD", value: "10.00" },
      },
    });
    expect(offer.status()).toBe(200);

    const accept = await request.post(`${base}/accept-offer`, {
      headers: await authed(request),
      data: { note: "Fine." },
    });
    expect(accept.status()).toBe(200);

    const res = await request.get(base, { headers: await authed(request) });
    const resolved = (await res.json()) as WireDispute & {
      dispute_outcome?: { outcome_code: string; amount_refunded?: unknown };
    };
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.dispute_outcome?.amount_refunded).toEqual({
      currency_code: "USD",
      value: "10.00",
    });

    // 27.79 disputed, 10.00 refunded — the rest is still refundable.
    const capture = await request.get(
      `${MOCK}/v2/payments/captures/${orderId.replace(/^ORD-/, "CAP-")}`,
      { headers: await authed(request) },
    );
    expect(((await capture.json()) as { status: string }).status).toBe(
      "PARTIALLY_REFUNDED",
    );
  });
});

/**
 * The dispute responses on the Disputes page — the controls that make the
 * lifecycle reachable without curl.
 *
 * @action sendDisputeMessage
 * @action makeDisputeOffer
 * @action acceptDisputeOffer
 * @action provideDisputeEvidence
 * @action escalateDispute
 */
test.describe("Dispute responses from the dashboard", () => {
  test("message, offer, and the buyer accepting it", async ({
    page,
    request,
  }) => {
    const orderId = await capturedOrder(request, { amount: "28.79" });
    let disputeId = "";
    await expect(async () => {
      const dispute = await disputeForOrder(request, orderId);
      expect(dispute).toBeTruthy();
      disputeId = dispute?.dispute_id ?? "";
    }).toPass({ timeout: 5_000 });

    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${disputeId}"]`);
    await expect(row.getByText("Needs response")).toBeVisible();
    await expect(
      row.getByRole("button", { name: "INQUIRY", exact: true }),
    ).toBeVisible();

    const announced = page.getByRole("status", { name: "Action updates" });

    await row.getByRole("button", { name: "Message" }).click();
    await row
      .getByLabel("Message to the buyer")
      .fill("Tracking says delivered.");
    await row.getByRole("button", { name: "Send" }).click();
    await expect(announced).toContainText("Message sent to the buyer");
    await expect(announced).toContainText("CUSTOMER.DISPUTE.UPDATED sent");
    // The buyer owes the answer now, and the chip says so.
    await expect(row.getByText("Buyer's turn")).toBeVisible();

    await row.getByRole("button", { name: "Offer", exact: true }).click();
    await expect(row.getByLabel("Offer amount")).toBeFocused();
    await row.getByLabel("Offer amount").fill("5.00");
    await row.getByLabel("Offer note").fill("Five back?");
    await row.getByRole("button", { name: "Send offer" }).press("Enter");
    await expect(announced).toContainText("Offer sent to the buyer");

    // While an offer is outstanding the row offers the buyer's answer and
    // no second offer — exactly the dispute's own links.
    const buyerAcceptsOffer = row.getByRole("button", {
      name: "Buyer accepts offer",
    });
    await expect(buyerAcceptsOffer).toBeVisible();
    await expect(buyerAcceptsOffer).toBeFocused();
    // Exact, or "Buyer accepts offer" would match this too.
    await expect(
      row.getByRole("button", { name: "Offer", exact: true }),
    ).toHaveCount(0);

    await row.getByRole("button", { name: "Buyer accepts offer" }).click();
    await expect(announced).toContainText("Offer accepted, buyer refunded");
    await expect(row.getByText("Buyer won")).toBeVisible();

    const capture = await request.get(
      `${MOCK}/v2/payments/captures/${orderId.replace(/^ORD-/, "CAP-")}`,
      { headers: await authed(request) },
    );
    expect(((await capture.json()) as { status: string }).status).toBe(
      "PARTIALLY_REFUNDED",
    );
  });

  test("escalation and evidence, from the row", async ({ page, request }) => {
    const orderId = await capturedOrder(request, { amount: "29.79" });
    let disputeId = "";
    await expect(async () => {
      const dispute = await disputeForOrder(request, orderId);
      expect(dispute).toBeTruthy();
      disputeId = dispute?.dispute_id ?? "";
    }).toPass({ timeout: 5_000 });

    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${disputeId}"]`);
    const announced = page.getByRole("status", { name: "Action updates" });

    await row.getByRole("button", { name: "Escalate" }).click();
    await row.getByLabel("Escalation note").fill("No answer from the buyer.");
    await row.getByRole("button", { name: "Escalate" }).click();
    await expect(announced).toContainText("Escalated to a PayPal claim");
    await expect(row.getByText("CHARGEBACK")).toBeVisible();
    // A claim is not a conversation: no message or offer control remains.
    await expect(
      row.getByRole("button", { name: "Message", exact: true }),
    ).toHaveCount(0);
    await expect(
      row.getByRole("button", { name: "Offer", exact: true }),
    ).toHaveCount(0);

    await row.getByRole("button", { name: "Evidence" }).click();
    await row.getByLabel("Tracking number").fill("443844607820");
    await row.getByLabel("Evidence notes").fill("Delivered.");
    await row.getByRole("button", { name: "File evidence" }).click();
    await expect(announced).toContainText("Proof of fulfillment filed");
    await expect(row.getByText("PayPal reviewing")).toBeVisible();

    const res = await request.get(`${MOCK}/v1/customer/disputes/${disputeId}`, {
      headers: await authed(request),
    });
    const wire = (await res.json()) as WireDispute & { evidences?: unknown[] };
    expect(wire.status).toBe("UNDER_REVIEW");
    expect(wire.evidences).toMatchObject([
      { evidence_type: "PROOF_OF_FULFILLMENT" },
    ]);
  });
});
