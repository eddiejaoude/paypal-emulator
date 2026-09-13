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
 *   • letting one reporting page write an unbounded number of links.
 *
 * Pure: no database, no proxy, no seeded data.
 */
import { describe, expect, it } from "vitest";
import {
  extractResourceRefs,
  MAX_RESOURCE_REFS,
  type ResourceRef,
} from "@/lib/request-correlation";
import {
  SAMPLE_CAPTURES,
  SAMPLE_ORDERS,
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
    // What Studio's own emulator does: 202 and nothing to read. The path is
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
    // lib/event-mapping.ts does exactly this derivation for Studio's own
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
