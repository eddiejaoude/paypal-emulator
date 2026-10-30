import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed } from "./support/api";

/**
 * The vault and card journeys, end to end against a running PayPal Emulator.
 *
 * Three flows, each one a thing an integration gets wrong against sandbox:
 *   • save a method during a purchase, then charge the token with no buyer —
 *     create-with-vault → token → pay-with-token;
 *   • a 3D Secure step-up card, which refuses capture until the buyer follows
 *     its payer-action link and completes the challenge;
 *   • a declined card, where the ORDER reads COMPLETED and only the CAPTURE
 *     says DECLINED.
 *
 * The dashboard half is asserted too: the saved method appears on the buyer's
 * customer page, and Forget removes it (firing VAULT.PAYMENT-TOKEN.DELETED).
 *
 * @action deletePaymentTokenAction
 */

/** Test case 7 — PayPal's successful STEP-UP card, so a challenge happens. */
const STEP_UP_CARD = { number: "4868719166101368", expiry: "2030-01" };
/** PayPal's plain approved test card. */
const PLAIN_CARD = {
  number: "4012888888881881",
  expiry: "2030-01",
  name: "E2E Buyer",
};

interface WireOrder {
  id: string;
  status: string;
  payment_source?: {
    card?: {
      last_digits?: string;
      brand?: string;
      authentication_result?: {
        liability_shift?: string;
        three_d_secure?: Record<string, string>;
      };
      attributes?: { vault?: { id: string; status: string } };
    };
    paypal?: { attributes?: { vault?: { id: string; status: string } } };
  };
  purchase_units: Array<{
    payments?: {
      captures?: Array<{
        id: string;
        status: string;
        processor_response?: Record<string, string>;
      }>;
    };
  }>;
  links: Array<{ rel: string; href: string }>;
}

async function createOrder(
  request: APIRequestContext,
  paymentSource: Record<string, unknown>,
  value: string,
): Promise<{ status: number; order: WireOrder }> {
  const response = await request.post(`${MOCK}/v2/checkout/orders`, {
    // These tests read the whole order, which is the representation (#847).
    headers: { ...(await authed(request)), Prefer: "return=representation" },
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value } }],
      payment_source: paymentSource,
    },
  });
  return {
    status: response.status(),
    order: (await response.json()) as WireOrder,
  };
}

function captureOf(order: WireOrder) {
  return order.purchase_units[0]?.payments?.captures?.[0];
}

test.describe("vault and card flows", () => {
  test("saves a wallet during checkout, then charges the token with no buyer", async ({
    request,
    page,
  }) => {
    const email = `vault-e2e@personal.example.com`;
    const created = await createOrder(
      request,
      {
        paypal: {
          email_address: email,
          attributes: {
            vault: { store_in_vault: "ON_SUCCESS", usage_type: "MERCHANT" },
          },
        },
      },
      "64.00",
    );
    // The wallet flow still needs the buyer, so nothing is vaulted yet: the
    // order waits at payer-action, answered 200 as sandbox does (#838).
    expect(created.status).toBe(200);
    expect(created.order.status).toBe("PAYER_ACTION_REQUIRED");

    const orderId = created.order.id;
    const approve = await request.get(`${MOCK}/approve?token=${orderId}`);
    expect(approve.ok()).toBe(true);

    const captureResponse = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      { headers: await authed(request) },
    );
    expect(captureResponse.status()).toBe(201);
    const captured = (await captureResponse.json()) as WireOrder;
    const vault = captured.payment_source?.paypal?.attributes?.vault;
    expect(vault?.status).toBe("VAULTED");
    const vaultId = String(vault?.id);

    // The token is in the customer's vault, readable the way PayPal's own
    // "on behalf of payer" flow reads it.
    const listed = await request.get(
      `${MOCK}/v3/vault/payment-tokens?customer_id=${
        (
          await (
            await request.get(`${MOCK}/v3/vault/payment-tokens/${vaultId}`, {
              headers: await authed(request),
            })
          ).json()
        ).customer.id
      }&total_required=true`,
      { headers: await authed(request) },
    );
    expect(listed.status()).toBe(200);
    const vaultBody = (await listed.json()) as {
      total_items: number;
      payment_tokens: Array<{ id: string }>;
    };
    expect(vaultBody.total_items).toBeGreaterThanOrEqual(1);
    expect(vaultBody.payment_tokens.map((t) => t.id)).toContain(vaultId);

    // Pay with the saved wallet: no approval leg, money moves in the create.
    const repeat = await createOrder(
      request,
      { paypal: { vault_id: vaultId } },
      "12.00",
    );
    expect(repeat.status).toBe(201);
    expect(repeat.order.status).toBe("COMPLETED");
    expect(captureOf(repeat.order)?.status).toBe("COMPLETED");

    // The dashboard shows it against the buyer, and Forget removes it once
    // the question is answered (#1193).
    await page.goto(`/dashboard/customers/${encodeURIComponent(email)}`);
    const heading = page.getByRole("heading", {
      name: "Saved payment methods",
    });
    await expect(heading).toBeVisible();
    const row = page.getByRole("row", { name: new RegExp(vaultId) });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Forget" }).click();
    await expect(
      row.getByText("Forget PayPal wallet? The token cannot be charged again."),
    ).toBeVisible();
    await row.getByRole("button", { name: "Yes, forget" }).click();
    await expect(page.getByText(/Forgot PayPal wallet/)).toBeVisible();
    // The row and its controls go with the refresh; focus does not.
    await expect(heading).toBeFocused();
    // The token is gone from the API…
    const gone = await request.get(
      `${MOCK}/v3/vault/payment-tokens/${vaultId}`,
      { headers: await authed(request) },
    );
    expect(gone.status()).toBe(404);

    // …and from the page's next server render.
    await page.reload();
    await expect(
      page.getByRole("row", { name: new RegExp(vaultId) }),
    ).toHaveCount(0);
  });

  test("a 3D Secure card completes only after the payer-action leg", async ({
    request,
  }) => {
    const created = await createOrder(
      request,
      {
        card: {
          ...STEP_UP_CARD,
          attributes: { verification: { method: "SCA_WHEN_REQUIRED" } },
        },
      },
      "88.00",
    );
    expect(created.status).toBe(201);
    expect(created.order.status).toBe("PAYER_ACTION_REQUIRED");
    expect(captureOf(created.order)).toBeUndefined();

    const payerAction = created.order.links.find(
      (link) => link.rel === "payer-action",
    );
    expect(payerAction?.href).toBeTruthy();

    const orderId = created.order.id;
    const early = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      { headers: await authed(request) },
    );
    expect(early.status()).toBe(422);

    // The buyer authenticates at their issuer — offline, that is this link.
    const authenticated = await request.get(`${MOCK}/approve?token=${orderId}`);
    expect(authenticated.ok()).toBe(true);

    const read = await request.get(`${MOCK}/v2/checkout/orders/${orderId}`, {
      headers: await authed(request),
    });
    const order = (await read.json()) as WireOrder;
    expect(order.status).toBe("APPROVED");
    expect(
      order.payment_source?.card?.authentication_result?.liability_shift,
    ).toBe("POSSIBLE");
    expect(
      order.payment_source?.card?.authentication_result?.three_d_secure,
    ).toEqual({ authentication_status: "Y", enrollment_status: "Y" });

    const captured = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      { headers: await authed(request) },
    );
    expect(captured.status()).toBe(201);
    expect(captureOf((await captured.json()) as WireOrder)?.status).toBe(
      "COMPLETED",
    );
  });

  test("a refused card declines the capture, not the order", async ({
    request,
  }) => {
    const created = await createOrder(
      request,
      { card: { ...PLAIN_CARD, name: "CCREJECT-REFUSED" } },
      "51.00",
    );

    expect(created.status).toBe(201);
    expect(created.order.status).toBe("COMPLETED");
    const capture = captureOf(created.order);
    expect(capture?.status).toBe("DECLINED");
    expect(capture?.processor_response).toEqual({
      avs_code: "G",
      cvv_code: "P",
      response_code: "0500",
    });
  });

  test("the Accounts page lists the test cards and their triggers", async ({
    page,
  }) => {
    await page.goto("/dashboard/accounts");
    await expect(
      page.getByRole("heading", { name: "Test cards" }),
    ).toBeVisible();
    await expect(page.getByText("4868719166101368")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Rejection triggers" }),
    ).toBeVisible();
    await expect(page.getByText("CCREJECT-REFUSED")).toBeVisible();
  });
});
