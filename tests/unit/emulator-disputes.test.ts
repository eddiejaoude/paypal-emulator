/**
 * The dispute response surface: the endpoints a merchant answers a dispute
 * with, and the lifecycle they drive.
 *
 * A dispute the emulator can only accept or adjudicate teaches nothing about
 * the work of winning one, so the whole documented set is exercised here —
 * send-message, provide-evidence (including its multipart document
 * metadata), make-offer / accept-offer, escalate — with the transition matrix
 * asserted endpoint by endpoint: which status and stage each action is
 * allowed from, and which status, `dispute_state` and stage it leaves behind.
 *
 * The webhook side matters as much as the response: every transition must
 * fire CUSTOMER.DISPUTE.UPDATED carrying the dispute as the REST read
 * answers it, because that resource is what a handler branches on.
 *
 * Real SQLite in a temp dir, real stores underneath, driven through
 * handleEmulatorRequest exactly as an HTTP client reaches it.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as DisputeStoreModule from "@/lib/dispute-store";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as WebhookStoreModule from "@/lib/webhook-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import type { Dispute, DisputeDocument, Order } from "@/types";
import { at } from "../support/at";

tempDataDir("dispute-actions", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let disputes: typeof DisputeStoreModule;
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let webhooks: typeof WebhookStoreModule;
let token: string;

beforeAll(async () => {
  disputes = await import("@/lib/dispute-store");
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  webhooks = await import("@/lib/webhook-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

beforeEach(async () => {
  await disputes.clearDisputes();
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  documents: DisputeDocument[] = [],
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    new URLSearchParams(),
    {
      headers: new Headers({ authorization: `Bearer ${token}` }),
      documents,
    },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

/** A captured order with a dispute against it, both stored. */
async function disputed(
  id: string,
  overrides: Partial<Dispute> = {},
  amount = 40,
): Promise<Dispute> {
  const order: Order = {
    kind: "order",
    id: `ORD-${id}`,
    status: "COMPLETED",
    amount,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-05-01T09:00:00.000Z",
    intent: "CAPTURE",
  };
  await store.insertPayment(order, "emulator");
  const dispute: Dispute = {
    id: `PP-D-${id}`,
    transactionId: `CAP-${id}`,
    orderId: order.id,
    reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount,
    currency: "USD",
    customer: order.customer,
    createdAt: "2026-05-02T09:00:00.000Z",
    updatedAt: "2026-05-02T09:00:00.000Z",
    ...overrides,
  };
  await disputes.insertDispute(dispute);
  return dispute;
}

async function read(id: string): Promise<Record<string, unknown>> {
  const res = await call("GET", ["v1", "customer", "disputes", id]);
  expect(res.status).toBe(200);
  return body(res);
}

/** The `resource` of one recorded delivery, narrowed rather than asserted. */
function eventResource(rawBody: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawBody);
  if (parsed && typeof parsed === "object" && "resource" in parsed) {
    const resource = parsed.resource;
    if (resource && typeof resource === "object") {
      // A JSON object is a string-keyed record; TypeScript's `object` from
      // `typeof` narrowing just cannot say so.
      return { ...resource };
    }
  }
  return {};
}

/**
 * The dispute resources of the deliveries recorded for one dispute, in no
 * particular order — a webhook is fire-and-forget, exactly as in production,
 * so a test waits for it instead of assuming it has landed. Matching on the
 * stored `resourceId` is matching on the resource's own `dispute_id`, which
 * is how PayPal Emulator indexes a dispute event (lib/event-mapping.ts).
 */
async function firedFor(
  disputeId: string,
  eventType: string,
  expected: number,
): Promise<Array<Record<string, unknown>>> {
  return vi.waitFor(
    async () => {
      const summaries = (await webhooks.getEvents()).filter(
        (event) => event.type === eventType && event.resourceId === disputeId,
      );
      expect(summaries).toHaveLength(expected);
      const bodies = await webhooks.getEventBodies(
        summaries.map((event) => event.id),
      );
      return summaries.flatMap((event) => {
        const raw = bodies[event.id];
        return raw ? [eventResource(raw)] : [];
      });
    },
    { timeout: 2_000, interval: 20 },
  );
}

// ─── send-message ────────────────────────────────────────────────────────────

describe("POST …/send-message", () => {
  it("puts the ball in the buyer's court and records the message", async () => {
    const dispute = await disputed("MSG1");

    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "send-message"],
      { message: "Tracking says delivered on the 4th." },
      [{ name: "proof.pdf", size: 2048, contentType: "application/pdf" }],
    );
    expect(res.status).toBe(200);
    // PayPal's subsequent_action: re-read the dispute.
    expect(body(res).links).toEqual([
      {
        href: `http://localhost:2999/api/mock/v1/customer/disputes/${dispute.id}`,
        rel: "self",
        method: "GET",
      },
    ]);

    const wire = await read(dispute.id);
    expect(wire.status).toBe("WAITING_FOR_BUYER_RESPONSE");
    expect(wire.dispute_state).toBe("REQUIRED_OTHER_PARTY_ACTION");
    expect(wire.dispute_life_cycle_stage).toBe("INQUIRY");
    expect(wire.messages).toEqual([
      {
        posted_by: "SELLER",
        time_posted: expect.any(String),
        content: "Tracking says delivered on the 4th.",
        documents: [{ name: "proof.pdf", size: "2048" }],
      },
    ]);
    // The buyer now owes the answer, so the clock is on their side.
    expect(wire.buyer_response_due_date).toEqual(expect.any(String));
    expect(wire.seller_response_due_date).toBeUndefined();
  });

  it("refuses a message with no content, PayPal's 400", async () => {
    const dispute = await disputed("MSG2");
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "send-message"],
      {},
    );
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("INVALID_REQUEST");
    expect(body(res).details).toEqual([
      {
        field: "/message",
        location: "body",
        issue: "MISSING_REQUIRED_PARAMETER",
        description: "The message to the other party.",
      },
    ]);
    // Nothing was written.
    expect((await read(dispute.id)).messages).toBeUndefined();
  });

  it("refuses a message once the dispute is a claim", async () => {
    // PayPal: messages are only possible while the stage is INQUIRY.
    const dispute = await disputed("MSG3", { lifeCycleStage: "CHARGEBACK" });
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "send-message"],
      { message: "Still here" },
    );
    expect(res.status).toBe(422);
    expect(body(res).details).toMatchObject([
      { issue: "INVALID_DISPUTE_LIFECYCLE_STAGE" },
    ]);
  });

  it("refuses every action on a resolved dispute, and 404s an unknown one", async () => {
    const dispute = await disputed("MSG4", {
      status: "RESOLVED",
      outcome: "RESOLVED_SELLER_FAVOUR",
    });
    for (const action of [
      "send-message",
      "provide-evidence",
      "make-offer",
      "accept-offer",
      "escalate",
      "accept-claim",
    ]) {
      const res = await call("POST", [
        "v1",
        "customer",
        "disputes",
        dispute.id,
        action,
      ]);
      expect(res.status, action).toBe(422);
      expect(body(res).details, action).toMatchObject([
        { issue: "DISPUTE_ALREADY_RESOLVED" },
      ]);

      const missing = await call("POST", [
        "v1",
        "customer",
        "disputes",
        "PP-D-NOPE",
        action,
      ]);
      expect(missing.status, action).toBe(404);
    }
  });
});

// ─── provide-evidence ────────────────────────────────────────────────────────

describe("POST …/provide-evidence", () => {
  it("records the evidence and hands an inquiry back to the buyer", async () => {
    const dispute = await disputed("EV1");

    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "provide-evidence"],
      {
        evidences: [
          {
            evidence_type: "PROOF_OF_FULFILLMENT",
            evidence_info: {
              tracking_info: [
                { carrier_name: "FEDEX", tracking_number: "443844607820" },
              ],
            },
            notes: "Signed for on the 4th.",
          },
        ],
      },
      [{ name: "label.pdf", size: 51_200, contentType: "application/pdf" }],
    );
    expect(res.status).toBe(200);

    const wire = await read(dispute.id);
    expect(wire.status).toBe("WAITING_FOR_BUYER_RESPONSE");
    expect(wire.evidences).toEqual([
      {
        evidence_type: "PROOF_OF_FULFILLMENT",
        evidence_info: {
          tracking_info: [
            { carrier_name: "FEDEX", tracking_number: "443844607820" },
          ],
        },
        // Metadata only — the emulator stores no file contents.
        documents: [{ name: "label.pdf", size: "51200" }],
        notes: "Signed for on the 4th.",
        source: "SUBMITTED_BY_SELLER",
        date: expect.any(String),
        dispute_life_cycle_stage: "INQUIRY",
      },
    ]);
  });

  it("sends a claim to PayPal for review instead", async () => {
    const dispute = await disputed("EV2", { lifeCycleStage: "CHARGEBACK" });
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "provide-evidence"],
      {
        evidences: [
          {
            evidence_type: "PROOF_OF_REFUND",
            evidence_info: { refund_ids: [{ refund_id: "REF-EV2-0-40" }] },
          },
        ],
      },
    );
    expect(res.status).toBe(200);

    const wire = await read(dispute.id);
    expect(wire.status).toBe("UNDER_REVIEW");
    expect(wire.dispute_state).toBe("UNDER_PAYPAL_REVIEW");
    expect(wire.evidences).toMatchObject([
      {
        evidence_type: "PROOF_OF_REFUND",
        evidence_info: { refund_ids: [{ refund_id: "REF-EV2-0-40" }] },
        dispute_life_cycle_stage: "CHARGEBACK",
      },
    ]);
  });

  it("refuses evidence when it is not the merchant's turn", async () => {
    const dispute = await disputed("EV3", {
      status: "WAITING_FOR_BUYER_RESPONSE",
    });
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "provide-evidence"],
      { evidences: [{ evidence_type: "OTHER" }] },
    );
    expect(res.status).toBe(422);
    expect(body(res).details).toMatchObject([
      { issue: "DISPUTE_STATE_NOT_ELIGIBLE_FOR_EVIDENCE" },
    ]);
  });

  it("refuses an empty evidence list and an entry with no type", async () => {
    const dispute = await disputed("EV4");
    const empty = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "provide-evidence"],
      {},
    );
    expect(empty.status).toBe(400);
    expect(body(empty).details).toMatchObject([{ field: "/evidences" }]);

    const untyped = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "provide-evidence"],
      { evidences: [{ notes: "no type" }] },
    );
    expect(untyped.status).toBe(400);
    expect(body(untyped).details).toMatchObject([
      { field: "/evidences/0/evidence_type" },
    ]);
  });
});

// ─── make-offer / accept-offer ───────────────────────────────────────────────

describe("POST …/make-offer and …/accept-offer", () => {
  it("offers a partial refund, and pays exactly that when the buyer accepts", async () => {
    const dispute = await disputed("OF1", {}, 40);

    const offer = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      {
        note: "Half back, keep the item.",
        offer_amount: { currency_code: "USD", value: "15.00" },
        offer_type: "REFUND",
      },
    );
    expect(offer.status).toBe(200);

    const offered = await read(dispute.id);
    expect(offered.status).toBe("WAITING_FOR_BUYER_RESPONSE");
    expect(offered.offer).toMatchObject({
      buyer_requested_amount: { currency_code: "USD", value: "40.00" },
      seller_offered_amount: { currency_code: "USD", value: "15.00" },
      offer_type: "REFUND",
      history: [
        {
          actor: "SELLER",
          event_type: "PROPOSED",
          offer_amount: { currency_code: "USD", value: "15.00" },
          notes: "Half back, keep the item.",
        },
      ],
    });
    // While an offer is outstanding, accept-offer is the link on show and
    // make-offer is not.
    const rels = (offered.links as Array<{ rel: string }>).map((l) => l.rel);
    expect(rels).toContain("accept-offer");
    expect(rels).not.toContain("make-offer");

    // A second offer is refused while the first is unanswered.
    const second = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      { note: "Again", offer_type: "REPLACEMENT_WITHOUT_REFUND" },
    );
    expect(second.status).toBe(422);
    expect(body(second).details).toMatchObject([
      { issue: "OFFER_ALREADY_MADE" },
    ]);

    const accept = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "accept-offer"],
      { note: "Fine by me." },
    );
    expect(accept.status).toBe(200);

    const resolved = await read(dispute.id);
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.dispute_outcome).toEqual({
      outcome_code: "RESOLVED_BUYER_FAVOUR",
      // The OFFER's amount, not the whole disputed amount.
      amount_refunded: { currency_code: "USD", value: "15.00" },
    });
    expect(resolved.offer).toMatchObject({
      history: [
        { event_type: "PROPOSED", actor: "SELLER" },
        { event_type: "ACCEPTED", actor: "BUYER", notes: "Fine by me." },
      ],
    });

    // The refund is real: the capture is PARTIALLY_REFUNDED for 15.00.
    const order = await store.getOrderById(dispute.orderId);
    expect(order?.status).toBe("PARTIALLY_REFUNDED");
    expect(order?.refundedAmount).toBe(15);
  });

  it("requires a note, a documented type, and an amount that is not more than the dispute", async () => {
    const dispute = await disputed("OF2", {}, 30);

    const bare = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      {},
    );
    expect(bare.status).toBe(400);
    expect(body(bare).details).toMatchObject([
      { field: "/note" },
      { field: "/offer_type" },
      { field: "/offer_amount/value" },
    ]);

    const wrongType = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      {
        note: "n",
        offer_type: "FREE_PONY",
        offer_amount: { currency_code: "USD", value: "1.00" },
      },
    );
    expect(wrongType.status).toBe(400);
    expect(body(wrongType).details).toMatchObject([
      { field: "/offer_type", issue: "INVALID_PARAMETER_VALUE" },
    ]);

    const tooMuch = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      {
        note: "n",
        offer_type: "REFUND",
        offer_amount: { currency_code: "USD", value: "31.00" },
      },
    );
    expect(tooMuch.status).toBe(422);
    expect(body(tooMuch).details).toMatchObject([
      { issue: "OFFER_AMOUNT_EXCEEDS_DISPUTE_AMOUNT" },
    ]);
  });

  it("takes no amount for a replacement, and refuses an accept with no offer", async () => {
    const dispute = await disputed("OF3");

    const nothingToAccept = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "accept-offer"],
      {},
    );
    expect(nothingToAccept.status).toBe(422);
    expect(body(nothingToAccept).details).toMatchObject([
      { issue: "NO_OFFER_TO_ACCEPT" },
    ]);

    const replacement = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      { note: "New one on its way.", offer_type: "REPLACEMENT_WITHOUT_REFUND" },
    );
    expect(replacement.status).toBe(200);
    const wire = await read(dispute.id);
    expect(wire.offer).toMatchObject({
      offer_type: "REPLACEMENT_WITHOUT_REFUND",
    });
    expect(
      (wire.offer as Record<string, unknown>).seller_offered_amount,
    ).toBeUndefined();

    // Accepting a replacement resolves the dispute and moves no money.
    await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "accept-offer"],
      {},
    );
    const resolved = await read(dispute.id);
    expect(resolved.dispute_outcome).toEqual({
      outcome_code: "RESOLVED_BUYER_FAVOUR",
    });
    expect((await store.getOrderById(dispute.orderId))?.status).toBe(
      "COMPLETED",
    );
  });

  it("refuses an offer once the dispute is a claim", async () => {
    const dispute = await disputed("OF4", { lifeCycleStage: "CHARGEBACK" });
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      {
        note: "n",
        offer_type: "REFUND",
        offer_amount: { currency_code: "USD", value: "1.00" },
      },
    );
    expect(res.status).toBe(422);
    expect(body(res).details).toMatchObject([
      { issue: "INVALID_DISPUTE_LIFECYCLE_STAGE" },
    ]);
  });
});

// ─── escalate ────────────────────────────────────────────────────────────────

describe("POST …/escalate", () => {
  it("turns the inquiry into a claim the merchant must answer", async () => {
    const dispute = await disputed("ES1");
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "escalate"],
      { note: "The buyer will not engage." },
    );
    expect(res.status).toBe(200);

    const wire = await read(dispute.id);
    expect(wire.dispute_life_cycle_stage).toBe("CHARGEBACK");
    // PayPal shares the claim with the merchant, who must accept, submit
    // evidence, or offer — so it is their move.
    expect(wire.status).toBe("WAITING_FOR_SELLER_RESPONSE");
    expect(wire.dispute_state).toBe("REQUIRED_ACTION");
    expect(wire.messages).toMatchObject([
      { posted_by: "SELLER", content: "The buyer will not engage." },
    ]);

    // Escalation is once only.
    const again = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "escalate"],
      { note: "again" },
    );
    expect(again.status).toBe(422);
  });

  it("requires the note PayPal documents", async () => {
    const dispute = await disputed("ES2");
    const res = await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "escalate"],
      {},
    );
    expect(res.status).toBe(400);
    expect(body(res).details).toMatchObject([{ field: "/note" }]);
  });
});

// ─── The events every transition fires ───────────────────────────────────────

describe("CUSTOMER.DISPUTE.UPDATED", () => {
  it("fires on every transition, carrying the dispute the read returns", async () => {
    const dispute = await disputed("EVT1");

    await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "send-message"],
      { message: "hello" },
    );
    await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "make-offer"],
      {
        note: "some money back",
        offer_type: "REFUND",
        offer_amount: { currency_code: "USD", value: "5.00" },
      },
    );
    await call("POST", ["v1", "customer", "disputes", dispute.id, "escalate"], {
      note: "no answer",
    });
    await call(
      "POST",
      ["v1", "customer", "disputes", dispute.id, "provide-evidence"],
      { evidences: [{ evidence_type: "PROOF_OF_FULFILLMENT" }] },
    );

    // One per transition — four actions, four events.
    const resources = await firedFor(dispute.id, "CUSTOMER.DISPUTE.UPDATED", 4);
    // Each event reports the state its transition left behind. Compared as
    // a set: deliveries are fired and forgotten, so the feed's order is not
    // part of the contract.
    expect(
      resources
        .map((r) => `${String(r.dispute_life_cycle_stage)}/${String(r.status)}`)
        .sort(),
    ).toEqual([
      "CHARGEBACK/UNDER_REVIEW",
      "CHARGEBACK/WAITING_FOR_SELLER_RESPONSE",
      "INQUIRY/WAITING_FOR_BUYER_RESPONSE",
      "INQUIRY/WAITING_FOR_BUYER_RESPONSE",
    ]);

    // And each one IS the dispute: keyed by dispute_id, never `id`.
    for (const resource of resources) {
      expect(resource.dispute_id).toBe(dispute.id);
      expect(resource.id).toBeUndefined();
    }
    // The last transition's event matches the read that follows it exactly —
    // history included, which is the whole point of sending the resource.
    const current = await read(dispute.id);
    const last = resources.find((r) => r.status === "UNDER_REVIEW");
    expect(last?.evidences).toHaveLength(1);
    expect(last?.offer).toBeDefined();
    expect(last).toEqual(current);
  });

  it("reports a resolution as CUSTOMER.DISPUTE.RESOLVED instead", async () => {
    const dispute = await disputed("EVT2");
    await call("POST", [
      "v1",
      "customer",
      "disputes",
      dispute.id,
      "accept-claim",
    ]);

    const resource = at(
      await firedFor(dispute.id, "CUSTOMER.DISPUTE.RESOLVED", 1),
      0,
    );
    expect(resource.status).toBe("RESOLVED");
    expect(resource.dispute_outcome).toEqual({
      outcome_code: "RESOLVED_BUYER_FAVOUR",
      amount_refunded: { currency_code: "USD", value: "40.00" },
    });
    // A resolution is not an update: the two event types say different
    // things to a handler, and only one of them fires here.
    const updated = (await webhooks.getEvents()).filter(
      (event) =>
        event.type === "CUSTOMER.DISPUTE.UPDATED" &&
        event.resourceId === dispute.id,
    );
    expect(updated).toHaveLength(0);
  });
});

// ─── List filters and paging ─────────────────────────────────────────────────

describe("GET /v1/customer/disputes", () => {
  async function list(query: string): Promise<Record<string, unknown>> {
    const res = await handlers.handleEmulatorRequest(
      "GET",
      ["v1", "customer", "disputes"],
      {},
      new URLSearchParams(query),
      { headers: new Headers({ authorization: `Bearer ${token}` }) },
    );
    expect(res.status).toBe(200);
    return body(res);
  }

  it("filters on several dispute_states at once", async () => {
    await disputed("L1", { updatedAt: "2026-05-03T00:00:00.000Z" });
    await disputed("L2", {
      status: "WAITING_FOR_BUYER_RESPONSE",
      updatedAt: "2026-05-02T00:00:00.000Z",
    });
    await disputed("L3", {
      status: "RESOLVED",
      outcome: "RESOLVED_SELLER_FAVOUR",
      updatedAt: "2026-05-01T00:00:00.000Z",
    });

    const both = await list(
      "dispute_state=REQUIRED_ACTION,REQUIRED_OTHER_PARTY_ACTION",
    );
    expect(
      (both.items as Array<{ dispute_id: string }>).map((d) => d.dispute_id),
    ).toEqual(["PP-D-L1", "PP-D-L2"]);

    const resolved = await list("dispute_state=RESOLVED");
    expect(
      (resolved.items as Array<{ dispute_id: string }>).map(
        (d) => d.dispute_id,
      ),
    ).toEqual(["PP-D-L3"]);
  });

  it("pages with next_page_token, and stops offering one at the end", async () => {
    for (const [index, id] of ["P1", "P2", "P3"].entries()) {
      await disputed(id, {
        updatedAt: `2026-05-0${3 - index}T00:00:00.000Z`,
      });
    }

    const first = await list("page_size=2");
    expect(first.items).toHaveLength(2);
    const next = (first.links as Array<{ rel: string; href: string }>).find(
      (link) => link.rel === "next",
    );
    expect(next).toBeDefined();

    const token = new URL(next?.href ?? "").searchParams.get("next_page_token");
    // Opaque and base64, like PayPal's own.
    expect(token).toMatch(/^[A-Za-z0-9+/=]+$/);

    const second = await list(`page_size=2&next_page_token=${token}`);
    expect(
      (second.items as Array<{ dispute_id: string }>).map((d) => d.dispute_id),
    ).toEqual(["PP-D-P3"]);
    // Last page: no `next`, so a paging loop terminates.
    expect(
      (second.links as Array<{ rel: string }>).some((l) => l.rel === "next"),
    ).toBe(false);
  });

  it("keeps the filters on the links it hands back", async () => {
    await disputed("P4");
    const page = await list("page_size=1&dispute_state=REQUIRED_ACTION");
    const self = at(page.links as Array<{ rel: string; href: string }>, 0);
    const params = new URL(self.href).searchParams;
    expect(params.get("dispute_state")).toBe("REQUIRED_ACTION");
    expect(params.get("page_size")).toBe("1");
  });
});
