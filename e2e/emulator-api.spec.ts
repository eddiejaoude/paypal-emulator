import { test, expect, type APIRequestContext } from "@playwright/test";

/**
 * The PayPal API emulator's contract — the create → approve → capture →
 * refund lifecycle, including the real-API error shapes it deliberately
 * reproduces (422 ORDER_NOT_APPROVED and friends).
 */

const MOCK = "/api/mock";

interface OrderResponse {
  id: string;
  status: string;
  links?: Array<{ rel: string; href: string }>;
}

async function createOrder(
  request: APIRequestContext,
  amount = "25.00",
): Promise<OrderResponse> {
  const res = await request.post(`${MOCK}/v2/checkout/orders`, {
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as OrderResponse;
}

async function approveOrder(
  request: APIRequestContext,
  orderId: string,
): Promise<void> {
  const res = await request.get(`${MOCK}/approve?token=${orderId}`);
  expect(res.status()).toBe(200);
}

test.describe("PayPal API emulator", () => {
  test("OAuth token endpoint issues a bearer token", async ({ request }) => {
    const res = await request.post(`${MOCK}/v1/oauth2/token`, {
      form: { grant_type: "client_credentials" },
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
    };
    expect(body.access_token).toBeTruthy();
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(32400);
  });

  test("create returns CREATED with self/approve/capture links", async ({
    request,
  }) => {
    const order = await createOrder(request);
    expect(order.status).toBe("CREATED");
    expect(order.id).toMatch(/^ORD-/);
    const rels = (order.links ?? []).map((l) => l.rel);
    expect(rels).toEqual(
      expect.arrayContaining(["self", "approve", "capture"]),
    );
  });

  test("capturing an unapproved order fails with 422 ORDER_NOT_APPROVED", async ({
    request,
  }) => {
    const order = await createOrder(request);
    const res = await request.post(
      `${MOCK}/v2/checkout/orders/${order.id}/capture`,
    );
    expect(res.status()).toBe(422);
    const body = (await res.json()) as {
      name: string;
      details: Array<{ issue: string }>;
    };
    expect(body.name).toBe("UNPROCESSABLE_ENTITY");
    expect(body.details[0].issue).toBe("ORDER_NOT_APPROVED");
  });

  test("approve → capture completes and issues a deterministic capture id", async ({
    request,
  }) => {
    const order = await createOrder(request, "42.00");
    await approveOrder(request, order.id);

    const res = await request.post(
      `${MOCK}/v2/checkout/orders/${order.id}/capture`,
    );
    expect(res.status()).toBe(201);
    const body = (await res.json()) as {
      status: string;
      purchase_units: Array<{
        payments: { captures: Array<{ id: string; status: string }> };
      }>;
    };
    expect(body.status).toBe("COMPLETED");
    const capture = body.purchase_units[0].payments.captures[0];
    expect(capture.status).toBe("COMPLETED");
    // ORD-X → CAP-X so the refund endpoint can resolve it
    expect(capture.id).toBe(order.id.replace(/^ORD-/, "CAP-"));
  });

  test("capturing twice fails with 422 ORDER_ALREADY_CAPTURED", async ({
    request,
  }) => {
    const order = await createOrder(request);
    await approveOrder(request, order.id);
    await request.post(`${MOCK}/v2/checkout/orders/${order.id}/capture`);

    const res = await request.post(
      `${MOCK}/v2/checkout/orders/${order.id}/capture`,
    );
    expect(res.status()).toBe(422);
    const body = (await res.json()) as { details: Array<{ issue: string }> };
    expect(body.details[0].issue).toBe("ORDER_ALREADY_CAPTURED");
  });

  test("captured order can be refunded by capture id, once", async ({
    request,
  }) => {
    const order = await createOrder(request);
    await approveOrder(request, order.id);
    await request.post(`${MOCK}/v2/checkout/orders/${order.id}/capture`);
    const captureId = order.id.replace(/^ORD-/, "CAP-");

    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
    );
    expect(refund.status()).toBe(201);
    const refundBody = (await refund.json()) as { status: string };
    expect(refundBody.status).toBe("COMPLETED");

    // Refunding the same capture again fails business validation
    const again = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
    );
    expect(again.status()).toBe(422);
    const againBody = (await again.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(againBody.details[0].issue).toBe("CAPTURE_FULLY_REFUNDED");
  });

  test("refunding a never-captured order 404s — no capture exists", async ({
    request,
  }) => {
    const order = await createOrder(request);
    const captureId = order.id.replace(/^ORD-/, "CAP-");
    const res = await request.post(
      `${MOCK}/v2/payments/captures/${captureId}/refund`,
    );
    expect(res.status()).toBe(404);
  });

  test("unknown order id 404s with a PayPal-shaped error", async ({
    request,
  }) => {
    const res = await request.get(
      `${MOCK}/v2/checkout/orders/ORD-DOESNOTEXIST`,
    );
    expect(res.status()).toBe(404);
    const body = (await res.json()) as { name: string };
    expect(body.name).toBe("RESOURCE_NOT_FOUND");
  });

  test("capture route ignores paths with trailing segments", async ({
    request,
  }) => {
    const order = await createOrder(request);
    await approveOrder(request, order.id);
    const res = await request.post(
      `${MOCK}/v2/checkout/orders/${order.id}/capture/extra`,
    );
    expect(res.status()).toBe(404);
  });

  test("creating a subscription returns APPROVAL_PENDING; approval activates it", async ({
    request,
  }) => {
    const create = await request.post(`${MOCK}/v1/billing/subscriptions`, {
      data: {
        plan_id: "P-7K23456789",
        subscriber: { email_address: "e2e-subscriber@test.example.com" },
      },
    });
    expect(create.status()).toBe(201);
    const created = (await create.json()) as { id: string; status: string };
    expect(created.id).toMatch(/^I-/);
    expect(created.status).toBe("APPROVAL_PENDING");

    const approve = await request.get(`${MOCK}/approve?token=${created.id}`);
    expect(approve.status()).toBe(200);

    const get = await request.get(
      `${MOCK}/v1/billing/subscriptions/${created.id}`,
    );
    expect(get.status()).toBe(200);
    const fetched = (await get.json()) as {
      id: string;
      status: string;
      subscriber: { email_address: string };
    };
    expect(fetched.id).toBe(created.id);
    expect(fetched.status).toBe("ACTIVE");
    expect(fetched.subscriber.email_address).toBe(
      "e2e-subscriber@test.example.com",
    );
  });

  test("unknown subscription id 404s instead of faking ACTIVE", async ({
    request,
  }) => {
    const res = await request.get(
      `${MOCK}/v1/billing/subscriptions/I-DOESNOTEXIST`,
    );
    expect(res.status()).toBe(404);
  });

  test("verify-webhook-signature rejects unsigned requests", async ({
    request,
  }) => {
    // Verification is real now — see webhook-verify.spec.ts for the full
    // signed round-trip. A request with no signature must FAIL.
    const res = await request.post(
      `${MOCK}/v1/notifications/verify-webhook-signature`,
      { data: { webhook_id: "any", webhook_event: {} } },
    );
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { verification_status: string };
    expect(body.verification_status).toBe("FAILURE");
  });

  test("unhandled routes return a descriptive 404", async ({ request }) => {
    const res = await request.post(`${MOCK}/v9/not/a/real/endpoint`);
    expect(res.status()).toBe(404);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("No mock handler");
  });

  test("a mutation carrying a non-JSON body is refused with 415", async ({
    request,
  }) => {
    // Form-encoded, multipart and text/plain are the only content types a
    // browser can post cross-origin WITHOUT asking permission first.
    // Refusing them forces a preflight, which the emulator's CORS-header-free
    // OPTIONS answer fails — so the request is never sent at all.
    for (const options of [
      { form: { intent: "CAPTURE" } },
      {
        headers: { "content-type": "text/plain" },
        data: JSON.stringify({ intent: "CAPTURE" }),
      },
    ]) {
      const res = await request.post(`${MOCK}/v2/checkout/orders`, options);
      expect(res.status()).toBe(415);
      const body = (await res.json()) as { name: string };
      expect(body.name).toBe("UNSUPPORTED_MEDIA_TYPE");
    }
  });

  test("a bodyless mutation still works, as it does at real PayPal", async ({
    request,
  }) => {
    // The JSON requirement applies to requests that CARRY a body. A capture
    // and a full refund take none — Studio's own API client sends no
    // Content-Type for either — so demanding the header would break every
    // legitimate caller.
    const order = await createOrder(request, "31.00");
    await approveOrder(request, order.id);

    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${order.id}/capture`,
    );
    expect(capture.status()).toBe(201);

    const refund = await request.post(
      `${MOCK}/v2/payments/captures/${order.id.replace(/^ORD-/, "CAP-")}/refund`,
    );
    expect(refund.status()).toBe(201);
  });
});
