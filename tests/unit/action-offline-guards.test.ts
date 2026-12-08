/**
 * Server-side enforcement for the dispute, buyer-approval and subscription
 * Server Actions — the sibling of order-action-guards.test.ts (#60) for the
 * three action files whose refusal branches only ever run OUTSIDE offline
 * mode, which is precisely the mode the e2e projects never boot.
 *
 * Two guarantees per action:
 *
 *   1. It refuses outside offline mode, before anything reaches the network.
 *      Every one of these actions drives the local emulator (or simulates
 *      the passage of time), so pointing it at a real PayPal base URL is
 *      never a legitimate thing to do — hiding the button is not enforcement.
 *   2. The refusal is the `ActionResult` shape and carries THAT feature's
 *      wording. #25 deliberately shared the offline-guard MECHANISM
 *      (`requireOffline`) without flattening the messages into one sentence,
 *      because each explains a different consequence and a different next
 *      step. These assertions are what stops the wordings drifting back
 *      together — or apart.
 *
 * Sandbox mode is the refusing mode: a stored credential profile and no
 * PAYPAL_EMULATOR_OFFLINE pin is exactly what lib/state-store's envForDataSource
 * resolves to "sandbox".
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { clearStoredProfiles } from "../support/credential-profiles";
import type * as ApprovalActions from "@/app/actions/approval";
import type * as DisputeActions from "@/app/actions/dispute";
import type * as SubscriptionActions from "@/app/actions/subscription";
import type * as SyncStore from "@/lib/sync-store";
import type * as Sales from "@/lib/emulator/sales";
import type * as SubscriptionHandlers from "@/lib/emulator/handlers/subscriptions";
import { WEBHOOK_EVENTS } from "@/types";

// revalidatePath needs a Next request context; every guard here returns long
// before the refresh runs, so stub it rather than boot a server.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// One row below needs the emulator's plan read to fail (#869). A pass-through
// with a switch, so every other row reads the real store.
const planReads = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/sync-store", async (importOriginal) => {
  const actual = await importOriginal<typeof SyncStore>();
  return {
    ...actual,
    getSyncedPlans: (...args: Parameters<typeof actual.getSyncedPlans>) =>
      planReads.fail
        ? Promise.reject(new Error("SQLITE_BUSY: database is locked"))
        : actual.getSyncedPlans(...args),
  };
});

tempDataDir("offline-guards", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});
let dispute: typeof DisputeActions;
let approval: typeof ApprovalActions;
let subscription: typeof SubscriptionActions;

/**
 * Any network call means a guard failed. The trap catches the emulator
 * (127.0.0.1) as much as PayPal's sandbox host — lib/paypal-api reaches both
 * through fetch — so "nothing reached fetch" is the real assertion.
 */
const fetchTrap = vi.fn(async () => {
  throw new Error("network call reached fetch — the guard did not fire");
});

// And it is file-wide: beforeAll stubs fetch before it loads the action
// modules, so a call made while they load, or one an earlier test set off,
// fails every refusal after it. Vitest 5 clears mock history before each
// test unless told otherwise (`clearMocks`), which would confine each check
// to its own test, so this file keeps the history (#1002).
vi.setConfig({ clearMocks: false });

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchTrap);
  dispute = await import("@/app/actions/dispute");
  approval = await import("@/app/actions/approval");
  subscription = await import("@/app/actions/subscription");
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/**
 * A refusal is exactly `{ success: false, error }` — the `ActionResult` shape
 * and nothing else. Asserted with toEqual (not a property check) so a guard
 * that leaked a half-built payload (an `href` to a row it never touched, a
 * `firedEvent` for a webhook it never sent) fails here.
 */
function expectRefusal(
  result: { success: boolean; error?: string },
  ...patterns: RegExp[]
): void {
  expect(result).toEqual({ success: false, error: expect.any(String) });
  for (const pattern of patterns) expect(result.error).toMatch(pattern);
  expect(fetchTrap).not.toHaveBeenCalled();
}

/**
 * Run `act` with the emulator's plan read rejecting as SQLite does under
 * write contention, and hold its answer to the house copy rule (#1164): a
 * failed result whose error names the surface and a next step and never the
 * store's own message, and the cause logged once under the reference the
 * error gives.
 */
async function expectStoreFault(
  act: () => Promise<{ success: boolean; error?: string }>,
  surface: string,
): Promise<void> {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  planReads.fail = true;
  try {
    const result = await act();
    expect(result).toEqual({ success: false, error: expect.any(String) });
    expect(result.error).not.toMatch(/SQLITE|locked/);
    expect(result.error).toContain(`PayPal Emulator could not ${surface}.`);
    expect(result.error).toContain("Reload the page to see what changed");
    const reference = /under reference ([0-9a-f]{8})\.$/.exec(
      result.error ?? "",
    )?.[1];
    expect(reference).toBeDefined();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "%s",
      expect.stringContaining(`reference ${String(reference)}`),
      new Error("SQLITE_BUSY: database is locked"),
    );
  } finally {
    planReads.fail = false;
    logged.mockRestore();
  }
}

// ─── Disputes ────────────────────────────────────────────────────────────────

const DISPUTE_ACTIONS = [
  [
    "simulateDispute",
    () =>
      dispute.simulateDispute(
        "ORD-GUARD-0001",
        "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      ),
  ],
  ["acceptClaim", () => dispute.acceptClaim("PP-D-GUARD-01")],
  [
    "adjudicateDispute",
    () => dispute.adjudicateDispute("PP-D-GUARD-01", "BUYER_FAVOR"),
  ],
] as const;

describe("dispute actions refuse outside offline mode", () => {
  it.each(DISPUTE_ACTIONS)("%s refuses in sandbox mode", async (_n, call) => {
    // The reason/order/dispute are never looked up: the mode gate is first,
    // so an unknown id still produces the offline refusal, not a not-found.
    expectRefusal(await call(), /offline-only/, /Resolution Center/);
  });
});

// ─── Buyer approval (the /approve interstitial) ──────────────────────────────

describe("the buyer-approval action refuses outside offline mode", () => {
  it("approveOrderAction says the emulator is disabled", async () => {
    expectRefusal(
      await approval.approveOrderAction("ORD-GUARD-0001"),
      /emulator is disabled while PayPal Emulator shows real PayPal data/,
    );
  });
});

// ─── Subscription time travel ────────────────────────────────────────────────

/**
 * The six simulations behind requireOfflineSubscriber, each reduced to a
 * no-argument thunk so one table drives them.
 */
const TIME_TRAVEL_ACTIONS = [
  ["fireRenewal", () => subscription.fireRenewal("I-GUARD0001")],
  [
    "advanceSubscriptionTo",
    () => subscription.advanceSubscriptionTo("I-GUARD0001", "2026-12-31"),
  ],
  ["failNextPayment", () => subscription.failNextPayment("I-GUARD0001")],
  ["endTrialNow", () => subscription.endTrialNow("I-GUARD0001")],
  ["startBillingNow", () => subscription.startBillingNow("I-GUARD0001")],
  ["expireSubscription", () => subscription.expireSubscription("I-GUARD0001")],
] as const;

describe("subscription time travel refuses outside offline mode", () => {
  it.each(TIME_TRAVEL_ACTIONS)(
    "%s refuses in sandbox mode",
    async (_n, call) => {
      // The mode gate precedes the subscriber lookup, so the refusal is about
      // time — not about a missing row — even for an id that does not exist.
      expectRefusal(
        await call(),
        /Time-travel is offline-only/,
        /real PayPal bills on real time/,
      );
    },
  );

  it("the refusal points at the Test Lab simulator as the alternative", async () => {
    const result = await subscription.fireRenewal("I-GUARD0001");
    expect(result.error).toMatch(/webhook simulator in the Test Lab/);
  });
});

// ─── Buyer approval of a subscription ────────────────────────────────────────

describe("approveSubscriber refuses outside offline mode", () => {
  it("sends the developer to the real approve link instead", async () => {
    expectRefusal(
      await subscription.approveSubscriber("I-GUARD0001"),
      /Buyer approval happens at PayPal when PayPal Emulator is online/,
      /approve link/,
    );
  });
});

// ─── The other side of the gate ──────────────────────────────────────────────
//
// Offline, the same actions run for real. Asserted here too because the
// refusals above only prove the gate: without these, the result plumbing the
// gate protects (firedEvent, nextBillingDate, the feed link) would be
// unexercised in the unit suite, and the offline e2e projects never see the
// refusal branches. Between the two halves every path is covered.
//
// Moving modes is a state edit now, not an env flip: deleting the stored
// profile leaves PayPal Emulator nothing to authenticate as, which is the whole of
// `envForDataSource` returning "offline". Each mode has its own file in the
// same temp data dir. This block runs last on purpose — the flip is one-way
// here.
describe("subscription actions offline", () => {
  let store: typeof SyncStore;
  let sales: typeof Sales;

  beforeAll(async () => {
    await clearStoredProfiles();
    store = await import("@/lib/sync-store");
    sales = await import("@/lib/emulator/sales");
    await store.upsertSubscriber({
      id: "I-TT0001",
      planId: "P-TT000001",
      planName: "Pro Monthly",
      email: "time.traveller@example.com",
      status: "ACTIVE",
      nextBillingDate: "2026-07-01",
      price: { amount: 29, currency: "USD" },
      createdAt: "2026-06-01T00:00:00Z",
    });
    await store.upsertSubscriber({
      id: "I-TT0002",
      planId: "P-TT000001",
      planName: "Pro Monthly",
      email: "not.started@example.com",
      status: "APPROVED",
      nextBillingDate: "—",
      price: { amount: 29, currency: "USD" },
      createdAt: "2026-06-01T00:00:00Z",
    });
  });

  it("fireRenewal bills a cycle and reports the sale plus the feed link", async () => {
    const result = await subscription.fireRenewal("I-TT0001");
    expect(result.success).toBe(true);
    expect(result.firedEvent).toBe(WEBHOOK_EVENTS.SALE_COMPLETED);
    // One plan interval on from the stored date, not from today.
    expect(result.nextBillingDate).toBe("2026-08-01");
    expect(result.href).toBe("/dashboard/webhooks");
  });

  it("advanceSubscriptionTo chains the interval once per cycle", async () => {
    const result = await subscription.advanceSubscriptionTo(
      "I-TT0001",
      "2026-09-15",
    );
    expect(result.success).toBe(true);
    // Continues from where fireRenewal left off: Aug and Sep bill, Oct is next.
    expect(result.cyclesBilled).toBe(2);
    expect(result.billedThrough).toBe("2026-09-01");
    expect(result.nextBillingDate).toBe("2026-10-01");
  });

  it("endTrialNow refuses a subscription that is not in a trial", async () => {
    const result = await subscription.endTrialNow("I-TT0001");
    expect(result).toEqual({
      success: false,
      error: "This subscription is not in a trial.",
    });
  });

  it("startBillingNow activates an APPROVED subscription", async () => {
    const result = await subscription.startBillingNow("I-TT0002");
    expect(result.success).toBe(true);
    expect(result.firedEvent).toBe(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED);
    expect((await store.getSubscriberById("I-TT0002"))?.status).toBe("ACTIVE");
  });

  it("startBillingNow refuses one that is already billing", async () => {
    const result = await subscription.startBillingNow("I-TT0001");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/waiting for their start date/);
  });

  it("a missing subscription is a not-found, not a crash", async () => {
    const result = await subscription.fireRenewal("I-NOPE");
    expect(result).toEqual({
      success: false,
      error: "Subscription I-NOPE not found",
    });
  });

  it("suspend drives the emulator's own lifecycle endpoint", async () => {
    const result = await subscription.suspendSubscriber("I-TT0001");
    expect(result.success).toBe(true);
    expect(result.firedEvent).toBe(WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED);
    expect((await store.getSubscriberById("I-TT0001"))?.status).toBe(
      "SUSPENDED",
    );
  });

  it("reactivate puts it back, and cancel is terminal", async () => {
    expect((await subscription.reactivateSubscriber("I-TT0001")).success).toBe(
      true,
    );
    expect((await store.getSubscriberById("I-TT0001"))?.status).toBe("ACTIVE");

    const cancelled = await subscription.cancelSubscriber("I-TT0001");
    expect(cancelled.success).toBe(true);
    expect(cancelled.firedEvent).toBe(WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED);
    expect((await store.getSubscriberById("I-TT0001"))?.status).toBe(
      "CANCELLED",
    );
  });

  it("failNextPayment reports both events in delivery order", async () => {
    await store.upsertSubscriber({
      id: "I-TT0003",
      planId: "P-TT000001",
      planName: "Pro Monthly",
      email: "will.fail@example.com",
      status: "ACTIVE",
      nextBillingDate: "2026-07-01",
      price: { amount: 29, currency: "USD" },
      createdAt: "2026-06-01T00:00:00Z",
    });
    const result = await subscription.failNextPayment("I-TT0003");
    expect(result.success).toBe(true);
    expect(result.firedEvent).toBe(
      `${WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED} → ${WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED}`,
    );
    expect((await store.getSubscriberById("I-TT0003"))?.status).toBe(
      "SUSPENDED",
    );
  });

  it.each([
    ["fireRenewal", () => subscription.fireRenewal("I-TT0881")],
    [
      "advanceSubscriptionTo",
      () => subscription.advanceSubscriptionTo("I-TT0881", "2026-12-31"),
    ],
    ["endTrialNow", () => subscription.endTrialNow("I-TT0881")],
    ["failNextPayment", () => subscription.failNextPayment("I-TT0881")],
  ])(
    "boundary, %s on a subscription with no known price: refused, nothing moves (#881)",
    async (_name, run) => {
      await store.upsertSubscriber({
        id: "I-TT0881",
        planId: "P-TT000001",
        planName: "Pro Monthly",
        email: "unpriced@example.com",
        status: "ACTIVE",
        nextBillingDate: "2026-07-01",
        price: null,
        createdAt: "2026-06-01T00:00:00Z",
        trialEndsAt: "2026-06-15",
      });
      const result = await run();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/does not know this subscription's price/);
      // No charge was simulated: status, schedule and balance are as stored.
      expect(await store.getSubscriberById("I-TT0881")).toMatchObject({
        status: "ACTIVE",
        nextBillingDate: "2026-07-01",
        price: null,
      });
      expect(
        (await store.getSubscriberById("I-TT0881"))?.outstandingBalance,
      ).toBeUndefined();
    },
  );

  it("expireSubscription is terminal", async () => {
    const result = await subscription.expireSubscription("I-TT0003");
    expect(result.success).toBe(true);
    expect(result.firedEvent).toBe(WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED);
    expect((await store.getSubscriberById("I-TT0003"))?.status).toBe("EXPIRED");
  });

  it("boundary, advanceSubscriptionTo a date before the trial ends: refused, nothing moves", async () => {
    await store.upsertSubscriber({
      id: "I-TT0004",
      planId: "P-TT000001",
      planName: "Pro Monthly",
      email: "on.trial@example.com",
      status: "ACTIVE",
      nextBillingDate: "2026-07-01",
      price: { amount: 29, currency: "USD" },
      createdAt: "2026-06-01T00:00:00Z",
    });
    await store.setSubscriberTrialEnd("I-TT0004", "2026-06-20T00:00:00Z");

    const result = await subscription.advanceSubscriptionTo(
      "I-TT0004",
      "2026-06-19",
    );
    // Nothing bills during a trial, so the refusal names when it ends
    // rather than silently advancing a date no money moved against.
    expect(result).toEqual({
      success: false,
      error: "The trial runs until 2026-06-20: nothing bills before then.",
    });
    expect(await store.getSubscriberById("I-TT0004")).toMatchObject({
      nextBillingDate: "2026-07-01",
      trialEndsAt: "2026-06-20T00:00:00Z",
    });
  });

  it("endTrialNow converts the trial at the plan's regular price", async () => {
    const result = await subscription.endTrialNow("I-TT0004");
    expect(result.success).toBe(true);
    // The trial-to-paid conversion a handler must catch.
    expect(result.firedEvent).toBe(WEBHOOK_EVENTS.SALE_COMPLETED);
    expect(result.nextBillingDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.href).toBe("/dashboard/webhooks");

    const after = await store.getSubscriberById("I-TT0004");
    expect(after?.status).toBe("ACTIVE");
    // The trial window is cleared, so a second End trial is refused.
    expect(after?.trialEndsAt ?? null).toBeNull();
    expect((await subscription.endTrialNow("I-TT0004")).error).toMatch(
      /not in a trial/,
    );
    // End trial bills on the real calendar, not on the trial's end date: the
    // conversion is "now", so its sale is dated today.
    const [sale] = await sales.recordedSales("I-TT0004");
    expect(sale?.time.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10));
  });

  it("revising onto a plan that does not exist is refused, not applied", async () => {
    const before = await store.getSubscriberById("I-TT0004");
    const result = await subscription.reviseSubscriber(
      "I-TT0004",
      "P-DOES-NOT-EXIST",
    );
    expect(result.success).toBe(false);
    expect(typeof result.error).toBe("string");
    // The stored plan is untouched — a refused revise must not half-apply.
    expect((await store.getSubscriberById("I-TT0004"))?.planId).toBe(
      before?.planId,
    );
  });

  it("reviseSubscriber answers a failed plan read with a sentence and a reference (#1164)", async () => {
    // The revise reads the plans to find its target; that read failing is a
    // fault of PayPal Emulator's, not a refusal of the plan change.
    const before = await store.getSubscriberById("I-TT0004");
    await expectStoreFault(
      () => subscription.reviseSubscriber("I-TT0004", "P-TT000001"),
      "change that subscription's plan",
    );
    expect((await store.getSubscriberById("I-TT0004"))?.planId).toBe(
      before?.planId,
    );
  });

  it("approveSubscriber answers a failed plan read with a sentence and a reference (#1164)", async () => {
    await store.upsertSubscriber({
      id: "I-TT0005",
      planId: "P-TT000001",
      planName: "Pro Monthly",
      email: "approve.read.fails@example.com",
      status: "APPROVAL_PENDING",
      nextBillingDate: "—",
      price: { amount: 29, currency: "USD" },
      createdAt: "2026-06-01T00:00:00Z",
    });
    await expectStoreFault(
      () => subscription.approveSubscriber("I-TT0005"),
      "approve that subscription",
    );
    expect((await store.getSubscriberById("I-TT0005"))?.status).toBe(
      "APPROVAL_PENDING",
    );
  });

  it("suspending a cancelled subscription is refused by the emulator", async () => {
    // I-TT0001 was cancelled above — terminal, so the emulator's own
    // lifecycle guard answers, and the action surfaces ITS message rather
    // than reporting a suspend that never happened.
    const result = await subscription.suspendSubscriber("I-TT0001");
    expect(result.success).toBe(false);
    expect(typeof result.error).toBe("string");
    expect((await store.getSubscriberById("I-TT0001"))?.status).toBe(
      "CANCELLED",
    );
  });
});

// ─── Advance to date ─────────────────────────────────────────────────────────
//
// Still offline: the flip above is one-way. Each case stores its own
// subscription, so what one bills cannot shift another's dates.
describe("advanceSubscriptionTo offline", () => {
  let store: typeof SyncStore;
  let sales: typeof Sales;
  let handlers: typeof SubscriptionHandlers;

  const PLANS = [
    ["P-ADVDAY", "DAY"],
    ["P-ADVWEEK", "WEEK"],
    ["P-ADVMONTH", "MONTH"],
    ["P-ADVYEAR", "YEAR"],
  ] as const;

  beforeAll(async () => {
    store = await import("@/lib/sync-store");
    sales = await import("@/lib/emulator/sales");
    handlers = await import("@/lib/emulator/handlers/subscriptions");
    for (const [id, interval] of PLANS) {
      await store.insertPlan({
        id,
        name: `Advance ${interval.toLowerCase()}`,
        description: "Billed by Advance to date",
        price: { amount: 10, currency: "USD" },
        interval,
        intervalCount: 1,
        subscribers: 0,
        status: "ACTIVE",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
  });

  async function stored(
    id: string,
    planId: (typeof PLANS)[number][0],
    nextBillingDate: string,
    status: "ACTIVE" | "SUSPENDED" = "ACTIVE",
  ): Promise<string> {
    await store.upsertSubscriber({
      id,
      planId,
      planName: "Advance plan",
      email: `${id.toLowerCase()}@example.com`,
      status,
      nextBillingDate,
      price: { amount: 10, currency: "USD" },
      createdAt: "2026-06-01T00:00:00Z",
    });
    return id;
  }

  /** The instant each recorded sale is dated, oldest first. */
  async function saleTimes(id: string): Promise<string[]> {
    return (await sales.recordedSales(id)).map((sale) => sale.time);
  }

  it("happy path: a monthly subscription advanced to 2027-02-15 bills four cycles in order, each sale dated its cycle", async () => {
    const id = await stored("I-ADV0001", "P-ADVMONTH", "2026-11-01");
    const result = await subscription.advanceSubscriptionTo(id, "2027-02-15");
    expect(result).toEqual({
      success: true,
      firedEvent: WEBHOOK_EVENTS.SALE_COMPLETED,
      nextBillingDate: "2027-03-01",
      cyclesBilled: 4,
      billedThrough: "2027-02-01",
      href: "/dashboard/webhooks",
      hrefLabel: "View the webhook feed",
    });
    expect(await saleTimes(id)).toEqual([
      "2026-11-01T00:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
      "2027-02-01T00:00:00.000Z",
    ]);
    const ids = (await sales.recordedSales(id)).map((sale) => sale.saleId);
    expect(new Set(ids).size).toBe(4);
    expect((await store.getSubscriberById(id))?.nextBillingDate).toBe(
      "2027-03-01",
    );

    // The transaction list filters on those dates: a January window holds
    // exactly the January cycle, not four sales dated today.
    const january = await handlers.handleListSubscriptionTransactions(
      id,
      new URLSearchParams({
        start_time: "2027-01-01T00:00:00Z",
        end_time: "2027-01-31T23:59:59Z",
      }),
    );
    expect(january.status).toBe(200);
    expect(january.body).toMatchObject({
      transactions: [{ id: ids[2], time: "2027-01-01T00:00:00.000Z" }],
    });

    // The chip's date comes from the same ledger: the latest sale, while it
    // is after today, and nothing once today has caught up with it.
    expect(await sales.simulatedBillingDays([id], "2026-10-29")).toEqual(
      new Map([[id, "2027-02-01"]]),
    );
    expect(await sales.simulatedBillingDays([id], "2027-02-01")).toEqual(
      new Map(),
    );
  });

  it("happy path: a trial ending 2026-11-20, advanced to 2027-01-10, converts on its end date and bills the next cycle", async () => {
    const id = await stored("I-ADV0002", "P-ADVMONTH", "2026-11-20");
    await store.setSubscriberTrialEnd(id, "2026-11-20");
    const result = await subscription.advanceSubscriptionTo(id, "2027-01-10");
    expect(result).toMatchObject({
      success: true,
      cyclesBilled: 2,
      billedThrough: "2026-12-20",
      nextBillingDate: "2027-01-20",
    });
    expect(await saleTimes(id)).toEqual([
      "2026-11-20T00:00:00.000Z",
      "2026-12-20T00:00:00.000Z",
    ]);
    const after = await store.getSubscriberById(id);
    expect(after?.trialEndsAt ?? null).toBeNull();
    expect(after?.nextBillingDate).toBe("2027-01-20");
  });

  it("happy path: Renew now dates its sale with the cycle it billed", async () => {
    const id = await stored("I-ADV0003", "P-ADVMONTH", "2026-12-05");
    expect((await subscription.fireRenewal(id)).nextBillingDate).toBe(
      "2027-01-05",
    );
    expect(await saleTimes(id)).toEqual(["2026-12-05T00:00:00.000Z"]);
  });

  it("boundary: a target equal to the next billing date bills exactly that one cycle", async () => {
    const id = await stored("I-ADV0004", "P-ADVMONTH", "2026-11-01");
    const result = await subscription.advanceSubscriptionTo(id, "2026-11-01");
    expect(result).toMatchObject({
      success: true,
      cyclesBilled: 1,
      billedThrough: "2026-11-01",
      nextBillingDate: "2026-12-01",
    });
    expect(await saleTimes(id)).toEqual(["2026-11-01T00:00:00.000Z"]);
  });

  it.each([
    [
      "weekly steps 7 days",
      "P-ADVWEEK",
      "2026-11-02",
      "2026-11-20",
      ["2026-11-02", "2026-11-09", "2026-11-16"],
      "2026-11-23",
    ],
    [
      "yearly steps a year",
      "P-ADVYEAR",
      "2026-11-01",
      "2028-11-01",
      ["2026-11-01", "2027-11-01", "2028-11-01"],
      "2029-11-01",
    ],
    // Date's own overflow, as before: a month from Jan 31 is Mar 3.
    [
      "a month from the 31st overflows as Date does",
      "P-ADVMONTH",
      "2027-01-31",
      "2027-03-31",
      ["2027-01-31", "2027-03-03"],
      "2027-04-03",
    ],
  ] as const)(
    "boundary, %s",
    async (_name, planId, next, target, billed, nextAfter) => {
      const id = await stored(`I-ADV-${planId}-${next}`, planId, next);
      const result = await subscription.advanceSubscriptionTo(id, target);
      expect(result).toMatchObject({
        success: true,
        cyclesBilled: billed.length,
        nextBillingDate: nextAfter,
      });
      expect(await saleTimes(id)).toEqual(
        billed.map((day) => `${day}T00:00:00.000Z`),
      );
    },
  );

  it("boundary: a weekly cycle across the UK spring clock change stays on its UTC day, in Europe/London", async () => {
    // Pinned for this case only: on a UTC host local and UTC arithmetic
    // agree, so the case would pass against the local-zone bug it guards.
    // Node rereads TZ when it is assigned.
    const zone = process.env.TZ;
    process.env.TZ = "Europe/London";
    try {
      // The zone really is in force and really changes offset in between.
      expect(new Date("2027-03-25T00:00:00Z").getTimezoneOffset()).toBe(0);
      expect(new Date("2027-04-01T00:00:00Z").getTimezoneOffset()).toBe(-60);

      const id = await stored("I-ADV-DST", "P-ADVWEEK", "2027-03-25");
      const result = await subscription.advanceSubscriptionTo(id, "2027-04-01");
      expect(result).toMatchObject({
        success: true,
        cyclesBilled: 2,
        nextBillingDate: "2027-04-08",
      });
      expect(await saleTimes(id)).toEqual([
        "2027-03-25T00:00:00.000Z",
        "2027-04-01T00:00:00.000Z",
      ]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("boundary: 366 daily cycles bill, the most one advance allows", async () => {
    const id = await stored("I-ADV0366", "P-ADVDAY", "2026-11-01");
    const result = await subscription.advanceSubscriptionTo(id, "2027-11-01");
    expect(result).toMatchObject({
      success: true,
      cyclesBilled: 366,
      billedThrough: "2027-11-01",
      nextBillingDate: "2027-11-02",
    });
  }, 60_000);

  it.each([
    [
      "the day before the next billing date",
      "2026-11-01",
      "2026-10-31",
      "Nothing bills by 2026-10-31: the next billing date is 2026-11-01.",
    ],
    [
      "367 daily cycles",
      "2026-11-01",
      "2027-11-02",
      "Advancing to 2027-11-02 would bill 367 cycles, more than the 366 one advance can bill. Choose an earlier date.",
    ],
    [
      "no next billing date",
      "",
      "2027-01-01",
      "This subscription has no next billing date, so there is no cycle to advance from.",
    ],
    [
      "a date the calendar does not have",
      "2026-11-01",
      "2027-02-30",
      "That is not a calendar date. Choose the date to advance billing to as YYYY-MM-DD.",
    ],
    [
      "a malformed date",
      "2026-11-01",
      "next friday",
      "That is not a calendar date. Choose the date to advance billing to as YYYY-MM-DD.",
    ],
  ])(
    "boundary, %s: refused, nothing bills and nothing moves",
    async (name, next, target, error) => {
      const id = await stored(`I-ADVNO-${name}`, "P-ADVDAY", next);
      expect(await subscription.advanceSubscriptionTo(id, target)).toEqual({
        success: false,
        error,
      });
      expect(await saleTimes(id)).toEqual([]);
      expect((await store.getSubscriberById(id))?.nextBillingDate).toBe(next);
    },
  );

  it("boundary: a subscription that is not ACTIVE is refused, as every billing simulation is", async () => {
    const id = await stored(
      "I-ADV0SUS",
      "P-ADVMONTH",
      "2026-11-01",
      "SUSPENDED",
    );
    expect(await subscription.advanceSubscriptionTo(id, "2027-01-01")).toEqual({
      success: false,
      error: "Only ACTIVE subscriptions bill. This one is SUSPENDED.",
    });
    expect(await saleTimes(id)).toEqual([]);
  });
});

// The offline halves of the other two files, for the same reason: their
// refusal branches are asserted above, so without these the success paths
// they guard would only ever run in the browser.
describe("dispute and buyer approval offline", () => {
  let store: typeof SyncStore;

  beforeAll(async () => {
    store = await import("@/lib/sync-store");
    await store.insertPayment(
      {
        kind: "order",
        id: "ORD-APPR001",
        status: "PENDING",
        intent: "CAPTURE",
        amount: 25,
        currency: "USD",
        customer: "buyer.approves@example.com",
        createdAt: "2026-06-01T00:00:00Z",
      },
      "emulator",
    );
    await store.insertPayment(
      {
        kind: "order",
        id: "ORD-DISP001",
        status: "COMPLETED",
        intent: "CAPTURE",
        amount: 40,
        currency: "USD",
        customer: "buyer.disputes@example.com",
        createdAt: "2026-06-01T00:00:00Z",
      },
      "emulator",
    );
  });

  it("approveOrderAction approves a PENDING order through the emulator", async () => {
    const result = await approval.approveOrderAction("ORD-APPR001");
    expect(result.success).toBe(true);
    // No application_context on this order, so there is nowhere to send the
    // buyer — the interstitial keeps them on its own success panel.
    expect(result.returnUrl).toBeUndefined();
    expect((await store.getPaymentById("ORD-APPR001"))?.status).toBe(
      "APPROVED",
    );
  });

  it("approveOrderAction surfaces the emulator's message for an unknown token, naming the id", async () => {
    // The handler's own sentence, not the generic `details` description,
    // which names no id (#1185).
    expect(await approval.approveOrderAction("ORD-NO-SUCH-TOKEN")).toEqual({
      success: false,
      error:
        "Order ORD-NO-SUCH-TOKEN not found. It may have been removed by a data reset: create it again and open its approve link.",
    });
  });

  it("approveOrderAction returns a failed result when the plan read fails", async () => {
    // A subscription token reaches the trial lookup, the one plan read on the
    // approve path. A rejection there must come back as the ActionResult the
    // approval page renders inline, not escape into app/error.tsx, and the
    // buyer reads a sentence and a reference, not the store's message (#1164).
    await store.upsertSubscriber({
      id: "I-APPR0001",
      planId: "P-TT000001",
      planName: "Pro Monthly",
      email: "plan.read.fails@example.com",
      status: "APPROVAL_PENDING",
      nextBillingDate: "—",
      price: { amount: 29, currency: "USD" },
      createdAt: "2026-06-01T00:00:00Z",
    });
    await expectStoreFault(
      () => approval.approveOrderAction("I-APPR0001"),
      "approve that",
    );
    // Refused before any write: the subscription is still awaiting approval.
    expect((await store.getSubscriberById("I-APPR0001"))?.status).toBe(
      "APPROVAL_PENDING",
    );
  });

  it("simulateDispute opens a dispute against a captured payment", async () => {
    const result = await dispute.simulateDispute(
      "ORD-DISP001",
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    );
    expect(result).toEqual({ success: true });
  });

  it("simulateDispute refuses a reason it does not know", async () => {
    expect(
      await dispute.simulateDispute("ORD-DISP001", "NOT_A_REAL_REASON"),
    ).toEqual({ success: false, error: "Unknown dispute reason." });
  });

  it("simulateDispute refuses a payment that was never captured", async () => {
    const result = await dispute.simulateDispute(
      "ORD-APPR001",
      "INCORRECT_AMOUNT",
    );
    expect(result.success).toBe(false);
    // Only money that actually moved can be disputed.
    expect(result.error).toMatch(/Only captured \(COMPLETED\) payments/);
  });

  it("simulateDispute reports an order that does not exist", async () => {
    expect(
      await dispute.simulateDispute("ORD-GHOST", "INCORRECT_AMOUNT"),
    ).toEqual({ success: false, error: "Order ORD-GHOST not found" });
  });
});
