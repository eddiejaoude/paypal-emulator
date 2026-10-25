/**
 * Which resources a recorded call is linked to, and which it is NOT.
 *
 * The rule under test (issues #283 and #356): the link is an id that is in
 * the request path or in the response body, and nothing else. The cases below
 * are chosen so that the plausible wrong implementations fail:
 *
 *   • reading a response's top-level `id` as its collection's kind, which
 *     files a refund under the capture it reversed and a capture under the
 *     authorization it came from;
 *   • promoting a Transaction Search row's `paypal_reference_id` to an order
 *     link, which merges the two payment models the dashboard keeps apart;
 *   • deriving an order id from a capture id's shape (ORD-X ⇄ CAP-X), which
 *     is id parsing dressed up as correlation;
 *   • letting one reporting page write an unbounded number of links;
 *   • reading an invoice's printed NUMBER, an invoice line, or a payout's
 *     sender-supplied batch and item ids as though they addressed a
 *     resource, which is what #356's three new kinds put in reach;
 *   • matching `v1/payments/payouts-item` with the `v1/payments/payouts`
 *     prefix, which files an item under an id that reads "item".
 *
 * Pure: no database, no proxy, no seeded data.
 */
import { describe, expect, it } from "vitest";
import {
  endpointTemplate,
  extractResourceRefs,
  MAX_RESOURCE_REFS,
  type ResourceRef,
} from "@/lib/request-correlation";
import {
  SAMPLE_CAPTURES,
  SAMPLE_DISPUTES,
  SAMPLE_INVOICE_NUMBERS,
  SAMPLE_INVOICE_PAYMENTS,
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_PAYOUT_ITEMS,
  SAMPLE_PAYOUT_SENDER_BATCH_IDS,
  SAMPLE_PAYOUT_SENDER_ITEM_IDS,
  SAMPLE_PAYOUT_TRANSACTIONS,
  SAMPLE_SUBSCRIBERS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";

/** Ids that are not sample data, needed only to name what was extracted. */
const AUTHORIZATION_ID = "0VF52814937998046";
const REFUND_ID = "1JU08902781691411";

function refs(path: string, body: unknown): ResourceRef[] {
  return extractResourceRefs({
    path,
    responseBody: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("ids in the request path", () => {
  it("links the order a create answered with, from the response body", () => {
    // A create has no id in its path: the only place the order is named is
    // the answer, so a path-only reading finds nothing at all.
    expect(
      refs("/v2/checkout/orders", { id: SAMPLE_ORDERS.chenCaptured }),
    ).toEqual([
      {
        id: SAMPLE_ORDERS.chenCaptured,
        kind: "order",
        source: "response",
      },
    ]);
  });

  it("attributes an id in both places to the path, and keeps it once", () => {
    // An Orders capture addresses the order AND echoes it. The stored link is
    // one per id, and the source says "path": what the caller addressed is
    // stronger evidence than what the target chose to echo.
    const found = refs(
      `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
      {
        id: SAMPLE_ORDERS.chenCaptured,
        purchase_units: [
          { payments: { captures: [{ id: SAMPLE_CAPTURES.chenCaptured }] } },
        ],
      },
    );
    expect(found).toEqual([
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order", source: "path" },
      {
        id: SAMPLE_CAPTURES.chenCaptured,
        kind: "capture",
        source: "response",
      },
    ]);
  });

  it("keeps the query string out of the id", () => {
    expect(
      refs(
        `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}?fields=payment_source`,
        {},
      ),
    ).toEqual([
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order", source: "path" },
    ]);
  });

  it("links a subscription addressed by path", () => {
    expect(
      refs(`/v1/billing/subscriptions/${SAMPLE_SUBSCRIBERS.chen}`, {
        id: SAMPLE_SUBSCRIBERS.chen,
        status: "ACTIVE",
      }),
    ).toEqual([
      { id: SAMPLE_SUBSCRIBERS.chen, kind: "subscription", source: "path" },
    ]);
  });

  it("finds nothing in a path that addresses no covered collection", () => {
    // The token exchange is the busiest recorded call there is, and it names
    // no resource. Linking it to anything would put a credential exchange on
    // a payment's timeline.
    expect(
      refs("/v1/oauth2/token", { access_token: "x", expires_in: 32400 }),
    ).toEqual([]);
    expect(refs("/v1/notifications/webhooks", { webhooks: [] })).toEqual([]);
  });
});

describe("what a response's top-level id actually is", () => {
  it("reads a capture of an authorization as a capture, not an authorization", () => {
    const found = refs(
      `/v2/payments/authorizations/${AUTHORIZATION_ID}/capture`,
      {
        id: SAMPLE_CAPTURES.chenCaptured,
        status: "COMPLETED",
        supplementary_data: {
          related_ids: {
            order_id: SAMPLE_ORDERS.chenCaptured,
            authorization_id: AUTHORIZATION_ID,
          },
        },
      },
    );
    expect(found).toEqual([
      { id: AUTHORIZATION_ID, kind: "authorization", source: "path" },
      {
        id: SAMPLE_CAPTURES.chenCaptured,
        kind: "capture",
        source: "response",
      },
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order", source: "response" },
    ]);
  });

  it("reads a refund of a capture as a refund, not a capture", () => {
    const found = refs(
      `/v2/payments/captures/${SAMPLE_CAPTURES.parkRefunded}/refund`,
      {
        id: REFUND_ID,
        status: "COMPLETED",
      },
    );
    expect(found).toEqual([
      {
        id: SAMPLE_CAPTURES.parkRefunded,
        kind: "capture",
        source: "path",
      },
      { id: REFUND_ID, kind: "refund", source: "response" },
    ]);
  });

  it("reads a plain GET of a capture as that capture", () => {
    expect(
      refs(`/v2/payments/captures/${SAMPLE_CAPTURES.chenCaptured}`, {
        id: SAMPLE_CAPTURES.chenCaptured,
      }),
    ).toEqual([
      {
        id: SAMPLE_CAPTURES.chenCaptured,
        kind: "capture",
        source: "path",
      },
    ]);
  });

  it("reads a subscription capture's answer as the transaction it is", () => {
    // PayPal documents this answer as a transaction, so its id is filed as
    // one while the subscription in the path keeps its own link. The third
    // branch of `answerKind`, and the only one that had no test.
    const found = refs(
      `/v1/billing/subscriptions/${SAMPLE_SUBSCRIBERS.chen}/capture`,
      {
        id: SAMPLE_TRANSACTIONS.completed,
        status: "COMPLETED",
      },
    );
    expect(found).toEqual([
      { id: SAMPLE_SUBSCRIBERS.chen, kind: "subscription", source: "path" },
      {
        id: SAMPLE_TRANSACTIONS.completed,
        kind: "transaction",
        source: "response",
      },
    ]);
  });

  it("keeps the subscription link when the capture answers with no body", () => {
    // What PayPal Emulator's own emulator does: 202 and nothing to read. The path is
    // still evidence, and it is all there is.
    expect(
      refs(
        `/v1/billing/subscriptions/${SAMPLE_SUBSCRIBERS.chen}/capture`,
        undefined,
      ),
    ).toEqual([
      { id: SAMPLE_SUBSCRIBERS.chen, kind: "subscription", source: "path" },
    ]);
  });
});

describe("Orders v2 and Transaction Search stay separate records", () => {
  it("links a reporting page to its transaction ids only", () => {
    // The row reports an ODR reference, which names an order. Turning that
    // into an order link would put one reporting call on an order's timeline
    // and merge two records PayPal reports separately.
    const found = refs("/v1/reporting/transactions?start_date=2026-01-01", {
      transaction_details: [
        {
          transaction_info: {
            transaction_id: SAMPLE_TRANSACTIONS.completed,
            paypal_reference_id: SAMPLE_TRANSACTIONS.referencedOrder,
            paypal_reference_id_type: "ODR",
          },
        },
      ],
    });
    expect(found).toEqual([
      {
        id: SAMPLE_TRANSACTIONS.completed,
        kind: "transaction",
        source: "response",
      },
    ]);
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_TRANSACTIONS.referencedOrder,
    );
  });

  it("never derives an order from a capture id's shape", () => {
    // lib/event-mapping.ts does exactly this derivation for PayPal Emulator's own
    // webhooks, from the `up` link. Here the capture is all that was named,
    // so the capture is all that is linked: an id is opaque.
    const found = refs(
      `/v2/payments/captures/${SAMPLE_CAPTURES.chenCaptured}`,
      {
        id: SAMPLE_CAPTURES.chenCaptured,
        // The link points at the ORDER, which is what PayPal sends and what
        // makes this assertion able to fail: the previous fixture pointed
        // `up` back at the capture's own URL, so an implementation that
        // followed `up` hrefs passed it anyway (found in review).
        links: [
          {
            rel: "up",
            href: `https://api-m.sandbox.paypal.com/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}`,
          },
        ],
      },
    );
    expect(found.map((ref) => ref.kind)).toEqual(["capture"]);
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_ORDERS.chenCaptured,
    );
  });
});

describe("boundaries", () => {
  it("keeps the path link when the response body is not JSON at all", () => {
    // A truncated body, an HTML error page from something in the way, a
    // binary answer: the path is still evidence.
    expect(
      refs(
        `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}`,
        "<!DOCTYPE html>",
      ),
    ).toEqual([
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order", source: "path" },
    ]);
  });

  it("ignores a body where the id is not a usable id", () => {
    // Each of these sits exactly where an id belongs. None is one: a number,
    // an object, an empty string, a sentence, and 65 characters against the
    // 64-character cap.
    for (const value of [
      42,
      { nested: "ORD-1" },
      "",
      "   ",
      "not an id, a sentence",
      "A".repeat(65),
    ]) {
      expect(refs("/v2/checkout/orders", { id: value })).toEqual([]);
    }
    // One character under the cap is kept, so the boundary is the cap and not
    // an accident of the fixtures above.
    const longest = "A".repeat(64);
    expect(refs("/v2/checkout/orders", { id: longest })).toEqual([
      { id: longest, kind: "order", source: "response" },
    ]);
  });

  it("trims a padded id rather than storing the padding", () => {
    expect(
      refs("/v2/checkout/orders", { id: `  ${SAMPLE_ORDERS.chenCaptured}  ` }),
    ).toEqual([
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order", source: "response" },
    ]);
  });

  it("bounds what one reporting page can write", () => {
    // A Transaction Search page carries up to 500 rows. Unbounded, one call
    // would write 500 link rows for every recorded request.
    const found = refs("/v1/reporting/transactions", {
      transaction_details: Array.from(
        { length: MAX_RESOURCE_REFS + 5 },
        (_, i) => ({
          transaction_info: { transaction_id: `TXN-${i}` },
        }),
      ),
    });
    expect(found).toHaveLength(MAX_RESOURCE_REFS);
    // The bound truncates, it does not reorder: the ids kept are the first
    // ones the page listed.
    expect(found[0]?.id).toBe("TXN-0");
  });

  it("finds every resource an order answer names, once each", () => {
    const found = refs(`/v2/checkout/orders/${SAMPLE_ORDERS.parkRefunded}`, {
      id: SAMPLE_ORDERS.parkRefunded,
      purchase_units: [
        {
          payments: {
            authorizations: [{ id: AUTHORIZATION_ID }],
            captures: [
              { id: SAMPLE_CAPTURES.parkRefunded },
              // The same capture repeated by a paging quirk must not become
              // two links: the stored link is keyed by (call, id).
              { id: SAMPLE_CAPTURES.parkRefunded },
            ],
            refunds: [{ id: REFUND_ID }],
          },
        },
      ],
    });
    expect(found).toEqual([
      { id: SAMPLE_ORDERS.parkRefunded, kind: "order", source: "path" },
      {
        id: SAMPLE_CAPTURES.parkRefunded,
        kind: "capture",
        source: "response",
      },
      { id: AUTHORIZATION_ID, kind: "authorization", source: "response" },
      { id: REFUND_ID, kind: "refund", source: "response" },
    ]);
  });
});

describe("invoices, payouts and disputes (#356)", () => {
  it("links an invoice a create answered with, and never its number", () => {
    // The fixture is the emulator's own answer shape (buildInvoice in
    // lib/emulator/wire.ts): the id, the printed number down in `detail`, a
    // line item with an id of its own, and a recorded payment. Only the
    // first of those four addresses a resource.
    const found = refs("/v2/invoicing/invoices", {
      id: SAMPLE_INVOICES.draft,
      status: "DRAFT",
      detail: { invoice_number: SAMPLE_INVOICE_NUMBERS.draft },
      items: [{ id: "ITEM-1", name: "Consulting" }],
      payments: {
        transactions: [{ payment_id: SAMPLE_INVOICE_PAYMENTS.deposit }],
      },
    });
    expect(found).toEqual([
      { id: SAMPLE_INVOICES.draft, kind: "invoice", source: "response" },
    ]);
    // Spelled out, because each of the three is a plausible id-shaped string
    // sitting one field away from the id that is real.
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_INVOICE_NUMBERS.draft,
    );
    expect(found.map((ref) => ref.id)).not.toContain("ITEM-1");
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_INVOICE_PAYMENTS.deposit,
    );
  });

  it("keeps an invoice addressed and echoed as one link, from the path", () => {
    expect(
      refs(`/v2/invoicing/invoices/${SAMPLE_INVOICES.sent}`, {
        id: SAMPLE_INVOICES.sent,
        status: "SENT",
      }),
    ).toEqual([{ id: SAMPLE_INVOICES.sent, kind: "invoice", source: "path" }]);
  });

  it("links the batch a payout create names in its header", () => {
    // PayPal's 201 carries the batch HEADER and nothing else: no top-level
    // `id`, no items. The sender's own batch id sits beside PayPal's and is
    // not one: the caller chose it, so it addresses nothing.
    const found = refs("/v1/payments/payouts", {
      batch_header: {
        payout_batch_id: SAMPLE_PAYOUT_BATCHES.pending,
        batch_status: "PENDING",
        sender_batch_header: {
          sender_batch_id: SAMPLE_PAYOUT_SENDER_BATCH_IDS.pending,
        },
      },
    });
    expect(found).toEqual([
      { id: SAMPLE_PAYOUT_BATCHES.pending, kind: "payout", source: "response" },
    ]);
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_PAYOUT_SENDER_BATCH_IDS.pending,
    );
  });

  it("links a payout batch read to the batch and to each of its items", () => {
    const found = refs(
      `/v1/payments/payouts/${SAMPLE_PAYOUT_BATCHES.success}`,
      {
        batch_header: {
          payout_batch_id: SAMPLE_PAYOUT_BATCHES.success,
          batch_status: "SUCCESS",
        },
        total_items: 2,
        items: [
          {
            payout_item_id: SAMPLE_PAYOUT_ITEMS.succeeded,
            payout_batch_id: SAMPLE_PAYOUT_BATCHES.success,
            transaction_id: SAMPLE_PAYOUT_TRANSACTIONS.succeeded,
            transaction_status: "SUCCESS",
            payout_item: {
              sender_item_id: SAMPLE_PAYOUT_SENDER_ITEM_IDS.succeeded,
            },
          },
          {
            payout_item_id: SAMPLE_PAYOUT_ITEMS.unclaimed,
            payout_batch_id: SAMPLE_PAYOUT_BATCHES.success,
            transaction_status: "UNCLAIMED",
          },
        ],
      },
    );
    expect(found).toEqual([
      { id: SAMPLE_PAYOUT_BATCHES.success, kind: "payout", source: "path" },
      {
        id: SAMPLE_PAYOUT_ITEMS.succeeded,
        kind: "payout",
        source: "response",
      },
      {
        id: SAMPLE_PAYOUT_ITEMS.unclaimed,
        kind: "payout",
        source: "response",
      },
    ]);
    // The landed item reports the Transaction Search row it became. Linking
    // it would merge the two models, exactly as `paypal_reference_id` would.
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_PAYOUT_TRANSACTIONS.succeeded,
    );
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_PAYOUT_SENDER_ITEM_IDS.succeeded,
    );
  });

  it("links a payout item read to the item and to its batch", () => {
    // `payouts-item` is its own collection, not a path under `payouts`: a
    // prefix match that ignored the hyphen would read the id as "item".
    expect(
      refs(
        `/v1/payments/payouts-item/${SAMPLE_PAYOUT_ITEMS.unclaimed}/cancel`,
        {
          payout_item_id: SAMPLE_PAYOUT_ITEMS.unclaimed,
          payout_batch_id: SAMPLE_PAYOUT_BATCHES.success,
          transaction_status: "RETURNED",
        },
      ),
    ).toEqual([
      { id: SAMPLE_PAYOUT_ITEMS.unclaimed, kind: "payout", source: "path" },
      { id: SAMPLE_PAYOUT_BATCHES.success, kind: "payout", source: "response" },
    ]);
  });

  it("links a dispute, which PayPal keys by dispute_id and not by id", () => {
    const found = refs(`/v1/customer/disputes/${SAMPLE_DISPUTES.buyerWon}`, {
      dispute_id: SAMPLE_DISPUTES.buyerWon,
      status: "RESOLVED",
      disputed_transactions: [
        { seller_transaction_id: SAMPLE_TRANSACTIONS.completed },
      ],
    });
    expect(found).toEqual([
      { id: SAMPLE_DISPUTES.buyerWon, kind: "dispute", source: "path" },
    ]);
    // The disputed transaction belongs to another API's model, and which one
    // is a guess from the field's position.
    expect(found.map((ref) => ref.id)).not.toContain(
      SAMPLE_TRANSACTIONS.completed,
    );
  });

  it("reads the dispute the body names when the path id is unusable", () => {
    // The one case the body read exists for: every dispute endpoint names the
    // id in the path, so the answer's own `dispute_id` matters only when the
    // path's is not an id this file will store. 65 characters, one over the
    // cap, and the dispute is still linked rather than lost.
    expect(
      refs(`/v1/customer/disputes/${"A".repeat(65)}`, {
        dispute_id: SAMPLE_DISPUTES.needsResponse,
      }),
    ).toEqual([
      {
        id: SAMPLE_DISPUTES.needsResponse,
        kind: "dispute",
        source: "response",
      },
    ]);
  });

  it("finds nothing in a browse page or a neighboring endpoint", () => {
    // A list has no id in its path, and its entries are not walked: one
    // browse call must not land on twenty resources' timelines. Transaction
    // Search is the documented exception, because there the list is the only
    // endpoint there is.
    expect(
      refs("/v2/invoicing/invoices?page=1", {
        items: [{ id: SAMPLE_INVOICES.paid }],
        total_items: 1,
      }),
    ).toEqual([]);
    expect(
      refs("/v1/customer/disputes?dispute_state=REQUIRED_ACTION", {
        items: [{ dispute_id: SAMPLE_DISPUTES.needsResponse }],
      }),
    ).toEqual([]);
    // Beside the invoice collection rather than in it: a prefix test that
    // dropped the separator would read `generate-next-invoice-number` as an
    // invoice id.
    expect(
      refs("/v2/invoicing/generate-next-invoice-number", {
        invoice_number: SAMPLE_INVOICE_NUMBERS.cancelled,
      }),
    ).toEqual([]);
    expect(refs("/v2/invoicing/templates", { templates: [] })).toEqual([]);
  });
});

describe("the endpoint a recorded path addresses (#355)", () => {
  it.each([
    [
      "an id in its collection position",
      "/v2/checkout/orders/ORDER-FOLDED/capture",
      "/v2/checkout/orders/{id}/capture",
    ],
    [
      "the query string",
      "/v2/checkout/orders/ABC?fields=payment_source",
      "/v2/checkout/orders/{id}",
    ],
    [
      "a create, which names no id",
      "/v2/checkout/orders",
      "/v2/checkout/orders",
    ],
    [
      "a payout item, not read as a payout",
      "/v1/payments/payouts-item/ITEM-1",
      "/v1/payments/payouts-item/{id}",
    ],
  ])("folds %s", (_label, path, expected) => {
    expect(endpointTemplate(path)).toBe(expected);
  });

  it.each([
    [
      "a path outside the known collections",
      "/v1/billing/plans/P-5ML4271244454362WXNWU5NQ",
      "/v1/billing/plans/P-5ML4271244454362WXNWU5NQ",
    ],
    [
      "a segment past the first id",
      "/v2/checkout/orders/ABC/trackers/T-1",
      "/v2/checkout/orders/{id}/trackers/T-1",
    ],
  ])("keeps %s exactly as recorded", (_label, path, expected) => {
    expect(endpointTemplate(path)).toBe(expected);
  });
});
