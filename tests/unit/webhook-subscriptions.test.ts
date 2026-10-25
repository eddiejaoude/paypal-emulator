/**
 * What a webhook endpoint's subscription list means.
 *
 * `*` is a real value PayPal accepts, not an event name: an endpoint carrying
 * it receives every type. The health check ("Critical event types
 * subscribed", lib/paypal.ts) used to test membership literally, so an
 * endpoint subscribed to everything — which is what PayPal Emulator's own tunnel used
 * to register — was reported as missing the very events it was receiving.
 *
 * The other half of that fix is the list PayPal Emulator registers WITH: one explicit
 * catalogue shared by the tunnel and the manual endpoint form, so a
 * subscription is auditable and every Handler Coverage row is reachable.
 */
import { describe, expect, it } from "vitest";
import {
  EVENT_CATCH_ALL,
  TRACKED_EVENT_TYPES,
  missingEventTypes,
} from "@/lib/webhook-subscriptions";
import { TRACKED_EVENTS } from "@/lib/coverage";
import { WEBHOOK_EVENTS } from "@/types";

const CRITICAL = [
  WEBHOOK_EVENTS.CAPTURE_COMPLETED,
  WEBHOOK_EVENTS.CAPTURE_DENIED,
];

describe("missingEventTypes", () => {
  it("treats the catch-all as covering every required type", () => {
    expect(missingEventTypes([EVENT_CATCH_ALL], CRITICAL)).toEqual([]);
    // Mixed lists count too — a second endpoint's explicit types don't
    // narrow the catch-all.
    expect(
      missingEventTypes(
        [WEBHOOK_EVENTS.SALE_COMPLETED, EVENT_CATCH_ALL],
        CRITICAL,
      ),
    ).toEqual([]);
  });

  it("names the types an explicit list does not carry", () => {
    expect(
      missingEventTypes([WEBHOOK_EVENTS.CAPTURE_COMPLETED], CRITICAL),
    ).toEqual([WEBHOOK_EVENTS.CAPTURE_DENIED]);
    expect(missingEventTypes([], CRITICAL)).toEqual(CRITICAL);
    expect(missingEventTypes(CRITICAL, CRITICAL)).toEqual([]);
  });

  it("does not read the catch-all as a literal event name", () => {
    // The inverse of the bug: an endpoint that names the critical types is
    // not judged against "*" itself.
    expect(missingEventTypes(CRITICAL, [EVENT_CATCH_ALL])).toEqual([
      EVENT_CATCH_ALL,
    ]);
  });
});

describe("TRACKED_EVENT_TYPES", () => {
  it("is the coverage catalogue's types, explicitly, with no wildcard", () => {
    expect(TRACKED_EVENT_TYPES).toEqual(TRACKED_EVENTS.map((e) => e.type));
    expect(TRACKED_EVENT_TYPES).not.toContain(EVENT_CATCH_ALL);
    expect(TRACKED_EVENT_TYPES.length).toBeGreaterThan(0);
  });

  it("covers every critical type the health check insists on", () => {
    expect(missingEventTypes(TRACKED_EVENT_TYPES, CRITICAL)).toEqual([]);
  });
});
