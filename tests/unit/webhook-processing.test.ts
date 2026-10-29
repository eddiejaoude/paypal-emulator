/**
 * Webhook event → local state (lib/webhook-processing.ts).
 *
 * One implementation serves the tunnel route and the poller, so this is the
 * only place a subscription's mirrored status changes on a delivery. Every
 * transition is pinned, including the deliberate NON-transition: a
 * BILLING.SUBSCRIPTION.PAYMENT.FAILED does not suspend — PayPal retries per
 * the plan and emits SUSPENDED itself if it gives up. And a malformed body
 * must neither throw nor mutate: it resolves as skipped with its reason, so
 * the caller records it as not applied rather than applied (#876).
 *
 * Runs against a real SQLite file in a temp dir (same harness as
 * offline-seed-preserves-events.test.ts): the guarantee is about what lands
 * in the subscribers table, so it is tested there.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type { InStatement } from "@libsql/client";

import { WEBHOOK_EVENTS } from "@/types";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { NEXT_BILLING_UNSET } from "@/lib/subscription-status";
import { withRowKey } from "@/lib/payment-key";
import type { BillingPlan, Subscriber } from "@/types";
import type * as PayPalApi from "@/lib/paypal-api";
import type { ProcessOutcome } from "@/lib/webhook-policy";

/**
 * PayPal's side of a plan lookup, for a plan PayPal Emulator has not synced. The one
 * network seam: everything else runs against the real store. The token each
 * read was made with is kept, because which profile asks is part of the
 * contract: the caller names it, never the active profile.
 */
const paypal = vi.hoisted(() => ({
  plans: new Map<string, PayPalApi.PlanTerms>(),
  unreachable: { value: false },
  asked: [] as string[],
  tokens: [] as string[],
}));
vi.mock("@/lib/paypal-api", async (importOriginal) => ({
  ...(await importOriginal<typeof PayPalApi>()),
  fetchPayPalPlanPricing: async (token: string, planId: string) => {
    paypal.asked.push(planId);
    paypal.tokens.push(token);
    if (paypal.unreachable.value) throw new Error("PayPal did not answer");
    return paypal.plans.get(planId) ?? null;
  },
}));

tempDataDir("webhook-processing", {
  environment: "offline",
  credentials: false,
});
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
    price: { amount: 9.99, currency: "USD" },
    // The form the store keeps (#862), so a row read back equals its seed.
    createdAt: "2026-09-01T09:00:00.000Z",
    ...overrides,
  };
  await upsertSubscriber(sub);
  return sub;
}

async function read(id: string): Promise<Subscriber | null> {
  const { getSubscriberById } = await store;
  return getSubscriberById(id);
}

/** The token the delivering profile's getter hands out, unless a test names one. */
const DELIVERY_TOKEN = "TOKEN-OF-THE-DELIVERING-PROFILE";

async function deliver(
  eventType: string,
  rawBody: string,
  token: () => Promise<string> = async () => DELIVERY_TOKEN,
): Promise<ProcessOutcome> {
  const { processWebhookEvent } = await processing;
  return processWebhookEvent(eventType, rawBody, token);
}

let planCounter = 0;
/** A plan in the sync store: the only source of a recurring price. */
async function syncPlan(
  overrides: Partial<BillingPlan> = {},
): Promise<BillingPlan> {
  const { insertPlan } = await store;
  const plan: BillingPlan = {
    id: `P-PROC-${process.pid}-${++planCounter}`,
    name: "Pro Monthly",
    description: "",
    price: { amount: 20, currency: "EUR" },
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: "2026-09-01T09:00:00.000Z",
    ...overrides,
  };
  await insertPlan(plan);
  return plan;
}

/** A subscriber in its trial, carrying every column no event reports. */
function trialSubscriber(): Partial<Subscriber> {
  return {
    status: "APPROVED",
    price: { amount: 9.99, currency: "EUR" },
    trialEndsAt: "2026-09-15",
    statusReason: "Paused by the merchant",
    outstandingBalance: 4.5,
    overrides: { quantity: "2", customId: "order-77" },
  };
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

beforeEach(() => {
  paypal.plans.clear();
  paypal.unreachable.value = false;
  paypal.asked.length = 0;
  paypal.tokens.length = 0;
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
      price: { amount: 9.99, currency: "USD" },
      // The resource's `create_time` is `…:00Z`; the store keeps the
      // fixed-width UTC form (#862).
      createdAt: "2026-09-01T09:00:00.000Z",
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

  it("happy path: an existing subscriber's last payment is stored, amount with currency", async () => {
    const sub = await seed({
      status: "APPROVED",
      price: { amount: 4.99, currency: "EUR" },
    });
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(
        subscriptionResource(sub.id, {
          billing_info: {
            next_billing_time: "2026-10-01T09:00:00Z",
            last_payment: { amount: { value: "9.99", currency_code: "EUR" } },
          },
        }),
      ),
    );
    expect(await read(sub.id)).toEqual({
      ...sub,
      status: "ACTIVE",
      price: { amount: 9.99, currency: "EUR" },
    });
  });

  it("boundary, a stored subscriber with no known price is priced by its first payment (#881)", async () => {
    // The approval return stores a first-cycle subscription with its price
    // unknown; the activation that carries the first charge states it.
    const sub = await seed({ status: "APPROVED", price: null });
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(
        subscriptionResource(sub.id, {
          billing_info: {
            next_billing_time: "2026-10-01T09:00:00Z",
            last_payment: { amount: { value: "12.00", currency_code: "CHF" } },
          },
        }),
      ),
    );
    expect((await read(sub.id))?.price).toEqual({
      amount: 12,
      currency: "CHF",
    });
  });

  it("boundary, a stored subscriber with no known price stays unknown when the event states none", async () => {
    const sub = await seed({ status: "APPROVED", price: null });
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(
        subscriptionResource(sub.id, {
          billing_info: { next_billing_time: sub.nextBillingDate },
        }),
      ),
    );
    expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });
  });

  it("boundary, no last_payment on an existing EUR trial subscriber: only the status changes", async () => {
    // A trial plan's activation arrives before any charge. It used to store
    // 0 USD and clear the trial, status reason, balance and overrides, and
    // with no plan.name it renamed the plan to its id (issue #840).
    const sub = await seed(trialSubscriber());
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(
        subscriptionResource(sub.id, {
          plan: undefined,
          billing_info: { next_billing_time: sub.nextBillingDate },
        }),
      ),
    );
    expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });
  });

  it("boundary, a sparse resource on an existing subscriber keeps every stored column", async () => {
    // No email, no billing_info, no plan: nothing reported, nothing written
    // but the status the event type itself states.
    const sub = await seed(trialSubscriber());
    await deliver(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, body({ id: sub.id }));
    expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });
  });

  it.each([
    ["no value", { currency_code: "EUR" }],
    ["no currency", { value: "29.00" }],
    ["an empty currency", { value: "29.00", currency_code: "" }],
    ["a value that is not a number", { value: "free", currency_code: "EUR" }],
    ["a numeric value rather than text", { value: 29, currency_code: "EUR" }],
  ])(
    "boundary, a last_payment with %s is no payment: the stored price stays",
    async (_name, amount) => {
      const sub = await seed(trialSubscriber());
      await deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
        body(
          subscriptionResource(sub.id, {
            plan: undefined,
            billing_info: {
              next_billing_time: sub.nextBillingDate,
              last_payment: { amount },
            },
          }),
        ),
      );
      expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });
    },
  );

  it("boundary, a new subscriber with no last_payment takes its synced plan's price and currency", async () => {
    const plan = await syncPlan({ price: { amount: 20, currency: "EUR" } });
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body({ id, plan_id: plan.id }),
    );
    const sub = await read(id);
    expect(sub).toMatchObject({
      id,
      status: "ACTIVE",
      planId: plan.id,
      // No plan.name on the resource: the synced plan knows it.
      planName: "Pro Monthly",
      email: "",
      nextBillingDate: NEXT_BILLING_UNSET,
      price: { amount: 20, currency: "EUR" },
    });
    expect(Number.isNaN(Date.parse(sub!.createdAt))).toBe(false);
    // Synced, so PayPal was not asked.
    expect(paypal.asked).toEqual([]);
  });

  it("boundary, a new subscriber's last payment beats its synced plan's price", async () => {
    const plan = await syncPlan({ price: { amount: 20, currency: "EUR" } });
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(
        subscriptionResource(id, {
          plan_id: plan.id,
          billing_info: {
            last_payment: { amount: { value: "15.00", currency_code: "GBP" } },
          },
        }),
      ),
    );
    expect((await read(id))?.price).toEqual({ amount: 15, currency: "GBP" });
  });

  it("boundary, a new subscriber on a plan free in USD is stored at 0 USD", async () => {
    const plan = await syncPlan({ price: { amount: 0, currency: "USD" } });
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body({ id, plan_id: plan.id }),
    );
    expect((await read(id))?.price).toEqual({ amount: 0, currency: "USD" });
  });

  it("boundary, a new subscriber on a plan PayPal Emulator has not synced takes PayPal's price for it", async () => {
    // No plan sync ever writes to subscribers, so without asking PayPal this
    // subscription would never be priced at all.
    paypal.plans.set("P-LIVE-ONLY", {
      name: "Live Plan",
      price: { amount: 12.5, currency: "GBP" },
    });
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body({ id, plan_id: "P-LIVE-ONLY" }),
    );
    expect(paypal.asked).toEqual(["P-LIVE-ONLY"]);
    expect(await read(id)).toMatchObject({
      planId: "P-LIVE-ONLY",
      planName: "Live Plan",
      price: { amount: 12.5, currency: "GBP" },
    });
  });

  it("asks PayPal with the token the caller hands in, the delivering profile's", async () => {
    // A tunnel delivery is filed into its endpoint owner's database and the
    // poller into the profile it polls as; the plan read must ask as that
    // same profile, never as whichever one is active in the UI.
    paypal.plans.set("P-OWNER-ONLY", {
      name: "Owner Plan",
      price: { amount: 30, currency: "EUR" },
    });
    const asked: string[] = [];
    const id = subscriptionId();
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body({ id, plan_id: "P-OWNER-ONLY" }),
      async () => {
        asked.push("owner");
        return "TOKEN-OF-PROFILE-B";
      },
    );
    expect(asked).toEqual(["owner"]);
    expect(paypal.tokens).toEqual(["TOKEN-OF-PROFILE-B"]);
    expect((await read(id))?.price).toEqual({ amount: 30, currency: "EUR" });
  });

  it("does not ask for a token when nothing has to be read from PayPal", async () => {
    const plan = await syncPlan();
    const sub = await seed();
    const token = vi.fn(async () => DELIVERY_TOKEN);
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body({ id: subscriptionId(), plan_id: plan.id }),
      token,
    );
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      body(subscriptionResource(sub.id)),
      token,
    );
    expect(token).not.toHaveBeenCalled();
  });

  it("boundary, PayPal does not answer for a stored subscriber's new plan: still activated, price unknown", async () => {
    // A failed lookup must not cost the activation, the billing date or the
    // plan id. The old price described the plan the subscriber left (#881).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      paypal.unreachable.value = true;
      const sub = await seed(trialSubscriber());
      await deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
        body(
          subscriptionResource(sub.id, {
            plan_id: "P-UNREACHABLE-ON-ACTIVATE",
            plan: undefined,
            billing_info: { next_billing_time: "2026-11-01T09:00:00Z" },
          }),
        ),
      );
      expect(await read(sub.id)).toEqual({
        ...sub,
        status: "ACTIVE",
        planId: "P-UNREACHABLE-ON-ACTIVATE",
        planName: "P-UNREACHABLE-ON-ACTIVATE",
        nextBillingDate: "2026-11-01T09:00:00Z",
        price: null,
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["PayPal has no such plan", () => {}],
    [
      "PayPal's plan states no fixed price",
      () => paypal.plans.set("P-NO-PRICE", { name: "Tiered", price: null }),
    ],
  ])(
    "boundary, a new subscriber with no last_payment when %s: skipped as no-price, never stored at 0 USD",
    async (_name, arrange) => {
      // A decision with a known cause, so a skip the drawer can state, not a
      // throw that sends the operator to the server log (#876).
      arrange();
      const id = subscriptionId();
      expect(
        await deliver(
          WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
          body({ id, plan_id: "P-NO-PRICE" }),
        ),
      ).toEqual({ outcome: "skipped", reason: "no-price" });
      expect(await read(id)).toBeNull();
    },
  );

  it("boundary, a new subscriber with no last_payment on a synced plan with no fixed price: skipped as no-price, never 0 USD (#890)", async () => {
    // The synced copy answers first, and it says what PayPal's own read
    // says for a tiered plan: no price. It once answered 0 USD.
    const plan = await syncPlan({ name: "Tiered", price: null });
    const id = subscriptionId();
    expect(
      await deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
        body({ id, plan_id: plan.id }),
      ),
    ).toEqual({ outcome: "skipped", reason: "no-price" });
    expect(paypal.asked).toEqual([]);
    expect(await read(id)).toBeNull();
  });

  it("boundary, a new subscriber when PayPal does not answer for its plan: a throw, never stored", async () => {
    // A failed read is a fault: the caller logs it and records it as failed.
    paypal.unreachable.value = true;
    const id = subscriptionId();
    await expect(
      deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
        body({ id, plan_id: "P-NO-PRICE" }),
      ),
    ).rejects.toThrow("PayPal did not answer");
    expect(await read(id)).toBeNull();
  });

  it("boundary, a new subscriber whose resource names no plan is skipped as no-price", async () => {
    const id = subscriptionId();
    expect(
      await deliver(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, body({ id })),
    ).toEqual({ outcome: "skipped", reason: "no-price" });
    expect(paypal.asked).toEqual([]);
    expect(await read(id)).toBeNull();
  });
});

describe("BILLING.SUBSCRIPTION.UPDATED (revise)", () => {
  it("re-prices from the plan the resource now names, not last_payment; leaves the rest alone", async () => {
    const plan = await syncPlan({
      name: "Pro",
      price: { amount: 29, currency: "EUR" },
    });
    const sub = await seed({ ...trialSubscriber(), status: "SUSPENDED" });
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
      body(
        subscriptionResource(sub.id, {
          plan_id: plan.id,
          plan: undefined,
          // The previous plan's charge: not the new plan's price.
          billing_info: {
            last_payment: { amount: { value: "9.99", currency_code: "USD" } },
          },
        }),
      ),
    );
    expect(await read(sub.id)).toEqual({
      ...sub,
      planId: plan.id,
      planName: "Pro",
      price: { amount: 29, currency: "EUR" },
    });
  });

  it("boundary, a new plan PayPal Emulator has not synced: priced by PayPal's answer for it", async () => {
    // No plan sync re-prices subscribers, so without asking PayPal the
    // previous plan's price would stay beside the new plan id for good.
    paypal.plans.set("P-REVISED-LIVE", {
      name: "Enterprise",
      price: { amount: 99, currency: "EUR" },
    });
    const sub = await seed(trialSubscriber());
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
      body(
        subscriptionResource(sub.id, {
          plan_id: "P-REVISED-LIVE",
          plan: undefined,
        }),
      ),
    );
    expect(paypal.asked).toEqual(["P-REVISED-LIVE"]);
    expect(await read(sub.id)).toEqual({
      ...sub,
      planId: "P-REVISED-LIVE",
      planName: "Enterprise",
      price: { amount: 99, currency: "EUR" },
    });
  });

  it("boundary, a new plan neither PayPal Emulator nor PayPal prices: re-maps the plan, price unknown (#881)", async () => {
    const sub = await seed(trialSubscriber());
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
      body(
        subscriptionResource(sub.id, {
          plan_id: "P-UNSYNCED",
          plan: { name: "Enterprise" },
        }),
      ),
    );
    // The emulator's revise applies the same rule (emulator-lifecycle-events).
    expect(await read(sub.id)).toEqual({
      ...sub,
      planId: "P-UNSYNCED",
      planName: "Enterprise",
      price: null,
    });
  });

  it("boundary, PayPal does not answer for a new plan: the plan id lands, price unknown", async () => {
    // The price lookup failing must not cost the rest of the event for a
    // subscriber PayPal Emulator already has; it is said once in the log.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      paypal.unreachable.value = true;
      const sub = await seed(trialSubscriber());
      await deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
        body(
          subscriptionResource(sub.id, {
            plan_id: "P-UNREACHABLE",
            plan: { name: "Enterprise" },
          }),
        ),
      );
      expect(await read(sub.id)).toEqual({
        ...sub,
        planId: "P-UNREACHABLE",
        planName: "Enterprise",
        price: null,
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("boundary, the same plan: last_payment does not re-price it", async () => {
    const sub = await seed(trialSubscriber());
    await deliver(
      WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
      body(
        subscriptionResource(sub.id, {
          plan_id: sub.planId,
          plan: undefined,
          billing_info: {
            last_payment: { amount: { value: "29.00", currency_code: "USD" } },
          },
        }),
      ),
    );
    expect(await read(sub.id)).toEqual(sub);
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

  it("leaves a known status alone when PayPal reports one PayPal Emulator cannot read", async () => {
    // The status is parsed, so an unreadable one is UNKNOWN — but a failed
    // payment never contested the status PayPal Emulator already had, so overwriting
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

  it("boundary, a stored subscriber with no known price is priced by its first renewal sale (#881)", async () => {
    const sub = await seed({ price: null });
    await deliver(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      body({
        id: "SALE-881",
        state: "completed",
        billing_agreement_id: sub.id,
        amount: { total: "14.50", currency: "CAD" },
      }),
    );
    expect((await read(sub.id))?.price).toEqual({
      amount: 14.5,
      currency: "CAD",
    });
  });

  it("boundary, a sale never replaces a price PayPal Emulator already has", async () => {
    // A sale's total can carry a prorated cycle, shipping or a captured
    // balance: a 10.00 USD charge is not the 29 USD plan price.
    const sub = await seed({
      status: "SUSPENDED",
      price: { amount: 29, currency: "USD" },
    });
    await deliver(
      WEBHOOK_EVENTS.SALE_COMPLETED,
      body({
        id: "SALE-881C",
        billing_agreement_id: sub.id,
        amount: { total: "10.00", currency: "USD" },
      }),
    );
    expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });
  });

  it.each([
    ["no amount", undefined],
    ["no currency", { total: "14.50" }],
    ["no total", { currency: "CAD" }],
  ])(
    "boundary, a sale with %s leaves an unknown price unknown",
    async (_name, amount) => {
      const sub = await seed({ price: null, status: "SUSPENDED" });
      await deliver(
        WEBHOOK_EVENTS.SALE_COMPLETED,
        body({ id: "SALE-881B", billing_agreement_id: sub.id, amount }),
      );
      expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });
    },
  );

  it("does nothing for a one-off sale with no billing_agreement_id", async () => {
    const before = await snapshot();
    expect(
      await deliver(
        WEBHOOK_EVENTS.SALE_COMPLETED,
        body({ id: "SALE-2", state: "completed" }),
      ),
    ).toEqual({ outcome: "skipped", reason: "no-subscription-id" });
    expect(await snapshot()).toBe(before);
  });
});

describe("what processing reports (#876)", () => {
  it("processWebhookEvent returns applied for a BILLING.SUBSCRIPTION.ACTIVATED body with a resource", async () => {
    const id = subscriptionId();
    expect(
      await deliver(
        WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
        body(subscriptionResource(id)),
      ),
    ).toEqual({ outcome: "applied" });
    expect((await read(id))?.status).toBe("ACTIVE");
  });

  it.each([
    ["a body that is not JSON", "not json", "body-not-json"],
    ["a null body", "null", "no-resource"],
    ["a body with no resource", JSON.stringify({ id: "WH-1" }), "no-resource"],
  ] as const)(
    "processWebhookEvent skips %s",
    async (_name, rawBody, reason) => {
      const before = await snapshot();
      expect(
        await deliver(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, rawBody),
      ).toEqual({ outcome: "skipped", reason });
      expect(await snapshot()).toBe(before);
    },
  );

  it("processWebhookEvent skips an event type PayPal Emulator does not act on", async () => {
    const sub = await seed();
    for (const eventType of [
      "CHECKOUT.ORDER.APPROVED",
      WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      "",
    ]) {
      expect(
        await deliver(eventType, body(subscriptionResource(sub.id))),
        eventType,
      ).toEqual({ outcome: "skipped", reason: "unsupported-event-type" });
    }
    expect(await read(sub.id)).toEqual(sub);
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
      expect(
        await deliver(
          eventType,
          body(subscriptionResource(sub.id, { status: "CANCELLED" })),
        ),
        eventType,
      ).toEqual({ outcome: "skipped", reason: "unsupported-event-type" });
      expect(await read(sub.id), eventType).toEqual(sub);
    }
  });

  it("leaves subscribers alone on payment, dispute and unknown event types", async () => {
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
        await expect(deliver(eventType, raw)).resolves.toEqual({
          outcome: "skipped",
          reason: "body-not-json",
        });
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
        ).resolves.toEqual({ outcome: "skipped", reason: "no-resource" });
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
        await expect(deliver(eventType, body(resource))).resolves.toEqual({
          outcome: "skipped",
          reason: "no-subscription-id",
        });
      }
    }
    expect(await snapshot()).toBe(before);
  });

  it("a subscription resource whose nested objects are the wrong shape", async () => {
    // Nothing here is a valid subscription; the processor must ignore what
    // it cannot read rather than throw, or store it as if PayPal said it.
    const odd = (id: string) => ({
      id,
      subscriber: "not-an-object",
      billing_info: 12,
      plan: null,
      plan_id: 7,
      create_time: false,
      status: { nested: "ACTIVE" },
    });

    // A stored subscriber: only the status the event type states changes.
    const sub = await seed({ status: "SUSPENDED" });
    await expect(
      deliver(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, body(odd(sub.id))),
    ).resolves.toEqual({ outcome: "applied" });
    expect(await read(sub.id)).toEqual({ ...sub, status: "ACTIVE" });

    for (const eventType of TRANSITIONS.slice(1, 5)) {
      await expect(deliver(eventType, body(odd(sub.id)))).resolves.toEqual({
        outcome: "applied",
      });
    }
    // UPDATED read no plan id, CANCELLED then SUSPENDED moved the status,
    // PAYMENT.FAILED saw an unmodelled status and left it.
    expect(await read(sub.id)).toEqual({ ...sub, status: "SUSPENDED" });
  });
});

// ─── Capture events confirm a payment (#334) ─────────────────────────────────

describe("a capture event confirms the order it belongs to", () => {
  let n = 0;
  function orderId(): string {
    return `5O${process.pid}CONF${++n}`;
  }

  /** A Payments v2 capture, as PAYMENT.CAPTURE.* events carry it. */
  function capture(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      id: `3C${process.pid}CAP${n}`,
      status: "COMPLETED",
      amount: { value: "31.00", currency_code: "USD" },
      seller_receivable_breakdown: {
        gross_amount: { value: "31.00", currency_code: "USD" },
        paypal_fee: { value: "1.20", currency_code: "USD" },
        net_amount: { value: "29.80", currency_code: "USD" },
      },
      create_time: "2026-09-30T10:00:00Z",
      ...overrides,
    };
  }

  function namingOrder(id: string): Record<string, unknown> {
    return { supplementary_data: { related_ids: { order_id: id } } };
  }

  async function firstSeen(rowKey: string): Promise<string | null> {
    const { getDb } = await import("@/lib/db");
    const result = await (
      await getDb()
    ).execute({
      sql: `SELECT first_seen_at FROM synced_transactions WHERE row_key = ?`,
      args: [rowKey],
    });
    const value = result.rows[0]?.first_seen_at;
    return value == null ? null : String(value);
  }

  async function paymentRows(): Promise<number> {
    const { getDb } = await import("@/lib/db");
    const result = await (
      await getDb()
    ).execute(`SELECT COUNT(*) AS n FROM synced_transactions`);
    return Number(result.rows[0]?.n ?? 0);
  }

  /** The `source` key inside a row's stored `raw` body, if it has one. */
  async function rawSource(rowKey: string): Promise<unknown> {
    const { getDb } = await import("@/lib/db");
    const result = await (
      await getDb()
    ).execute({
      sql: `SELECT raw FROM synced_transactions WHERE row_key = ?`,
      args: [rowKey],
    });
    const raw: unknown = JSON.parse(String(result.rows[0]?.raw ?? "{}"));
    return typeof raw === "object" && raw !== null && "source" in raw
      ? raw.source
      : undefined;
  }

  /** A published Transaction Search row whose reference is `id`. */
  async function reportingRowNaming(
    id: string,
    referenceType: string,
  ): Promise<void> {
    const { insertPayment } = await store;
    await insertPayment(
      withRowKey({
        kind: "transaction",
        transactionId: `7R${process.pid}TXN${n}`,
        eventCode: "T0006",
        status: "COMPLETED",
        amount: 31,
        currency: "USD",
        fee: -1.2,
        paypalReferenceId: id,
        paypalReferenceType: referenceType,
        customer: "buyer@example.com",
        createdAt: "2026-09-30T10:00:00Z",
      }),
      "reporting",
    );
  }

  /** How many REFRESH_UI broadcasts `run` caused. */
  async function refreshesDuring(run: () => Promise<unknown>): Promise<number> {
    let refreshes = 0;
    const count = (): void => void refreshes++;
    eventBus.on(REFRESH_UI, count);
    try {
      await run();
    } finally {
      eventBus.off(REFRESH_UI, count);
    }
    return refreshes;
  }

  it("confirms an order observed through the proxy: one row, the event's status and PayPal's fee", async () => {
    const { insertPayment, getPaymentById } = await store;
    const id = orderId();
    await insertPayment(
      {
        kind: "order",
        id,
        status: "APPROVED",
        amount: 31,
        currency: "USD",
        customer: "buyer@example.com",
        customerName: "Buyer One",
        createdAt: "2026-09-30T09:59:00Z",
        intent: "CAPTURE",
      },
      "proxy",
    );
    const seen = await firstSeen(id);
    const rows = await paymentRows();

    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(capture(namingOrder(id))),
    );

    expect(await paymentRows()).toBe(rows);
    expect(await getPaymentById(id)).toMatchObject({
      source: "webhook",
      status: "COMPLETED",
      fee: -1.2,
      // What the capture does not know stays as the proxy saw it, in the
      // store's fixed-width UTC form (#862).
      customer: "buyer@example.com",
      customerName: "Buyer One",
      createdAt: "2026-09-30T09:59:00.000Z",
    });
    expect(await firstSeen(id)).toBe(seen);
    // The row's provenance is its `source` column, and the stored body says
    // nothing that contradicts it: the proxy's `source` is not carried over.
    expect(await rawSource(id)).toBeUndefined();
  });

  it("writes one confirmed row for an order PayPal Emulator never saw", async () => {
    const { getPaymentById } = await store;
    const id = orderId();
    const rows = await paymentRows();

    const refreshes = await refreshesDuring(() =>
      deliver(WEBHOOK_EVENTS.CAPTURE_COMPLETED, body(capture(namingOrder(id)))),
    );

    expect(refreshes).toBe(1);

    expect(await paymentRows()).toBe(rows + 1);
    expect(await getPaymentById(id)).toMatchObject({
      kind: "order",
      source: "webhook",
      status: "COMPLETED",
      amount: 31,
      currency: "USD",
      fee: -1.2,
      // No payer on a capture, and no placeholder in its place.
      customer: "",
      intent: "CAPTURE",
    });
  });

  it("stays confirmed when a later proxied answer for the order arrives", async () => {
    const { insertPayment, getPaymentById } = await store;
    const id = orderId();
    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(capture(namingOrder(id))),
    );

    await insertPayment(
      {
        kind: "order",
        id,
        status: "COMPLETED",
        amount: 31,
        currency: "USD",
        customer: "buyer@example.com",
        createdAt: "2026-09-30T09:59:00Z",
        intent: "CAPTURE",
      },
      "proxy",
    );

    expect((await getPaymentById(id))?.source).toBe("webhook");
  });

  it("boundary: a capture for an order a reporting row already names (ODR) adds nothing", async () => {
    // A PayPal redelivery, or the poll relay resuming from an old watermark
    // after a sync brought the payment in: the ledger already holds it.
    const { getPaymentById } = await store;
    const id = orderId();
    await reportingRowNaming(id, "ODR");
    const rows = await paymentRows();

    const refreshes = await refreshesDuring(() =>
      deliver(WEBHOOK_EVENTS.CAPTURE_COMPLETED, body(capture(namingOrder(id)))),
    );

    expect(refreshes).toBe(0);

    expect(await paymentRows()).toBe(rows);
    expect(await getPaymentById(id)).toBeNull();
  });

  it("boundary: a sync that reports the order while the capture is being confirmed leaves only its own row (#1159)", async () => {
    // Processing is fire-and-forget, so a payments sync can commit between
    // confirmCapture's reads and its write. The client's `execute` is
    // wrapped in a pass-through spy that stores the reporting row naming the
    // order just before the first write to synced_transactions reaches
    // SQLite: the last moment a separate check could have answered "not
    // reported".
    const { getPaymentById } = await store;
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    const id = orderId();
    const rows = await paymentRows();
    const execute = db.execute.bind(db);
    let raced = false;
    const spy = vi
      .spyOn(db, "execute")
      .mockImplementation(async (statement: InStatement) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        if (
          !raced &&
          sql.trimStart().startsWith("INSERT INTO synced_transactions")
        ) {
          raced = true;
          await reportingRowNaming(id, "ODR");
        }
        return execute(statement);
      });
    let refreshes: number;
    try {
      refreshes = await refreshesDuring(() =>
        deliver(
          WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          body(capture(namingOrder(id))),
        ),
      );
    } finally {
      spy.mockRestore();
    }

    expect(raced).toBe(true);
    expect(refreshes).toBe(0);

    // Exactly one row for the order: the reporting row, no observation.
    expect(await paymentRows()).toBe(rows + 1);
    expect(await getPaymentById(id)).toBeNull();
    const reported = await execute({
      sql: `SELECT source FROM synced_transactions
             WHERE row_key = ? OR paypal_reference_id = ?`,
      args: [id, id],
    });
    expect(reported.rows.map((row) => String(row.source))).toEqual([
      "reporting",
    ]);
  });

  it("boundary: a reporting row naming the id as another type (TXN) does not hold the order back", async () => {
    // PayPal's reference id means nothing without its type: only ODR names
    // an order.
    const { getPaymentById } = await store;
    const id = orderId();
    await reportingRowNaming(id, "TXN");
    const rows = await paymentRows();

    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(capture(namingOrder(id))),
    );

    expect(await paymentRows()).toBe(rows + 1);
    expect((await getPaymentById(id))?.source).toBe("webhook");
  });

  it("offline: an emulator capture naming only its capture id joins its order", async () => {
    // The emulator derives capture ids from order ids (ORD-X ⇄ CAP-X); a
    // capture with no supplementary_data still reaches the row it belongs
    // to, and the emulator's own row is the ledger, so it is left as is.
    const { insertPayment, getPaymentById } = await store;
    const suffix = `${process.pid}JOIN${++n}`;
    const emulatorOrder = {
      kind: "order" as const,
      id: `ORD-${suffix}`,
      status: "COMPLETED" as const,
      amount: 31,
      currency: "USD",
      customer: "buyer@example.com",
      // The emulator's own form (nowIso), so the row reads back as written.
      createdAt: "2026-09-30T09:59:00.000Z",
      intent: "CAPTURE" as const,
    };
    await insertPayment(emulatorOrder, "emulator");
    const rows = await paymentRows();

    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(capture({ id: `CAP-${suffix}` })),
    );

    expect(await paymentRows()).toBe(rows);
    expect(await getPaymentById(`ORD-${suffix}`)).toMatchObject({
      ...emulatorOrder,
      source: "emulator",
    });
  });

  it("joins an observed order through the capture id when PayPal names no order", async () => {
    const { insertPayment, getPaymentById } = await store;
    const suffix = `${process.pid}OBS${++n}`;
    await insertPayment(
      {
        kind: "order",
        id: `ORD-${suffix}`,
        status: "APPROVED",
        amount: 31,
        currency: "USD",
        customer: "buyer@example.com",
        createdAt: "2026-09-30T09:59:00Z",
        intent: "CAPTURE",
      },
      "orders_api",
    );

    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(capture({ id: `CAP-${suffix}` })),
    );

    expect(await getPaymentById(`ORD-${suffix}`)).toMatchObject({
      source: "webhook",
      status: "COMPLETED",
    });
  });

  it("boundary: a capture id alone never invents an order row", async () => {
    const rows = await paymentRows();

    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(capture({ id: `CAP-${process.pid}NOBODY${++n}` })),
    );
    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(capture({ id: "7GH53639GA425732B" })),
    );

    expect(await paymentRows()).toBe(rows);
  });

  it.each([
    ["PENDING capture", WEBHOOK_EVENTS.CAPTURE_PENDING, "PENDING", undefined],
    ["DECLINED capture", WEBHOOK_EVENTS.CAPTURE_DECLINED, "DECLINED", -1.2],
  ] as const)(
    "a %s is written with its own status",
    async (_name, eventType, status, fee) => {
      const { getPaymentById } = await store;
      const id = orderId();
      // PayPal sends no receivable on a pending capture: money has not
      // settled, so there is no fee yet (lib/emulator/wire.ts buildCapture).
      const overrides =
        status === "PENDING"
          ? { status, seller_receivable_breakdown: undefined }
          : { status };

      await deliver(
        eventType,
        body(capture({ ...namingOrder(id), ...overrides })),
      );

      const row = await getPaymentById(id);
      expect(row?.status).toBe(status);
      expect(row?.fee).toBe(fee);
    },
  );

  it.each([
    [
      "a status PayPal Emulator does not model",
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { status: "FAILED" },
    ],
    [
      "money without a currency",
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      { amount: { value: "31.00" } },
    ],
    ["a refund, which is not the capture", WEBHOOK_EVENTS.CAPTURE_REFUNDED, {}],
  ] as const)(
    "boundary: writes nothing for %s",
    async (_name, eventType, overrides) => {
      const rows = await paymentRows();

      await deliver(
        eventType,
        body(capture({ ...namingOrder(orderId()), ...overrides })),
      );

      expect(await paymentRows()).toBe(rows);
    },
  );

  it("boundary: drops a fee in another currency rather than mixing two", async () => {
    const { getPaymentById } = await store;
    const id = orderId();

    await deliver(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      body(
        capture({
          ...namingOrder(id),
          seller_receivable_breakdown: {
            paypal_fee: { value: "1.00", currency_code: "EUR" },
          },
        }),
      ),
    );

    const row = await getPaymentById(id);
    expect(row?.status).toBe("COMPLETED");
    expect(row?.fee).toBeUndefined();
  });
});
