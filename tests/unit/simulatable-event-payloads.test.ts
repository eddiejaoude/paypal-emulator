/**
 * Every event type the Test Lab simulator offers must get a payload that
 * matches its own name.
 *
 * The picker derives from the tracked catalogue, but the payload builder keys
 * off substrings of the event name — so adding a type to the catalogue can
 * silently produce a contradiction: PAYMENT.CAPTURE.DECLINED delivered with a
 * `status: "COMPLETED"` capture (fee breakdown and all), which teaches a
 * handler the exact wrong thing.
 */
import { describe, expect, it } from "vitest";
import { buildResourcePayload } from "@/lib/emulator/events";
import { TRACKED_EVENTS } from "@/lib/coverage";
import { WEBHOOK_EVENTS } from "@/types";

const simulatable = TRACKED_EVENTS.filter((t) => t.simulatable).map(
  (t) => t.type,
);

const RESOURCE = {
  id: "ORD-TEST-1",
  type: "order" as const,
  amount: 21,
  currency: "USD",
  customer: "buyer@personal.example.com",
};

describe("buildResourcePayload", () => {
  it("gives every simulatable type a resource type and a resource id", () => {
    expect(simulatable.length).toBeGreaterThan(0);
    for (const type of simulatable) {
      const { resourceType, payload } = buildResourcePayload(type, RESOURCE);
      expect(resourceType, type).toBeTruthy();
      // A dispute resource is keyed by dispute_id — PayPal's Customer
      // Disputes v1 object has no `id` field at all.
      // Nor does a payout batch or item: PayPal keys them by
      // payout_batch_id / payout_item_id, and the emulator does not invent
      // an `id` beside them.
      expect(
        payload.id ??
          payload.dispute_id ??
          payload.payout_batch_id ??
          payload.payout_item_id,
        type,
      ).toBeTruthy();
    }
  });

  it("reports a declined capture as DECLINED under either event name", () => {
    for (const type of [
      WEBHOOK_EVENTS.CAPTURE_DECLINED,
      WEBHOOK_EVENTS.CAPTURE_DENIED,
    ]) {
      const { resourceType, payload } = buildResourcePayload(type, RESOURCE);
      expect(resourceType, type).toBe("capture");
      expect(payload.status, type).toBe("DECLINED");
      // PayPal's own PAYMENT.CAPTURE.DECLINED sample carries the fee
      // breakdown, so the emulator's does too.
      expect(payload.seller_receivable_breakdown, type).toBeDefined();
    }
  });

  it("still reports a completed capture as COMPLETED", () => {
    const { payload } = buildResourcePayload(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      RESOURCE,
    );
    expect(payload.status).toBe("COMPLETED");
    expect(payload.seller_receivable_breakdown).toBeDefined();
  });

  it("delivers CHECKOUT.ORDER.COMPLETED as the completed order, not as a capture", () => {
    const { resourceType, payload } = buildResourcePayload(
      WEBHOOK_EVENTS.ORDER_COMPLETED,
      RESOURCE,
    );
    expect(resourceType).toBe("checkout-order");
    expect(payload.id).toBe(RESOURCE.id);
    expect(payload.status).toBe("COMPLETED");
    const [unit] = payload.purchase_units as Array<{
      payments: { captures: Array<{ status: string }> };
    }>;
    expect(unit?.payments.captures.map((c) => c.status)).toEqual(["COMPLETED"]);
  });

  it("boundary: the order a simulation picks lists in the simulator, beside CHECKOUT.ORDER.APPROVED", () => {
    expect(simulatable).toEqual(
      expect.arrayContaining([
        WEBHOOK_EVENTS.ORDER_APPROVED,
        WEBHOOK_EVENTS.ORDER_COMPLETED,
      ]),
    );
  });
});
