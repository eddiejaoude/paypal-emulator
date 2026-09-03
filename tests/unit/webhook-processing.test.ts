/**
 * Webhook event → local state (lib/webhook-processing.ts).
 *
 * One implementation serves the tunnel route and the poller, so this is the
 * only place a subscription's mirrored status changes on a delivery. Every
 * transition is pinned, including the deliberate NON-transition: a
 * BILLING.SUBSCRIPTION.PAYMENT.FAILED does not suspend — PayPal retries per
 * the plan and emits SUSPENDED itself if it gives up. And because both
 * callers swallow errors, a malformed body must be a no-op here rather than a
 * throw that hides the next bug.
 *
 * Runs against a real SQLite file in a temp dir (same harness as
 * offline-seed-preserves-events.test.ts): the guarantee is about what lands
 * in the subscribers table, so it is tested there.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { WEBHOOK_EVENTS } from "@/types";
import type { Subscriber } from "@/types";

const dir = mkdtempSync(`${tmpdir()}/studio-webhook-processing-`);
process.env.STUDIO_DATA_DIR = dir;
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

// Import AFTER the env var is set — lib/db resolves its path at module load.
const processing = import("@/lib/webhook-processing");
const store = import("@/lib/sync-store");

let counter = 0;
function subscriptionId(): string {
  return `I-PROC-${process.pid}-${++counter}`;
}

/** A subscription resource as BILLING.SUBSCRIPTION.* events carry it. */
function subscriptionResource(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    status: "ACTIVE",
    plan_id: "P-BASIC",
    plan: { name: "Basic" },
    create_time: "2026-09-01T09:00:00Z",
    subscriber: { email_address: "buyer@example.com" },
    billing_info: {
      next_billing_time: "2026-10-01T09:00:00Z",
      last_payment: { amount: { value: "9.99", currency_code: "USD" } },
    },
    ...overrides,
  };
}

function body(resource: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: `WH-${counter}`,
    event_type: "IGNORED-BY-PROCESSOR",
    resource,
    ...extra,
  });
}

async function seed(overrides: Partial<Subscriber> = {}): Promise<Subscriber> {
  const { upsertSubscriber } = await store;
  const sub: Subscriber = {
    id: subscriptionId(),
    planId: "P-BASIC",
    planName: "Basic",
    email: "buyer@example.com",
    status: "ACTIVE",
    nextBillingDate: "2026-10-01T09:00:00Z",
    amount: 9.99,
    currency: "USD",
    createdAt: "2026-09-01T09:00:00Z",
    ...overrides,
  };
  await upsertSubscriber(sub);
  return sub;
}

async function read(id: string): Promise<Subscriber | null> {
  const { getSubscriberById } = await store;
  return getSubscriberById(id);
}

async function deliver(eventType: string, rawBody: string): Promise<void> {
  const { processWebhookEvent } = await processing;
  await processWebhookEvent(eventType, rawBody);
}

/** Every subscriber row, so "nothing changed" can be asserted table-wide. */
async function snapshot(): Promise<string> {
  const { getSubscribers } = await store;
  const rows = await getSubscribers(-1);
  return JSON.stringify(rows.sort((a, b) => a.id.localeCompare(b.id)));
}

beforeAll(async () => {
  await processing;
  await store;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("BILLING.SUBSCRIPTION.ACTIVATED", () => {
  it("creates the subscriber from the resource, ACTIVE", async () => {
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(subscriptionResource(id)),
    );
    const sub = await read(id);
    expect(sub).toMatchObject({
      id,
      status: "ACTIVE",
      planId: "P-BASIC",
      planName: "Basic",
      email: "buyer@example.com",
      nextBillingDate: "2026-10-01T09:00:00Z",
      amount: 9.99,
      currency: "USD",
      createdAt: "2026-09-01T09:00:00Z",
    });
  });

  it("re-activates a subscriber that was SUSPENDED", async () => {
    const sub = await seed({ status: "SUSPENDED" });
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(subscriptionResource(sub.id)),
    );
    expect((await read(sub.id))?.status).toBe("ACTIVE");
  });

  it("fills sensible defaults when optional fields are absent", async () => {
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body({ id, plan_id: "P-BARE" }),
    );
    const sub = await read(id);
    expect(sub).toMatchObject({
      id,
      status: "ACTIVE",
      planId: "P-BARE",
      // No plan.name → the id stands in.
      planName: "P-BARE",
      email: "",
      nextBillingDate: "—",
      amount: 0,
      currency: "USD",
    });
    expect(Number.isNaN(Date.parse(sub!.createdAt))).toBe(false);
  });
});

describe("BILLING.SUBSCRIPTION.UPDATED (revise)", () => {
  it("re-maps the plan, name, amount and currency; leaves status alone", async () => {
    const sub = await seed({ status: "SUSPENDED" });
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
      body(
        subscriptionResource(sub.id, {
          plan_id: "P-PRO",
          plan: { name: "Pro" },
          billing_info: {
            last_payment: { amount: { value: "29.00", currency_code: "EUR" } },
          },
        }),
      ),
    );
    expect(await read(sub.id)).toMatchObject({
      planId: "P-PRO",
      planName: "Pro",
      amount: 29,
      currency: "EUR",
      status: "SUSPENDED",
      email: sub.email,
    });
  });

  it("does nothing when the resource carries no plan_id", async () => {
    const sub = await seed();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
      body(
        subscriptionResource(sub.id, { plan_id: undefined, plan: undefined }),
      ),
    );
    expect(await read(sub.id)).toEqual(sub);
  });

  it("does not create a subscriber it has never seen", async () => {
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
      body(subscriptionResource(id)),
    );
    expect(await read(id)).toBeNull();
  });
});

describe("BILLING.SUBSCRIPTION.CANCELLED / SUSPENDED / EXPIRED", () => {
  it("CANCELLED sets the status and touches nothing else", async () => {
    const sub = await seed();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
      body(subscriptionResource(sub.id, { status: "CANCELLED" })),
    );
    expect(await read(sub.id)).toEqual({ ...sub, status: "CANCELLED" });
  });

  it("SUSPENDED sets the status and touches nothing else", async () => {
    const sub = await seed();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
      body(subscriptionResource(sub.id, { status: "SUSPENDED" })),
    );
    expect(await read(sub.id)).toEqual({ ...sub, status: "SUSPENDED" });
  });

  it("EXPIRED ends the subscription — the term ran out", async () => {
    // Before #5 this event had no rule at all, so a subscription whose term
    // had ended kept reading ACTIVE and its access never lapsed.
    const sub = await seed();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED,
      body(subscriptionResource(sub.id, { status: "EXPIRED" })),
    );
    expect(await read(sub.id)).toEqual({ ...sub, status: "EXPIRED" });
  });

  it("trusts the event type, not the resource's status field", async () => {
    // A CANCELLED event whose resource still says ACTIVE (PayPal's payload
    // and event can lag one another) still cancels.
    const sub = await seed();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
      body(subscriptionResource(sub.id, { status: "ACTIVE" })),
    );
    expect((await read(sub.id))?.status).toBe("CANCELLED");
  });

  it("neither creates a row for an unknown subscription", async () => {
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
      body(subscriptionResource(id)),
    );
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
      body(subscriptionResource(id)),
    );
    expect(await read(id)).toBeNull();
  });
});

describe("BILLING.SUBSCRIPTION.PAYMENT.FAILED does not suspend", () => {
  it("mirrors the resource's real status — ACTIVE stays ACTIVE", async () => {
    const sub = await seed();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
      body(subscriptionResource(sub.id, { status: "ACTIVE" })),
    );
    expect(await read(sub.id)).toEqual(sub);
  });

  it("mirrors SUSPENDED only when PayPal itself says the subscription is suspended", async () => {
    const sub = await seed();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
      body(subscriptionResource(sub.id, { status: "SUSPENDED" })),
    );
    expect((await read(sub.id))?.status).toBe("SUSPENDED");
  });

  it("mirrors every other documented status PayPal can report", async () => {
    for (const status of [
      "APPROVAL_PENDING",
      "APPROVED",
      "CANCELLED",
      "EXPIRED",
    ]) {
      const sub = await seed();
      await deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
        body(subscriptionResource(sub.id, { status })),
      );
      expect((await read(sub.id))?.status, status).toBe(status);
    }
  });

  it("leaves a known status alone when PayPal reports one Studio cannot read", async () => {
    // The status is parsed, so an unreadable one is UNKNOWN — but a failed
    // payment never contested the status Studio already had, so overwriting
    // ACTIVE with UNKNOWN would lose information the event did not carry.
    const sub = await seed();
    for (const status of ["FAILED", "PENDING", "", undefined, 42]) {
      await deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
        body(subscriptionResource(sub.id, { status })),
      );
      expect(await read(sub.id), String(status)).toEqual(sub);
    }
  });
});

describe("PAYMENT.SALE.COMPLETED (subscription billing)", () => {
  it("marks the subscription in billing_agreement_id ACTIVE", async () => {
    const sub = await seed({ status: "SUSPENDED" });
    await deliver(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      body({
        id: "SALE-1",
        state: "completed",
        billing_agreement_id: sub.id,
        amount: { total: "9.99", currency: "USD" },
      }),
    );
    expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });
  });

  it("does nothing for a one-off sale with no billing_agreement_id", async () => {
    const before = await snapshot();
    await deliver(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      body({ id: "SALE-2", state: "completed" }),
    );
    expect(await snapshot()).toBe(before);
  });
});

describe("events outside the processor's remit", () => {
  it("ignores subscription event types it has no rule for", async () => {
    const sub = await seed();
    for (const eventType of [
      WEBHOOK_EVENTS.SUBSCRIPTION_CREATED,
      "BILLING.SUBSCRIPTION.RENEWED",
      "BILLING.SUBSCRIPTION.RE-ACTIVATED",
    ]) {
      await deliver(
        eventType,
        body(subscriptionResource(sub.id, { status: "CANCELLED" })),
      );
      expect(await read(sub.id), eventType).toEqual(sub);
    }
  });

  it("ignores payment, dispute and unknown event types entirely", async () => {
    const sub = await seed();
    const before = await snapshot();
    for (const eventType of [
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      WEBHOOK_EVENTS.DISPUTE_CREATED,
      "SOMETHING.MADE.UP",
      "",
    ]) {
      await deliver(
        eventType,
        body({ id: sub.id, billing_agreement_id: sub.id, status: "CANCELLED" }),
      );
    }
    expect(await snapshot()).toBe(before);
  });
});

describe("malformed deliveries neither throw nor mutate", () => {
  const TRANSITIONS = [
    WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
    WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
    WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
    WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
    WEBHOOK_EVENTS.SALE_COMPLETED,
  ];

  it("malformed JSON", async () => {
    await seed();
    const before = await snapshot();
    for (const eventType of TRANSITIONS) {
      for (const raw of ["", "not json", "{", '{"resource":', "\u0000"]) {
        await expect(deliver(eventType, raw)).resolves.toBeUndefined();
      }
    }
    expect(await snapshot()).toBe(before);
  });

  it("valid JSON without a resource object", async () => {
    await seed();
    const before = await snapshot();
    for (const eventType of TRANSITIONS) {
      for (const payload of [
        {},
        { resource: null },
        { resource: undefined },
        { resource: 0 },
        { resource: "" },
        { event_type: eventType },
        [],
        "string",
        42,
        null,
      ]) {
        await expect(
          deliver(eventType, JSON.stringify(payload)),
        ).resolves.toBeUndefined();
      }
    }
    expect(await snapshot()).toBe(before);
  });

  it("a subscription resource with no id", async () => {
    await seed();
    const before = await snapshot();
    for (const eventType of TRANSITIONS.slice(0, 5)) {
      for (const resource of [
        subscriptionResource("", {}),
        subscriptionResource("", { id: undefined }),
        subscriptionResource("", { id: null }),
        { status: "CANCELLED", plan_id: "P-PRO" },
      ]) {
        await expect(
          deliver(eventType, body(resource)),
        ).resolves.toBeUndefined();
      }
    }
    expect(await snapshot()).toBe(before);
  });

  it("a subscription resource whose nested objects are the wrong shape", async () => {
    // Nothing here is a valid subscription; the processor must coerce with
    // its fallbacks rather than throw.
    const id = subscriptionId();
    const odd = {
      id,
      subscriber: "not-an-object",
      billing_info: 12,
      plan: null,
      plan_id: 7,
      create_time: false,
      status: { nested: "ACTIVE" },
    };
    await expect(
      deliver(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, body(odd)),
    ).resolves.toBeUndefined();
    expect(await read(id)).toMatchObject({
      id,
      status: "ACTIVE",
      planId: "7",
      planName: "7",
      email: "",
      nextBillingDate: "—",
      amount: 0,
      currency: "USD",
      createdAt: "false",
    });

    for (const eventType of TRANSITIONS.slice(1, 5)) {
      await expect(deliver(eventType, body(odd))).resolves.toBeUndefined();
    }
    // UPDATED re-mapped the plan (same values), CANCELLED then SUSPENDED
    // moved the status, PAYMENT.FAILED saw an unmodelled status and left it.
    expect((await read(id))?.status).toBe("SUSPENDED");
  });
});
