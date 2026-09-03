/**
 * The dispute store and the emulator's Customer Disputes v1 surface.
 *
 * Every export of lib/dispute-store.ts was at 0%, and a dispute settled in
 * the buyer's favour REFUNDS the capture — the one path where reading a row
 * wrong moves money. Both halves are exercised here: the store's SQL
 * (ordering, the open/total split, COALESCE-on-update), and the endpoints
 * that drive it (list, get, accept-claim, adjudicate) including their
 * already-resolved guards.
 *
 * Real SQLite in a temp dir, real sync-store underneath, nothing mocked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as DisputeStoreModule from "@/lib/dispute-store";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { Dispute, Order } from "@/types";
import type { EmulatorResponse } from "@/lib/emulator/wire";

const dir = mkdtempSync(`${tmpdir()}/studio-disputes-`);
process.env.STUDIO_DATA_DIR = dir;
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;
delete process.env.STUDIO_FORWARD_URL;

// Deferred imports: lib/db resolves its file path at module load.
let disputes: typeof DisputeStoreModule;
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let token: string;

beforeAll(async () => {
  disputes = await import("@/lib/dispute-store");
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

beforeEach(async () => {
  await disputes.clearDisputes();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function dispute(overrides: Partial<Dispute> & Pick<Dispute, "id">): Dispute {
  return {
    transactionId: `CAP-${overrides.id}`,
    orderId: `ORD-${overrides.id}`,
    reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount: 25,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

/** A COMPLETED order the disputes below hang off. */
async function capturedOrder(id: string, amount = 25): Promise<Order> {
  const order: Order = {
    kind: "order",
    id,
    status: "COMPLETED",
    amount,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: new Date().toISOString(),
    intent: "CAPTURE",
  };
  await store.insertPayment(order);
  return order;
}

// ─── The store ───────────────────────────────────────────────────────────────

describe("insertDispute / getDisputeById", () => {
  it("round-trips every field, with no outcome until one is set", async () => {
    await disputes.insertDispute(dispute({ id: "PP-D-001" }));
    expect(await disputes.getDisputeById("PP-D-001")).toEqual(
      dispute({ id: "PP-D-001" }),
    );
  });

  it("round-trips an outcome when the dispute carries one", async () => {
    await disputes.insertDispute(
      dispute({
        id: "PP-D-002",
        status: "RESOLVED",
        lifeCycleStage: "CHARGEBACK",
        outcome: "RESOLVED_SELLER_FAVOUR",
      }),
    );
    expect(await disputes.getDisputeById("PP-D-002")).toMatchObject({
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_SELLER_FAVOUR",
    });
  });

  it("replaces a dispute inserted again under the same id", async () => {
    await disputes.insertDispute(dispute({ id: "PP-D-003", amount: 10 }));
    await disputes.insertDispute(dispute({ id: "PP-D-003", amount: 99.5 }));
    expect((await disputes.getDisputes()).length).toBe(1);
    expect((await disputes.getDisputeById("PP-D-003"))?.amount).toBe(99.5);
  });

  it("returns null for an id it has never seen", async () => {
    expect(await disputes.getDisputeById("PP-D-NOPE")).toBeNull();
  });
});

describe("getDisputes", () => {
  it("orders by last update, newest first, and is unbounded by default", async () => {
    await disputes.insertDispute(
      dispute({ id: "PP-D-OLD", updatedAt: "2026-01-01T00:00:00.000Z" }),
    );
    await disputes.insertDispute(
      dispute({ id: "PP-D-NEW", updatedAt: "2026-03-01T00:00:00.000Z" }),
    );
    await disputes.insertDispute(
      dispute({ id: "PP-D-MID", updatedAt: "2026-02-01T00:00:00.000Z" }),
    );

    expect((await disputes.getDisputes()).map((d) => d.id)).toEqual([
      "PP-D-NEW",
      "PP-D-MID",
      "PP-D-OLD",
    ]);
  });

  it("applies `limit` as a SQL LIMIT, not a slice of everything", async () => {
    for (const [id, updatedAt] of [
      ["PP-D-A", "2026-01-01T00:00:00.000Z"],
      ["PP-D-B", "2026-02-01T00:00:00.000Z"],
      ["PP-D-C", "2026-03-01T00:00:00.000Z"],
    ] as const) {
      await disputes.insertDispute(dispute({ id, updatedAt }));
    }
    expect((await disputes.getDisputes(2)).map((d) => d.id)).toEqual([
      "PP-D-C",
      "PP-D-B",
    ]);
  });

  it("returns an empty list when nothing is on file", async () => {
    expect(await disputes.getDisputes()).toEqual([]);
  });
});

describe("countDisputes", () => {
  it("counts the whole table and separates the still-open ones", async () => {
    await disputes.insertDispute(dispute({ id: "PP-D-OPEN-1" }));
    await disputes.insertDispute(
      dispute({ id: "PP-D-OPEN-2", status: "UNDER_REVIEW" }),
    );
    await disputes.insertDispute(
      dispute({ id: "PP-D-DONE", status: "RESOLVED" }),
    );

    expect(await disputes.countDisputes()).toEqual({ total: 3, open: 2 });
  });

  it("reports zeroes on an empty table", async () => {
    expect(await disputes.countDisputes()).toEqual({ total: 0, open: 0 });
  });
});

describe("updateDispute", () => {
  it("advances status, stage and outcome, and stamps update_time", async () => {
    await disputes.insertDispute(dispute({ id: "PP-D-UPD" }));
    await disputes.updateDispute("PP-D-UPD", {
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_BUYER_FAVOUR",
    });

    const updated = await disputes.getDisputeById("PP-D-UPD");
    expect(updated).toMatchObject({
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_BUYER_FAVOUR",
    });
    // createdAt is untouched; updatedAt moved forward.
    expect(updated?.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(Date.parse(String(updated?.updatedAt))).toBeGreaterThan(
      Date.parse("2026-01-01T00:00:00.000Z"),
    );
  });

  it("leaves stage and outcome alone when the change omits them (COALESCE)", async () => {
    await disputes.insertDispute(
      dispute({
        id: "PP-D-KEEP",
        lifeCycleStage: "CHARGEBACK",
        outcome: "RESOLVED_SELLER_FAVOUR",
      }),
    );
    await disputes.updateDispute("PP-D-KEEP", { status: "UNDER_REVIEW" });

    expect(await disputes.getDisputeById("PP-D-KEEP")).toMatchObject({
      status: "UNDER_REVIEW",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_SELLER_FAVOUR",
    });
  });

  it("is a no-op for an id that is not on file", async () => {
    await disputes.updateDispute("PP-D-GHOST", { status: "RESOLVED" });
    expect(await disputes.getDisputes()).toEqual([]);
  });
});

describe("clearDisputes", () => {
  it("empties the table", async () => {
    await disputes.insertDispute(dispute({ id: "PP-D-WIPE" }));
    await disputes.clearDisputes();
    expect(await disputes.getDisputes()).toEqual([]);
    expect(await disputes.countDisputes()).toEqual({ total: 0, open: 0 });
  });
});

describe("isDisputeReason", () => {
  it("accepts every reason PayPal defines", () => {
    for (const reason of [
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
      "UNAUTHORISED",
      "CREDIT_NOT_PROCESSED",
      "DUPLICATE_TRANSACTION",
      "INCORRECT_AMOUNT",
      "OTHER",
    ]) {
      expect(disputes.isDisputeReason(reason)).toBe(true);
    }
  });

  it("rejects anything else, including near-misses and non-strings", () => {
    for (const value of [
      "UNAUTHORIZED",
      "merchandise_or_service_not_received",
      "",
      undefined,
      null,
      7,
      { reason: "OTHER" },
    ]) {
      expect(disputes.isDisputeReason(value)).toBe(false);
    }
  });

  it("narrows the type it guards", async () => {
    const raw: unknown = "DUPLICATE_TRANSACTION";
    expect(disputes.isDisputeReason(raw)).toBe(true);
    if (disputes.isDisputeReason(raw)) {
      // Compiles only because the guard narrowed `raw` to DisputeReason.
      const opened = await handlers.openDisputeForOrder(
        await capturedOrder("ORD-NARROW"),
        raw,
      );
      expect(opened.reason).toBe("DUPLICATE_TRANSACTION");
    }
  });
});

// ─── openDisputeForOrder ─────────────────────────────────────────────────────

describe("openDisputeForOrder", () => {
  it("opens an INQUIRY against the order's capture, awaiting the seller", async () => {
    const order = await capturedOrder("ORD-DISP01", 64.25);
    const opened = await handlers.openDisputeForOrder(order, "UNAUTHORISED");

    expect(opened.id).toMatch(/^PP-D-/);
    expect(opened).toMatchObject({
      // Real PayPal disputes name the CAPTURE, not the order.
      transactionId: "CAP-DISP01",
      orderId: "ORD-DISP01",
      reason: "UNAUTHORISED",
      status: "WAITING_FOR_SELLER_RESPONSE",
      lifeCycleStage: "INQUIRY",
      amount: 64.25,
      currency: "USD",
      customer: "buyer@example.com",
    });
    expect(opened.createdAt).toBe(opened.updatedAt);

    // Persisted, not just returned.
    expect(await disputes.getDisputeById(opened.id)).toEqual(opened);
  });
});

// ─── The endpoints ───────────────────────────────────────────────────────────

describe("GET /v1/customer/disputes", () => {
  it("renders PayPal's dispute wire shape for each row", async () => {
    await disputes.insertDispute(
      dispute({ id: "PP-D-WIRE", amount: 25, reason: "INCORRECT_AMOUNT" }),
    );

    const res = await call("GET", ["v1", "customer", "disputes"]);
    expect(res.status).toBe(200);
    const items = body(res).items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      dispute_id: "PP-D-WIRE",
      reason: "INCORRECT_AMOUNT",
      status: "WAITING_FOR_SELLER_RESPONSE",
      dispute_life_cycle_stage: "INQUIRY",
      dispute_amount: { value: "25.00", currency_code: "USD" },
      disputed_transactions: [
        {
          seller_transaction_id: "CAP-PP-D-WIRE",
          buyer: { email: "buyer@example.com" },
        },
      ],
    });
    // No outcome yet → the key is absent rather than null.
    expect(items[0].dispute_outcome).toBeUndefined();
  });

  it("carries the outcome once the dispute is settled", async () => {
    await disputes.insertDispute(
      dispute({
        id: "PP-D-OUT",
        status: "RESOLVED",
        outcome: "RESOLVED_BUYER_FAVOUR",
      }),
    );
    const res = await call("GET", ["v1", "customer", "disputes"]);
    const items = body(res).items as Array<Record<string, unknown>>;
    expect(items[0].dispute_outcome).toEqual({
      outcome_code: "RESOLVED_BUYER_FAVOUR",
    });
  });
});

describe("GET /v1/customer/disputes/{id}", () => {
  it("returns the single dispute", async () => {
    await disputes.insertDispute(dispute({ id: "PP-D-ONE" }));
    const res = await call("GET", ["v1", "customer", "disputes", "PP-D-ONE"]);
    expect(res.status).toBe(200);
    expect(body(res).dispute_id).toBe("PP-D-ONE");
  });

  it("404s an unknown dispute", async () => {
    const res = await call("GET", ["v1", "customer", "disputes", "PP-D-GHOST"]);
    expect(res.status).toBe(404);
    expect(body(res).name).toBe("RESOURCE_NOT_FOUND");
  });
});

describe("POST /v1/customer/disputes/{id}/accept-claim", () => {
  it("accepts liability: resolves buyer-favour and refunds the capture", async () => {
    const order = await capturedOrder("ORD-ACCEPT", 40);
    const opened = await handlers.openDisputeForOrder(order, "OTHER");

    const res = await call("POST", [
      "v1",
      "customer",
      "disputes",
      opened.id,
      "accept-claim",
    ]);
    expect(res.status).toBe(200);
    // PayPal answers accept-claim with a `subsequent_action`: the link to
    // re-read the dispute. The emulator used to return an EMPTY links array.
    expect(body(res).links).toEqual([
      {
        href: `http://localhost:2999/api/mock/v1/customer/disputes/${opened.id}`,
        rel: "self",
        method: "GET",
      },
    ]);

    expect(await disputes.getDisputeById(opened.id)).toMatchObject({
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_BUYER_FAVOUR",
    });
    // Accepting the claim moves money: the order is refunded.
    expect((await store.getOrderById("ORD-ACCEPT"))?.status).toBe("REFUNDED");
  });

  it("refuses to accept a claim twice", async () => {
    const order = await capturedOrder("ORD-ACCEPT2", 12);
    const opened = await handlers.openDisputeForOrder(order, "OTHER");
    const path = ["v1", "customer", "disputes", opened.id, "accept-claim"];
    expect((await call("POST", path)).status).toBe(200);

    const res = await call("POST", path);
    expect(res.status).toBe(422);
    expect((body(res).details as Array<{ issue: string }>)[0].issue).toBe(
      "DISPUTE_ALREADY_RESOLVED",
    );
  });

  it("404s an unknown dispute", async () => {
    const res = await call("POST", [
      "v1",
      "customer",
      "disputes",
      "PP-D-GHOST",
      "accept-claim",
    ]);
    expect(res.status).toBe(404);
  });
});

describe("POST /v1/customer/disputes/{id}/adjudicate", () => {
  it("settles buyer-favour with a 200 and refunds the capture", async () => {
    const order = await capturedOrder("ORD-ADJ-B", 55);
    const opened = await handlers.openDisputeForOrder(order, "OTHER");

    const res = await call(
      "POST",
      ["v1", "customer", "disputes", opened.id, "adjudicate"],
      { adjudication_outcome: "BUYER_FAVOR" },
    );
    // 200 with the dispute's link, as the Customer Disputes v1 reference
    // documents for adjudicate — not the 204 the emulator used to send.
    expect(res.status).toBe(200);
    expect((body(res).links as Array<{ rel: string }>)[0].rel).toBe("self");

    expect((await disputes.getDisputeById(opened.id))?.outcome).toBe(
      "RESOLVED_BUYER_FAVOUR",
    );
    expect((await store.getOrderById("ORD-ADJ-B"))?.status).toBe("REFUNDED");
  });

  it("settles seller-favour without touching the money", async () => {
    const order = await capturedOrder("ORD-ADJ-S", 55);
    const opened = await handlers.openDisputeForOrder(order, "OTHER");

    const res = await call(
      "POST",
      ["v1", "customer", "disputes", opened.id, "adjudicate"],
      { adjudication_outcome: "SELLER_FAVOR" },
    );
    expect(res.status).toBe(200);

    expect(await disputes.getDisputeById(opened.id)).toMatchObject({
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_SELLER_FAVOUR",
    });
    // The seller kept the money.
    expect((await store.getOrderById("ORD-ADJ-S"))?.status).toBe("COMPLETED");
  });

  it("400s an outcome that is neither BUYER_FAVOR nor SELLER_FAVOR", async () => {
    const order = await capturedOrder("ORD-ADJ-X", 5);
    const opened = await handlers.openDisputeForOrder(order, "OTHER");

    for (const adjudication_outcome of [undefined, "MAYBE", "buyer_favor"]) {
      const res = await call(
        "POST",
        ["v1", "customer", "disputes", opened.id, "adjudicate"],
        adjudication_outcome ? { adjudication_outcome } : {},
      );
      expect(res.status).toBe(400);
      expect(body(res).name).toBe("VALIDATION_ERROR");
    }
    // Nothing was settled by a rejected request.
    expect((await disputes.getDisputeById(opened.id))?.status).toBe(
      "WAITING_FOR_SELLER_RESPONSE",
    );
  });

  it("refuses to adjudicate an already-resolved dispute", async () => {
    const order = await capturedOrder("ORD-ADJ-T", 5);
    const opened = await handlers.openDisputeForOrder(order, "OTHER");
    const path = ["v1", "customer", "disputes", opened.id, "adjudicate"];
    expect(
      (await call("POST", path, { adjudication_outcome: "SELLER_FAVOR" }))
        .status,
    ).toBe(200);

    const res = await call("POST", path, {
      adjudication_outcome: "BUYER_FAVOR",
    });
    expect(res.status).toBe(422);
    expect((body(res).details as Array<{ issue: string }>)[0].issue).toBe(
      "DISPUTE_ALREADY_RESOLVED",
    );
  });

  it("does not refund an order that was never captured", async () => {
    const pending: Order = {
      kind: "order",
      id: "ORD-ADJ-P",
      status: "PENDING",
      amount: 20,
      currency: "USD",
      customer: "buyer@example.com",
      createdAt: new Date().toISOString(),
      intent: "CAPTURE",
    };
    await store.insertPayment(pending);
    const opened = await handlers.openDisputeForOrder(pending, "OTHER");

    expect(
      (
        await call(
          "POST",
          ["v1", "customer", "disputes", opened.id, "adjudicate"],
          { adjudication_outcome: "BUYER_FAVOR" },
        )
      ).status,
    ).toBe(200);
    // The dispute resolves, but there is no capture to reverse.
    expect((await disputes.getDisputeById(opened.id))?.status).toBe("RESOLVED");
    expect((await store.getOrderById("ORD-ADJ-P"))?.status).toBe("PENDING");
  });

  it("404s an unknown dispute", async () => {
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", "PP-D-GHOST", "adjudicate"],
      { adjudication_outcome: "BUYER_FAVOR" },
    );
    expect(res.status).toBe(404);
  });
});
