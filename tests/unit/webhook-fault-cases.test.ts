/**
 * The Test Lab fault cases (#359), end to end through the Server Action: what
 * reaches the developer's handler, what PayPal Emulator records, and what the response
 * console says about it.
 *
 * Asserted at the stubbed handler and against the emulator's real signing
 * key, because the acceptance criteria are about what a handler can PROVE:
 * that a tampered or forged delivery fails the same self-verification PayPal
 * documents, that a stale one still verifies, that a dropped one never
 * arrives, and that a timed-out one is cut off at the chosen deadline.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";
import { hangUntilAborted, recordFetch } from "../support/fetch-recorder";
import { WEBHOOK_EVENTS } from "@/types";
import type * as SandboxActions from "@/app/actions/sandbox";
import type * as SignatureModule from "@/lib/emulator/signature";
import type * as StoreModule from "@/lib/webhook-store";
import type * as EventsModule from "@/lib/emulator/events";
import type * as SalesModule from "@/lib/emulator/sales";
import type * as WireModule from "@/lib/emulator/wire";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

tempDataDir("webhook-fault-cases", {
  environment: "offline",
  credentials: false,
});

const FORWARD_URL = "http://127.0.0.1:59998/hooks";

let sandbox: typeof SandboxActions;
let signature: typeof SignatureModule;
let store: typeof StoreModule;
let events: typeof EventsModule;
let sales: typeof SalesModule;
let wire: typeof WireModule;

// Deferred, as every data-dir test here is: tempDataDir above must point
// PAYPAL_EMULATOR_DATA_DIR at the throwaway directory before these modules first read
// it, so the signing key and the database land there and not in the repo.
beforeAll(async () => {
  process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
  sandbox = await import("@/app/actions/sandbox");
  signature = await import("@/lib/emulator/signature");
  store = await import("@/lib/webhook-store");
  events = await import("@/lib/emulator/events");
  sales = await import("@/lib/emulator/sales");
  wire = await import("@/lib/emulator/wire");
});

afterAll(() => {
  delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A capture: it carries `resource.amount`, so tampering changes money. */
const EVENT = WEBHOOK_EVENTS.CAPTURE_COMPLETED;

function fire(mode: SandboxActions.MockDelivery) {
  return sandbox.sandboxFireMockWebhook(EVENT, undefined, mode);
}

/** Whether the delivery verifies the way PayPal's self-verification does. */
function verifies(headers: Record<string, string>, body: string): boolean {
  return signature.verifyCertDelivery({
    transmissionId: headers["paypal-transmission-id"] ?? "",
    transmissionTime: headers["paypal-transmission-time"] ?? "",
    transmissionSig: headers["paypal-transmission-sig"] ?? "",
    webhookId: headers["x-paypal-emulator-webhook-id"] ?? "",
    rawBody: body,
  });
}

async function storedRow(eventId: string | undefined) {
  const row = await store.getEvent(eventId ?? "");
  if (!row) throw new Error(`PayPal Emulator stored no row for ${eventId}`);
  return row;
}

describe("a forged delivery reaches the handler, fails verification, and a refusal passes", () => {
  it.each(["tampered-body", "invalid-signature"] as const)(
    "%s",
    async (mode) => {
      const calls = recordFetch(() => new Response(null, { status: 401 }));
      const result = await fire({ mode });

      expect(calls).toHaveLength(1);
      const sent = at(calls, 0);
      // What a by-the-docs handler checks, and it must come out false.
      expect(verifies(sent.headers, sent.body ?? "")).toBe(false);
      expect(sent.headers["x-paypal-emulator-signature-verification"]).toBe(
        "failed",
      );
      expect(sent.headers["x-paypal-emulator-test-case"]).toBe(mode);
      expect(sent.headers["x-paypal-emulator-mock"]).toBe("1");

      // The handler refused it, which is the pass.
      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(401);

      // Recorded as the failure it is, never applied, and named as a test.
      const row = await storedRow(result.meta?.eventId);
      expect(row.faultCase).toBe(mode);
      expect(row.verification).toBe("failed");
      expect(row.forwardBlockReason).toBe("signature-failed");
      expect(row.processed).toBe(false);
      expect(row.rawBody).toBe(sent.body);
      expect(row.attempts).toHaveLength(1);
    },
  );

  it.each(["tampered-body", "invalid-signature"] as const)(
    "%s accepted by the handler is reported as the failure",
    async (mode) => {
      recordFetch(() => new Response(null, { status: 200 }));
      const result = await fire({ mode });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(
        /accepted a delivery whose signature does not verify/,
      );
    },
  );

  // Both money shapes the emulator sends: the Payments v2 `amount.value` of
  // a capture, and the v1 `amount.total` every subscription sale carries.
  it.each([
    ["value", WEBHOOK_EVENTS.CAPTURE_COMPLETED, undefined],
    [
      "total",
      WEBHOOK_EVENTS.SALE_COMPLETED,
      {
        id: "I-TAMPERV1",
        type: "subscription",
        amount: 29,
        currency: "USD",
      } as const,
    ],
  ] as const)(
    "tampers amount.%s of %s only after signing: the original still verifies",
    async (field, eventType, resource) => {
      const calls = recordFetch(() => new Response(null, { status: 400 }));
      await sandbox.sandboxFireMockWebhook(eventType, resource, {
        mode: "tampered-body",
      });
      const sent = at(calls, 0);
      const body = JSON.parse(sent.body ?? "{}") as {
        resource: { amount: Record<string, string> };
      };
      const tampered = body.resource.amount[field] ?? "";
      // The money changed, never the summary: 25.00 became 125.00.
      expect(tampered).toMatch(/^1\d+\.\d{2}$/);
      // Undo the change: the signature was made over exactly this, so the
      // failure above is the tampering and nothing else.
      const original = JSON.stringify({
        ...body,
        resource: {
          ...body.resource,
          amount: { ...body.resource.amount, [field]: tampered.slice(1) },
        },
      });
      expect(verifies(sent.headers, original)).toBe(true);
    },
  );
});

describe("stale-timestamp", () => {
  it("sends a VALID signature over a transmission time an hour old", async () => {
    const calls = recordFetch(() => new Response(null, { status: 200 }));
    const before = Date.now();
    const result = await fire({ mode: "stale-timestamp" });

    const sent = at(calls, 0);
    expect(verifies(sent.headers, sent.body ?? "")).toBe(true);
    const age =
      before - Date.parse(sent.headers["paypal-transmission-time"] ?? "");
    // An hour, give or take the time the action itself took.
    expect(age).toBeGreaterThan(59 * 60 * 1000);
    expect(age).toBeLessThanOrEqual(60 * 60 * 1000);
    expect(sent.headers["x-paypal-emulator-signature-verification"]).toBe(
      "paypal-emulator-signed",
    );

    expect(result.success).toBe(true);
    const row = await storedRow(result.meta?.eventId);
    expect(row.faultCase).toBe("stale-timestamp");
    expect(row.verification).toBe("paypal-emulator-signed");
    expect(row.forwardBlockReason).toBeNull();
    expect(row.processed).toBe(true);
  });
});

describe("dropped", () => {
  it("records the event and makes no HTTP request at all", async () => {
    const calls = recordFetch(() => new Response(null, { status: 200 }));
    const result = await fire({ mode: "dropped" });

    expect(calls).toHaveLength(0);
    expect(result.success).toBe(true);
    expect(JSON.stringify(result.responseBody)).toMatch(
      /no HTTP delivery was attempted/,
    );

    const row = await storedRow(result.meta?.eventId);
    expect(row.faultCase).toBe("dropped");
    expect(row.attempts).toEqual([]);
    expect(row.forwarded).toBe(false);
    // The headers it WOULD have carried, validly signed, so a Resend or
    // Retry of the missing event is a genuine delivery.
    expect(verifies(row.headers, row.rawBody)).toBe(true);
  });
});

describe("receiver-timeout", () => {
  it("aborts at the chosen deadline and records the timeout", async () => {
    let abortedAt = 0;
    const calls = recordFetch(({ signal }) =>
      hangUntilAborted(signal!, () => (abortedAt = Date.now())),
    );
    const started = Date.now();
    const result = await fire({ mode: "receiver-timeout", timeoutSeconds: 1 });

    expect(calls).toHaveLength(1);
    // Cut off at one second, not left to the ordinary five.
    expect(abortedAt - started).toBeGreaterThanOrEqual(1_000);
    expect(abortedAt - started).toBeLessThan(4_000);

    expect(result.success).toBe(true);
    expect(JSON.stringify(result.responseBody)).toMatch(
      /did not answer within 1s/,
    );
    const row = await storedRow(result.meta?.eventId);
    expect(row.faultCase).toBe("receiver-timeout");
    expect(at(row.attempts, 0).status).toBeNull();
    expect(at(row.attempts, 0).error).toBe("Request timed out after 1s");
  });

  it("says no timeout happened when the handler answers in time", async () => {
    recordFetch(() => new Response(null, { status: 200 }));
    const result = await fire({ mode: "receiver-timeout", timeoutSeconds: 3 });
    expect(result.success).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(JSON.stringify(result.responseBody)).toMatch(
      /inside the 3s deadline, so no timeout happened/,
    );
  });

  it("still reports an app that is not running as not running", async () => {
    // A refused connection is not the timeout under test: the developer has
    // to start their app, and the console must say so.
    recordFetch(() => {
      throw new TypeError("fetch failed");
    });
    const result = await fire({ mode: "receiver-timeout", timeoutSeconds: 2 });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/did not answer that delivery/);
  });
});

describe("fault tests stay out of the handler's record", () => {
  it("are excluded from coverage totals", async () => {
    recordFetch(() => new Response(null, { status: 401 }));
    const before = (await store.getCoverageStats()).find(
      (s) => s.type === EVENT,
    );
    await fire({ mode: "tampered-body" });
    const after = (await store.getCoverageStats()).find(
      (s) => s.type === EVENT,
    );
    // Seen, because PayPal Emulator holds it; never counted as a handler outcome.
    expect(after?.seen).toBe((before?.seen ?? 0) + 1);
    expect(after?.total ?? 0).toBe(before?.total ?? 0);
    expect(after?.attempted ?? 0).toBe(before?.attempted ?? 0);
  });
});

/**
 * The emulator's sales ledger is the PAYMENT.SALE.* deliveries in the feed
 * (lib/emulator/sales.ts), so a forged sale stored there for inspection must
 * not become a payment, and a forged refund must not take one back.
 */
describe("a forged subscription sale stays out of the sales ledger", () => {
  it("is in the feed as a test, and never a payment or a refund", async () => {
    recordFetch(() => new Response(null, { status: 401 }));
    const SUB = "I-FAULTLEDGER";
    const subscription = {
      id: SUB,
      type: "subscription",
      amount: 29,
      currency: "USD",
    } as const;

    // The one real sale the handler received.
    await events.emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
      ...subscription,
      saleSequence: 1,
    });
    // Forged: a second sale that never happened, and a refund of the real one.
    const forgedSale = await sandbox.sandboxFireMockWebhook(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      { ...subscription, saleSequence: 2 },
      { mode: "tampered-body" },
    );
    const forgedRefund = await sandbox.sandboxFireMockWebhook(
      WEBHOOK_EVENTS.SALE_REFUNDED,
      { ...subscription, saleId: wire.saleIdFor(SUB, 1) },
      { mode: "invalid-signature" },
    );
    // A genuine refund of the forged sale: only the forged sale could make
    // it part of the ledger.
    await events.emitWebhook(WEBHOOK_EVENTS.SALE_REFUNDED, {
      ...subscription,
      saleId: wire.saleIdFor(SUB, 2),
    });

    expect((await storedRow(forgedSale.meta?.eventId)).faultCase).toBe(
      "tampered-body",
    );
    expect((await storedRow(forgedRefund.meta?.eventId)).faultCase).toBe(
      "invalid-signature",
    );

    expect(await sales.recordedSales(SUB)).toEqual([
      expect.objectContaining({
        saleId: wire.saleIdFor(SUB, 1),
        amount: 29,
        refunded: 0,
      }),
    ]);
    // Neither forgery, nor the refund that only the forged sale could match:
    // the sale query and the refund query each skip a failed signature.
    const ledger = await store.getSubscriptionSaleDeliveries(SUB);
    expect(ledger.map((d) => d.type)).toEqual([WEBHOOK_EVENTS.SALE_COMPLETED]);
  });
});

/**
 * A subscription stored with no stated price (#881) has no amount for a
 * payment event to carry, so the Test Lab refuses one rather than giving it
 * the stand-in amount; its own BILLING.SUBSCRIPTION.* events still fire.
 */
describe("a subscription with no known price in the Test Lab (#881)", () => {
  const unpriced = { id: "I-UNPRICED881", type: "subscription" } as const;

  it.each([
    ["a sale", WEBHOOK_EVENTS.SALE_COMPLETED, undefined],
    ["a refund", WEBHOOK_EVENTS.SALE_REFUNDED, undefined],
    [
      "a sale second in an out-of-order pair",
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      {
        mode: "out-of-order",
        secondEventType: WEBHOOK_EVENTS.SALE_COMPLETED,
      } as const,
    ],
  ])(
    "boundary, %s is refused and nothing is sent",
    async (_name, type, mode) => {
      const calls = recordFetch(() => new Response(null, { status: 200 }));
      const result = await sandbox.sandboxFireMockWebhook(type, unpriced, mode);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/does not know this subscription's price/);
      expect(calls).toHaveLength(0);
    },
  );

  it("happy path, its subscription event still fires, stating no price", async () => {
    const calls = recordFetch(() => new Response(null, { status: 200 }));
    const result = await sandbox.sandboxFireMockWebhook(
      WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
      unpriced,
    );
    expect(result.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(at(calls, 0).body).not.toContain("last_payment");
  });

  it("boundary, an amount the caller sends for a row stored unpriced is refused", async () => {
    // Deferred like every data-dir import here (see beforeAll above).
    const { upsertSubscriber } = await import("@/lib/sync-store");
    await upsertSubscriber({
      id: "I-STOREDUNPRICED",
      planId: "P-TIERED",
      planName: "Tiered",
      email: "stored@example.com",
      status: "ACTIVE",
      nextBillingDate: "2026-07-01",
      price: null,
      createdAt: "2026-06-01T00:00:00Z",
    });
    const calls = recordFetch(() => new Response(null, { status: 200 }));
    const result = await sandbox.sandboxFireMockWebhook(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      {
        id: "I-STOREDUNPRICED",
        type: "subscription",
        amount: 99,
        currency: "USD",
      },
    );
    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("boundary, an amount with no currency is no price", async () => {
    const calls = recordFetch(() => new Response(null, { status: 200 }));
    const result = await sandbox.sandboxFireMockWebhook(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      { ...unpriced, amount: 99 },
    );
    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
