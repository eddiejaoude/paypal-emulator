/**
 * The subscription status model (#5): the parser every boundary shares, the
 * transition table every action gate reads, and the storage round-trip.
 *
 * Two failures this pins down, both of which shipped:
 *   • APPROVED and EXPIRED — statuses PayPal documents and really sends —
 *     were not in the union, so a subscription in either one was written to
 *     SQLite and read back as something else entirely.
 *   • the read fallback was a PayPal Emulator-invented "PENDING", so an unrecognised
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
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canSubscriptionAction,
  isDocumentedSubscriptionStatus,
  NEXT_BILLING_ABSENCE,
  NEXT_BILLING_UNSET,
  nextBillingLabel,
  nextBillingTime,
  parseSubscriptionStatus,
  SUBSCRIPTION_ACTION_ALLOWED_FROM,
  SUBSCRIPTION_STATUS_PRESENTATION,
  type SubscriptionAction,
} from "@/lib/subscription-status";
import { SUBSCRIPTION_STATUSES } from "@/types";
import { fmtDate } from "@/lib/format";
import type * as DbModule from "@/lib/db";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { Subscriber, SubscriptionStatus } from "@/types";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

tempDataDir("sub-status", {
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

function subscriber(id: string, status: SubscriptionStatus): Subscriber {
  return {
    id,
    planId: "P-BASIC",
    planName: "Basic",
    email: "buyer@example.com",
    status,
    nextBillingDate: "2026-10-01",
    price: { amount: 9, currency: "USD" },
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

  it("carries no PayPal Emulator-invented status — PENDING is not one of PayPal's", () => {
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
      expect(String(at(mine, 0)[0])).toContain("QUANTUM_SUPERPOSITION");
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
    // An UNKNOWN status must never appear in the table: PayPal Emulator cannot know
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
    // Exactly what a newer PayPal Emulator (or a hand-edited row) leaves behind. The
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
    expect(String(at(row.rows, 0).status)).toBe("PAUSED_BY_PAYPAL_2027");
  });
});

/**
 * The "Next billing" cell (#337). A dash used to be the stored value AND the
 * rendered one, which announces as nothing at all in a date column: the
 * reader heard the column header and then silence. The word now comes from
 * the status, at render, for the reason the helper's comment gives.
 */
describe("nextBillingLabel", () => {
  it("formats a stored date for every status that can still bill", () => {
    for (const status of SUBSCRIPTION_STATUSES) {
      if (NEXT_BILLING_ABSENCE[status] === "No next charge") continue;
      // fmtDate, not a literal: DATE_WITH_YEAR sets no timeZone and the
      // suite pins no TZ, so a literal would pass only in some zones.
      expect(nextBillingLabel("2026-10-01T00:00:00Z", status), status).toBe(
        fmtDate("2026-10-01T00:00:00Z"),
      );
    }
  });

  it("refuses to advertise a stored date once the status is terminal", () => {
    // updateSubscriberStatus moves a subscription to CANCELLED or EXPIRED
    // without clearing next_billing_date, so a real date survives the
    // transition. Formatting it would promise a charge that cannot happen,
    // which is a worse lie than the dash this replaced. The status wins.
    for (const status of ["CANCELLED", "EXPIRED"] as const) {
      expect(nextBillingLabel("2026-10-01T00:00:00Z", status), status).toBe(
        "No next charge",
      );
    }
  });

  it("says which kind of absence every status means", () => {
    expect(nextBillingLabel(NEXT_BILLING_UNSET, "APPROVAL_PENDING")).toBe(
      "Unknown",
    );
    expect(nextBillingLabel(NEXT_BILLING_UNSET, "APPROVED")).toBe("Unknown");
    expect(nextBillingLabel(NEXT_BILLING_UNSET, "ACTIVE")).toBe("Unknown");
    expect(nextBillingLabel(NEXT_BILLING_UNSET, "SUSPENDED")).toBe("Unknown");
    expect(nextBillingLabel(NEXT_BILLING_UNSET, "UNKNOWN")).toBe("Unknown");
    // Terminal: there is no next charge to learn, so "Unknown" would be a
    // lie that sends the reader looking for a date that cannot arrive.
    expect(nextBillingLabel(NEXT_BILLING_UNSET, "CANCELLED")).toBe(
      "No next charge",
    );
    expect(nextBillingLabel(NEXT_BILLING_UNSET, "EXPIRED")).toBe(
      "No next charge",
    );
  });

  it("still reads a row an earlier build wrote as an em dash", () => {
    // Databases in .paypal-emulator/ predate the change and hold "—" in this column.
    // The helper tests for an unparseable value rather than for one
    // sentinel, so those rows render the word instead of the dash.
    expect(nextBillingLabel("—", "ACTIVE")).toBe("Unknown");
    expect(nextBillingLabel("—", "CANCELLED")).toBe("No next charge");
  });

  it("treats whitespace and junk as absence rather than Invalid Date", () => {
    // fmtDate would throw a RangeError on any of these: Intl refuses to
    // format an invalid Date, so the guard is what keeps the page rendering.
    for (const stored of [" ", "   ", "not a date", "—", "unknown"]) {
      expect(nextBillingLabel(stored, "ACTIVE"), stored).toBe("Unknown");
    }
  });

  it("calls a status from a future PayPal build Unknown, not over", () => {
    // The honest route a bogus status takes: every boundary narrows through
    // parseSubscriptionStatus, so the helper only ever sees UNKNOWN. A
    // status this build cannot read is no evidence that billing has ended.
    expect(
      nextBillingLabel(
        NEXT_BILLING_UNSET,
        parseSubscriptionStatus("PAUSED_BY_PAYPAL_2027"),
      ),
    ).toBe("Unknown");
  });
});

describe("nextBillingTime", () => {
  it("reads the value every producer writes for no date as absence", () => {
    expect(nextBillingTime(NEXT_BILLING_UNSET)).toBeNull();
    expect(nextBillingTime(undefined)).toBeNull();
  });

  it("reads a row an earlier build wrote as the same absence, with no sentinel of its own", () => {
    // #485: the readers used to compare against the retired em dash one by
    // one. A stored dash must land exactly where the empty string does, or
    // the writers and the readers disagree about what "no date" is.
    expect(nextBillingTime("\u2014")).toBe(nextBillingTime(NEXT_BILLING_UNSET));
    expect(nextBillingTime("not a date")).toBeNull();
  });

  it("reads a stored date as the instant it names", () => {
    expect(nextBillingTime("2026-04-01T00:00:00Z")).toBe(Date.UTC(2026, 3, 1));
  });
});
