/**
 * The subscription status model (#5): the parser every boundary shares, the
 * transition table every action gate reads, and the storage round-trip.
 *
 * Two failures this pins down, both of which shipped:
 *   • APPROVED and EXPIRED — statuses PayPal documents and really sends —
 *     were not in the union, so a subscription in either one was written to
 *     SQLite and read back as something else entirely.
 *   • the read fallback was a Studio-invented "PENDING", so an unrecognised
 *     status became a status the UI treats as normal instead of announcing
 *     itself.
 *
 * The documented set is asserted against PayPal's own enum
 * (https://developer.paypal.com/api/subscriptions/v1/#subscriptions_get):
 * APPROVAL_PENDING, APPROVED, ACTIVE, SUSPENDED, CANCELLED, EXPIRED.
 *
 * Real SQLite in a temp dir for the round-trip — the claim is about what
 * survives a write and a read, so nothing is mocked.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  canSubscriptionAction,
  isDocumentedSubscriptionStatus,
  parseSubscriptionStatus,
  SUBSCRIPTION_ACTION_ALLOWED_FROM,
  SUBSCRIPTION_STATUS_PRESENTATION,
  type SubscriptionAction,
} from "@/lib/subscription-status";
import { SUBSCRIPTION_STATUSES } from "@/types";
import type * as DbModule from "@/lib/db";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { Subscriber, SubscriptionStatus } from "@/types";

const dir = mkdtempSync(`${tmpdir()}/studio-sub-status-`);
process.env.STUDIO_DATA_DIR = dir;
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

// Deferred imports: lib/db resolves its file path at module load, so the env
// above has to be set first — a static import would bind the wrong database.
let store: typeof SyncStoreModule;
let dbModule: typeof DbModule;

beforeAll(async () => {
  store = await import("@/lib/sync-store");
  dbModule = await import("@/lib/db");
});

beforeEach(async () => {
  await store.resetAllStudioData();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function subscriber(id: string, status: SubscriptionStatus): Subscriber {
  return {
    id,
    planId: "P-BASIC",
    planName: "Basic",
    email: "buyer@example.com",
    status,
    nextBillingDate: "2026-10-01",
    amount: 9,
    currency: "USD",
    createdAt: "2026-02-01T00:00:00.000Z",
  };
}

describe("the documented status set", () => {
  it("is exactly PayPal's Subscriptions v1 enum, in lifecycle order", () => {
    expect([...SUBSCRIPTION_STATUSES]).toEqual([
      "APPROVAL_PENDING",
      "APPROVED",
      "ACTIVE",
      "SUSPENDED",
      "CANCELLED",
      "EXPIRED",
    ]);
  });

  it("carries no Studio-invented status — PENDING is not one of PayPal's", () => {
    expect(isDocumentedSubscriptionStatus("PENDING")).toBe(false);
  });
});

describe("parseSubscriptionStatus", () => {
  it("returns every documented status unchanged", () => {
    for (const status of SUBSCRIPTION_STATUSES) {
      expect(parseSubscriptionStatus(status), status).toBe(status);
    }
  });

  it("maps anything else to UNKNOWN instead of another status", () => {
    for (const raw of [
      "PENDING",
      "RE-ACTIVATED",
      "active",
      "",
      " ACTIVE",
      null,
      undefined,
      42,
      { status: "ACTIVE" },
    ]) {
      expect(parseSubscriptionStatus(raw), String(raw)).toBe("UNKNOWN");
    }
  });

  it("logs the raw value once per value, not once per read", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // A status nothing else in the suite reports, so the once-only set is
      // not already primed by another test.
      for (let i = 0; i < 3; i++) {
        parseSubscriptionStatus("QUANTUM_SUPERPOSITION");
      }
      const mine = warn.mock.calls.filter((call) =>
        String(call[0]).includes("QUANTUM_SUPERPOSITION"),
      );
      expect(mine).toHaveLength(1);
      // The raw value is in the message: the developer needs to know WHAT
      // PayPal sent, not just that something was unreadable.
      expect(String(mine[0][0])).toContain("QUANTUM_SUPERPOSITION");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("action availability", () => {
  const ACTIONS: readonly SubscriptionAction[] = [
    "suspend",
    "cancel",
    "activate",
  ];

  it("matches PayPal's guards per status", () => {
    // The table, restated as the question each row asks: given this status,
    // which of the three lifecycle endpoints would PayPal accept?
    const expected: Record<SubscriptionStatus, SubscriptionAction[]> = {
      APPROVAL_PENDING: ["cancel"],
      APPROVED: ["cancel"],
      ACTIVE: ["suspend", "cancel"],
      SUSPENDED: ["cancel", "activate"],
      CANCELLED: [],
      EXPIRED: [],
      UNKNOWN: [],
    };
    for (const [status, allowed] of Object.entries(expected) as Array<
      [SubscriptionStatus, SubscriptionAction[]]
    >) {
      expect(
        ACTIONS.filter((action) => canSubscriptionAction(status, action)),
        status,
      ).toEqual(ACTIONS.filter((action) => allowed.includes(action)));
    }
  });

  it("never offers an action from a terminal status", () => {
    for (const status of ["CANCELLED", "EXPIRED"] as const) {
      for (const action of ACTIONS) {
        expect(
          canSubscriptionAction(status, action),
          `${status}/${action}`,
        ).toBe(false);
      }
    }
  });

  it("gates every action on documented statuses only", () => {
    // An UNKNOWN status must never appear in the table: Studio cannot know
    // what the call would do.
    for (const action of ACTIONS) {
      for (const status of SUBSCRIPTION_ACTION_ALLOWED_FROM[action]) {
        expect(isDocumentedSubscriptionStatus(status), status).toBe(true);
      }
    }
    for (const action of ACTIONS) {
      expect(canSubscriptionAction("UNKNOWN", action), action).toBe(false);
    }
  });
});

describe("presentation", () => {
  it("gives every status its own wording, UNKNOWN included", () => {
    const statuses: SubscriptionStatus[] = [
      ...SUBSCRIPTION_STATUSES,
      "UNKNOWN",
    ];
    for (const status of statuses) {
      const { label, note } = SUBSCRIPTION_STATUS_PRESENTATION[status];
      expect(label, status).toBeTruthy();
      expect(note, status).toBeTruthy();
    }
    // No two statuses share a label: the timeline used to render APPROVED and
    // EXPIRED as "Subscription created".
    const labels = statuses.map(
      (s) => SUBSCRIPTION_STATUS_PRESENTATION[s].label,
    );
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe("storage round-trip", () => {
  it("round-trips every documented status through SQLite", async () => {
    for (const status of SUBSCRIPTION_STATUSES) {
      const id = `I-RT-${status}`;
      await store.upsertSubscriber(subscriber(id, status));
      expect((await store.getSubscriberById(id))?.status, status).toBe(status);
    }
    // And through the list read, which maps rows by the same function.
    const listed = await store.getSubscribers();
    expect(listed.map((s) => s.status).sort()).toEqual(
      [...SUBSCRIPTION_STATUSES].sort(),
    );
  });

  it("round-trips a status written by an update, not just an insert", async () => {
    await store.upsertSubscriber(subscriber("I-RT-UPD", "ACTIVE"));
    for (const status of SUBSCRIPTION_STATUSES) {
      await store.updateSubscriberStatus("I-RT-UPD", status);
      expect((await store.getSubscriberById("I-RT-UPD"))?.status, status).toBe(
        status,
      );
    }
  });

  it("reads a row written by a future build as UNKNOWN, not as some other status", async () => {
    // Exactly what a newer Studio (or a hand-edited row) leaves behind. The
    // old fallback turned this into "PENDING", which the UI renders as a
    // perfectly ordinary in-flight subscription.
    await store.upsertSubscriber(subscriber("I-RT-FUTURE", "ACTIVE"));
    const db = await dbModule.getDb();
    await db.execute({
      sql: `UPDATE subscribers SET status = ? WHERE id = ?`,
      args: ["PAUSED_BY_PAYPAL_2027", "I-RT-FUTURE"],
    });

    const read = await store.getSubscriberById("I-RT-FUTURE");
    expect(read?.status).toBe("UNKNOWN");
    // The raw value is not silently rewritten in storage either — the row
    // still holds what PayPal said, so a later build can read it properly.
    const row = await db.execute({
      sql: `SELECT status FROM subscribers WHERE id = ?`,
      args: ["I-RT-FUTURE"],
    });
    expect(String(row.rows[0].status)).toBe("PAUSED_BY_PAYPAL_2027");
  });
});
