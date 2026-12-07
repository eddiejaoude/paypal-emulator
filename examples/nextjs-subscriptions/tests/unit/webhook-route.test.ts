import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "../../src/app/api/webhooks/paypal/route";
import {
  loadStore,
  recordNewSubscription,
  type StoredSubscription,
} from "../../src/lib/store";

const SUBSCRIPTION_ID = "I-TESTSUB0001";
let nextEventId = 1;
let dataDir = "";

function subscriptionEvent(
  eventType: string,
  resource: Record<string, unknown> = {},
) {
  return {
    id: `WH-${nextEventId++}`,
    event_type: eventType,
    resource: { id: SUBSCRIPTION_ID, status: "ACTIVE", ...resource },
  };
}

function saleEvent(saleId: string, eventId = `WH-${nextEventId++}`) {
  return {
    id: eventId,
    event_type: "PAYMENT.SALE.COMPLETED",
    resource: {
      id: saleId,
      state: "completed",
      amount: { total: "20.00", currency: "USD" },
      billing_agreement_id: SUBSCRIPTION_ID,
      create_time: "2026-12-01T10:00:00Z",
    },
  };
}

function refundEvent(eventType: string, saleId: string) {
  return {
    id: `WH-${nextEventId++}`,
    event_type: eventType,
    resource: {
      id: `REF-${saleId}`,
      state: "completed",
      amount: { total: "20.00", currency: "USD" },
      sale_id: saleId,
    },
  };
}

function delivery(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1:2996/api/webhooks/paypal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": "http://localhost:2999/certs/emulator",
      "paypal-transmission-id": "transmission-1",
      "paypal-transmission-sig": "signature",
      "paypal-transmission-time": "2026-11-01T12:00:00Z",
      "x-paypal-emulator-webhook-id": "WH-EMULATOR",
      "x-paypal-emulator-forwarded": "1",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** PayPal Emulator answering the token exchange and the signature check. */
function verifier(status: "SUCCESS" | "FAILURE" = "SUCCESS") {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation((input) =>
      Promise.resolve(
        String(input).endsWith("/v1/oauth2/token")
          ? Response.json({ access_token: "token", expires_in: 3_600 })
          : Response.json({ verification_status: status }),
      ),
    );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function deliver(body: unknown): Promise<number> {
  return (await POST(delivery(body))).status;
}

async function stored(): Promise<StoredSubscription> {
  const subscription = (await loadStore()).subscriptions[SUBSCRIPTION_ID];
  if (!subscription) throw new Error("The subscription was not stored.");
  return subscription;
}

describe("subscription webhook handler", () => {
  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "nextjs-subscriptions-"));
    vi.stubEnv("DEMO_DATA_DIR", dataDir);
    vi.stubEnv("PAYPAL_API_BASE", "http://127.0.0.1:2999/api/paypal");
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "");
    // A fresh credential per test keeps the token cache from carrying over.
    vi.stubEnv("PAYPAL_CLIENT_ID", `client-${nextEventId}`);
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await recordNewSubscription({
      id: SUBSCRIPTION_ID,
      planId: "P-OFFLINE-PRO_MONTHLY-USD",
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("grants access on BILLING.SUBSCRIPTION.ACTIVATED", async () => {
    const fetchMock = verifier();
    expect((await stored()).access).toBe("pending");

    expect(
      await deliver(subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED")),
    ).toBe(204);

    expect((await stored()).access).toBe("granted");
    // Verified through PayPal Emulator before anything was applied.
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      "http://127.0.0.1:2999/api/paypal/v1/oauth2/token",
      "http://127.0.0.1:2999/api/paypal/v1/notifications/verify-webhook-signature",
    ]);
  });

  it("verifies the delivery's raw bytes, not a re-serialized event", async () => {
    const fetchMock = verifier();
    const raw =
      '{\n  "event_type": "BILLING.SUBSCRIPTION.ACTIVATED",\n  "id": "WH-RAW",\n  "resource": {"id": "I-TESTSUB0001"}\n}';

    expect(await deliver(raw)).toBe(204);

    const sent = String(fetchMock.mock.calls[1]?.[1]?.body);
    expect(sent.endsWith(`"webhook_event":${raw}}`)).toBe(true);
    const signed = JSON.parse(sent) as Record<string, unknown>;
    expect(signed).toMatchObject({
      auth_algo: "SHA256withRSA",
      cert_url: "http://localhost:2999/certs/emulator",
      transmission_id: "transmission-1",
      transmission_sig: "signature",
      transmission_time: "2026-11-01T12:00:00Z",
      webhook_id: "WH-EMULATOR",
    });
    expect((await stored()).access).toBe("granted");
  });

  it("answers 503 and changes nothing when PayPal could not be asked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed")),
    );
    const before = await loadStore();

    const response = await POST(
      delivery(subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED")),
    );

    expect(response.status).toBe(503);
    expect(await loadStore()).toEqual(before);
  });

  it("resolves PAYMENT.SALE.COMPLETED through billing_agreement_id and records each sale in order", async () => {
    verifier();
    for (const sale of ["SALE-1", "SALE-2", "SALE-3"]) {
      expect(await deliver(saleEvent(sale))).toBe(204);
    }

    const subscription = await stored();
    expect(subscription.access).toBe("granted");
    expect(subscription.sales).toEqual(
      ["SALE-1", "SALE-2", "SALE-3"].map((id) => ({
        id,
        amount: "20.00",
        currency: "USD",
        billedAt: "2026-12-01T10:00:00Z",
        reversal: null,
      })),
    );
  });

  it("records a replayed PAYMENT.SALE.COMPLETED once, by event id and by sale id", async () => {
    verifier();
    const first = saleEvent("SALE-1");
    expect(await deliver(first)).toBe(204);
    // The same delivery again, as PayPal retries it.
    expect(await deliver(first)).toBe(204);
    // A different event naming the same sale.
    expect(await deliver(saleEvent("SALE-1"))).toBe(204);

    const subscription = await stored();
    expect(subscription.sales.map((sale) => sale.id)).toEqual(["SALE-1"]);
    expect(subscription.events[0]?.summary).toBe(
      "Already recorded: this delivery repeats one the app has, so nothing changed.",
    );
  });

  it("marks the account past due on BILLING.SUBSCRIPTION.PAYMENT.FAILED", async () => {
    verifier();
    await deliver(subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED"));
    await deliver(
      subscriptionEvent("BILLING.SUBSCRIPTION.PAYMENT.FAILED", {
        status: "SUSPENDED",
        billing_info: {
          outstanding_balance: { currency_code: "USD", value: "20.00" },
        },
      }),
    );

    const subscription = await stored();
    expect(subscription.access).toBe("past_due");
    expect(subscription.events[0]?.summary).toBe(
      "Past due: a payment failed and PayPal is retrying. 20.00 USD is outstanding.",
    );
  });

  it("revokes access on SUSPENDED, and a later payment restores it", async () => {
    verifier();
    await deliver(subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED"));
    await deliver(subscriptionEvent("BILLING.SUBSCRIPTION.SUSPENDED"));
    expect((await stored()).access).toBe("revoked");

    // A failure after the suspension does not hand access back as past due.
    await deliver(subscriptionEvent("BILLING.SUBSCRIPTION.PAYMENT.FAILED"));
    expect((await stored()).access).toBe("revoked");

    await deliver(saleEvent("SALE-OUTSTANDING"));
    expect((await stored()).access).toBe("granted");
  });

  it.each(["BILLING.SUBSCRIPTION.CANCELLED", "BILLING.SUBSCRIPTION.EXPIRED"])(
    "revokes access for good on %s",
    async (eventType) => {
      verifier();
      await deliver(subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED"));
      await deliver(subscriptionEvent(eventType));
      expect(await stored()).toMatchObject({ access: "revoked", ended: true });

      // An ended subscription records a late payment but stays revoked.
      await deliver(saleEvent("SALE-LATE"));
      const subscription = await stored();
      expect(subscription.access).toBe("revoked");
      expect(subscription.sales.map((sale) => sale.id)).toEqual(["SALE-LATE"]);
    },
  );

  it.each([
    [
      "PAYMENT.SALE.REFUNDED",
      "refunded",
      "20.00 USD of payment SALE-1 was refunded.",
    ],
    [
      "PAYMENT.SALE.REVERSED",
      "reversed",
      "PayPal reversed 20.00 USD of payment SALE-1.",
    ],
  ])(
    "resolves %s through the recorded sale_id",
    async (eventType, reversal, summary) => {
      verifier();
      await deliver(saleEvent("SALE-1"));
      expect(await deliver(refundEvent(eventType, "SALE-1"))).toBe(204);

      const subscription = await stored();
      expect(subscription.sales[0]?.reversal).toBe(reversal);
      expect(subscription.access).toBe("granted");
      expect(subscription.events[0]).toMatchObject({
        type: eventType,
        summary,
      });
    },
  );

  it("acknowledges an event type it does not handle, and logs it", async () => {
    verifier();
    const before = await loadStore();

    expect(
      await deliver(subscriptionEvent("BILLING.SUBSCRIPTION.CREATED")),
    ).toBe(204);

    expect(await loadStore()).toEqual(before);
    expect(console.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "paypal_webhook_ignored",
        eventType: "BILLING.SUBSCRIPTION.CREATED",
        reason: "unhandled_event_type",
      }),
    );
  });

  it("acknowledges an event for a subscription this app did not create", async () => {
    verifier();
    const before = await loadStore();

    expect(
      await deliver({
        id: "WH-OTHER",
        event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
        resource: { id: "I-SOMEONEELSE" },
      }),
    ).toBe(204);

    expect(await loadStore()).toEqual(before);
    expect(console.info).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "unknown_subscription" }),
    );
  });

  describe("a subscription id of __proto__", () => {
    // A regression writes onto Object.prototype, which every later test in
    // this file would inherit, so undo it whatever the outcome.
    afterEach(() => {
      Reflect.deleteProperty(Object.prototype, "access");
      Reflect.deleteProperty(Object.prototype, "ended");
    });

    it.each([
      ["BILLING.SUBSCRIPTION.ACTIVATED", { id: "__proto__" }],
      ["BILLING.SUBSCRIPTION.CANCELLED", { id: "__proto__" }],
      [
        "PAYMENT.SALE.COMPLETED",
        {
          id: "SALE-PROTO",
          amount: { total: "20.00", currency: "USD" },
          billing_agreement_id: "__proto__",
        },
      ],
    ])(
      "finds no subscription on a verified %s, and writes nothing to Object.prototype",
      async (eventType, resource) => {
        verifier();
        const before = await loadStore();

        expect(
          await deliver({ id: "WH-PROTO", event_type: eventType, resource }),
        ).toBe(204);

        expect(await loadStore()).toEqual(before);
        expect(console.info).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "unknown_subscription" }),
        );
        const plain: Record<string, unknown> = {};
        expect(plain.access).toBeUndefined();
        expect(plain.ended).toBeUndefined();
      },
    );

    it("is stored as an ordinary key when PayPal returns it as a new subscription's id", async () => {
      verifier();
      await recordNewSubscription({
        id: "__proto__",
        planId: "P-OFFLINE-PRO_MONTHLY-USD",
      });

      // The file on disk keeps its shape: one entry per subscription id.
      const file = JSON.parse(
        readFileSync(join(dataDir, "subscriptions.json"), "utf8"),
      ) as { subscriptions: Record<string, unknown> };
      expect(Object.keys(file.subscriptions)).toEqual([
        SUBSCRIPTION_ID,
        "__proto__",
      ]);

      expect(
        await deliver(
          subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED", {
            id: "__proto__",
          }),
        ),
      ).toBe(204);

      const store = await loadStore();
      expect(Object.hasOwn(store.subscriptions, "__proto__")).toBe(true);
      expect(store.subscriptions["__proto__"]).toMatchObject({
        id: "__proto__",
        access: "granted",
      });
      expect(store.currentSubscriptionId).toBe("__proto__");
      expect(({} as Record<string, unknown>).access).toBeUndefined();
    });

    it("is stored as an own key when it is the first subscription, before any file exists", async () => {
      rmSync(join(dataDir, "subscriptions.json"));
      await recordNewSubscription({
        id: "__proto__",
        planId: "P-OFFLINE-PRO_MONTHLY-USD",
      });

      const store = await loadStore();
      expect(Object.keys(store.subscriptions)).toEqual(["__proto__"]);
      expect(Object.hasOwn(store.subscriptions, "__proto__")).toBe(true);
      expect(store.currentSubscriptionId).toBe("__proto__");
    });
  });

  it("answers 401 and changes nothing when the signature does not verify", async () => {
    verifier("FAILURE");
    const before = await loadStore();

    const response = await POST(
      delivery(subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED")),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: "The PayPal signature was not valid.",
    });
    expect(await loadStore()).toEqual(before);
  });

  it("answers 401 without calling PayPal when signature headers are missing", async () => {
    const fetchMock = verifier();
    const before = await loadStore();

    const response = await POST(
      delivery(subscriptionEvent("BILLING.SUBSCRIPTION.ACTIVATED"), {
        "paypal-transmission-sig": "",
        "x-paypal-emulator-webhook-id": "",
      }),
    );

    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await loadStore()).toEqual(before);
    expect(console.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "verification",
        missingSignatureMetadata: [
          "paypal-transmission-sig",
          "PAYPAL_WEBHOOK_ID or x-paypal-emulator-webhook-id",
        ],
      }),
    );
  });

  it("answers 400 to a body that is not JSON", async () => {
    const fetchMock = verifier();

    const response = await POST(delivery('{"id":"WH-1",'));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      message: "The webhook body is not valid JSON.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
