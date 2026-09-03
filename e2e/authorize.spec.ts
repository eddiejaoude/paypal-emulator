import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * The AUTHORIZE intent flow: create → approve → authorize → capture or void,
 * with production's guards at every step.
 *
 * @action sandboxAuthorizeOrder
 * @action sandboxCaptureAuthorization
 */

const MOCK = "/api/mock";

async function createOrder(
  request: APIRequestContext,
  intent: "CAPTURE" | "AUTHORIZE",
  amount = "40.00",
): Promise<string> {
  const res = await request.post(`${MOCK}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent,
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function approve(request: APIRequestContext, id: string): Promise<void> {
  const res = await request.get(`${MOCK}/approve?token=${id}`);
  expect(res.status()).toBe(200);
}

async function authorize(request: APIRequestContext, id: string) {
  return request.post(`${MOCK}/v2/checkout/orders/${id}/authorize`, {
    headers: await authed(request),
  });
}

test.describe("Authorize → capture → void", () => {
  test("intent gates: capture refuses AUTHORIZE orders and vice versa", async ({
    request,
  }) => {
    const authOrder = await createOrder(request, "AUTHORIZE");
    await approve(request, authOrder);
    const wrongCapture = await request.post(
      `${MOCK}/v2/checkout/orders/${authOrder}/capture`,
      { headers: await authed(request) },
    );
    expect(wrongCapture.status()).toBe(422);
    const capBody = (await wrongCapture.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(capBody.details[0].issue).toBe("ACTION_DOES_NOT_MATCH_INTENT");

    const captureOrder = await createOrder(request, "CAPTURE");
    await approve(request, captureOrder);
    const wrongAuthorize = await authorize(request, captureOrder);
    expect(wrongAuthorize.status()).toBe(422);
    const authBody = (await wrongAuthorize.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(authBody.details[0].issue).toBe("ACTION_DOES_NOT_MATCH_INTENT");
  });

  test("authorize requires buyer approval and is not repeatable", async ({
    request,
  }) => {
    const id = await createOrder(request, "AUTHORIZE");

    const unapproved = await authorize(request, id);
    expect(unapproved.status()).toBe(422);
    const body = (await unapproved.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(body.details[0].issue).toBe("ORDER_NOT_APPROVED");

    await approve(request, id);
    const first = await authorize(request, id);
    expect(first.status()).toBe(201);
    const auth = (await first.json()) as {
      status: string;
      purchase_units: Array<{
        payments: {
          authorizations: Array<{ id: string; status: string }>;
        };
      }>;
    };
    expect(auth.status).toBe("COMPLETED");
    const authorization = auth.purchase_units[0].payments.authorizations[0];
    expect(authorization.status).toBe("CREATED");
    expect(authorization.id).toBe(id.replace(/^ORD-/, "AUTH-"));

    const again = await authorize(request, id);
    expect(again.status()).toBe(422);
    const againBody = (await again.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(againBody.details[0].issue).toBe("ORDER_ALREADY_AUTHORIZED");
  });

  test("captured authorization moves funds and stays refundable", async ({
    request,
  }) => {
    const id = await createOrder(request, "AUTHORIZE", "41.00");
    await approve(request, id);
    await authorize(request, id);
    const authId = id.replace(/^ORD-/, "AUTH-");

    const capture = await request.post(
      `${MOCK}/v2/payments/authorizations/${authId}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);
    const captureBody = (await capture.json()) as {
      id: string;
      status: string;
    };
    expect(captureBody.status).toBe("COMPLETED");
    expect(captureBody.id).toBe(id.replace(/^ORD-/, "CAP-"));

    // The capture chains into the normal refund flow
    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${captureBody.id}/refund`,
      { headers: await authed(request) },
    );
    expect(refund.status()).toBe(201);

    // Double capture fails business validation... after refund the capture
    // is gone entirely
    const again = await request.post(
      `${MOCK}/v2/payments/authorizations/${authId}/capture`,
      { headers: await authed(request) },
    );
    expect(again.status()).toBe(422);
  });

  test("void releases the funds and is terminal", async ({ request }) => {
    const id = await createOrder(request, "AUTHORIZE", "42.50");
    await approve(request, id);
    await authorize(request, id);
    const authId = id.replace(/^ORD-/, "AUTH-");

    const voided = await request.post(
      `${MOCK}/v2/payments/authorizations/${authId}/void`,
      { headers: await authed(request) },
    );
    expect(voided.status()).toBe(204);

    // The order reads VOIDED on the wire
    const order = await request.get(`${MOCK}/v2/checkout/orders/${id}`, {
      headers: await authed(request),
    });
    expect(((await order.json()) as { status: string }).status).toBe("VOIDED");

    // Capturing or re-voiding a voided authorization fails
    const captureVoided = await request.post(
      `${MOCK}/v2/payments/authorizations/${authId}/capture`,
      { headers: await authed(request) },
    );
    expect(captureVoided.status()).toBe(422);
    const capBody = (await captureVoided.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(capBody.details[0].issue).toBe("AUTHORIZATION_VOIDED");

    const voidAgain = await request.post(
      `${MOCK}/v2/payments/authorizations/${authId}/void`,
      { headers: await authed(request) },
    );
    expect(voidAgain.status()).toBe(422);
  });

  test("voiding a captured authorization fails with PREVIOUSLY_CAPTURED", async ({
    request,
  }) => {
    const id = await createOrder(request, "AUTHORIZE", "43.00");
    await approve(request, id);
    await authorize(request, id);
    const authId = id.replace(/^ORD-/, "AUTH-");
    await request.post(`${MOCK}/v2/payments/authorizations/${authId}/capture`, {
      headers: await authed(request),
    });

    const voided = await request.post(
      `${MOCK}/v2/payments/authorizations/${authId}/void`,
      { headers: await authed(request) },
    );
    expect(voided.status()).toBe(422);
    const body = (await voided.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(body.details[0].issue).toBe("PREVIOUSLY_CAPTURED");
  });

  test("unknown authorizations 404", async ({ request }) => {
    const res = await request.post(
      `${MOCK}/v2/payments/authorizations/AUTH-NOPE/void`,
      { headers: await authed(request) },
    );
    expect(res.status()).toBe(404);
  });

  test("magic .19 declines the authorization like a capture", async ({
    request,
  }) => {
    const id = await createOrder(request, "AUTHORIZE", "10.19");
    await approve(request, id);
    const res = await authorize(request, id);
    expect(res.status()).toBe(422);
    const body = (await res.json()) as { details: Array<{ issue: string }> };
    expect(body.details[0].issue).toBe("INSTRUMENT_DECLINED");
  });

  test("Test Lab UI walks create → authorize → capture authorization", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/sandbox");

    await page.getByLabel("Amount").fill("44.00");
    await page.getByLabel("Intent").selectOption("AUTHORIZE");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    await expect(page.getByText("201 Created").first()).toBeVisible();

    const orderId = await page.getByLabel("Order ID").inputValue();
    expect(orderId).toMatch(/^ORD-/);
    await request.get(`${MOCK}/approve?token=${orderId}`);

    // Step 2 switched to authorize for this intent
    await page
      .getByRole("button", { name: /orders\/\{id\}\/authorize/ })
      .click();
    await expect(page.getByLabel("Authorization ID")).toHaveValue(
      orderId.replace(/^ORD-/, "AUTH-"),
    );

    await page.getByRole("button", { name: "Capture authorization" }).click();
    await expect(
      page.locator("pre").filter({ hasText: orderId.replace(/^ORD-/, "CAP-") }),
    ).toBeVisible();
  });
});
