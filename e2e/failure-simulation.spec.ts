import type { APIResponse } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import {
  MOCK,
  approvedOrder,
  authed,
  capture,
  createOrder,
  mockResponse,
} from "./support/api";
import { at } from "@/tests/support/at";

/**
 * Magic-amount failure simulation and PayPal-Request-Id idempotency — the
 * emulator's unhappy paths and the retry semantics that go with them.
 */

test.describe("Failure simulation — magic amounts", () => {
  test(".19 always fails capture with 422 INSTRUMENT_DECLINED", async ({
    request,
  }) => {
    const orderId = await approvedOrder(request, { amount: "10.19" });

    const first = await capture(request, orderId);
    expect(first.status()).toBe(422);
    const body = (await first.json()) as {
      name: string;
      details: Array<{ issue: string }>;
    };
    expect(body.name).toBe("UNPROCESSABLE_ENTITY");
    expect(at(body.details, 0).issue).toBe("INSTRUMENT_DECLINED");

    // Deterministic: a blind retry declines again — the recovery is a
    // restarted approval flow / new order, not hammering capture.
    const second = await capture(request, orderId);
    expect(second.status()).toBe(422);
  });

  test(".09 accepts the capture but declines the payment and fires DENIED", async ({
    request,
  }) => {
    const orderId = await approvedOrder(request, { amount: "10.09" });

    const res = await capture(request, orderId);
    expect(res.status()).toBe(201);
    const body = (await res.json()) as {
      purchase_units: Array<{
        payments: { captures: Array<{ status: string }> };
      }>;
    };
    expect(at(at(body.purchase_units, 0).payments.captures, 0).status).toBe(
      "DECLINED",
    );
  });

  test(".29 rate-limits the first capture attempt, then the retry succeeds", async ({
    request,
  }) => {
    const orderId = await approvedOrder(request, { amount: "10.29" });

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
    const orderId = await approvedOrder(request, { amount: "10.59" });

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
    const orderId = await approvedOrder(request, { amount: "10.99" });

    const start = Date.now();
    const res = await capture(request, orderId);
    const elapsed = Date.now() - start;

    expect(res.status()).toBe(201);
    expect(elapsed).toBeGreaterThanOrEqual(7_500);
  });

  test("normal cents values are unaffected", async ({ request }) => {
    const orderId = await approvedOrder(request, { amount: "10.42" });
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
    expect(
      first.headers()["x-paypal-emulator-idempotent-replay"],
    ).toBeUndefined();
    const original = (await first.json()) as { id: string };

    const replay = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    // 200, not 201: nothing was created this time. Orders v2 documents that
    // 200 as "a successful response to an idempotent request".
    expect(replay.status()).toBe(200);
    expect(replay.headers()["x-paypal-emulator-idempotent-replay"]).toBe("1");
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
    const orderId = await approvedOrder(request, { amount: "32.00" });
    const requestId = `e2e-idem-cap-${Date.now()}`;

    const first = await capture(request, orderId, { requestId });
    expect(first.status()).toBe(201);

    // Without idempotency this would 422 ORDER_ALREADY_CAPTURED — the replay
    // answers 200 with the order as it stands now instead of re-executing,
    // which is the status this operation's row carries
    // (lib/emulator/idempotent-replay.ts).
    const replay = await capture(request, orderId, { requestId });
    expect(replay.status()).toBe(200);
    expect(replay.headers()["x-paypal-emulator-idempotent-replay"]).toBe("1");
  });

  test("business errors replay too, but transient 429s re-execute", async ({
    request,
  }) => {
    // 422 (business validation) IS cached: replaying returns the same error.
    const { id: unapprovedId } = await createOrder(request, {
      amount: "33.00",
    });
    const errId = `e2e-idem-422-${Date.now()}`;
    const err = await capture(request, unapprovedId, { requestId: errId });
    expect(err.status()).toBe(422);
    const errReplay = await capture(request, unapprovedId, {
      requestId: errId,
    });
    expect(errReplay.status()).toBe(422);
    expect(errReplay.headers()["x-paypal-emulator-idempotent-replay"]).toBe(
      "1",
    );

    // 429 is NOT cached: the same request id re-executes and succeeds —
    // the retry loop production expects from rate-limited calls.
    const rateLimitedId = await approvedOrder(request, { amount: "11.29" });
    const rlRequestId = `e2e-idem-429-${Date.now()}`;
    const rl = await capture(request, rateLimitedId, {
      requestId: rlRequestId,
    });
    expect(rl.status()).toBe(429);
    const rlRetry = await capture(request, rateLimitedId, {
      requestId: rlRequestId,
    });
    expect(rlRetry.status()).toBe(201);
    expect(
      rlRetry.headers()["x-paypal-emulator-idempotent-replay"],
    ).toBeUndefined();
  });
});

/**
 * PayPal's own negative-testing switch. The claim under test is PARITY: the
 * header produces the identical response a magic amount produces, so the
 * unhappy path proven offline is the one the sandbox will reproduce.
 *
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 */
test.describe("PayPal-Mock-Response header", () => {
  /** Everything but `debug_id`, which is minted per response. */
  async function envelope(res: APIResponse) {
    const { debug_id: _minted, ...body } = (await res.json()) as Record<
      string,
      unknown
    >;
    return { status: res.status(), body };
  }

  const PARITY: Array<[code: string, amount: string]> = [
    ["INSTRUMENT_DECLINED", "10.19"],
    ["RATE_LIMIT_REACHED", "10.29"],
    ["INTERNAL_SERVER_ERROR", "10.59"],
  ];

  for (const [code, amount] of PARITY) {
    test(`${code} answers exactly what an amount ending ${amount.slice(-3)} answers`, async ({
      request,
    }) => {
      // The magic-amount path: a plain capture of an order priced to fail.
      const magicId = await approvedOrder(request, { amount });
      const viaAmount = await capture(request, magicId);

      // The header path: an ordinary order, captured with PayPal's header.
      const plainId = await approvedOrder(request, { amount: "10.42" });
      const viaHeader = await capture(request, plainId, { mockCode: code });

      expect(await envelope(viaHeader)).toEqual(await envelope(viaAmount));
      expect(viaHeader.headers()["retry-after"]).toBe(
        viaAmount.headers()["retry-after"],
      );
    });
  }

  test("returns a documented code the emulator has no scenario for", async ({
    request,
  }) => {
    const orderId = await approvedOrder(request);
    const res = await capture(request, orderId, {
      mockCode: "DUPLICATE_INVOICE_ID",
    });

    expect(res.status()).toBe(422);
    const body = (await res.json()) as {
      name: string;
      details: Array<{ issue: string; description: string }>;
    };
    expect(body.name).toBe("UNPROCESSABLE_ENTITY");
    expect(at(body.details, 0).issue).toBe("DUPLICATE_INVOICE_ID");
    expect(at(body.details, 0).description).toContain("Duplicate Invoice ID");

    // An error response, not a state change: the order is still capturable.
    expect((await capture(request, orderId)).status()).toBe(201);
  });

  test("wins over the magic amount when a request carries both", async ({
    request,
  }) => {
    // .19 always declines; the header asks for a different failure entirely.
    const orderId = await approvedOrder(request, { amount: "10.19" });
    const res = await capture(request, orderId, {
      mockCode: "PAYER_CANNOT_PAY",
    });

    expect(res.status()).toBe(422);
    const body = (await res.json()) as { details: Array<{ issue: string }> };
    expect(at(body.details, 0).issue).toBe("PAYER_CANNOT_PAY");
  });

  test("ignores a code PayPal does not document for the endpoint", async ({
    request,
  }) => {
    // ORDER_ALREADY_AUTHORIZED is an authorize failure, not a capture one.
    const orderId = await approvedOrder(request);
    const res = await capture(request, orderId, {
      mockCode: "ORDER_ALREADY_AUTHORIZED",
    });
    expect(res.status()).toBe(201);
  });

  test("simulates a create failure before any order exists", async ({
    request,
  }) => {
    const res = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: {
        ...(await authed(request)),
        ...mockResponse("PAYEE_ACCOUNT_RESTRICTED"),
      },
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "12.00" } }],
      },
    });

    expect(res.status()).toBe(422);
    const body = (await res.json()) as { details: Array<{ issue: string }> };
    expect(at(body.details, 0).issue).toBe("PAYEE_ACCOUNT_RESTRICTED");
  });

  test("is ignored when it is not the JSON object PayPal specifies", async ({
    request,
  }) => {
    const orderId = await approvedOrder(request);
    const res = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      {
        headers: {
          ...(await authed(request)),
          "PayPal-Mock-Response": "INSTRUMENT_DECLINED",
        },
      },
    );
    expect(res.status()).toBe(201);
  });
});
