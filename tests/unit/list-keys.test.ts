/**
 * `lib/list-keys` — React keys for the payment timeline and the webhook
 * delivery attempts, the two lists PayPal Emulator renders from rows with no stored id
 * (#187).
 *
 * Both were keyed by array index. `buildTimeline` sorts by timestamp and a
 * webhook retry appends an attempt, so an index key is reassigned to a
 * different row the moment the list grows or re-sorts — React then reuses the
 * previous occupant's DOM node for it. What the keys must guarantee is
 * therefore: same row, same key regardless of position; different rows,
 * different keys — including rows that are byte-for-byte identical, which
 * sample data and a same-millisecond double delivery both produce.
 */
import { describe, expect, it } from "vitest";
import {
  deliveryAttemptKey,
  paymentTimelineKey,
  withKeys,
} from "@/lib/list-keys";
import type { PaymentTimelineEvent, WebhookDeliveryAttempt } from "@/types";

const CREATED: PaymentTimelineEvent = {
  label: "Order created",
  detail: "Intent: CAPTURE · $10.00",
  timestamp: "2026-03-01T10:00:00.000Z",
  type: "info",
};

const CAPTURED: PaymentTimelineEvent = {
  label: "Payment captured",
  detail: "$10.00 captured",
  timestamp: "2026-03-01T10:05:00.000Z",
  type: "success",
};

const ATTEMPT: WebhookDeliveryAttempt = {
  timestamp: "2026-03-01T10:00:00.000Z",
  httpStatus: 200,
  latencyMs: 42,
  url: "http://localhost:3000/api/webhooks/paypal",
};

const keysOf = <T>(rows: readonly T[], contentOf: (row: T) => string) =>
  withKeys(rows, contentOf).map((entry) => entry.key);

describe("withKeys", () => {
  it("pairs every row with its content key, in order", () => {
    const keyed = withKeys([CREATED, CAPTURED], paymentTimelineKey);

    expect(keyed.map((entry) => entry.row)).toEqual([CREATED, CAPTURED]);
    expect(new Set(keyed.map((entry) => entry.key)).size).toBe(2);
  });

  it("keeps a row's key when the list is re-sorted or grown", () => {
    const before = keysOf([CAPTURED], paymentTimelineKey);
    // A late-arriving webhook sorts in FRONT of the capture, which is what
    // moved every index key down by one.
    const after = keysOf([CREATED, CAPTURED], paymentTimelineKey);

    expect(after[1]).toBe(before[0]);
    expect(after[0]).not.toBe(before[0]);
  });

  it("disambiguates rows that really are identical", () => {
    const keys = keysOf([CREATED, CREATED, CREATED], paymentTimelineKey);

    expect(new Set(keys).size).toBe(3);
    // The first occurrence keeps the bare content key, so a duplicate
    // appearing later never renames the row already on screen.
    expect(keys[0]).toBe(paymentTimelineKey(CREATED));
    expect(keys[1]).toBe(`${paymentTimelineKey(CREATED)}#2`);
    expect(keys[2]).toBe(`${paymentTimelineKey(CREATED)}#3`);
  });

  it("has nothing to key in an empty list", () => {
    expect(withKeys([], paymentTimelineKey)).toEqual([]);
  });
});

describe("paymentTimelineKey", () => {
  it("separates entries that differ only in their detail line", () => {
    // Two webhooks for the same payment at the same instant: `buildTimeline`
    // labels both "Webhook fired" and only the detail names the event.
    const first: PaymentTimelineEvent = {
      label: "Webhook fired",
      detail: "PAYMENT.CAPTURE.COMPLETED → delivered",
      timestamp: "2026-03-01T10:05:00.000Z",
      type: "webhook",
    };
    const second: PaymentTimelineEvent = {
      ...first,
      detail: "CHECKOUT.ORDER.APPROVED → delivered",
    };

    expect(paymentTimelineKey(first)).not.toBe(paymentTimelineKey(second));
  });

  it("separates entries that differ only in type, label or timestamp", () => {
    expect(paymentTimelineKey(CREATED)).not.toBe(
      paymentTimelineKey({ ...CREATED, type: "error" }),
    );
    expect(paymentTimelineKey(CREATED)).not.toBe(
      paymentTimelineKey({ ...CREATED, label: "Order approved" }),
    );
    expect(paymentTimelineKey(CREATED)).not.toBe(
      paymentTimelineKey({ ...CREATED, timestamp: "2026-03-01T10:00:01.000Z" }),
    );
  });

  it("treats a missing detail as its own value, not as a collision", () => {
    const { detail: _detail, ...withoutDetail } = CREATED;

    expect(paymentTimelineKey(withoutDetail)).not.toBe(
      paymentTimelineKey(CREATED),
    );
    expect(paymentTimelineKey(withoutDetail)).toBe(
      paymentTimelineKey({ ...withoutDetail }),
    );
  });
});

describe("deliveryAttemptKey", () => {
  it("separates attempts by instant, target, status and error", () => {
    expect(deliveryAttemptKey(ATTEMPT)).not.toBe(
      deliveryAttemptKey({
        ...ATTEMPT,
        timestamp: "2026-03-01T10:00:01.000Z",
      }),
    );
    expect(deliveryAttemptKey(ATTEMPT)).not.toBe(
      deliveryAttemptKey({ ...ATTEMPT, url: "http://localhost:4000/hook" }),
    );
    expect(deliveryAttemptKey(ATTEMPT)).not.toBe(
      deliveryAttemptKey({ ...ATTEMPT, httpStatus: 500 }),
    );
    expect(deliveryAttemptKey(ATTEMPT)).not.toBe(
      deliveryAttemptKey({ ...ATTEMPT, error: "ECONNREFUSED" }),
    );
  });

  it("keys an attempt nothing answered by its own word, not a status of 0", () => {
    const unanswered = deliveryAttemptKey({ ...ATTEMPT, httpStatus: null });
    expect(unanswered).not.toBe(deliveryAttemptKey(ATTEMPT));
    expect(unanswered.split("\u001f")).toContain("none");
    expect(unanswered.split("\u001f")).not.toContain("0");
  });

  it("ignores latency — the same call re-reported must keep its key", () => {
    // Latency is measured, not identifying: a re-fetch of the same attempt
    // must not produce a new key, or React remounts the row.
    expect(deliveryAttemptKey({ ...ATTEMPT, latencyMs: 999 })).toBe(
      deliveryAttemptKey(ATTEMPT),
    );
  });

  it("keeps a retry's attempt distinct from the original", () => {
    const retry: WebhookDeliveryAttempt = {
      ...ATTEMPT,
      timestamp: "2026-03-01T10:01:00.000Z",
      httpStatus: 500,
    };
    const keys = keysOf([ATTEMPT, retry], deliveryAttemptKey);

    expect(keys[0]).toBe(deliveryAttemptKey(ATTEMPT));
    expect(keys[1]).toBe(deliveryAttemptKey(retry));
  });
});
