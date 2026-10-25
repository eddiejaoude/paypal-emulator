/**
 * Every money-moving and subscription-mutating call in lib/paypal-api.ts,
 * asserted at the wire: method, path, headers, body, and how the response is
 * mapped back.
 *
 * These are the functions the dashboard's buttons reach — capture, refund,
 * void, suspend, cancel — and only the transport (lib/paypal-http.ts) had
 * tests. What was unpinned is exactly what breaks an integration silently:
 * a path that loses its `encodeURIComponent`, a `final_capture` that stops
 * being sent (leaving the buyer's funds on hold until they expire), a full
 * refund that starts sending an empty `amount` object, a POST that stops
 * carrying an idempotency key so a retry double-charges.
 *
 * `fetch` is mocked; the module under test is not (Part 3 mocking policy).
 * lib/env is mocked away because it resolves the API base and the offline
 * decision off the real filesystem — the same seam
 * paypal-http-auth-retry.test.ts uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";
import {
  hangUntilAborted,
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import {
  activatePayPalSubscription,
  authorizePayPalOrder,
  cancelPayPalSubscription,
  captureAuthorizationById,
  capturePayPalOrder,
  createPayPalOrder,
  createPayPalPlan,
  createPayPalProduct,
  createPayPalSubscription,
  createPayPalWebhookEndpoint,
  deletePayPalWebhookEndpoint,
  refundCaptureById,
  revisePayPalSubscription,
  simulatePayPalWebhook,
  suspendPayPalSubscription,
  updatePayPalPlanPricing,
  updatePayPalWebhookEndpoint,
  voidAuthorizationById,
} from "@/lib/paypal-api";
import { PayPalApiError } from "@/lib/paypal-http";
import { tempDataDir } from "../support/temp-data-dir";

// PayPal Emulator's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("paypal-api-mutators");

let calls: RecordedCall[] = [];

/** The one request the call under test made. */
function only(): RecordedCall {
  expect(calls).toHaveLength(1);
  return at(calls, 0);
}

/** The JSON body of the one request, or undefined when it sent none. */
function sentJson(): unknown {
  const { body } = only();
  return body === undefined ? undefined : JSON.parse(body);
}

/**
 * Stand in for the network, with the PayPal base stripped off every
 * recorded path. `reply` sees each request in the order it was made;
 * `calls` is the transcript the assertions read.
 */
function stubFetch(
  reply: (call: RecordedCall) => Response | Promise<Response>,
): void {
  calls = recordFetch(reply, { base: env.API_BASE });
}

/** A stub that answers every request with the same 200 payload. */
function replyWith(payload: unknown, status = 200): void {
  stubFetch(() => json(status, payload));
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ─── Shared transport contract ───────────────────────────────────────────────

describe("the bearer and idempotency headers every mutation carries", () => {
  it("sends the token as a bearer and a fresh PayPal-Request-Id on each POST", async () => {
    replyWith({ id: "ORD-1", status: "CREATED" });
    await createPayPalOrder("TOKEN-A", "10.00", "USD", "CAPTURE");
    await createPayPalOrder("TOKEN-A", "10.00", "USD", "CAPTURE");

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.headers.Authorization).toBe("Bearer TOKEN-A");
      expect(call.headers["Content-Type"]).toBe("application/json");
      // Present, so a retry of THIS request is deduped by PayPal …
      expect(call.headers["PayPal-Request-Id"]).toBeTruthy();
    }
    // … and distinct, so two separate orders are never collapsed into one.
    expect(at(calls, 0).headers["PayPal-Request-Id"]).not.toBe(
      at(calls, 1).headers["PayPal-Request-Id"],
    );
  });

  it("replays one idempotency key across the transport's own retries", async () => {
    let attempt = 0;
    stubFetch(() => {
      attempt += 1;
      return attempt === 1
        ? json(503, { name: "SERVICE_UNAVAILABLE" })
        : json(201, { id: "ORD-RETRY", status: "CREATED" });
    });

    const { orderId } = await createPayPalOrder(
      "TOKEN-A",
      "10.00",
      "USD",
      "CAPTURE",
    );
    expect(orderId).toBe("ORD-RETRY");
    expect(calls).toHaveLength(2);
    // A second key here would create a SECOND order at PayPal.
    expect(at(calls, 0).headers["PayPal-Request-Id"]).toBe(
      at(calls, 1).headers["PayPal-Request-Id"],
    );
  });
});

// ─── Catalog ─────────────────────────────────────────────────────────────────

describe("createPayPalProduct", () => {
  it("omits an optional string the developer left empty, which PayPal 400s on", async () => {
    // description and category are minLength: 1 in PayPal's schema, so ""
    // is INVALID_STRING_LENGTH rather than "no description".
    replyWith({ id: "PROD-1" }, 201);

    await createPayPalProduct("TOKEN-A", {
      id: "PROD-1",
      name: "Pro",
      description: "",
      type: "SERVICE",
      category: "",
    });

    expect(sentJson()).toEqual({ id: "PROD-1", name: "Pro", type: "SERVICE" });
  });

  it("replays the caller's derived idempotency key instead of a fresh one", async () => {
    // Catalog apply derives `catalog:product:<id>`, so a create whose answer
    // was lost returns the original product on retry rather than a second.
    // The transport's own replay across retries is above; this is the same
    // guarantee across two separate calls.
    replyWith({ id: "PROD-1" }, 201);

    await createPayPalProduct(
      "TOKEN-A",
      {
        id: "PROD-1",
        name: "Pro",
        description: "Pro tier",
        type: "SERVICE",
        category: "SOFTWARE",
      },
      "catalog:product:PROD-1",
    );

    expect(only().headers["PayPal-Request-Id"]).toBe("catalog:product:PROD-1");
  });

  it("refuses an answer with no product id rather than returning undefined", async () => {
    replyWith({ status: "CREATED" }, 201);

    await expect(
      createPayPalProduct("TOKEN-A", {
        id: "PROD-1",
        name: "Pro",
        description: "Pro tier",
        type: "SERVICE",
        category: "SOFTWARE",
      }),
    ).rejects.toThrow("missing id");
  });
});

/**
 * A plan price goes out in its currency's decimal places (#839): PayPal's
 * money `value` is "an integer for currencies like JPY", and a blanket
 * `toFixed(2)` sent JPY 1000 as "1000.00".
 */
describe("plan prices on the wire", () => {
  /** The fixed_price values of the billing cycles the one request sent. */
  function sentCyclePrices(): unknown[] {
    const body = sentJson() as {
      billing_cycles: Array<{
        tenure_type: string;
        pricing_scheme: { fixed_price: unknown };
      }>;
    };
    return body.billing_cycles.map((c) => [
      c.tenure_type,
      c.pricing_scheme.fixed_price,
    ]);
  }

  const planInput = {
    productId: "ACME_PRO",
    name: "Team",
    description: "",
    interval: "MONTH" as const,
    intervalCount: 1,
  };

  it.each([
    ["USD", 19.99, 4.99, "19.99", "4.99"],
    ["JPY", 1000, 100, "1000", "100"],
  ])(
    "happy path: createPayPalPlan sends a %s price of %s as the currency's decimals",
    async (currency, price, trialPrice, wire, trialWire) => {
      replyWith({ id: "P-1" }, 201);

      await createPayPalPlan("TOKEN-A", {
        ...planInput,
        currency,
        price,
        trial: { days: 7, price: trialPrice },
      });

      expect(sentCyclePrices()).toEqual([
        ["TRIAL", { value: trialWire, currency_code: currency }],
        ["REGULAR", { value: wire, currency_code: currency }],
      ]);
    },
  );

  it.each([
    ["USD", "0.00"],
    ["JPY", "0"],
    ["HUF", "0"],
    ["TWD", "0"],
  ])(
    "boundary: a free %s trial and plan go out as %s",
    async (currency, wire) => {
      replyWith({ id: "P-1" }, 201);

      await createPayPalPlan("TOKEN-A", {
        ...planInput,
        currency,
        price: 0,
        trial: { days: 7, price: 0 },
      });

      expect(sentCyclePrices()).toEqual([
        ["TRIAL", { value: wire, currency_code: currency }],
        ["REGULAR", { value: wire, currency_code: currency }],
      ]);
    },
  );

  it.each([
    ["USD", 19.99, "19.99"],
    ["EUR", 20, "20.00"],
    ["JPY", 1000, "1000"],
  ])(
    "updatePayPalPlanPricing sends a %s price of %s as %s",
    async (currency, price, wire) => {
      stubFetch(() => new Response(null, { status: 204 }));

      await updatePayPalPlanPricing("TOKEN-A", "P-1", {
        price,
        currency,
        hasTrial: true,
      });

      expect(only().path).toBe("/v1/billing/plans/P-1/update-pricing-schemes");
      expect(sentJson()).toEqual({
        pricing_schemes: [
          {
            billing_cycle_sequence: 2,
            pricing_scheme: {
              fixed_price: { value: wire, currency_code: currency },
            },
          },
        ],
      });
    },
  );
});

// ─── Orders v2 ───────────────────────────────────────────────────────────────

describe("createPayPalOrder", () => {
  it("POSTs one purchase unit and returns the id plus the approve link", async () => {
    replyWith({
      id: "ORD-CREATE",
      status: "CREATED",
      links: [
        { rel: "self", href: "https://api/orders/ORD-CREATE" },
        {
          rel: "approve",
          href: "https://paypal.com/checkoutnow?token=ORD-CREATE",
        },
      ],
    });

    const result = await createPayPalOrder(
      "TOKEN-A",
      "42.50",
      "EUR",
      "AUTHORIZE",
    );
    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v2/checkout/orders");
    expect(sentJson()).toEqual({
      intent: "AUTHORIZE",
      purchase_units: [{ amount: { currency_code: "EUR", value: "42.50" } }],
    });
    expect(result.orderId).toBe("ORD-CREATE");
    expect(result.approveUrl).toBe(
      "https://paypal.com/checkoutnow?token=ORD-CREATE",
    );
  });

  it("returns a null approve link when the response carries none", async () => {
    replyWith({ id: "ORD-NOLINK", status: "CREATED" });
    expect(
      (await createPayPalOrder("TOKEN-A", "1.00", "USD", "CAPTURE")).approveUrl,
    ).toBeNull();
  });

  it("refuses a response with no order id rather than returning undefined", async () => {
    replyWith({ status: "CREATED" });
    await expect(
      createPayPalOrder("TOKEN-A", "1.00", "USD", "CAPTURE"),
    ).rejects.toThrow(PayPalApiError);
  });
});

describe("capturePayPalOrder", () => {
  it("POSTs to the order's capture path with no body", async () => {
    replyWith({ id: "ORD-CAP", status: "COMPLETED" });
    const { raw } = await capturePayPalOrder("TOKEN-A", "ORD-CAP");

    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v2/checkout/orders/ORD-CAP/capture");
    // A capture takes no body at real PayPal, and sending {} is not the same.
    expect(only().body).toBeUndefined();
    expect(raw).toMatchObject({ id: "ORD-CAP", status: "COMPLETED" });
  });

  it("escapes an order id that would otherwise break the path", async () => {
    replyWith({ status: "COMPLETED" });
    await capturePayPalOrder("TOKEN-A", "ORD/../evil?x=1");
    expect(only().path).toBe(
      "/v2/checkout/orders/ORD%2F..%2Fevil%3Fx%3D1/capture",
    );
  });

  it("surfaces PayPal's 422 as a PayPalApiError", async () => {
    replyWith(
      {
        name: "UNPROCESSABLE_ENTITY",
        details: [{ issue: "INSTRUMENT_DECLINED" }],
      },
      422,
    );
    await expect(capturePayPalOrder("TOKEN-A", "ORD-DECLINE")).rejects.toThrow(
      PayPalApiError,
    );
  });
});

describe("authorizePayPalOrder", () => {
  it("POSTs to /authorize and digs the authorization id out of the response", async () => {
    replyWith({
      id: "ORD-AUTH",
      status: "COMPLETED",
      purchase_units: [
        {
          payments: { authorizations: [{ id: "AUTH-XYZ", status: "CREATED" }] },
        },
      ],
    });

    const result = await authorizePayPalOrder("TOKEN-A", "ORD-AUTH");
    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v2/checkout/orders/ORD-AUTH/authorize");
    expect(only().body).toBeUndefined();
    expect(result.authorizationId).toBe("AUTH-XYZ");
  });

  it("returns a null authorization id when the response has no authorizations", async () => {
    replyWith({ id: "ORD-AUTH", status: "COMPLETED", purchase_units: [{}] });
    expect(
      (await authorizePayPalOrder("TOKEN-A", "ORD-AUTH")).authorizationId,
    ).toBeNull();

    replyWith({ id: "ORD-AUTH", status: "COMPLETED" });
    expect(
      (await authorizePayPalOrder("TOKEN-A", "ORD-AUTH")).authorizationId,
    ).toBeNull();
  });
});

describe("captureAuthorizationById", () => {
  it("sends final_capture: true so no authorization is left holding funds", async () => {
    replyWith({ id: "CAP-1", status: "COMPLETED" });
    await captureAuthorizationById("TOKEN-A", "AUTH-XYZ");

    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v2/payments/authorizations/AUTH-XYZ/capture");
    // The field defaults to FALSE at PayPal, which would leave the
    // authorization open — PayPal Emulator's UI says this is the act that moves it.
    expect(sentJson()).toEqual({ final_capture: true });
  });

  it("escapes the authorization id", async () => {
    replyWith({ status: "COMPLETED" });
    await captureAuthorizationById("TOKEN-A", "AUTH/1 2");
    expect(only().path).toBe(
      "/v2/payments/authorizations/AUTH%2F1%202/capture",
    );
  });
});

describe("voidAuthorizationById", () => {
  it("POSTs to /void and reports success for PayPal's empty 204", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    const { raw } = await voidAuthorizationById("TOKEN-A", "AUTH-VOID");

    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v2/payments/authorizations/AUTH-VOID/void");
    expect(only().body).toBeUndefined();
    // 204 has no body to map, so the function supplies the message itself.
    expect(raw).toEqual({
      message: "Authorization voided: funds released.",
    });
  });

  it("propagates a refusal instead of reporting the funds released", async () => {
    replyWith(
      {
        name: "UNPROCESSABLE_ENTITY",
        details: [{ issue: "PREVIOUSLY_CAPTURED" }],
      },
      422,
    );
    await expect(
      voidAuthorizationById("TOKEN-A", "AUTH-CAPTURED"),
    ).rejects.toThrow(PayPalApiError);
  });
});

describe("refundCaptureById", () => {
  it("sends NO body for a full refund", async () => {
    replyWith({ id: "REF-1", status: "COMPLETED" });
    await refundCaptureById("TOKEN-A", "CAP-FULL");

    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v2/payments/captures/CAP-FULL/refund");
    // An empty `amount` object is NOT how PayPal is told "refund everything".
    expect(only().body).toBeUndefined();
    expect(only().headers["Content-Type"]).toBeUndefined();
  });

  it("sends PayPal's amount shape for a partial refund", async () => {
    replyWith({ id: "REF-2", status: "COMPLETED" });
    await refundCaptureById("TOKEN-A", "CAP-PART", {
      value: "12.34",
      currencyCode: "GBP",
    });

    expect(sentJson()).toEqual({
      // currencyCode → currency_code: the mapping the API demands.
      amount: { value: "12.34", currency_code: "GBP" },
    });
  });

  it("escapes the capture id", async () => {
    replyWith({ id: "REF-3", status: "COMPLETED" });
    await refundCaptureById("TOKEN-A", "CAP/ONE#TWO");
    expect(only().path).toBe("/v2/payments/captures/CAP%2FONE%23TWO/refund");
  });
});

// ─── Subscriptions v1 ────────────────────────────────────────────────────────

describe("createPayPalSubscription", () => {
  it("POSTs the plan, the subscriber and PayPal Emulator's approval return urls", async () => {
    replyWith({
      id: "I-SUB",
      status: "APPROVAL_PENDING",
      links: [
        {
          rel: "approve",
          href: "https://paypal.com/webapps/billing?token=I-SUB",
        },
      ],
    });

    const result = await createPayPalSubscription(
      "TOKEN-A",
      "P-PRO",
      "buyer@example.com",
      "Test",
      "Buyer",
    );
    // v1 only — there is no v2 Subscriptions API.
    expect(only().path).toBe("/v1/billing/subscriptions");
    expect(only().method).toBe("POST");
    expect(sentJson()).toEqual({
      plan_id: "P-PRO",
      subscriber: {
        name: { given_name: "Test", surname: "Buyer" },
        email_address: "buyer@example.com",
      },
      application_context: {
        return_url: "http://localhost:2999/approve",
        cancel_url: "http://localhost:2999/approve?cancelled=1",
      },
    });
    expect(result.subscriptionId).toBe("I-SUB");
    expect(result.approveUrl).toBe(
      "https://paypal.com/webapps/billing?token=I-SUB",
    );
  });

  it("refuses a response with no subscription id", async () => {
    replyWith({ status: "APPROVAL_PENDING" });
    await expect(
      createPayPalSubscription("TOKEN-A", "P-PRO", "b@e.com", "T", "B"),
    ).rejects.toThrow(PayPalApiError);
  });
});

describe("suspend / cancel / activate", () => {
  it("posts each action to its own path with a default reason", async () => {
    const expected = [
      [suspendPayPalSubscription, "suspend", "Suspended from PayPal Emulator"],
      [cancelPayPalSubscription, "cancel", "Cancelled from PayPal Emulator"],
      [
        activatePayPalSubscription,
        "activate",
        "Reactivated from PayPal Emulator",
      ],
    ] as const;

    for (const [action, path, reason] of expected) {
      calls = [];
      stubFetch(() => new Response(null, { status: 204 }));
      await action("TOKEN-A", "I-SUB");

      expect(only().method).toBe("POST");
      expect(only().path).toBe(`/v1/billing/subscriptions/I-SUB/${path}`);
      // PayPal REQUIRES a reason on suspend and cancel; it reaches the buyer.
      expect(sentJson()).toEqual({ reason });
    }
  });

  it("passes an explicit reason through", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    await cancelPayPalSubscription("TOKEN-A", "I-SUB", "Downgraded to free");
    expect(sentJson()).toEqual({ reason: "Downgraded to free" });
  });

  it("escapes the subscription id", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    await suspendPayPalSubscription("TOKEN-A", "I-SUB/../other");
    expect(only().path).toBe(
      "/v1/billing/subscriptions/I-SUB%2F..%2Fother/suspend",
    );
  });

  it("surfaces PayPal's status refusal", async () => {
    replyWith(
      {
        name: "UNPROCESSABLE_ENTITY",
        details: [{ issue: "SUBSCRIPTION_STATUS_INVALID" }],
      },
      422,
    );
    await expect(
      suspendPayPalSubscription("TOKEN-A", "I-PENDING"),
    ).rejects.toThrow(PayPalApiError);
  });
});

describe("revisePayPalSubscription", () => {
  it("POSTs the new plan to /revise and returns the approve link", async () => {
    replyWith({
      plan_id: "P-NEW",
      links: [
        { rel: "self", href: "https://api/subscriptions/I-SUB" },
        {
          rel: "approve",
          href: "https://paypal.com/webapps/billing?token=I-SUB",
        },
      ],
    });

    const result = await revisePayPalSubscription("TOKEN-A", "I-SUB", "P-NEW");
    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v1/billing/subscriptions/I-SUB/revise");
    expect(sentJson()).toEqual({ plan_id: "P-NEW" });
    // The plan does NOT change until the buyer approves it there.
    expect(result.approveUrl).toBe(
      "https://paypal.com/webapps/billing?token=I-SUB",
    );
  });

  it("returns a null approve link when the change needed no consent", async () => {
    replyWith({ plan_id: "P-NEW", links: [] });
    expect(
      (await revisePayPalSubscription("TOKEN-A", "I-SUB", "P-NEW")).approveUrl,
    ).toBeNull();
  });
});

// ─── Webhook endpoint management ─────────────────────────────────────────────

describe("createPayPalWebhookEndpoint", () => {
  it("POSTs the url and event types in PayPal's own shape", async () => {
    replyWith({
      id: "WH-1",
      url: "https://app.example.com/hook",
      event_types: [
        { name: "PAYMENT.CAPTURE.COMPLETED" },
        { name: "PAYMENT.CAPTURE.REFUNDED" },
      ],
    });

    const endpoint = await createPayPalWebhookEndpoint(
      "TOKEN-A",
      "https://app.example.com/hook",
      ["PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.REFUNDED"],
    );

    expect(only().method).toBe("POST");
    expect(only().path).toBe("/v1/notifications/webhooks");
    expect(sentJson()).toEqual({
      url: "https://app.example.com/hook",
      // A flat string array is not what the API takes.
      event_types: [
        { name: "PAYMENT.CAPTURE.COMPLETED" },
        { name: "PAYMENT.CAPTURE.REFUNDED" },
      ],
    });
    expect(endpoint).toMatchObject({
      id: "WH-1",
      url: "https://app.example.com/hook",
      events: ["PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.REFUNDED"],
    });
  });

  it("keeps the requested events when the response omits them", async () => {
    replyWith({ id: "WH-2", url: "https://app.example.com/hook" });
    const endpoint = await createPayPalWebhookEndpoint(
      "TOKEN-A",
      "https://app.example.com/hook",
      ["PAYMENT.CAPTURE.COMPLETED"],
    );
    expect(endpoint.events).toEqual(["PAYMENT.CAPTURE.COMPLETED"]);
  });

  it("refuses a response with no endpoint id", async () => {
    replyWith({ url: "https://app.example.com/hook" });
    await expect(
      createPayPalWebhookEndpoint("TOKEN-A", "https://app.example.com/hook", [
        "*",
      ]),
    ).rejects.toThrow(PayPalApiError);
  });
});

/**
 * Webhooks v1 declares no PayPal-Request-Id and no idempotency statement
 * (lib/emulator/idempotent-replay.ts, NO_HEADER_WEBHOOKS), so the key the
 * transport puts on every POST protects nothing on these two calls. A retry
 * after the first attempt may have reached PayPal registers the endpoint a
 * second time or delivers the simulated event twice (#860).
 */
describe("Webhooks v1 POSTs PayPal cannot dedupe", () => {
  const undedupable = [
    {
      name: "createPayPalWebhookEndpoint",
      path: "/v1/notifications/webhooks",
      send: () =>
        createPayPalWebhookEndpoint("TOKEN-A", "https://app.example.com/hook", [
          "PAYMENT.CAPTURE.COMPLETED",
        ]),
    },
    {
      name: "simulatePayPalWebhook",
      path: "/v1/notifications/simulate-event",
      send: () =>
        simulatePayPalWebhook("TOKEN-A", "WH-1", "PAYMENT.CAPTURE.COMPLETED"),
    },
  ];

  /**
   * Past the 15s per-attempt deadline and every backoff gap of the default
   * budget several times over, so a retry that was going to happen has.
   */
  const PAST_EVERY_RETRY_MS = 120_000;

  /** Run `send` on the fake clock until it settles, and return what it threw. */
  async function failureOf(send: () => Promise<unknown>): Promise<unknown> {
    vi.useFakeTimers();
    const pending = send().then(
      () => new Error("expected the call to fail"),
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(PAST_EVERY_RETRY_MS);
    return pending;
  }

  it.each(undedupable)(
    "$name sends one request when the first attempt times out",
    async ({ path, send }) => {
      stubFetch(({ signal }) => {
        if (!signal) throw new Error("the request carried no abort signal");
        return hangUntilAborted(signal, () => undefined);
      });

      const failure = await failureOf(send);

      expect(calls.map((call) => call.path)).toEqual([path]);
      expect(failure).toBeInstanceOf(PayPalApiError);
      expect(failure).toMatchObject({ reason: "timeout" });
    },
  );

  it.each(undedupable)(
    "$name sends one request when PayPal answers 503",
    async ({ path, send }) => {
      stubFetch(() => json(503, { name: "SERVICE_UNAVAILABLE" }));

      const failure = await failureOf(send);

      expect(calls.map((call) => call.path)).toEqual([path]);
      expect(failure).toBeInstanceOf(PayPalApiError);
      expect(failure).toMatchObject({ status: 503 });
    },
  );

  it.each(undedupable)(
    "$name surfaces a 429 after one request, with its Retry-After",
    async ({ path, send }) => {
      // 2s fits the transport's 5s retry budget, so this is a 429 the
      // default budget would wait out and send again.
      stubFetch(() =>
        json(429, { name: "RATE_LIMIT_REACHED" }, { "retry-after": "2" }),
      );

      const failure = await failureOf(send);

      expect(calls.map((call) => call.path)).toEqual([path]);
      expect(failure).toBeInstanceOf(PayPalApiError);
      expect(failure).toMatchObject({ status: 429, retryAfterMs: 2_000 });
    },
  );

  // The boundary: the opt-out belongs to these two calls, not to POST. Orders
  // v2 and Payments v2 declare PayPal-Request-Id, so a retry carrying the
  // same key is answered with the original result, and dropping it there
  // would turn a slow network into a failed capture.
  it.each([
    {
      name: "createPayPalOrder (Orders v2)",
      send: () => createPayPalOrder("TOKEN-A", "10.00", "USD", "CAPTURE"),
      created: { id: "ORD-1", status: "CREATED" },
    },
    {
      name: "refundCaptureById (Payments v2)",
      send: () => refundCaptureById("TOKEN-A", "CAP-1"),
      created: { id: "REF-1", status: "COMPLETED" },
    },
  ])(
    "$name still retries a timeout with the same PayPal-Request-Id",
    async ({ send, created }) => {
      vi.useFakeTimers();
      stubFetch(({ signal }) => {
        if (calls.length > 1) return json(201, created);
        if (!signal) throw new Error("the request carried no abort signal");
        return hangUntilAborted(signal, () => undefined);
      });

      const pending = send();
      await vi.advanceTimersByTimeAsync(PAST_EVERY_RETRY_MS);
      await pending;

      expect(calls).toHaveLength(2);
      expect(at(calls, 0).headers["PayPal-Request-Id"]).toBeTruthy();
      expect(at(calls, 1).headers["PayPal-Request-Id"]).toBe(
        at(calls, 0).headers["PayPal-Request-Id"],
      );
    },
  );
});

describe("updatePayPalWebhookEndpoint", () => {
  const RESTATED = {
    id: "WH-1",
    url: "https://app.example.com/hook",
    event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
    create_time: "2026-01-01T00:00:00Z",
  };

  it.each([
    {
      boundary: "a url change is one replace op on /url",
      changes: { url: "https://app.example.com/new" },
      patch: [
        {
          op: "replace",
          path: "/url",
          value: "https://app.example.com/new",
        },
      ],
    },
    {
      // A flat string array is not what the API takes here either.
      boundary: "an events change replaces /event_types in PayPal's shape",
      changes: { events: ["PAYMENT.CAPTURE.REFUNDED"] },
      patch: [
        {
          op: "replace",
          path: "/event_types",
          value: [{ name: "PAYMENT.CAPTURE.REFUNDED" }],
        },
      ],
    },
    {
      boundary: "changing both sends both ops",
      changes: {
        url: "https://app.example.com/new",
        events: ["PAYMENT.CAPTURE.REFUNDED"],
      },
      patch: [
        {
          op: "replace",
          path: "/url",
          value: "https://app.example.com/new",
        },
        {
          op: "replace",
          path: "/event_types",
          value: [{ name: "PAYMENT.CAPTURE.REFUNDED" }],
        },
      ],
    },
    {
      // The boundary that separates "no change" from "clear it": an empty
      // list is a real instruction, and dropping it would leave the endpoint
      // subscribed to everything it was subscribed to before.
      boundary: "an empty events list is a change, not an absence",
      changes: { events: [] },
      patch: [{ op: "replace", path: "/event_types", value: [] }],
    },
  ])("$boundary", async ({ changes, patch }) => {
    replyWith(RESTATED);

    await updatePayPalWebhookEndpoint("TOKEN-A", "WH-1", changes);

    expect(only().method).toBe("PATCH");
    expect(only().path).toBe("/v1/notifications/webhooks/WH-1");
    // Order-insensitive: JSON Patch applies two replaces on different paths
    // independently, so what is defended is that neither is dropped.
    const ops: unknown = sentJson();
    expect(ops).toHaveLength(patch.length);
    expect(ops).toEqual(expect.arrayContaining(patch));
  });

  it("refuses an empty change locally instead of sending an empty patch", async () => {
    // PayPal answers an empty patch array with a validation error about the
    // body, which reads as "PayPal Emulator sent something wrong" rather than as
    // "you changed nothing".
    replyWith(RESTATED);

    await expect(
      updatePayPalWebhookEndpoint("TOKEN-A", "WH-1", {}),
    ).rejects.toThrow("Nothing to update");
    expect(calls).toHaveLength(0);
  });

  it("returns what PayPal restated, not what was asked for", async () => {
    // The account is the record. An endpoint stored as requested would drift
    // from the one every delivery and signature check refers to.
    replyWith({
      ...RESTATED,
      url: "https://app.example.com/normalized",
      event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
    });

    const endpoint = await updatePayPalWebhookEndpoint("TOKEN-A", "WH-1", {
      url: "https://app.example.com/new",
      events: ["PAYMENT.CAPTURE.REFUNDED"],
    });

    expect(endpoint).toEqual({
      id: "WH-1",
      url: "https://app.example.com/normalized",
      events: ["PAYMENT.CAPTURE.COMPLETED"],
      createdAt: "2026-01-01T00:00:00Z",
    });
  });

  it("reads an endpoint PayPal restated with no event types as subscribed to none", async () => {
    replyWith({ id: "WH-1", url: "https://app.example.com/hook" });

    const endpoint = await updatePayPalWebhookEndpoint("TOKEN-A", "WH-1", {
      url: "https://app.example.com/hook",
    });

    expect(endpoint.events).toEqual([]);
  });

  it("refuses an answer with no endpoint id rather than storing undefined", async () => {
    replyWith({ url: "https://app.example.com/hook" });

    await expect(
      updatePayPalWebhookEndpoint("TOKEN-A", "WH-1", {
        url: "https://app.example.com/hook",
      }),
    ).rejects.toThrow(PayPalApiError);
  });

  it("escapes the webhook id", async () => {
    replyWith(RESTATED);

    await updatePayPalWebhookEndpoint("TOKEN-A", "WH/../secret", {
      url: "https://app.example.com/hook",
    });

    expect(only().path).toBe("/v1/notifications/webhooks/WH%2F..%2Fsecret");
  });
});

describe("deletePayPalWebhookEndpoint", () => {
  it("DELETEs the endpoint and sends no idempotency key (not a POST)", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    await deletePayPalWebhookEndpoint("TOKEN-A", "WH-DEL");

    expect(only().method).toBe("DELETE");
    expect(only().path).toBe("/v1/notifications/webhooks/WH-DEL");
    expect(only().headers["PayPal-Request-Id"]).toBeUndefined();
  });

  it("treats an already-gone endpoint (404) as deleted", async () => {
    replyWith({ name: "RESOURCE_NOT_FOUND" }, 404);
    // Cleaning up an orphaned tunnel endpoint must not fail because PayPal
    // already dropped it.
    await expect(
      deletePayPalWebhookEndpoint("TOKEN-A", "WH-GONE"),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("still fails on a real error", async () => {
    replyWith({ name: "NOT_AUTHORIZED" }, 403);
    await expect(
      deletePayPalWebhookEndpoint("TOKEN-A", "WH-FORBIDDEN"),
    ).rejects.toThrow(PayPalApiError);
  });

  it("escapes the webhook id", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    await deletePayPalWebhookEndpoint("TOKEN-A", "WH/../secret");
    expect(only().path).toBe("/v1/notifications/webhooks/WH%2F..%2Fsecret");
  });
});
