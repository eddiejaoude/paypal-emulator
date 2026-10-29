/**
 * The write side of lib/sync-store.ts — the SQL that records what the money
 * path did.
 *
 * `setPaymentRefund` is the sharpest example of why this matters: the
 * refund-aware revenue math in aggregates.test.ts reads the running total
 * this function writes, and nothing pinned the write itself. Same for the
 * subscriber writers behind every BILLING.SUBSCRIPTION.* transition, the
 * plan/product/endpoint writers behind the emulator's catalog endpoints, and
 * `resetAllPayPalEmulatorData`, which must clear every table its database file owns
 * or the "Reset all data" button leaves ghosts behind.
 *
 * Real SQLite in a temp dir; the guarantees are about SQL, so they are
 * asserted in SQL. Nothing is mocked, with two exceptions. The reset's
 * deletion of a pre-#274 `live.db` is a file on disk rather than a table,
 * so it is asserted on the disk, for the same reason. And two #873 tests
 * wrap the client's `execute` and `batch` in a pass-through spy: the call
 * still reaches the real SQLite, but one test records the rows each call
 * hands back (to prove no stored row is read into the process) and the
 * other writes a late webhook observation just before the sync's batch
 * runs (to prove the batch sees it). Neither changes what SQLite does;
 * they only observe the store's calls or reach the moment between the
 * start of a sync and its write.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";
import type { Client } from "@libsql/client";
import type * as DbModule from "@/lib/db";
import type * as SyncStoreModule from "@/lib/sync-store";
import type {
  BillingPlan,
  Order,
  PaymentTransaction,
  Product,
  Subscriber,
  WebhookEndpoint,
} from "@/types";
import { PAYMENT_SOURCES } from "@/types";
import { at } from "../support/at";

const dataDir = tempDataDir("writers", {
  environment: "offline",
  credentials: false,
});
let store: typeof SyncStoreModule;
let dbModule: typeof DbModule;

beforeAll(async () => {
  store = await import("@/lib/sync-store");
  dbModule = await import("@/lib/db");
});

beforeEach(async () => {
  await store.resetAllPayPalEmulatorData();
});

function order(partial: Partial<Order> & Pick<Order, "id">): Order {
  return {
    kind: "order",
    status: "COMPLETED",
    amount: 100,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-02-01T00:00:00.000Z",
    intent: "CAPTURE",
    ...partial,
  };
}

function subscriber(
  partial: Partial<Subscriber> & Pick<Subscriber, "id">,
): Subscriber {
  return {
    planId: "P-BASE",
    planName: "Base",
    email: "subscriber@example.com",
    status: "ACTIVE",
    nextBillingDate: "2026-03-01",
    price: { amount: 29, currency: "USD" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

function plan(
  partial: Partial<BillingPlan> & Pick<BillingPlan, "id">,
): BillingPlan {
  return {
    name: "Pro Monthly",
    description: "Everything in Pro",
    price: { amount: 29, currency: "USD" },
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

function product(partial: Partial<Product> & Pick<Product, "id">): Product {
  return {
    name: partial.id,
    description: "",
    type: "SERVICE",
    category: "SOFTWARE",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

function endpoint(
  partial: Partial<WebhookEndpoint> & Pick<WebhookEndpoint, "id">,
): WebhookEndpoint {
  return {
    url: "https://app.example.com/hook",
    events: ["PAYMENT.CAPTURE.COMPLETED"],
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

// ─── Payments ────────────────────────────────────────────────────────────────

describe("setPaymentStatus", () => {
  it("moves a stored order's status", async () => {
    await store.insertPayment(
      order({ id: "ORD-STAT", status: "PENDING" }),
      "emulator",
    );
    await store.setPaymentStatus("ORD-STAT", "COMPLETED");
    expect((await store.getOrderById("ORD-STAT"))?.status).toBe("COMPLETED");
  });

  it("touches only the row it names", async () => {
    await store.insertPayment(
      order({ id: "ORD-A", status: "PENDING" }),
      "emulator",
    );
    await store.insertPayment(
      order({ id: "ORD-B", status: "PENDING" }),
      "emulator",
    );
    await store.setPaymentStatus("ORD-A", "VOIDED");

    expect((await store.getOrderById("ORD-A"))?.status).toBe("VOIDED");
    expect((await store.getOrderById("ORD-B"))?.status).toBe("PENDING");
  });

  it("is a no-op for an id that is not stored", async () => {
    await store.setPaymentStatus("ORD-GHOST", "COMPLETED");
    expect(await store.getOrderById("ORD-GHOST")).toBeNull();
  });
});

describe("setPaymentRefund", () => {
  it("writes the running total and the status together", async () => {
    await store.insertPayment(order({ id: "ORD-REF", amount: 80 }), "emulator");
    await store.setPaymentRefund("ORD-REF", 20, "PARTIALLY_REFUNDED");

    expect(await store.getOrderById("ORD-REF")).toMatchObject({
      status: "PARTIALLY_REFUNDED",
      refundedAmount: 20,
    });
  });

  it("accumulates across successive partial refunds", async () => {
    await store.insertPayment(
      order({ id: "ORD-REF2", amount: 80 }),
      "emulator",
    );
    await store.setPaymentRefund("ORD-REF2", 20, "PARTIALLY_REFUNDED");
    await store.setPaymentRefund("ORD-REF2", 55, "PARTIALLY_REFUNDED");
    await store.setPaymentRefund("ORD-REF2", 80, "REFUNDED");

    expect(await store.getOrderById("ORD-REF2")).toMatchObject({
      status: "REFUNDED",
      refundedAmount: 80,
    });
  });

  it("keeps sub-cent-free decimals intact — this figure feeds revenue math", async () => {
    await store.insertPayment(
      order({ id: "ORD-REF3", amount: 19.99 }),
      "emulator",
    );
    await store.setPaymentRefund("ORD-REF3", 6.66, "PARTIALLY_REFUNDED");
    expect((await store.getOrderById("ORD-REF3"))?.refundedAmount).toBe(6.66);
  });

  it("leaves an unrefunded row with no refunded amount at all", async () => {
    await store.insertPayment(order({ id: "ORD-REF4" }), "emulator");
    expect((await store.getOrderById("ORD-REF4"))?.refundedAmount).toBeFalsy();
  });
});

describe("replacePayments decides and writes in one transaction (#873)", () => {
  const sync = (rows: PaymentTransaction[]) =>
    store.replacePayments(rows, "reporting", ["reporting"]);

  /** Every column of one stored row, or undefined when it is gone. */
  async function storedRow(rowKey: string) {
    const db = await dbModule.getDb();
    const result = await db.execute({
      sql: `SELECT * FROM synced_transactions WHERE row_key = ?`,
      args: [rowKey],
    });
    return result.rows[0];
  }

  it("happy path: a sync with no differences reports changed 0 and removed 0", async () => {
    const rows = [reportingRow({ id: "TXN-1" }), reportingRow({ id: "TXN-2" })];
    expect(await sync(rows)).toEqual({ removed: 0, changed: 2 });

    expect(await sync(rows)).toEqual({ removed: 0, changed: 0 });
  });

  it("happy path: a sync with one new row reports changed 1", async () => {
    await sync([reportingRow({ id: "TXN-1" })]);

    expect(
      await sync([
        reportingRow({ id: "TXN-1" }),
        reportingRow({ id: "TXN-2" }),
      ]),
    ).toEqual({ removed: 0, changed: 1 });
  });

  it("boundary: a reporting row naming an observed order (ODR) removes it and inherits its first_seen_at", async () => {
    await store.insertPayment(order({ id: "ORD-SEEN" }), "proxy");
    const db = await dbModule.getDb();
    await db.execute({
      sql: `UPDATE synced_transactions SET first_seen_at = ? WHERE row_key = ?`,
      args: ["2026-01-02T03:04:05.000Z", "ORD-SEEN"],
    });

    const result = await sync([
      reportingRow({
        id: "TXN-PUB",
        paypalReferenceId: "ORD-SEEN",
        paypalReferenceType: "ODR",
      }),
    ]);

    // One row written, one observation superseded; a supersede is not a loss.
    expect(result).toEqual({ removed: 0, changed: 2 });
    expect(await storedRow("ORD-SEEN")).toBeUndefined();
    expect((await storedRow("TXN-PUB"))?.first_seen_at).toBe(
      "2026-01-02T03:04:05.000Z",
    );
  });

  it("boundary: an emulator row and an unsuperseded observed row are not read into memory and stay unchanged", async () => {
    await store.insertPayment(order({ id: "ORD-EMU" }), "emulator");
    await store.insertPayment(order({ id: "ORD-OBS" }), "proxy");
    await sync([reportingRow({ id: "TXN-OLD" })]);
    const before = {
      emulator: await storedRow("ORD-EMU"),
      observed: await storedRow("ORD-OBS"),
    };

    // Every row the sync's own statements hand back to this process.
    const db = await dbModule.getDb();
    const returned: unknown[] = [];
    const execute = db.execute.bind(db);
    const batch = db.batch.bind(db);
    const executeSpy = vi
      .spyOn(db, "execute")
      .mockImplementation(async (...args: Parameters<Client["execute"]>) => {
        const result = await execute(...args);
        returned.push(...result.rows);
        return result;
      });
    const batchSpy = vi
      .spyOn(db, "batch")
      .mockImplementation(async (...args: Parameters<Client["batch"]>) => {
        const results = await batch(...args);
        for (const result of results) returned.push(...result.rows);
        return results;
      });
    try {
      await sync([reportingRow({ id: "TXN-NEW" })]);
    } finally {
      executeSpy.mockRestore();
      batchSpy.mockRestore();
    }

    const read = JSON.stringify(returned);
    expect(read).not.toContain("ORD-EMU");
    expect(read).not.toContain("ORD-OBS");
    expect(await storedRow("ORD-EMU")).toEqual(before.emulator);
    expect(await storedRow("ORD-OBS")).toEqual(before.observed);
  });

  it("boundary: an observed row written between the start of the sync and its write is superseded in the same run", async () => {
    const db = await dbModule.getDb();
    const batch = db.batch.bind(db);
    // A capture webhook landing after the sync was called but before it
    // writes: the moment a read taken outside the write used to miss.
    const batchSpy = vi
      .spyOn(db, "batch")
      .mockImplementationOnce(async (...args: Parameters<Client["batch"]>) => {
        await store.insertPayment(order({ id: "ORD-LATE" }), "webhook");
        return batch(...args);
      });
    let result: { removed: number; changed: number };
    try {
      result = await sync([
        reportingRow({
          id: "TXN-LATE",
          paypalReferenceId: "ORD-LATE",
          paypalReferenceType: "ODR",
        }),
      ]);
    } finally {
      batchSpy.mockRestore();
    }

    expect(result).toEqual({ removed: 0, changed: 2 });
    expect(await storedRow("ORD-LATE")).toBeUndefined();
    expect(await store.countPayments()).toBe(1);
  });

  it("boundary: a reseed rewrites a row an in-place setter changed although its raw JSON did not", async () => {
    const sample = order({ id: "ORD-SAMPLE", status: "PENDING" });
    await store.replacePayments([sample], "emulator", PAYMENT_SOURCES);
    await store.setPaymentStatus("ORD-SAMPLE", "COMPLETED");

    const result = await store.replacePayments(
      [sample],
      "emulator",
      PAYMENT_SOURCES,
    );

    expect(result).toEqual({ removed: 0, changed: 1 });
    expect((await store.getOrderById("ORD-SAMPLE"))?.status).toBe("PENDING");
  });
});

// ─── Subscribers ─────────────────────────────────────────────────────────────

describe("upsertSubscriber", () => {
  it("inserts a subscriber and reads every field back", async () => {
    await store.upsertSubscriber(
      subscriber({ id: "I-UP1", trialEndsAt: "2026-02-15" }),
    );
    expect(await store.getSubscriberById("I-UP1")).toEqual(
      subscriber({ id: "I-UP1", trialEndsAt: "2026-02-15" }),
    );
  });

  it("updates in place rather than duplicating the row", async () => {
    await store.upsertSubscriber(
      subscriber({ id: "I-UP2", price: { amount: 29, currency: "USD" } }),
    );
    await store.upsertSubscriber(
      subscriber({
        id: "I-UP2",
        price: { amount: 59, currency: "USD" },
        planName: "Pro Plus",
      }),
    );

    expect(await store.getSubscribers()).toHaveLength(1);
    expect(await store.getSubscriberById("I-UP2")).toMatchObject({
      price: { amount: 59, currency: "USD" },
      planName: "Pro Plus",
    });
  });

  it("boundary, no stated price: reads back unknown, never 0 USD (#881)", async () => {
    await store.upsertSubscriber(subscriber({ id: "I-UNPRICED", price: null }));
    expect((await store.getSubscriberById("I-UNPRICED"))?.price).toBeNull();
  });

  it("boundary, a price stated later replaces the unknown one", async () => {
    await store.upsertSubscriber(subscriber({ id: "I-LATER", price: null }));
    await store.upsertSubscriber(
      subscriber({ id: "I-LATER", price: { amount: 12.5, currency: "EUR" } }),
    );
    expect((await store.getSubscriberById("I-LATER"))?.price).toEqual({
      amount: 12.5,
      currency: "EUR",
    });
  });

  it("returns null for an unknown subscription id", async () => {
    expect(await store.getSubscriberById("I-GHOST")).toBeNull();
  });
});

describe("updateSubscriberStatus", () => {
  it("sets the status alone when no billing date is given", async () => {
    await store.upsertSubscriber(
      subscriber({ id: "I-ST1", nextBillingDate: "2026-03-01" }),
    );
    await store.updateSubscriberStatus("I-ST1", "SUSPENDED");

    expect(await store.getSubscriberById("I-ST1")).toMatchObject({
      status: "SUSPENDED",
      // Suspension does not reschedule the bill.
      nextBillingDate: "2026-03-01",
    });
  });

  it("sets the status and the next billing date together", async () => {
    await store.upsertSubscriber(
      subscriber({
        id: "I-ST2",
        status: "APPROVAL_PENDING",
        nextBillingDate: "—",
      }),
    );
    await store.updateSubscriberStatus("I-ST2", "ACTIVE", "2026-04-15");

    expect(await store.getSubscriberById("I-ST2")).toMatchObject({
      status: "ACTIVE",
      nextBillingDate: "2026-04-15",
    });
  });

  it("is a no-op for an unknown subscriber", async () => {
    await store.updateSubscriberStatus("I-GHOST", "CANCELLED");
    expect(await store.getSubscribers()).toEqual([]);
  });
});

describe("updateSubscriberPlan", () => {
  it("applies a plan change without disturbing the rest of the row", async () => {
    await store.upsertSubscriber(
      subscriber({ id: "I-PLAN1", nextBillingDate: "2026-03-01" }),
    );
    await store.updateSubscriberPlan("I-PLAN1", {
      planId: "P-ENTERPRISE",
      planName: "Enterprise",
      price: { amount: 199, currency: "EUR" },
    });

    expect(await store.getSubscriberById("I-PLAN1")).toMatchObject({
      planId: "P-ENTERPRISE",
      planName: "Enterprise",
      price: { amount: 199, currency: "EUR" },
      // A revise changes the plan, not the schedule or the status.
      status: "ACTIVE",
      nextBillingDate: "2026-03-01",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("boundary, the new plan states no price: the old plan's price is not kept", async () => {
    await store.upsertSubscriber(subscriber({ id: "I-PLAN2" }));
    await store.updateSubscriberPlan("I-PLAN2", {
      planId: "P-TIERED",
      planName: "Tiered",
      price: null,
    });
    expect(await store.getSubscriberById("I-PLAN2")).toMatchObject({
      planId: "P-TIERED",
      price: null,
    });
  });
});

describe("updateSubscriberFromEvent", () => {
  it("an event that states a price prices a row stored with none (#881)", async () => {
    await store.upsertSubscriber(subscriber({ id: "I-EV1", price: null }));
    await store.updateSubscriberFromEvent("I-EV1", {
      price: { amount: 9.99, currency: "GBP" },
    });
    expect((await store.getSubscriberById("I-EV1"))?.price).toEqual({
      amount: 9.99,
      currency: "GBP",
    });
  });

  it("boundary, an event with no price leaves an unknown price unknown", async () => {
    await store.upsertSubscriber(subscriber({ id: "I-EV2", price: null }));
    await store.updateSubscriberFromEvent("I-EV2", { status: "SUSPENDED" });
    expect(await store.getSubscriberById("I-EV2")).toMatchObject({
      status: "SUSPENDED",
      price: null,
    });
  });
});

describe("setSubscriberTrialEnd", () => {
  it("sets and then clears the trial window", async () => {
    await store.upsertSubscriber(subscriber({ id: "I-TRIAL" }));
    await store.setSubscriberTrialEnd("I-TRIAL", "2026-02-14");
    expect((await store.getSubscriberById("I-TRIAL"))?.trialEndsAt).toBe(
      "2026-02-14",
    );

    await store.setSubscriberTrialEnd("I-TRIAL", null);
    expect(
      (await store.getSubscriberById("I-TRIAL"))?.trialEndsAt,
    ).toBeUndefined();
  });
});

describe("upsertSubscribers", () => {
  it("writes a batch in one go and does nothing for an empty one", async () => {
    await store.upsertSubscribers([
      subscriber({ id: "I-BATCH1" }),
      subscriber({ id: "I-BATCH2", email: "other@example.com" }),
    ]);
    expect((await store.getSubscribers()).map((s) => s.id).sort()).toEqual([
      "I-BATCH1",
      "I-BATCH2",
    ]);

    await store.upsertSubscribers([]);
    expect(await store.getSubscribers()).toHaveLength(2);
  });
});

// ─── Plans ───────────────────────────────────────────────────────────────────

describe("insertPlan", () => {
  it("stores a plan, trial included, and replaces one inserted again", async () => {
    await store.insertPlan(
      plan({ id: "P-INS1", trial: { price: 0, days: 14 } }),
    );
    let stored = (await store.getSyncedPlans()).find((p) => p.id === "P-INS1");
    expect(stored).toMatchObject({
      name: "Pro Monthly",
      price: { amount: 29, currency: "USD" },
      interval: "MONTH",
      intervalCount: 1,
      status: "ACTIVE",
      trial: { price: 0, days: 14 },
    });

    await store.insertPlan(plan({ id: "P-INS1", name: "Renamed" }));
    expect(await store.getSyncedPlans()).toHaveLength(1);
    stored = (await store.getSyncedPlans()).find((p) => p.id === "P-INS1");
    expect(stored?.name).toBe("Renamed");
    // Replaced, so the trial is gone too.
    expect(stored?.trial).toBeUndefined();
  });
});

describe("setPlanPrice", () => {
  it("rewrites only the price", async () => {
    await store.insertPlan(plan({ id: "P-PRICE" }));
    await store.setPlanPrice("P-PRICE", { amount: 39.5, currency: "USD" });

    const stored = (await store.getSyncedPlans()).find(
      (p) => p.id === "P-PRICE",
    );
    expect(stored).toMatchObject({
      price: { amount: 39.5, currency: "USD" },
      name: "Pro Monthly",
      status: "ACTIVE",
    });
  });

  it("prices a plan stored with no fixed price, in the currency it is given", async () => {
    await store.insertPlan(plan({ id: "P-PRICE-NONE", price: null }));
    await store.setPlanPrice("P-PRICE-NONE", { amount: 12, currency: "GBP" });

    const stored = (await store.getSyncedPlans()).find(
      (p) => p.id === "P-PRICE-NONE",
    );
    expect(stored?.price).toEqual({ amount: 12, currency: "GBP" });
  });
});

describe("setPlanDetails", () => {
  it("renames without blanking the description, and vice versa", async () => {
    await store.insertPlan(plan({ id: "P-DET" }));

    await store.setPlanDetails("P-DET", { name: "Renamed only" });
    let stored = (await store.getSyncedPlans()).find((p) => p.id === "P-DET");
    expect(stored).toMatchObject({
      name: "Renamed only",
      description: "Everything in Pro",
    });

    await store.setPlanDetails("P-DET", { description: "New copy" });
    stored = (await store.getSyncedPlans()).find((p) => p.id === "P-DET");
    expect(stored).toMatchObject({
      name: "Renamed only",
      description: "New copy",
    });
  });

  it("writes nothing when the caller supplied no fields", async () => {
    await store.insertPlan(plan({ id: "P-DET2" }));
    await store.setPlanDetails("P-DET2", {});
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === "P-DET2"),
    ).toMatchObject({ name: "Pro Monthly", description: "Everything in Pro" });
  });

  it("can patch a description to empty on purpose", async () => {
    await store.insertPlan(plan({ id: "P-DET3" }));
    await store.setPlanDetails("P-DET3", { description: "" });
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === "P-DET3")
        ?.description,
    ).toBe("");
  });
});

describe("setPlanStatus", () => {
  it("deactivates and reactivates in place", async () => {
    await store.insertPlan(plan({ id: "P-STATUS" }));
    await store.setPlanStatus("P-STATUS", "INACTIVE");
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === "P-STATUS")?.status,
    ).toBe("INACTIVE");

    await store.setPlanStatus("P-STATUS", "ACTIVE");
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === "P-STATUS")?.status,
    ).toBe("ACTIVE");
  });
});

describe("replacePlans", () => {
  it("swaps the whole set atomically", async () => {
    await store.insertPlan(plan({ id: "P-OLD" }));
    await store.replacePlans([
      plan({ id: "P-NEW1" }),
      plan({
        id: "P-NEW2",
        interval: "YEAR",
        price: { amount: 290, currency: "USD" },
      }),
    ]);

    const ids = (await store.getSyncedPlans()).map((p) => p.id).sort();
    expect(ids).toEqual(["P-NEW1", "P-NEW2"]);
  });

  it("keeps a plan with no fixed price unpriced, never 0 USD (#890)", async () => {
    await store.replacePlans([
      plan({ id: "P-TIERED", price: null }),
      plan({ id: "P-FIXED", price: { amount: 12, currency: "GBP" } }),
    ]);

    const byId = new Map(
      (await store.getSyncedPlans()).map((p) => [p.id, p.price]),
    );
    expect(byId.get("P-TIERED")).toBeNull();
    expect(byId.get("P-FIXED")).toEqual({ amount: 12, currency: "GBP" });
  });

  it("fails on a duplicate id and keeps the stored plans", async () => {
    await store.insertPlan(plan({ id: "P-KEPT" }));
    await expect(
      store.replacePlans([
        plan({ id: "P-DUP", name: "First" }),
        plan({ id: "P-DUP", name: "Second" }),
      ]),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    const ids = (await store.getSyncedPlans()).map((p) => p.id);
    expect(ids).toEqual(["P-KEPT"]);
  });

  it("empties the table when handed nothing", async () => {
    await store.insertPlan(plan({ id: "P-WIPE" }));
    await store.replacePlans([]);
    expect(await store.getSyncedPlans()).toEqual([]);
  });
});

// ─── Products ────────────────────────────────────────────────────────────────

describe("insertProduct / getProductById", () => {
  it("round-trips a product and replaces one inserted again", async () => {
    const product: Product = {
      id: "PROD-INS1",
      name: "PayPal Emulator",
      description: "A dev tool",
      type: "SERVICE",
      category: "SOFTWARE",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await store.insertProduct(product);
    expect(await store.getProductById("PROD-INS1")).toEqual(product);

    await store.insertProduct({ ...product, name: "Acme Pro" });
    expect(await store.getSyncedProducts()).toHaveLength(1);
    expect((await store.getProductById("PROD-INS1"))?.name).toBe("Acme Pro");
  });

  it("returns null for an unknown product — this is the plan-create gate", async () => {
    expect(await store.getProductById("PROD-GHOST")).toBeNull();
  });

  it("lists products newest first", async () => {
    for (const [id, createdAt] of [
      ["PROD-OLD", "2026-01-01T00:00:00.000Z"],
      ["PROD-NEW", "2026-03-01T00:00:00.000Z"],
      ["PROD-MID", "2026-02-01T00:00:00.000Z"],
    ] as const) {
      await store.insertProduct({
        id,
        name: id,
        description: "",
        type: "SERVICE",
        category: "SOFTWARE",
        createdAt,
      });
    }
    expect((await store.getSyncedProducts()).map((p) => p.id)).toEqual([
      "PROD-NEW",
      "PROD-MID",
      "PROD-OLD",
    ]);
  });
});

// ─── Webhook endpoints ───────────────────────────────────────────────────────

describe("webhook endpoint writers", () => {
  it("round-trips an endpoint, event list included", async () => {
    await store.insertWebhookEndpoint(
      endpoint({ id: "WH-1", events: ["*", "PAYMENT.CAPTURE.REFUNDED"] }),
    );
    expect(await store.getSyncedWebhookEndpoints()).toEqual([
      endpoint({ id: "WH-1", events: ["*", "PAYMENT.CAPTURE.REFUNDED"] }),
    ]);
  });

  it("replaces an endpoint re-inserted under the same id", async () => {
    await store.insertWebhookEndpoint(endpoint({ id: "WH-2" }));
    await store.insertWebhookEndpoint(
      endpoint({ id: "WH-2", url: "https://other.example.com/hook" }),
    );
    const stored = await store.getSyncedWebhookEndpoints();
    expect(stored).toHaveLength(1);
    expect(at(stored, 0).url).toBe("https://other.example.com/hook");
  });

  it("removes one endpoint and leaves the rest", async () => {
    await store.insertWebhookEndpoint(endpoint({ id: "WH-KEEP" }));
    await store.insertWebhookEndpoint(endpoint({ id: "WH-DROP" }));
    await store.removeWebhookEndpoint("WH-DROP");

    expect((await store.getSyncedWebhookEndpoints()).map((e) => e.id)).toEqual([
      "WH-KEEP",
    ]);
  });

  it("swaps the whole set on replace", async () => {
    await store.insertWebhookEndpoint(endpoint({ id: "WH-OLD" }));
    await store.replaceWebhookEndpoints([endpoint({ id: "WH-FRESH" })]);
    expect((await store.getSyncedWebhookEndpoints()).map((e) => e.id)).toEqual([
      "WH-FRESH",
    ]);

    await store.replaceWebhookEndpoints([]);
    expect(await store.getSyncedWebhookEndpoints()).toEqual([]);
  });
});

// ─── created_at form (#862) ──────────────────────────────────────────────────

/**
 * A Transaction Search row as the sync hands it over: its date already
 * normalised at ingest (lib/paypal-api.ts), so it carries milliseconds.
 */
function reportingRow(
  partial: Partial<PaymentTransaction> & Pick<PaymentTransaction, "id">,
): PaymentTransaction {
  return {
    kind: "transaction",
    status: "COMPLETED",
    amount: 100,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-08-01T10:00:37.500Z",
    transactionId: partial.id,
    ...partial,
  };
}

/** Each table whose created_at this issue covers, with its row's key. */
const CREATED_AT_TABLES = {
  synced_transactions: "row_key",
  subscribers: "id",
  synced_plans: "id",
  synced_products: "id",
  synced_webhook_endpoints: "id",
} as const;
type CreatedAtTable = keyof typeof CREATED_AT_TABLES;

/** The stored column itself: the value every read sorts and MIN/MAXes. */
async function storedCreatedAt(
  table: CreatedAtTable,
  id: string,
): Promise<unknown> {
  const db = await dbModule.getDb();
  const result = await db.execute({
    sql: `SELECT created_at FROM ${table} WHERE ${CREATED_AT_TABLES[table]} = ?`,
    args: [id],
  });
  return at(result.rows, 0).created_at;
}

describe("created_at is written in one fixed-width UTC form (#862)", () => {
  it("happy path: an order's create_time `…:37Z` is stored as `…:37.000Z`", async () => {
    await store.insertPayment(
      order({ id: "ORD-Z", createdAt: "2026-08-01T10:00:37Z" }),
      "emulator",
    );
    expect(await storedCreatedAt("synced_transactions", "ORD-Z")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
    expect((await store.getOrderById("ORD-Z"))?.createdAt).toBe(
      "2026-08-01T10:00:37.000Z",
    );
  });

  // Both directions: the order is the OLDER row in the first case and the
  // NEWER one in the second, and each is written before and after the
  // reporting row, so neither insertion order nor a lucky tie decides it.
  for (const { title, orderCreatedAt, newestFirst } of [
    {
      title:
        "boundary, same second: an order at `…:37Z` lists after a reporting row at `…:37.500Z`",
      orderCreatedAt: "2026-08-01T10:00:37Z",
      newestFirst: ["TXN-500", "ORD-37"],
    },
    {
      title:
        "boundary, offset: an order at `05:30:38-04:30` (10:00:38Z) lists before a reporting row at `10:00:37.500Z`",
      orderCreatedAt: "2026-08-01T05:30:38-04:30",
      newestFirst: ["ORD-37", "TXN-500"],
    },
  ]) {
    for (const orderFirst of [true, false]) {
      it(`${title} (order written ${orderFirst ? "first" : "second"})`, async () => {
        const writes = [
          () =>
            store.insertPayment(
              order({ id: "ORD-37", createdAt: orderCreatedAt }),
              "emulator",
            ),
          () =>
            store.insertPayment(reportingRow({ id: "TXN-500" }), "reporting"),
        ];
        for (const write of orderFirst ? writes : writes.toReversed()) {
          await write();
        }

        const list = await store.getSyncedPayments();
        expect(list.map((p) => p.id)).toEqual(newestFirst);
        // The page cursor walks the same order one row at a time.
        const pages = [
          ...(await store.getPaymentsPage(1, 0)),
          ...(await store.getPaymentsPage(1, 1)),
        ];
        expect(pages.map((p) => p.id)).toEqual(newestFirst);
      });
    }
  }

  it("boundary, same second: MIN and MAX across an order and a reporting row agree with the instants", async () => {
    await store.insertPayment(
      order({ id: "ORD-MIN", createdAt: "2026-08-01T10:00:37Z" }),
      "emulator",
    );
    await store.insertPayment(reportingRow({ id: "TXN-MAX" }), "reporting");

    const [summary] = await store.getCustomerSummariesPage(10, 0);
    expect(summary?.firstSeen).toBe("2026-08-01T10:00:37.000Z");
    expect(summary?.lastActive).toBe("2026-08-01T10:00:37.500Z");
  });

  it("boundary, same second: subscribers list, position and first seen agree with the instants", async () => {
    await store.upsertSubscriber(
      subscriber({ id: "I-OLDER", createdAt: "2026-08-01T10:00:37Z" }),
    );
    await store.upsertSubscriber(
      subscriber({ id: "I-NEWER", createdAt: "2026-08-01T10:00:37.500Z" }),
    );

    expect((await store.getSubscribers()).map((s) => s.id)).toEqual([
      "I-NEWER",
      "I-OLDER",
    ]);
    expect(await store.getSubscriberPosition("I-NEWER")).toBe(0);
    expect(await store.getSubscriberPosition("I-OLDER")).toBe(1);
    expect(
      (await store.getSubscribersByEmail("subscriber@example.com")).firstSeen,
    ).toBe("2026-08-01T10:00:37.000Z");
  });

  for (const [title, write, table, id] of [
    [
      "an order",
      () =>
        store.insertPayment(
          order({ id: "ORD-IST", createdAt: "2026-08-01T15:30:37+05:30" }),
          "emulator",
        ),
      "synced_transactions",
      "ORD-IST",
    ],
    [
      "a subscriber",
      () =>
        store.upsertSubscriber(
          subscriber({ id: "I-IST", createdAt: "2026-08-01T15:30:37+05:30" }),
        ),
      "subscribers",
      "I-IST",
    ],
    [
      "a plan created through the emulator",
      () =>
        store.insertPlan(
          plan({ id: "P-IST", createdAt: "2026-08-01T15:30:37+05:30" }),
        ),
      "synced_plans",
      "P-IST",
    ],
    [
      "a synced plan",
      () =>
        store.replacePlans([
          plan({ id: "P-IST-SYNC", createdAt: "2026-08-01T15:30:37+05:30" }),
        ]),
      "synced_plans",
      "P-IST-SYNC",
    ],
  ] as const) {
    it(`boundary, +05:30 offset: ${title} is stored as its UTC instant`, async () => {
      await write();
      expect(await storedCreatedAt(table, id)).toBe("2026-08-01T10:00:37.000Z");
    });
  }

  it("boundary, unparseable: a value Date cannot read is stored unchanged", async () => {
    await store.insertPayment(
      order({ id: "ORD-BAD", createdAt: "not a date" }),
      "emulator",
    );
    await store.upsertSubscriber(
      subscriber({ id: "I-BAD", createdAt: "not a date" }),
    );
    expect(await storedCreatedAt("synced_transactions", "ORD-BAD")).toBe(
      "not a date",
    );
    expect(await storedCreatedAt("subscribers", "I-BAD")).toBe("not a date");
  });
});

describe("product and webhook endpoint created_at use the same form (#911)", () => {
  type Row = { id: string; createdAt: string };

  // `write` hands every row to the writer under test: one call per row for
  // a single-row writer, one call with all of them for a replace, which is
  // how the seeder hands its `…:00Z` rows over (lib/emulator/seed.ts).
  const writers = [
    {
      title: "insertProduct",
      table: "synced_products",
      write: async (rows: readonly Row[]) => {
        for (const row of rows) await store.insertProduct(product(row));
      },
      list: async () => (await store.getSyncedProducts()).map((p) => p.id),
    },
    {
      title: "replaceProducts",
      table: "synced_products",
      write: (rows: readonly Row[]) => store.replaceProducts(rows.map(product)),
      list: async () => (await store.getSyncedProducts()).map((p) => p.id),
    },
    {
      title: "insertWebhookEndpoint",
      table: "synced_webhook_endpoints",
      write: async (rows: readonly Row[]) => {
        for (const row of rows)
          await store.insertWebhookEndpoint(endpoint(row));
      },
      list: async () =>
        (await store.getSyncedWebhookEndpoints()).map((e) => e.id),
    },
    {
      title: "replaceWebhookEndpoints",
      table: "synced_webhook_endpoints",
      write: (rows: readonly Row[]) =>
        store.replaceWebhookEndpoints(rows.map(endpoint)),
      list: async () =>
        (await store.getSyncedWebhookEndpoints()).map((e) => e.id),
    },
  ] as const;

  for (const { title, table, write } of writers) {
    it(`happy path: ${title} stores \`…:37Z\` as \`…:37.000Z\``, async () => {
      await write([{ id: "ROW-Z", createdAt: "2026-08-01T10:00:37Z" }]);
      expect(await storedCreatedAt(table, "ROW-Z")).toBe(
        "2026-08-01T10:00:37.000Z",
      );
    });

    it(`boundary, +05:30 offset: ${title} stores the UTC instant`, async () => {
      await write([{ id: "ROW-IST", createdAt: "2026-08-01T15:30:37+05:30" }]);
      expect(await storedCreatedAt(table, "ROW-IST")).toBe(
        "2026-08-01T10:00:37.000Z",
      );
    });

    it(`boundary, unparseable: ${title} stores a value Date cannot read unchanged`, async () => {
      await write([{ id: "ROW-BAD", createdAt: "not a date" }]);
      expect(await storedCreatedAt(table, "ROW-BAD")).toBe("not a date");
    });
  }

  // Both orders, so neither the order the rows arrive in nor a lucky tie
  // decides the listing.
  const older: Row = { id: "ROW-OLDER", createdAt: "2026-08-01T10:00:37Z" };
  const newer: Row = { id: "ROW-NEWER", createdAt: "2026-08-01T10:00:37.500Z" };
  for (const { title, write, list } of writers) {
    for (const olderFirst of [true, false]) {
      it(`boundary, same second: ${title} lists \`…:37.500Z\` before \`…:37Z\` (older written ${olderFirst ? "first" : "second"})`, async () => {
        await write(olderFirst ? [older, newer] : [newer, older]);
        expect(await list()).toEqual(["ROW-NEWER", "ROW-OLDER"]);
      });
    }
  }

  it("boundary: the stored raw JSON keeps createdAt as it arrived", async () => {
    // replaceWebhookEndpoints decides `changed` by comparing raw JSON, so a
    // normalised raw would report every unchanged endpoint as changed.
    const sent = endpoint({ id: "WH-RAW", createdAt: "2026-08-01T10:00:37Z" });
    await store.replaceWebhookEndpoints([sent]);
    expect(await store.replaceWebhookEndpoints([sent])).toEqual({
      changed: 0,
    });
  });
});

describe("ensureSchema rewrites timestamps an older build stored (#862)", () => {
  /**
   * A file an older build wrote: each row goes through today's writer and is
   * then put back to the value the old writer stored, in SQL, because that
   * is the only way to hold such a row now. `first_seen_at` gets the same
   * old value, which is what the one-shot backfill in ensureSchema copies
   * from `created_at` on a file that predates that column. TXN-OLD is the
   * row already in the fixed-width form, with a `first_seen_at` nobody
   * backfilled. Returns the client.
   */
  async function seedOlderBuildRows(): Promise<Client> {
    const db = await dbModule.getDb();
    await store.insertPayment(order({ id: "ORD-OLD" }), "emulator");
    await store.insertPayment(reportingRow({ id: "TXN-OLD" }), "reporting");
    await store.insertPayment(order({ id: "ORD-JUNK" }), "emulator");
    await store.upsertSubscriber(subscriber({ id: "I-OLD" }));
    await store.insertPlan(plan({ id: "P-OLD" }));
    await store.insertProduct(product({ id: "PROD-OLD" }));
    await store.insertProduct(
      product({ id: "PROD-NORM", createdAt: "2026-08-01T10:00:37.500Z" }),
    );
    await store.insertWebhookEndpoint(endpoint({ id: "WH-OLD" }));
    await db.batch(
      [
        {
          sql: `UPDATE synced_transactions SET created_at = ?, first_seen_at = ?
                 WHERE row_key = ?`,
          args: ["2026-08-01T10:00:37Z", "2026-08-01T10:00:37Z", "ORD-OLD"],
        },
        {
          sql: `UPDATE synced_transactions SET first_seen_at = NULL
                 WHERE row_key = ?`,
          args: ["TXN-OLD"],
        },
        {
          sql: `UPDATE synced_transactions SET created_at = ? WHERE row_key = ?`,
          args: ["not a date", "ORD-JUNK"],
        },
        {
          sql: `UPDATE subscribers SET created_at = ?, first_seen_at = ?
                 WHERE id = ?`,
          args: [
            "2026-08-01T15:30:37+05:30",
            "2026-08-01T15:30:37+05:30",
            "I-OLD",
          ],
        },
        {
          sql: `UPDATE synced_plans SET created_at = ? WHERE id = ?`,
          args: ["2026-08-01T10:00:37Z", "P-OLD"],
        },
        {
          sql: `UPDATE synced_products SET created_at = ? WHERE id = ?`,
          args: ["2026-08-01T10:00:37Z", "PROD-OLD"],
        },
        {
          sql: `UPDATE synced_webhook_endpoints SET created_at = ? WHERE id = ?`,
          args: ["2026-08-01T15:30:37+05:30", "WH-OLD"],
        },
      ],
      "write",
    );
    return db;
  }

  /** The ingest time the activity count compares as TEXT. */
  async function storedFirstSeenAt(
    table: "synced_transactions" | "subscribers",
    id: string,
  ): Promise<unknown> {
    const db = await dbModule.getDb();
    const result = await db.execute({
      sql: `SELECT first_seen_at FROM ${table} WHERE ${CREATED_AT_TABLES[table]} = ?`,
      args: [id],
    });
    return at(result.rows, 0).first_seen_at;
  }

  /**
   * Run `fn` with every rewrite of a timestamp logged as `<row> <column>`, by
   * SQLite itself, so "untouched" means no UPDATE reached the column, not
   * merely that its value came out the same. The log is dropped again
   * afterwards so the reset between cases never meets it.
   */
  async function withRewriteLog(
    db: Client,
    fn: (rewrites: () => Promise<string[]>) => Promise<void>,
  ) {
    const watched = [
      ["synced_transactions", "created_at"],
      ["synced_transactions", "first_seen_at"],
      ["subscribers", "created_at"],
      ["subscribers", "first_seen_at"],
      ["synced_plans", "created_at"],
      ["synced_products", "created_at"],
      ["synced_webhook_endpoints", "created_at"],
    ] as const;
    await db.batch(
      [
        `CREATE TABLE timestamp_rewrites (entry TEXT NOT NULL)`,
        ...watched.map(
          ([table, column]) =>
            `CREATE TRIGGER log_${table}_${column}
               AFTER UPDATE OF ${column} ON ${table}
             BEGIN
               INSERT INTO timestamp_rewrites
               VALUES (NEW.${CREATED_AT_TABLES[table]} || ' ${column}');
             END`,
        ),
      ],
      "write",
    );
    try {
      await fn(async () => {
        const result = await db.execute(
          `SELECT entry FROM timestamp_rewrites ORDER BY entry`,
        );
        return result.rows.map((row) => String(row.entry));
      });
    } finally {
      await db.batch(
        [
          ...watched.map(
            ([table, column]) => `DROP TRIGGER log_${table}_${column}`,
          ),
          `DROP TABLE timestamp_rewrites`,
        ],
        "write",
      );
    }
  }

  it("happy path: rows in the old form are rewritten and list in instant order", async () => {
    const db = await seedOlderBuildRows();
    // Before: the old form lists the older order above the reporting row
    // (the unparseable value sorts above both either way).
    expect((await store.getSyncedPayments()).map((p) => p.id)).toEqual([
      "ORD-JUNK",
      "ORD-OLD",
      "TXN-OLD",
    ]);

    await dbModule.ensureSchema(db);

    expect(await storedCreatedAt("synced_transactions", "ORD-OLD")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
    expect(await storedCreatedAt("subscribers", "I-OLD")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
    expect(await storedCreatedAt("synced_plans", "P-OLD")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
    expect(await storedCreatedAt("synced_products", "PROD-OLD")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
    expect(await storedCreatedAt("synced_webhook_endpoints", "WH-OLD")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
    expect((await store.getSyncedPayments()).map((p) => p.id)).toEqual([
      "ORD-JUNK",
      "TXN-OLD",
      "ORD-OLD",
    ]);
  });

  it("happy path: a first_seen_at backfilled from the old form is rewritten too", async () => {
    const db = await seedOlderBuildRows();
    await dbModule.ensureSchema(db);
    expect(await storedFirstSeenAt("synced_transactions", "ORD-OLD")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
    expect(await storedFirstSeenAt("subscribers", "I-OLD")).toBe(
      "2026-08-01T10:00:37.000Z",
    );
  });

  it("boundary, already normalized or NULL: those columns are never rewritten", async () => {
    const db = await seedOlderBuildRows();
    await withRewriteLog(db, async (rewrites) => {
      await dbModule.ensureSchema(db);
      expect(await rewrites()).toEqual([
        "I-OLD created_at",
        "I-OLD first_seen_at",
        "ORD-OLD created_at",
        "ORD-OLD first_seen_at",
        "P-OLD created_at",
        "PROD-OLD created_at",
        "WH-OLD created_at",
      ]);
    });
    expect(await storedCreatedAt("synced_transactions", "TXN-OLD")).toBe(
      "2026-08-01T10:00:37.500Z",
    );
    expect(await storedCreatedAt("synced_products", "PROD-NORM")).toBe(
      "2026-08-01T10:00:37.500Z",
    );
    expect(await storedFirstSeenAt("synced_transactions", "TXN-OLD")).toBe(
      null,
    );
  });

  it("boundary, unparseable: the value is left exactly as stored", async () => {
    const db = await seedOlderBuildRows();
    await dbModule.ensureSchema(db);
    expect(await storedCreatedAt("synced_transactions", "ORD-JUNK")).toBe(
      "not a date",
    );
  });

  it("boundary, second run: nothing is rewritten again", async () => {
    const db = await seedOlderBuildRows();
    await dbModule.ensureSchema(db);
    await withRewriteLog(db, async (rewrites) => {
      await dbModule.ensureSchema(db);
      expect(await rewrites()).toEqual([]);
    });
  });
});

// ─── Reset ───────────────────────────────────────────────────────────────────

describe("resetAllPayPalEmulatorData", () => {
  it("clears every table this environment's database owns", async () => {
    const { addEvent, countEvents } = await import("@/lib/webhook-store");
    const { insertDispute, countDisputes } =
      await import("@/lib/dispute-store");

    await store.insertPayment(order({ id: "ORD-RESET" }), "emulator");
    await store.upsertSubscriber(subscriber({ id: "I-RESET" }));
    await store.insertPlan(plan({ id: "P-RESET" }));
    await store.insertProduct({
      id: "PROD-RESET",
      name: "Reset me",
      description: "",
      type: "SERVICE",
      category: "SOFTWARE",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await store.insertWebhookEndpoint({
      id: "WH-RESET",
      url: "https://app.example.com/hook",
      events: ["*"],
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await addEvent({
      id: "EVT-RESET",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-01-01T00:00:00.000Z",
      headers: {},
      rawBody: "{}",
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
    });
    await insertDispute({
      id: "PP-D-RESET",
      transactionId: "CAP-RESET",
      orderId: "ORD-RESET",
      reason: "OTHER",
      status: "UNDER_REVIEW",
      lifeCycleStage: "INQUIRY",
      amount: 10,
      currency: "USD",
      customer: "buyer@example.com",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    await store.resetAllPayPalEmulatorData();

    expect(await store.getOrderById("ORD-RESET")).toBeNull();
    expect(await store.getSubscribers()).toEqual([]);
    expect(await store.getSyncedPlans()).toEqual([]);
    expect(await store.getSyncedProducts()).toEqual([]);
    expect(await store.getSyncedWebhookEndpoints()).toEqual([]);
    expect(await countEvents()).toBe(0);
    expect(await countDisputes()).toEqual({ total: 0, open: 0 });
    // Back to the never-synced state, not just empty tables.
    expect(await store.hasSyncedPlans()).toBe(false);
    expect(await store.hasSyncedWebhookEndpoints()).toBe(false);
    expect(await store.getSyncRuns()).toEqual([]);
  });

  it("is safe to run against an already-empty database", async () => {
    await store.resetAllPayPalEmulatorData();
    await store.resetAllPayPalEmulatorData();
    expect(await store.getSubscribers()).toEqual([]);
  });

  it("deletes a live.db left behind by a PayPal Emulator that still had live mode", async () => {
    // The file a machine upgrading past #274 is left holding: live is no
    // longer in ALL_ENVS, so no query can empty it and no surface can even
    // report it — a real account's transaction metadata and subscriber
    // emails sitting behind a button that says "delete everything". The
    // sidecars go too: the files are opened WAL, so a delete that took only
    // live.db would leave its write-ahead log holding rows.
    const orphaned = ["live.db", "live.db-wal", "live.db-shm"].map((name) =>
      join(dataDir, name),
    );
    for (const path of orphaned) writeFileSync(path, "leftover live rows");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    await store.resetAllPayPalEmulatorData();

    for (const path of orphaned) expect(existsSync(path)).toBe(false);
    // Announced rather than silent: the developer is told a file they may
    // still have believed in is gone, which is the half a doc sentence
    // alone could not deliver.
    expect(info).toHaveBeenCalledWith(expect.stringContaining("live.db"));
    info.mockRestore();

    // The environment PayPal Emulator does have is emptied, not deleted.
    expect(existsSync(join(dataDir, "offline.db"))).toBe(true);
  });
});
