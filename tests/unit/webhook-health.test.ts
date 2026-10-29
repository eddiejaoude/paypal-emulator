/**
 * The one definition of webhook success (lib/webhook-health).
 *
 * PayPal Emulator used to answer "is my handler working?" four different ways at
 * once — 75% on the Overview, 92% on the Webhooks page, "0 of 20 covered" on
 * the coverage rail and "Failing" on Health — because each surface counted
 * different rows. These assertions pin the rules the shared function applies:
 * seeded samples never count, success means a 2xx from the handler, the rate
 * covers only what PayPal Emulator offered to the handler and the handler
 * answered, a forward nothing answered is "no answer" rather than a
 * rejection (#1181), and with nothing real to measure there is no
 * percentage at all.
 */
import { describe, expect, it } from "vitest";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";
import { toWebhookEventSummary } from "@/lib/event-mapping";
import type { ForwardAttempt, ReceivedEventSummary } from "@/lib/webhook-store";
import {
  acceptanceWindow,
  outcomeOfStored,
  outcomeOfWebhookEvent,
  webhookHealth,
  type DeliveryOutcome,
} from "@/lib/webhook-health";

function delivery(
  id: string,
  facts: Partial<Omit<DeliveryOutcome, "id">> = {},
): DeliveryOutcome {
  return {
    id,
    accepted: false,
    attempted: false,
    refused: false,
    faultCase: false,
    noAnswer: false,
    ...facts,
  };
}

const accepted = (id: string) =>
  delivery(id, { accepted: true, attempted: true });
const rejected = (id: string) => delivery(id, { attempted: true });

/** One forward attempt as lib/forward.ts stores it. */
function attempt(status: number | null, minute = 0): ForwardAttempt {
  return {
    timestamp: new Date(Date.UTC(2026, 9, 1, 12, minute)).toISOString(),
    targetUrl: "http://localhost:3001/api/webhooks/paypal",
    status,
    latencyMs: 12,
    ...(status === null
      ? { error: "connect ECONNREFUSED 127.0.0.1:3001" }
      : {}),
    trigger: "delivery",
  };
}

/**
 * A stored delivery whose attempts answered `statuses` in order. `forwarded`
 * is what addAttempt leaves behind: set by any 2xx, never cleared.
 */
function stored(
  id: string,
  statuses: readonly (number | null)[],
  over: Partial<ReceivedEventSummary> = {},
): ReceivedEventSummary {
  return {
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: "2026-10-01T12:00:00.000Z",
    forwarded: statuses.some((s) => s !== null && s >= 200 && s < 300),
    attempts: statuses.map((s, i) => attempt(s, i)),
    ...over,
  };
}

describe("webhookHealth", () => {
  it("has no rate to report when there are no deliveries at all", () => {
    const health = webhookHealth([]);

    expect(health.rate).toBeNull();
    expect(health.considered).toBe(0);
    expect(health.attempted).toBe(0);
  });

  it("reports no rate when every delivery is a seeded sample", () => {
    // The seeded set is all "delivered" — the fixture history that used to
    // make the Overview claim a success rate for a handler that had never
    // been called.
    const health = webhookHealth([
      accepted(SAMPLE_EVENTS.captureCompleted),
      accepted(SAMPLE_EVENTS.subscriptionActivated),
      rejected(SAMPLE_EVENTS.captureDenied),
    ]);

    expect(health.rate).toBeNull();
    expect(health.considered).toBe(0);
    expect(health.skippedSeeded).toBe(3);
  });

  it("measures only the real deliveries in a mixed set", () => {
    const health = webhookHealth([
      accepted(SAMPLE_EVENTS.captureCompleted),
      accepted("WH-MOCK-1700000000-abc"),
      accepted("WH-TUNNEL-2"),
      rejected(SAMPLE_EVENTS.saleCompleted),
    ]);

    // Emulator/simulator deliveries (WH-MOCK-*) are real POSTs and count;
    // only the seeded MOCK-RCV-* rows drop out.
    expect(health.considered).toBe(2);
    expect(health.skippedSeeded).toBe(2);
    expect(health.accepted).toBe(2);
    expect(health.rejected).toBe(0);
    expect(health.rate).toBe(100);
  });

  it("counts a delivery the handler refused as a failure, and rounds", () => {
    const health = webhookHealth([
      accepted("WH-1"),
      accepted("WH-2"),
      rejected("WH-3"),
    ]);

    expect(health.attempted).toBe(3);
    expect(health.accepted).toBe(2);
    expect(health.rejected).toBe(1);
    expect(health.rate).toBe(67);
  });

  it("keeps deliveries PayPal Emulator refused out of the rate entirely", () => {
    // A delivery the forward policy blocked never reached the handler, so it
    // is evidence neither for nor against it — but it is still reported.
    const health = webhookHealth([
      accepted("WH-1"),
      delivery("WH-BLOCKED", { refused: true }),
    ]);

    expect(health.refused).toBe(1);
    expect(health.attempted).toBe(1);
    expect(health.rate).toBe(100);
  });

  it("reports no rate when real deliveries exist but none was forwarded", () => {
    // No forward target: PayPal Emulator holds the events and never offered them.
    // 0% would blame a handler that was never called.
    const health = webhookHealth([delivery("WH-1"), delivery("WH-2")]);

    expect(health.considered).toBe(2);
    expect(health.attempted).toBe(0);
    expect(health.rate).toBeNull();
  });

  it("applies the window after dropping seeded samples", () => {
    // Newest first, seeds interleaved. A window applied before the filter
    // would be eaten by fixtures and undercount the real deliveries.
    const health = webhookHealth(
      [
        accepted(SAMPLE_EVENTS.captureCompleted),
        accepted(SAMPLE_EVENTS.subscriptionActivated),
        rejected("WH-1"),
        accepted("WH-2"),
        accepted("WH-3"),
      ],
      2,
    );

    expect(health.considered).toBe(2);
    expect(health.attempted).toBe(2);
    expect(health.rejected).toBe(1);
    expect(health.rate).toBe(50);
  });
  it("leaves Test Lab fault tests out of the rate and the window", () => {
    // A correct handler REFUSES a tampered body, so counting fault tests
    // would mark it failing; and a burst of them must not push the
    // developer's real deliveries out of the window either (#359).
    const health = webhookHealth(
      [
        delivery("WH-MOCK-FAULT-1", { attempted: true, faultCase: true }),
        delivery("WH-MOCK-FAULT-2", { attempted: true, faultCase: true }),
        accepted("WH-1"),
        accepted("WH-2"),
      ],
      2,
    );

    expect(health.considered).toBe(2);
    expect(health.attempted).toBe(2);
    expect(health.rejected).toBe(0);
    expect(health.rate).toBe(100);
  });
});

describe("a forward nothing answered (#1181)", () => {
  it("is no answer, not a rejection, and leaves no rate", () => {
    // The newcomer's first webhook, fired before their app was running.
    const health = webhookHealth([
      outcomeOfStored(stored("WH-MOCK-1", [null])),
    ]);

    expect(health).toMatchObject({
      attempted: 1,
      accepted: 0,
      noAnswer: 1,
      answered: 0,
      rejected: 0,
      rate: null,
    });
  });

  it("measures the rate over the answered deliveries only", () => {
    const health = webhookHealth(
      [
        stored("WH-1", [200]),
        stored("WH-2", [500]),
        stored("WH-3", [null]),
      ].map(outcomeOfStored),
    );

    expect(health).toMatchObject({
      attempted: 3,
      answered: 2,
      accepted: 1,
      rejected: 1,
      noAnswer: 1,
      rate: 50,
    });
  });

  it("is judged on the latest attempt", () => {
    const outcome = (statuses: (number | null)[]) =>
      outcomeOfStored(stored("WH-1", statuses));

    // The handler answered on retry: its answer decides.
    expect(outcome([null, 500])).toMatchObject({
      accepted: false,
      noAnswer: false,
    });
    expect(outcome([null, 200])).toMatchObject({
      accepted: true,
      noAnswer: false,
    });
    // It answered once, then stopped answering.
    expect(outcome([500, null])).toMatchObject({
      accepted: false,
      noAnswer: true,
    });

    const health = webhookHealth(
      [
        [null, 500],
        [null, 200],
        [500, null],
      ].map(outcome),
    );
    expect(health).toMatchObject({
      rejected: 1,
      accepted: 1,
      noAnswer: 1,
      rate: 50,
    });
  });

  it("still drops seeded samples and fault tests before the window", () => {
    const health = webhookHealth(
      [
        stored(SAMPLE_EVENTS.captureCompleted, [null]),
        stored("WH-MOCK-FAULT-1", [null], { faultCase: "receiver-timeout" }),
        stored("WH-1", [null]),
        stored("WH-2", [200]),
        stored("WH-3", [null]),
      ].map(outcomeOfStored),
      2,
    );

    expect(health).toMatchObject({
      skippedSeeded: 1,
      considered: 2,
      attempted: 2,
      noAnswer: 1,
      answered: 1,
      accepted: 1,
      rejected: 0,
      rate: 100,
    });
  });

  it("reads the same from the stored row and from the presented event", () => {
    for (const statuses of [
      [null],
      [200],
      [500],
      [null, 500],
      [null, 200],
      [500, null],
      [],
    ] as (number | null)[][]) {
      const row = stored("WH-1", statuses);
      expect(outcomeOfWebhookEvent(toWebhookEventSummary(row))).toEqual(
        outcomeOfStored(row),
      );
    }
  });
});

describe("acceptanceWindow", () => {
  it("words the three measured states the Overview and the feed share", () => {
    expect(acceptanceWindow({ answered: 0, noAnswer: 1 })).toBe(
      "1 real delivery got no answer",
    );
    expect(acceptanceWindow({ answered: 0, noAnswer: 2 })).toBe(
      "2 real deliveries got no answer",
    );
    expect(acceptanceWindow({ answered: 2, noAnswer: 1 })).toBe(
      "2 answered · 1 no answer",
    );
    expect(acceptanceWindow({ answered: 1, noAnswer: 0 })).toBe(
      "1 real delivery",
    );
    expect(acceptanceWindow({ answered: 3, noAnswer: 0 })).toBe(
      "3 real deliveries",
    );
  });
});

describe("mapping deliveries onto the shared facts", () => {
  it("reads a stored event's forward outcome", () => {
    expect(
      outcomeOfStored({
        id: "WH-1",
        forwarded: true,
        attempts: [{ status: 200 }],
        forwardBlockReason: null,
      }),
    ).toEqual({
      id: "WH-1",
      accepted: true,
      attempted: true,
      refused: false,
      faultCase: false,
      noAnswer: false,
    });

    // Refused before any attempt — the handler never saw it.
    expect(
      outcomeOfStored({
        id: "WH-2",
        forwarded: false,
        attempts: [],
        forwardBlockReason: "signature-failed",
      }),
    ).toEqual({
      id: "WH-2",
      accepted: false,
      attempted: false,
      refused: true,
      faultCase: false,
      noAnswer: false,
    });

    // The development bypass relayed a refused delivery: it HAS attempts, so
    // it reports its real delivery outcome rather than counting as refused.
    expect(
      outcomeOfStored({
        id: "WH-3",
        forwarded: true,
        attempts: [{ status: 200 }],
        forwardBlockReason: "signature-failed",
      }),
    ).toEqual({
      id: "WH-3",
      accepted: true,
      attempted: true,
      refused: false,
      faultCase: false,
      noAnswer: false,
    });
  });

  it("reads the same facts back out of a presented event", () => {
    expect(
      outcomeOfWebhookEvent({
        id: "WH-1",
        status: "DELIVERED",
        attempts: [{ httpStatus: 200 }],
      }),
    ).toEqual({
      id: "WH-1",
      accepted: true,
      attempted: true,
      refused: false,
      faultCase: false,
      noAnswer: false,
    });
    expect(
      outcomeOfWebhookEvent({
        id: "WH-2",
        status: "FAILED",
        attempts: [{ httpStatus: 500 }],
      }),
    ).toEqual({
      id: "WH-2",
      accepted: false,
      attempted: true,
      refused: false,
      faultCase: false,
      noAnswer: false,
    });
    expect(
      outcomeOfWebhookEvent({
        id: "WH-2b",
        status: "FAILED",
        attempts: [{ httpStatus: null }],
      }),
    ).toEqual({
      id: "WH-2b",
      accepted: false,
      attempted: true,
      refused: false,
      faultCase: false,
      noAnswer: true,
    });
    expect(
      outcomeOfWebhookEvent({ id: "WH-3", status: "BLOCKED", attempts: [] }),
    ).toEqual({
      id: "WH-3",
      accepted: false,
      attempted: false,
      refused: true,
      faultCase: false,
      noAnswer: false,
    });
    // Received, nowhere to send it: not evidence about the handler.
    expect(
      outcomeOfWebhookEvent({ id: "WH-4", status: "PENDING", attempts: [] }),
    ).toEqual({
      id: "WH-4",
      accepted: false,
      attempted: false,
      refused: false,
      faultCase: false,
      noAnswer: false,
    });
  });
});
