import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * Magic-amount failure simulation and PayPal-Request-Id idempotency — the
 * emulator's unhappy paths and the retry semantics that go with them.
 */

const MOCK = "/api/mock";

async function createApprovedOrder(
  request: APIRequestContext,
  amount: string,
): Promise<string> {
  const res = await request.post(`${MOCK}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  expect(res.status()).toBe(201);
  const { id } = (await res.json()) as { id: string };
  const approve = await request.get(`${MOCK}/approve?token=${id}`);
  expect(approve.status()).toBe(200);
  return id;
}

async function capture(request: APIRequestContext, orderId: string) {
  return request.post(`${MOCK}/v2/checkout/orders/${orderId}/capture`, {
    headers: await authed(request),
  });
}

test.describe("Failure simulation — magic amounts", () => {
  test(".19 always fails capture with 422 INSTRUMENT_DECLINED", async ({
    request,
  }) => {
    const orderId = await createApprovedOrder(request, "10.19");

    const first = await capture(request, orderId);
    expect(first.status()).toBe(422);
    const body = (await first.json()) as {
      name: string;
      details: Array<{ issue: string }>;
    };
    expect(body.name).toBe("UNPROCESSABLE_ENTITY");
    expect(body.details[0].issue).toBe("INSTRUMENT_DECLINED");

    // Deterministic: a blind retry declines again — the recovery is a
    // restarted approval flow / new order, not hammering capture.
    const second = await capture(request, orderId);
    expect(second.status()).toBe(422);
  });

  test(".09 accepts the capture but declines the payment and fires DENIED", async ({
    request,
  }) => {
    const orderId = await createApprovedOrder(request, "10.09");

    const res = await capture(request, orderId);
    expect(res.status()).toBe(201);
    const body = (await res.json()) as {
      purchase_units: Array<{
        payments: { captures: Array<{ status: string }> };
      }>;
    };
    expect(body.purchase_units[0].payments.captures[0].status).toBe("DECLINED");
  });

  test(".29 rate-limits the first capture attempt, then the retry succeeds", async ({
    request,
  }) => {
    const orderId = await createApprovedOrder(request, "10.29");

    const first = await capture(request, orderId);
    expect(first.status()).toBe(429);
    expect(first.headers()["retry-after"]).toBe("1");
    const body = (await first.json()) as { name: string };
    expect(body.name).toBe("RATE_LIMIT_REACHED");

    const retry = await capture(request, orderId);
    expect(retry.status()).toBe(201);
    const retryBody = (await retry.json()) as { status: string };
    expect(retryBody.status).toBe("COMPLETED");
  });

  test(".59 returns 500 on the first capture attempt, then the retry succeeds", async ({
    request,
  }) => {
    const orderId = await createApprovedOrder(request, "10.59");

    const first = await capture(request, orderId);
    expect(first.status()).toBe(500);
    const body = (await first.json()) as { name: string };
    expect(body.name).toBe("INTERNAL_SERVER_ERROR");

    const retry = await capture(request, orderId);
    expect(retry.status()).toBe(201);
  });

  test(".99 succeeds slowly — at least the advertised delay", async ({
    request,
  }) => {
    const orderId = await createApprovedOrder(request, "10.99");

    const start = Date.now();
    const res = await capture(request, orderId);
    const elapsed = Date.now() - start;

    expect(res.status()).toBe(201);
    expect(elapsed).toBeGreaterThanOrEqual(7_500);
  });

  test("normal cents values are unaffected", async ({ request }) => {
    const orderId = await createApprovedOrder(request, "10.42");
    const res = await capture(request, orderId);
    expect(res.status()).toBe(201);
  });
});

test.describe("PayPal-Request-Id idempotency", () => {
  test("replaying a create returns the original order, not a duplicate", async ({
    request,
  }) => {
    const requestId = `e2e-idem-${Date.now()}`;
    const data = {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "31.00" } }],
    };

    const first = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    expect(first.status()).toBe(201);
    expect(first.headers()["x-studio-idempotent-replay"]).toBeUndefined();
    const original = (await first.json()) as { id: string };

    const replay = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    // 200, not 201: nothing was created this time. Orders v2 documents that
    // 200 as "a successful response to an idempotent request".
    expect(replay.status()).toBe(200);
    expect(replay.headers()["x-studio-idempotent-replay"]).toBe("1");
    const replayed = (await replay.json()) as { id: string };
    expect(replayed.id).toBe(original.id);

    // A different id is a different request — new order.
    const fresh = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: {
        ...(await authed(request)),
        "PayPal-Request-Id": `${requestId}-other`,
      },
      data,
    });
    const freshOrder = (await fresh.json()) as { id: string };
    expect(freshOrder.id).not.toBe(original.id);
  });

  test("replaying a capture does not re-execute it", async ({ request }) => {
    const orderId = await createApprovedOrder(request, "32.00");
    const requestId = `e2e-idem-cap-${Date.now()}`;

    const first = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      {
        headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      },
    );
    expect(first.status()).toBe(201);

    // Without idempotency this would 422 ORDER_ALREADY_CAPTURED — the replay
    // returns the original body with a 200 instead of re-executing.
    const replay = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      {
        headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      },
    );
    expect(replay.status()).toBe(200);
    expect(replay.headers()["x-studio-idempotent-replay"]).toBe("1");
  });

  test("business errors replay too, but transient 429s re-execute", async ({
    request,
  }) => {
    // 422 (business validation) IS cached: replaying returns the same error.
    const unapproved = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "33.00" } }],
      },
    });
    const { id: unapprovedId } = (await unapproved.json()) as { id: string };
    const errId = `e2e-idem-422-${Date.now()}`;
    const err = await request.post(
      `${MOCK}/v2/checkout/orders/${unapprovedId}/capture`,
      { headers: { ...(await authed(request)), "PayPal-Request-Id": errId } },
    );
    expect(err.status()).toBe(422);
    const errReplay = await request.post(
      `${MOCK}/v2/checkout/orders/${unapprovedId}/capture`,
      { headers: { ...(await authed(request)), "PayPal-Request-Id": errId } },
    );
    expect(errReplay.status()).toBe(422);
    expect(errReplay.headers()["x-studio-idempotent-replay"]).toBe("1");

    // 429 is NOT cached: the same request id re-executes and succeeds —
    // the retry loop production expects from rate-limited calls.
    const rateLimitedId = await createApprovedOrder(request, "11.29");
    const rlRequestId = `e2e-idem-429-${Date.now()}`;
    const rl = await request.post(
      `${MOCK}/v2/checkout/orders/${rateLimitedId}/capture`,
      {
        headers: {
          ...(await authed(request)),
          "PayPal-Request-Id": rlRequestId,
        },
      },
    );
    expect(rl.status()).toBe(429);
    const rlRetry = await request.post(
      `${MOCK}/v2/checkout/orders/${rateLimitedId}/capture`,
      {
        headers: {
          ...(await authed(request)),
          "PayPal-Request-Id": rlRequestId,
        },
      },
    );
    expect(rlRetry.status()).toBe(201);
    expect(rlRetry.headers()["x-studio-idempotent-replay"]).toBeUndefined();
  });
});
