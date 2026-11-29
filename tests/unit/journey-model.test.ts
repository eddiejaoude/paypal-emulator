/**
 * The journey projection (lib/journey-model.ts) — what a recording is allowed
 * to claim about a developer's checkout.
 *
 * The rules pinned here are the product claims of #444 and #356, and each one
 * is a thing the guide must NOT do: settle a step without a recorded value,
 * let an unrelated delivery close the webhook step, turn a wait into a failure
 * because time passed, read a refused capture as an incomplete journey, or
 * merge two concurrent checkouts.
 */
import { describe, expect, it } from "vitest";

import {
  attentionStep,
  buildJourney,
  callRole,
  EXAMPLE_STORE_URL,
  journeyOutcome,
  outcomeChip,
  settledCount,
  stoppedStep,
  type JourneyCall,
  type JourneyDelivery,
  type JourneyEvidence,
  type JourneySourceId,
  type JourneyStep,
  type JourneyStepId,
} from "@/lib/journey-model";
import { SAMPLE_SUBSCRIBERS } from "@/lib/sample-ids";
import { FORWARD_TARGET_HREF } from "@/lib/mode-copy";

const ORDER_ID = "8XJ4517413602293K";

const OTHER_ORDER_ID = "9CV12345AB678901C";

const CAPTURE_ID = "3C679366HH908993F";

const STARTED_AT = "2026-09-16T09:00:00.000Z";

function call(overrides: Partial<JourneyCall> & { id: string }): JourneyCall {
  return {
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 412,
    target: "emulator",
    createdAt: STARTED_AT,
    requestHeaders: {},
    requestBody: "",
    responseBody: "",
    host: "localhost:2999",
    refs: [],
    ...overrides,
  };
}

/** A create order round trip that answered with an order id. */
function createOrder(
  opts: {
    id?: string;
    orderId?: string;
    status?: number;
    at?: string;
    body?: string;
  } = {},
): JourneyCall {
  const orderId = opts.orderId ?? ORDER_ID;
  const ok = (opts.status ?? 201) < 300;
  return call({
    id: opts.id ?? "log-create",
    path: "/v2/checkout/orders",
    status: opts.status ?? 201,
    createdAt: opts.at ?? STARTED_AT,
    requestBody: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "84.00" } }],
    }),
    responseBody:
      opts.body ??
      (ok
        ? JSON.stringify({
            id: orderId,
            status: "CREATED",
            purchase_units: [
              { amount: { currency_code: "USD", value: "84.00" } },
            ],
            links: [
              {
                rel: "self",
                href: `https://api.sandbox.paypal.com/v2/checkout/orders/${orderId}`,
              },
              {
                rel: "approve",
                href: `https://www.sandbox.paypal.com/checkoutnow?token=${orderId}`,
              },
            ],
          })
        : JSON.stringify({
            name: "UNPROCESSABLE_ENTITY",
            details: [{ issue: "CURRENCY_NOT_SUPPORTED" }],
            debug_id: "aa11bb22",
          })),
    refs: ok ? [{ id: orderId, kind: "order", source: "response" }] : [],
  });
}

function captureOrder(
  opts: { status?: number; at?: string; orderId?: string } = {},
): JourneyCall {
  const orderId = opts.orderId ?? ORDER_ID;
  const ok = (opts.status ?? 201) < 300;
  return call({
    id: `log-capture-${opts.status ?? 201}`,
    path: `/v2/checkout/orders/${orderId}/capture`,
    status: opts.status ?? 201,
    durationMs: 486,
    createdAt: opts.at ?? "2026-09-16T09:00:06.000Z",
    responseBody: ok
      ? JSON.stringify({
          id: orderId,
          status: "COMPLETED",
          purchase_units: [
            {
              payments: {
                captures: [
                  {
                    id: CAPTURE_ID,
                    status: "COMPLETED",
                    amount: { currency_code: "USD", value: "84.00" },
                  },
                ],
              },
            },
          ],
        })
      : JSON.stringify({
          name: "UNPROCESSABLE_ENTITY",
          details: [
            {
              issue: "ORDER_ALREADY_CAPTURED",
              description: "Order already captured.",
            },
          ],
          debug_id: "f2c4a8e1d9b3",
        }),
    refs: ok
      ? [
          { id: orderId, kind: "order", source: "path" },
          { id: CAPTURE_ID, kind: "capture", source: "response" },
        ]
      : [{ id: orderId, kind: "order", source: "path" }],
  });
}

function delivery(
  overrides: Partial<JourneyDelivery> & { id: string },
): JourneyDelivery {
  return {
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: "2026-09-16T09:00:08.000Z",
    resourceId: CAPTURE_ID,
    verification: "paypal-emulator-signed",
    origin: "local",
    forwarded: true,
    attempts: [],
    rawBody: JSON.stringify({
      id: "WH-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: CAPTURE_ID, status: "COMPLETED" },
    }),
    headers: {},
    ...overrides,
  };
}

function evidenceFor(
  opts: {
    calls?: JourneyCall[];
    deliveries?: JourneyDelivery[];
    forwardUrl?: string | null;
    status?: "recording" | "saved";
    focusOrderId?: string;
    resolvedRoots?: string[];
    endedAt?: string;
    source?: JourneySourceId;
  } = {},
): JourneyEvidence {
  return {
    session: {
      id: "jr_test",
      recordingId: "rec_test",
      source: opts.source ?? "app",
      mode: "offline",
      status: opts.status ?? "recording",
      startedAt: STARTED_AT,
      ...(opts.endedAt ? { endedAt: opts.endedAt } : {}),
      ...(opts.focusOrderId ? { focusOrderId: opts.focusOrderId } : {}),
    },
    proxyBase: "http://localhost:2999/api/paypal",
    targetLabel: "Local emulator",
    forwardUrl:
      opts.forwardUrl === undefined
        ? "http://localhost:3000/api/webhooks/paypal"
        : opts.forwardUrl,
    calls: opts.calls ?? [],
    deliveries: opts.deliveries ?? [],
    resolvedRoots: opts.resolvedRoots ?? [],
  };
}

function stateOf(steps: readonly JourneyStep[], id: JourneyStepId): string {
  const step = steps.find((candidate) => candidate.id === id);
  if (!step) throw new Error(`no step ${id}`);
  return step.state;
}

function states(steps: readonly JourneyStep[]): string[] {
  return steps.map((step) => step.state);
}

describe("callRole — what a recorded path was for", () => {
  it("reads a create, a capture, an authorize and a read of one order", () => {
    expect(callRole("/v2/checkout/orders")).toEqual({ role: "create-order" });
    expect(callRole("v2/checkout/orders?fields=x")).toEqual({
      role: "create-order",
    });
    expect(callRole(`/v2/checkout/orders/${ORDER_ID}/capture`)).toEqual({
      role: "capture-order",
      orderId: ORDER_ID,
    });
    expect(callRole(`/v2/checkout/orders/${ORDER_ID}/authorize`)).toEqual({
      role: "authorize-order",
      orderId: ORDER_ID,
    });
    expect(callRole(`/v2/checkout/orders/${ORDER_ID}`)).toEqual({
      role: "read-order",
      orderId: ORDER_ID,
    });
  });

  it("claims nothing for a path outside Orders v2, including a near miss", () => {
    expect(callRole("/v1/oauth2/token")).toEqual({ role: "other" });
    expect(callRole("/v2/payments/captures/CAP-1/refund")).toEqual({
      role: "other",
    });
    expect(callRole("/v2/checkout/ordersomething")).toEqual({ role: "other" });
    expect(callRole("")).toEqual({ role: "other" });
  });
});

describe("an empty recording", () => {
  const journey = buildJourney(evidenceFor());

  it("checks only the step the session itself settles", () => {
    expect(stateOf(journey.steps, "listening")).toBe("completed");
    expect(settledCount(journey.steps)).toBe(1);
    expect(journey.events).toEqual([]);
  });

  it("leaves every later step waiting rather than not expected", () => {
    // Nothing has been refused, so the whole story is still due. "Not
    // expected" here would tell a developer their checkout will never record.
    expect(states(journey.steps).slice(1, 5)).toEqual([
      "waiting",
      "waiting",
      "waiting",
      "waiting",
    ]);
  });

  it("points a waiting connection step at the proxy base URL to copy", () => {
    const step = journey.steps[1];
    expect(step?.id).toBe("order-created");
    expect(step?.pending?.snippet?.text).toBe(
      "http://localhost:2999/api/paypal",
    );
  });

  it("reads as incomplete, stopped on the connection step", () => {
    expect(journey.outcome).toBe("incomplete");
    expect(journey.stoppedAt).toEqual({
      position: 2,
      title: "Order created through PayPal Emulator",
    });
    expect(journey.title).toBe("Recording with no checkout yet");
  });
});

describe("a complete emulator checkout", () => {
  const journey = buildJourney(
    evidenceFor({
      calls: [createOrder(), captureOrder()],
      deliveries: [
        delivery({
          id: "WH-CAPTURE",
          attempts: [
            {
              timestamp: "2026-09-16T09:00:08.100Z",
              targetUrl: "http://localhost:3000/api/webhooks/paypal",
              status: 200,
              latencyMs: 142,
            },
          ],
        }),
      ],
    }),
  );

  it("checks all six steps from recorded evidence", () => {
    expect(states(journey.steps)).toEqual(Array(6).fill("completed"));
    expect(journey.outcome).toBe("complete");
    expect(journey.stoppedAt).toBeUndefined();
  });

  it("names the order, the amount and the target in the create evidence", () => {
    const fields = journey.steps[1]?.evidence?.fields ?? [];
    expect(fields).toEqual(
      expect.arrayContaining([
        { name: "Order", value: ORDER_ID, mono: true },
        { name: "Amount", value: "84.00 USD" },
        { name: "Forwarded to", value: "Local emulator" },
        { name: "Received on", value: "localhost:2999", mono: true },
      ]),
    );
  });

  it("titles the journey from the recorded amount and outcome", () => {
    expect(journey.title).toBe("Checkout for 84.00 USD, captured");
  });

  it("carries the amount the create order named", () => {
    expect(journey.amount).toEqual({ value: "84.00", currency: "USD" });
  });

  it("takes approval from the accepted capture when no event carried it", () => {
    const approved = journey.steps[2];
    expect(approved?.evidence?.label).toBe(
      "Later capture request for this order",
    );
    expect(approved?.evidence?.fields).toEqual(
      expect.arrayContaining([
        {
          name: "Why it counts",
          value: "PayPal refuses to capture an unapproved order",
        },
      ]),
    );
  });

  it("points every settled step at the trace row that settled it", () => {
    for (const step of journey.steps) {
      if (step.id === "listening") continue;
      expect(step.focusEvent).toBeGreaterThanOrEqual(0);
      expect(journey.events[step.focusEvent]).toBeDefined();
    }
  });

  it("records the handler verdict with its target, status and attempt count", () => {
    const fields = journey.steps[5]?.evidence?.fields ?? [];
    expect(fields).toEqual(
      expect.arrayContaining([
        {
          name: "Target",
          value: "http://localhost:3000/api/webhooks/paypal",
          mono: true,
        },
        { name: "Status", value: "200", mono: true },
        { name: "Took", value: "142 ms" },
        { name: "Attempts", value: "1" },
      ]),
    );
  });

  it("selects the last step once nothing needs attention", () => {
    expect(attentionStep(journey.steps)).toBe(5);
  });
});

describe("approval evidence precedence", () => {
  it("prefers a recorded approval event over the capture that followed", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-APPROVED",
            type: "CHECKOUT.ORDER.APPROVED",
            resourceId: ORDER_ID,
            receivedAt: "2026-09-16T09:00:04.000Z",
            rawBody: JSON.stringify({
              event_type: "CHECKOUT.ORDER.APPROVED",
              resource: { id: ORDER_ID, status: "APPROVED" },
            }),
          }),
        ],
      }),
    );
    expect(journey.steps[2]?.evidence?.label).toBe("Approval event");
  });

  it("takes an explicit order resource state when no event and no capture exist", () => {
    const journey = buildJourney({
      ...evidenceFor({ calls: [createOrder()] }),
      order: {
        id: ORDER_ID,
        status: "APPROVED",
        amount: 84,
        currency: "USD",
      },
    });
    expect(stateOf(journey.steps, "approved")).toBe("completed");
    expect(journey.steps[2]?.evidence?.label).toBe("PayPal resource state");
  });

  it("prefers the accepted capture over the state the order carries now", () => {
    // The capture is the TIMED record. The resource state is a snapshot read
    // at render, so taking it here wrote "State after: REFUNDED" into a row
    // placed at the create's time, above a capture row reading COMPLETED.
    const journey = buildJourney({
      ...evidenceFor({ calls: [createOrder(), captureOrder()] }),
      order: {
        id: ORDER_ID,
        status: "REFUNDED",
        amount: 84,
        currency: "USD",
      },
    });
    expect(journey.steps[2]?.evidence?.label).toBe(
      "Later capture request for this order",
    );
    expect(
      journey.events.find((event) => event.title === "Buyer approved")?.touches,
    ).toEqual([{ kind: "Order", to: "APPROVED", voice: "api", tone: "green" }]);
  });

  it("states APPROVED and names the snapshot when the resource state is the only evidence", () => {
    // The boundary: no capture, so the resource IS the evidence, and the row
    // still must not claim the order was REFUNDED at the create's time. The
    // current state is named in the detail instead.
    const journey = buildJourney({
      ...evidenceFor({ calls: [createOrder()] }),
      order: {
        id: ORDER_ID,
        status: "REFUNDED",
        amount: 84,
        currency: "USD",
      },
    });
    expect(journey.steps[2]?.evidence?.label).toBe("PayPal resource state");
    const row = journey.events.find(
      (event) => event.title === "Buyer approved",
    );
    expect(row?.detail).toBe("Order recorded as REFUNDED now");
    expect(row?.touches).toEqual([
      { kind: "Order", to: "APPROVED", voice: "api", tone: "green" },
    ]);
  });

  it("stays waiting for an order PayPal still calls CREATED, however old", () => {
    // The boundary the issue names: elapsed time is never evidence. The
    // recorded state says CREATED, so approval has not happened.
    const journey = buildJourney({
      ...evidenceFor({
        calls: [createOrder({ at: "2020-01-01T00:00:00.000Z" })],
      }),
      order: {
        id: ORDER_ID,
        status: "PENDING",
        amount: 84,
        currency: "USD",
      },
    });
    expect(stateOf(journey.steps, "approved")).toBe("waiting");
    expect(journey.steps[2]?.pending?.action?.href).toBe(
      `https://www.sandbox.paypal.com/checkoutnow?token=${ORDER_ID}`,
    );
  });
});

describe("a refused capture", () => {
  const journey = buildJourney(
    evidenceFor({ calls: [createOrder(), captureOrder({ status: 422 })] }),
  );

  it("fails the capture step and names the issue, the debug id and the money", () => {
    expect(stateOf(journey.steps, "captured")).toBe("failed");
    const fields = journey.steps[3]?.failure?.evidence.fields ?? [];
    expect(fields).toEqual(
      expect.arrayContaining([
        { name: "Status", value: "422 UNPROCESSABLE_ENTITY", mono: true },
        { name: "Issue", value: "ORDER_ALREADY_CAPTURED", mono: true },
        { name: "Debug id", value: "f2c4a8e1d9b3", mono: true },
        { name: "Money moved", value: "None" },
      ]),
    );
  });

  it("marks the webhook and the handler not expected rather than waiting", () => {
    expect(stateOf(journey.steps, "webhook")).toBe("not-expected");
    expect(stateOf(journey.steps, "handler")).toBe("not-expected");
  });

  it("is a finished journey with a failure, not an incomplete one", () => {
    expect(journey.outcome).toBe("failed");
    expect(journey.stoppedAt).toBeUndefined();
    expect(journey.title).toBe("Checkout for 84.00 USD, capture rejected");
  });

  it("opens on the failed step", () => {
    expect(attentionStep(journey.steps)).toBe(3);
  });

  it("leaves approval waiting, because nothing in the recording settled it", () => {
    // A refused capture is not evidence of approval, and no approval event or
    // resource state was recorded, so the step keeps waiting rather than
    // borrowing the failure's certainty.
    expect(stateOf(journey.steps, "approved")).toBe("waiting");
  });
});

describe("a refused create order", () => {
  const journey = buildJourney(
    evidenceFor({ calls: [createOrder({ status: 422 })] }),
  );

  it("fails the connection step rather than claiming the app is not connected", () => {
    // The call reached PayPal Emulator, so the proxy IS connected. What failed is the
    // create, and the step says so.
    expect(stateOf(journey.steps, "order-created")).toBe("failed");
    expect(journey.steps[1]?.failure?.evidence.fields[0]).toEqual({
      name: "Status",
      value: "422 UNPROCESSABLE_ENTITY",
      mono: true,
    });
  });

  it("marks every later step not expected, because no order exists", () => {
    expect(states(journey.steps).slice(2)).toEqual([
      "not-expected",
      "not-expected",
      "not-expected",
      "not-expected",
    ]);
    expect(journey.outcome).toBe("failed");
  });

  it("titles a refused create from the refusal, not as an empty recording", () => {
    // The list row must not read "Recording with no checkout yet" beside a
    // failure chip: the create was refused, so the title says so, while a
    // genuinely empty recording keeps the old string.
    expect(journey.title).toBe("Create order refused");
    expect(buildJourney(evidenceFor()).title).toBe(
      "Recording with no checkout yet",
    );
  });
});

describe("a recording whose create call is not in the window", () => {
  it("settles the create step from the order record PayPal Emulator holds", () => {
    const journey = buildJourney({
      ...evidenceFor({ focusOrderId: ORDER_ID }),
      order: {
        id: ORDER_ID,
        status: "APPROVED",
        amount: 84,
        currency: "USD",
      },
    });
    const created = journey.steps[1];
    expect(created?.id).toBe("order-created");
    expect(created?.state).toBe("completed");
    expect(created?.evidence?.label).toBe(
      "Order created earlier in this recording",
    );
    expect(created?.evidence?.fields).toEqual(
      expect.arrayContaining([
        { name: "Order", value: ORDER_ID, mono: true },
        { name: "Status", value: "APPROVED", mono: true },
        { name: "Amount", value: "84.00 USD" },
      ]),
    );
    // The later steps read the order as created: approval comes from the
    // recorded state, and capture waits on the application rather than on an
    // order PayPal Emulator supposedly never saw.
    expect(stateOf(journey.steps, "approved")).toBe("completed");
    expect(stateOf(journey.steps, "captured")).toBe("waiting");
    expect(journey.steps[3]?.pending?.summary).toBe(
      "The buyer approved, and your application has not captured yet.",
    );
  });

  it("waits when the order id is the only evidence, with no order record either", () => {
    // The boundary: the id can arrive as a reference another call carried, so
    // on its own it is not evidence that a create reached PayPal Emulator's proxy. The
    // step waits rather than checking itself off.
    const journey = buildJourney(evidenceFor({ focusOrderId: ORDER_ID }));
    const created = journey.steps[1];
    expect(created?.id).toBe("order-created");
    expect(created?.state).toBe("waiting");
    expect(created?.pending?.summary).toBe(
      "PayPal Emulator has no record of this order being created: the create call is not in this recording, and no order record names it.",
    );
    expect(created?.pending?.action).toEqual({
      label: "Open recorded requests",
      href: `/dashboard/requests?resource=${ORDER_ID}`,
    });
    // Nothing below it claims the order exists either.
    expect(stateOf(journey.steps, "approved")).toBe("waiting");
    expect(journey.steps[2]?.pending?.summary).toBe(
      "PayPal Emulator has not recorded an order yet, so there is nothing for a buyer to approve.",
    );
  });

  it("waits when the only call naming the order is one PayPal refused", () => {
    // The boundary the predicate exists for: lib/request-correlation.ts writes
    // a path ref whatever the answer, so a lookup that came back 404 puts the
    // id in api_log_resources exactly as a successful call does. A record
    // saying no such order exists must not settle the create step.
    const refused = call({
      id: "log-lookup-404",
      method: "GET",
      path: `/v2/checkout/orders/${ORDER_ID}`,
      status: 404,
      responseBody: JSON.stringify({
        name: "RESOURCE_NOT_FOUND",
        details: [{ issue: "INVALID_RESOURCE_ID" }],
      }),
      refs: [{ id: ORDER_ID, kind: "order", source: "path" }],
    });
    const journey = buildJourney(
      evidenceFor({ focusOrderId: ORDER_ID, calls: [refused] }),
    );
    expect(stateOf(journey.steps, "order-created")).toBe("waiting");

    // And a successful lookup of the same id does settle it, so the boundary
    // is the status rather than the method or the ref source.
    const found = call({
      ...refused,
      id: "log-lookup-200",
      status: 200,
      responseBody: JSON.stringify({ id: ORDER_ID, status: "APPROVED" }),
    });
    expect(
      stateOf(
        buildJourney(evidenceFor({ focusOrderId: ORDER_ID, calls: [found] }))
          .steps,
        "order-created",
      ),
    ).toBe("completed");
  });
});

describe("an inspected order no recorded call names (#1370)", () => {
  /**
   * An order only a delivery named, inspected from that delivery: no call,
   * the payment record PayPal Emulator holds, and one verified capture denial
   * the handler answered 500 to.
   */
  function inspectedFromDelivery(
    order?: JourneyEvidence["order"],
  ): JourneyEvidence {
    const base = evidenceFor({
      focusOrderId: ORDER_ID,
      deliveries: [
        delivery({
          id: "WH-DENIED",
          type: "PAYMENT.CAPTURE.DENIED",
          resourceId: "CAP-DENIED",
          relatedOrderId: ORDER_ID,
          rawBody: JSON.stringify({
            event_type: "PAYMENT.CAPTURE.DENIED",
            resource: {
              id: "CAP-DENIED",
              status: "DECLINED",
              supplementary_data: { related_ids: { order_id: ORDER_ID } },
            },
          }),
          attempts: [
            {
              timestamp: "2026-09-16T09:00:08.100Z",
              targetUrl: "http://localhost:3000/api/webhooks/paypal",
              status: 500,
              latencyMs: 120,
            },
          ],
        }),
      ],
    });
    return {
      ...base,
      session: {
        id: ORDER_ID,
        recordingId: "",
        source: "unknown",
        mode: "offline",
        status: "inspected",
        startedAt: "2026-09-16T09:00:08.000Z",
        focusOrderId: ORDER_ID,
      },
      ...(order ? { order } : {}),
    };
  }

  it("settles the first step from the payment record without claiming a create on the proxy", () => {
    const journey = buildJourney(
      inspectedFromDelivery({
        id: ORDER_ID,
        status: "DECLINED",
        amount: 79,
        currency: "USD",
      }),
    );
    const created = journey.steps[0];
    expect(created?.id).toBe("order-created");
    expect(created?.state).toBe("completed");
    expect(created?.title).toBe("Order on record");
    expect(created?.why).not.toContain("rather than directly");
    expect(created?.evidence?.label).toBe(
      "Payment record PayPal Emulator holds for this order",
    );
    expect(created?.evidence?.fields).toEqual(
      expect.arrayContaining([
        { name: "Order", value: ORDER_ID, mono: true },
        { name: "Create order call", value: "Not recorded" },
      ]),
    );
    for (const step of journey.steps) {
      expect(step.title).not.toBe("Order created through PayPal Emulator");
    }
  });

  it("says no record settles approval or capture while the delivery settles the webhook", () => {
    const journey = buildJourney(
      inspectedFromDelivery({
        id: ORDER_ID,
        status: "DECLINED",
        amount: 79,
        currency: "USD",
      }),
    );
    expect(states(journey.steps)).toEqual([
      "completed",
      "waiting",
      "waiting",
      "completed",
      "failed",
    ]);
    expect(journey.outcome).toBe("failed");

    const approved = journey.steps.find((step) => step.id === "approved");
    expect(approved?.pending?.summary).toBe(
      "No record PayPal Emulator holds says the buyer approved this order: no approval event names it, and its payment record is not in an approved state.",
    );
    expect(approved?.pending?.action).toBeUndefined();

    // The summary carries the whole explanation, because it is the one field
    // of this help an inspected journey's page renders: savedPendingHelp in
    // components/dashboard/journey-detail.tsx writes its own bullets.
    const captured = journey.steps.find((step) => step.id === "captured");
    expect(captured?.pending?.summary).toBe(
      "No capture call for this order is recorded, so this step cannot say whether your application captured it. A delivery about a capture is PayPal's account of it, so it settles the webhook step instead.",
    );
    // The capture denial is on the trace, at the webhook step, not the
    // capture step.
    const webhook = journey.steps.find((step) => step.id === "webhook");
    expect(journey.events[webhook?.focusEvent ?? -1]?.id).toBe("WH-DENIED");
  });

  it("waits on the first step when there is no payment record either", () => {
    const journey = buildJourney(inspectedFromDelivery());
    expect(stateOf(journey.steps, "order-created")).toBe("waiting");
    expect(journey.steps[0]?.title).toBe(
      "Order created through PayPal Emulator",
    );
    // An inspected order has no recording, so the summary names the records
    // PayPal Emulator does hold rather than a recording it never had.
    expect(journey.steps[0]?.pending?.summary).toBe(
      "PayPal Emulator has no record of this order being created: no recorded call names it, and no payment record holds it.",
    );
  });

  it("keeps the recording wording when a session persisted the focus order", () => {
    // The boundary: a recording's focus order is persisted the moment its
    // create answered on the proxy, so there the pruned create still reads
    // as created through PayPal Emulator.
    const journey = buildJourney({
      ...evidenceFor({ focusOrderId: ORDER_ID }),
      order: { id: ORDER_ID, status: "PENDING", amount: 84, currency: "USD" },
    });
    expect(journey.steps[1]?.title).toBe(
      "Order created through PayPal Emulator",
    );
  });
});

describe("webhook correlation", () => {
  it("ignores a delivery that names neither the order nor the capture", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-SOMEONE-ELSE",
            resourceId: "CAP-NOT-OURS",
            rawBody: JSON.stringify({
              event_type: "PAYMENT.CAPTURE.COMPLETED",
              resource: { id: "CAP-NOT-OURS" },
            }),
          }),
        ],
      }),
    );
    expect(stateOf(journey.steps, "webhook")).toBe("waiting");
    expect(stateOf(journey.steps, "handler")).toBe("waiting");
  });

  it("accepts a delivery that names the order through related_ids", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-RELATED",
            resourceId: "CAP-OTHER-SHAPE",
            relatedOrderId: ORDER_ID,
            rawBody: JSON.stringify({
              event_type: "PAYMENT.CAPTURE.COMPLETED",
              resource: {
                id: "CAP-OTHER-SHAPE",
                supplementary_data: { related_ids: { order_id: ORDER_ID } },
              },
            }),
          }),
        ],
      }),
    );
    expect(stateOf(journey.steps, "webhook")).toBe("completed");
  });

  const orderCompleted = delivery({
    id: "WH-ORDER-COMPLETED",
    type: "CHECKOUT.ORDER.COMPLETED",
    resourceId: ORDER_ID,
    receivedAt: "2026-09-16T09:00:07.000Z",
    rawBody: JSON.stringify({
      event_type: "CHECKOUT.ORDER.COMPLETED",
      resource: { id: ORDER_ID, status: "COMPLETED" },
    }),
  });

  it("boundary: does not settle the webhook step on CHECKOUT.ORDER.COMPLETED when the capture's event is missing", () => {
    // It names the order, not the capture: the order-level event is never
    // the capture webhook, any more than CHECKOUT.ORDER.APPROVED is.
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [orderCompleted],
      }),
    );
    expect(stateOf(journey.steps, "webhook")).toBe("waiting");
  });

  it("settles the webhook step on the capture's event even when CHECKOUT.ORDER.COMPLETED arrived first", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          orderCompleted,
          delivery({
            id: "WH-RELATED-AFTER",
            resourceId: "CAP-OTHER-SHAPE",
            relatedOrderId: ORDER_ID,
            rawBody: JSON.stringify({
              event_type: "PAYMENT.CAPTURE.COMPLETED",
              resource: {
                id: "CAP-OTHER-SHAPE",
                supplementary_data: { related_ids: { order_id: ORDER_ID } },
              },
            }),
          }),
        ],
      }),
    );
    expect(stateOf(journey.steps, "webhook")).toBe("completed");
    expect(journey.steps[4]?.evidence?.fields).toEqual(
      expect.arrayContaining([
        { name: "Event type", value: "PAYMENT.CAPTURE.COMPLETED", mono: true },
      ]),
    );
  });

  it("fails the step on a rejected signature instead of waiting forever", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-BAD-SIG",
            verification: "failed",
            forwarded: false,
            forwardBlockReason: "signature-failed",
          }),
        ],
      }),
    );
    expect(stateOf(journey.steps, "webhook")).toBe("failed");
    expect(journey.steps[4]?.failure?.evidence.fields).toEqual(
      expect.arrayContaining([
        {
          name: "Signature",
          value: "Rejected: the signature did not verify",
        },
      ]),
    );
  });

  it("holds an unanswered verification as waiting, not as a verdict", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-PENDING",
            verification: "verification-pending",
            forwarded: false,
            forwardBlockReason: "verification-pending",
          }),
        ],
      }),
    );
    expect(stateOf(journey.steps, "webhook")).toBe("waiting");
  });

  it("does not expect a forward for a delivery PayPal Emulator could not authenticate", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-UNVERIFIED",
            verification: "unverified",
            origin: "tunnel",
            forwarded: false,
            forwardBlockReason: "unverified-tunnel",
          }),
        ],
      }),
    );
    expect(stateOf(journey.steps, "handler")).toBe("not-expected");
  });
});

describe("who a delivery's summary credits (#1399)", () => {
  // The summary and the note sit side by side on one card, so the party the
  // summary credits has to be the party the note names.
  const SUBSCRIPTION_ROOT = {
    kind: "subscription",
    id: SAMPLE_SUBSCRIBERS.chen,
    label: "Subscription",
  } as const;
  const WEBHOOK_ROOT = {
    kind: "webhook",
    id: "WH-1",
    label: "Webhook event",
  } as const;

  /** The card for one delivery, on a checkout or under an inspected root. */
  function deliveryCard(
    verification: JourneyDelivery["verification"],
    root?: typeof SUBSCRIPTION_ROOT | typeof WEBHOOK_ROOT,
  ) {
    const settled = verification !== "verification-pending";
    const trusted = ["verified", "paypal-emulator-signed", "polled"].includes(
      verification,
    );
    const evidence = evidenceFor({
      ...(root ? {} : { calls: [createOrder(), captureOrder()] }),
      deliveries: [
        delivery({
          id: "WH-1",
          verification,
          origin: verification === "verified" ? "tunnel" : "local",
          forwarded: trusted,
          ...(trusted
            ? {}
            : {
                forwardBlockReason: settled
                  ? "signature-failed"
                  : "verification-pending",
              }),
        }),
      ],
    });
    const journey = buildJourney(root ? { ...evidence, root } : evidence);
    const card = journey.events.find((event) => event.id === "WH-1");
    if (!card) throw new Error("no delivery card");
    return card;
  }

  const TRUSTED = [
    {
      verification: "verified",
      note: "Verified by PayPal",
      clause:
        "PayPal verified its signature against the raw body before PayPal Emulator acted on it",
    },
    {
      verification: "paypal-emulator-signed",
      note: "Verified against PayPal Emulator's own signature",
      clause: "the signature over its raw body is PayPal Emulator's own",
    },
    {
      verification: "polled",
      note: "Fetched by PayPal Emulator over an authenticated connection",
      clause:
        "PayPal Emulator fetched it from PayPal over an authenticated connection, so PayPal sent no signature to check",
    },
  ] as const;

  describe.each(TRUSTED)("a $verification delivery", (row) => {
    it("credits the same party as its note on a webhook root", () => {
      const card = deliveryCard(row.verification, WEBHOOK_ROOT);
      expect(card.note).toBe(row.note);
      expect(card.summary).toBe(
        `This delivery is the story, and ${row.clause}.`,
      );
    });

    it("credits the same party as its note on a named root", () => {
      const card = deliveryCard(row.verification, SUBSCRIPTION_ROOT);
      expect(card.note).toBe(row.note);
      expect(card.summary).toBe(
        `The delivery names subscription ${SAMPLE_SUBSCRIBERS.chen} explicitly, and ${row.clause}.`,
      );
    });

    it("credits the same party as its note on a checkout", () => {
      const card = deliveryCard(row.verification);
      expect(card.title).toBe("Webhook received and verified");
      expect(card.note).toBe(row.note);
      expect(card.summary).toBe(
        `The delivery names this payment explicitly, and ${row.clause}.`,
      );
    });
  });

  describe.each([
    {
      verification: "failed",
      note: "Rejected: the signature did not verify",
      summary:
        "The delivery arrived and PayPal Emulator could not authenticate it, so it was never forwarded to your handler.",
    },
    {
      verification: "unverified",
      note: "Not verified",
      summary:
        "The delivery arrived and PayPal Emulator could not authenticate it, so it was never forwarded to your handler.",
    },
    {
      verification: "verification-pending",
      note: "Verification not answered yet",
      summary:
        "The delivery arrived and its signature has not been answered yet, so PayPal Emulator holds it rather than deciding either way.",
    },
  ] as const)("boundary: a $verification delivery", (row) => {
    it.each([
      { where: "a webhook root", root: WEBHOOK_ROOT },
      { where: "a named root", root: SUBSCRIPTION_ROOT },
      { where: "a checkout", root: undefined },
    ])("keeps its current copy on $where", ({ root }) => {
      const card = deliveryCard(row.verification, root);
      expect(card.title).toBe("Webhook not verified");
      expect(card.note).toBe(row.note);
      expect(card.summary).toBe(row.summary);
    });
  });
});

describe("what a checkout's webhook step says the signature covers (#1399)", () => {
  // The step panel and the delivery's card describe one delivery, so the
  // panel must not claim a check the card says nobody made. Only the
  // fields after the event and the resource it names are read: those are
  // the ones about the signature. A held delivery shows no evidence at all
  // (its step is waiting), so it has no row here.
  function signatureFields(verification: JourneyDelivery["verification"]) {
    const trusted = ["verified", "paypal-emulator-signed", "polled"].includes(
      verification,
    );
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-1",
            verification,
            origin:
              verification === "verified" || verification === "unverified"
                ? "tunnel"
                : "local",
            forwarded: trusted,
            ...(verification === "failed"
              ? { forwardBlockReason: "signature-failed" }
              : verification === "unverified"
                ? { forwardBlockReason: "unverified-tunnel" }
                : {}),
          }),
        ],
      }),
    );
    const step = journey.steps.find((candidate) => candidate.id === "webhook");
    const evidence = step?.evidence ?? step?.failure?.evidence;
    if (!evidence) throw new Error("no webhook step evidence");
    return evidence.fields.filter(
      (field) => field.name !== "Event type" && !field.name.startsWith("Names"),
    );
  }

  it.each([
    {
      verification: "verified",
      fields: [
        { name: "Signature", value: "Verified by PayPal" },
        { name: "Checked against", value: "Raw body, as delivered" },
      ],
    },
    {
      verification: "paypal-emulator-signed",
      fields: [
        {
          name: "Signature",
          value: "Verified against PayPal Emulator's own signature",
        },
        { name: "Signed over", value: "Raw body" },
      ],
    },
    {
      verification: "polled",
      fields: [
        {
          name: "Signature",
          value: "Fetched by PayPal Emulator over an authenticated connection",
        },
      ],
    },
    {
      verification: "failed",
      fields: [
        { name: "Signature", value: "Rejected: the signature did not verify" },
        { name: "Does not match", value: "Raw body, as delivered" },
      ],
    },
    {
      verification: "unverified",
      fields: [{ name: "Signature", value: "Not verified" }],
    },
  ] as const)(
    "a $verification delivery shows only what is true of its signature",
    ({ verification, fields }) => {
      expect(signatureFields(verification)).toEqual(fields);
    },
  );
});

describe("the handler step", () => {
  it("says not configured when PayPal Emulator has no forwarding target", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [delivery({ id: "WH-NO-TARGET", forwarded: false })],
        forwardUrl: null,
      }),
    );
    const step = journey.steps[5];
    expect(step?.state).toBe("not-configured");
    // Sends the developer to the Settings field, with a URL to paste into
    // it, rather than an env line to copy into .env.local (#1015).
    expect(step?.pending?.action?.href).toBe(FORWARD_TARGET_HREF);
    expect(step?.pending?.snippet?.text).toBe(
      "http://localhost:3000/api/webhooks/paypal",
    );
  });

  it("fails on a rejecting handler and keeps every attempt", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [
          delivery({
            id: "WH-RETRY",
            forwarded: false,
            attempts: [
              {
                timestamp: "2026-09-16T09:00:08.100Z",
                targetUrl: "http://localhost:3000/api/webhooks/paypal",
                status: 500,
                latencyMs: 1200,
              },
              {
                timestamp: "2026-09-16T09:00:15.200Z",
                targetUrl: "http://localhost:3000/api/webhooks/paypal",
                status: null,
                latencyMs: 5000,
                error: "Request timed out after 5s",
              },
            ],
          }),
        ],
      }),
    );
    const step = journey.steps[5];
    expect(step?.state).toBe("failed");
    expect(step?.failure?.evidence.fields).toEqual(
      expect.arrayContaining([
        { name: "Status", value: "No answer", mono: true },
        { name: "Attempts", value: "2" },
        { name: "Error", value: "Request timed out after 5s" },
      ]),
    );
    expect(
      journey.events.filter((event) => event.title.startsWith("Handler")),
    ).toHaveLength(2);
  });
});

describe("concurrent checkouts", () => {
  const evidence = evidenceFor({
    calls: [
      createOrder(),
      createOrder({
        id: "log-create-2",
        orderId: OTHER_ORDER_ID,
        at: "2026-09-16T09:00:03.000Z",
      }),
      captureOrder(),
    ],
  });
  const journey = buildJourney(evidence);

  it("follows the first root and offers the second rather than merging them", () => {
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(journey.otherRoots).toEqual([
      {
        orderId: OTHER_ORDER_ID,
        callId: "log-create-2",
        createdAt: "2026-09-16T09:00:03.000Z",
      },
    ]);
  });

  it("keeps the other checkout's evidence out of this journey", () => {
    const recorded = journey.events.map((event) =>
      JSON.stringify([event.requestEvidence, event.responseEvidence ?? null]),
    );
    expect(recorded.some((body) => body.includes(OTHER_ORDER_ID))).toBe(false);
    expect(recorded.some((body) => body.includes(ORDER_ID))).toBe(true);
  });

  it("stops offering a root that was already preserved as its own journey", () => {
    const resolved = buildJourney({
      ...evidence,
      resolvedRoots: [OTHER_ORDER_ID],
    });
    expect(resolved.otherRoots).toEqual([]);
    expect(resolved.focusOrderId).toBe(ORDER_ID);
  });

  it("builds the preserved checkout from its own evidence only", () => {
    const sibling = buildJourney({
      ...evidence,
      session: { ...evidence.session, focusOrderId: OTHER_ORDER_ID },
    });
    expect(sibling.focusOrderId).toBe(OTHER_ORDER_ID);
    // The capture belonged to the first checkout, so this one has none.
    expect(stateOf(sibling.steps, "captured")).toBe("waiting");
    expect(sibling.otherRoots.map((root) => root.orderId)).toEqual([ORDER_ID]);
  });
});

describe("reading a built journey", () => {
  it("counts a failure as settled and a wait as outstanding", () => {
    const steps: JourneyStep[] = [
      {
        id: "listening",
        title: "",
        why: "",
        state: "completed",
        focusEvent: -1,
      },
      {
        id: "order-created",
        title: "",
        why: "",
        state: "failed",
        focusEvent: 0,
      },
      { id: "approved", title: "A", why: "", state: "waiting", focusEvent: -1 },
    ];
    expect(settledCount(steps)).toBe(2);
    expect(journeyOutcome(steps)).toBe("failed");
    expect(stoppedStep(steps)).toEqual({ position: 3, title: "A" });
  });

  it("calls a journey complete only when no step is waiting", () => {
    expect(
      journeyOutcome([
        {
          id: "listening",
          title: "",
          why: "",
          state: "completed",
          focusEvent: -1,
        },
        {
          id: "webhook",
          title: "",
          why: "",
          state: "not-expected",
          focusEvent: -1,
        },
      ]),
    ).toBe("complete");
    expect(stoppedStep([])).toBeUndefined();
    expect(attentionStep([])).toBe(0);
  });
});

describe("a saved journey", () => {
  it("names the step it stopped waiting on", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        status: "saved",
        endedAt: "2026-09-16T09:00:10.000Z",
      }),
    );
    expect(journey.outcome).toBe("incomplete");
    expect(journey.stoppedAt).toEqual({
      position: 5,
      title: "Webhook received and verified",
    });
    expect(journey.title).toBe("Checkout for 84.00 USD, waiting on a webhook");
  });
});

describe("a retried call reads as one operation", () => {
  const requestId = "idem-8f3k2p";
  const journey = buildJourney(
    evidenceFor({
      calls: [
        { ...createOrder({ id: "log-attempt-1", status: 429 }), requestId },
        { ...createOrder({ id: "log-attempt-2" }), requestId },
        captureOrder(),
      ],
    }),
  );

  it("pairs the calls that shared a PayPal-Request-Id", () => {
    const paired = journey.events
      .map((event) => event.sharesRequestId)
      .filter((share) => share !== undefined);
    expect(paired).toEqual([{ requestId, attempt: 2, of: 2 }]);
  });

  it("says nothing about a call whose request id nothing else carried", () => {
    const solo = buildJourney(
      evidenceFor({
        calls: [{ ...createOrder(), requestId: "idem-alone" }],
      }),
    );
    // "Attempt 1 of 1" is not a fact about a retry, and printing it on every
    // call would bury the one row that is.
    expect(solo.events[0]?.sharesRequestId).toBeUndefined();
  });
});

describe("the evidence drawer's parts", () => {
  it("keeps the request and the response apart", () => {
    const journey = buildJourney(
      evidenceFor({ calls: [createOrder(), captureOrder()] }),
    );
    const payload = journey.steps[1]?.evidence?.payload;
    expect(payload?.request).toMatchObject({ intent: "CAPTURE" });
    expect(payload?.response).toMatchObject({ id: ORDER_ID });
    expect(payload?.raw).toBeUndefined();
  });

  it("puts a webhook body under raw, where it is neither", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [createOrder(), captureOrder()],
        deliveries: [delivery({ id: "WH-PAYLOAD" })],
      }),
    );
    const payload = journey.steps[4]?.evidence?.payload;
    expect(payload?.raw).toMatchObject({
      event_type: "PAYMENT.CAPTURE.COMPLETED",
    });
    expect(payload?.request).toBeUndefined();
  });
});

describe("a root that is not a checkout", () => {
  const journey = buildJourney({
    ...evidenceFor({
      calls: [
        call({
          id: "log-subscription",
          path: "/v1/billing/subscriptions",
          status: 201,
          responseBody: JSON.stringify({
            id: SAMPLE_SUBSCRIBERS.chen,
            status: "APPROVAL_PENDING",
          }),
          refs: [
            {
              id: SAMPLE_SUBSCRIBERS.chen,
              kind: "subscription",
              source: "response",
            },
          ],
        }),
      ],
    }),
    root: {
      kind: "subscription",
      id: SAMPLE_SUBSCRIBERS.chen,
      label: "Subscription",
    },
  });

  it("carries no checkout guide at all", () => {
    // Six claims about a checkout settle nothing about a subscription, so the
    // guide is absent rather than waiting.
    expect(journey.steps).toEqual([]);
    expect(journey.root).toEqual({
      kind: "subscription",
      id: SAMPLE_SUBSCRIBERS.chen,
      label: "Subscription",
    });
  });

  it("still holds its recorded call, its resource and its title", () => {
    expect(journey.events).toHaveLength(1);
    expect(journey.events[0]?.request?.path).toBe("/v1/billing/subscriptions");
    expect(
      journey.resources.map((resource) => `${resource.kind}:${resource.id}`),
    ).toContain(`Subscription:${SAMPLE_SUBSCRIBERS.chen}`);
    expect(journey.title).toBe(`Subscription ${SAMPLE_SUBSCRIBERS.chen}`);
  });
});

describe("source-specific waiting help", () => {
  it("points an application recording at connection help with the proxy base", () => {
    const journey = buildJourney(evidenceFor());
    expect(journey.steps[1]?.pending?.summary).toBe(
      "PayPal Emulator has not received a request from your application yet.",
    );
    expect(journey.steps[1]?.pending?.action).toEqual({
      label: "Open connection help",
      href: "/dashboard/connect",
    });
    expect(journey.steps[1]?.pending?.snippet?.text).toBe(
      "http://localhost:2999/api/paypal",
    );
  });

  it("points an example-store recording at the storefront in a new tab", () => {
    const journey = buildJourney(evidenceFor({ source: "example" }));
    expect(journey.steps[1]?.pending?.summary).toBe(
      "PayPal Emulator has not received a request from the example store yet.",
    );
    expect(journey.steps[1]?.pending?.action).toEqual({
      label: "Open the example store",
      href: EXAMPLE_STORE_URL,
      external: true,
    });
    // The example store is not connection help, so the snippet is the command
    // that starts the storefront rather than the proxy base URL.
    expect(journey.steps[1]?.pending?.snippet).toEqual({
      label: "Start the example store",
      text: "cd examples/nextjs-checkout && npm run dev",
    });
  });

  it("points a Test Lab recording at Test Lab", () => {
    const journey = buildJourney(evidenceFor({ source: "testlab" }));
    // No application is involved in a Test Lab recording, so the summary
    // cannot say PayPal Emulator is waiting on one.
    expect(journey.steps[1]?.pending?.summary).toBe(
      "No scenario has made a call yet.",
    );
    expect(journey.steps[1]?.pending?.action).toEqual({
      label: "Open Test Lab",
      href: "/dashboard/sandbox",
    });
    expect(journey.steps[1]?.pending?.snippet).toBeUndefined();
  });

  it("keeps every source's help plain, because HelpBlock renders it as text", () => {
    // The boundary a markup character breaks: HelpBlock in
    // components/dashboard/journey-shell.tsx prints summary and steps
    // verbatim, so backticks around a command showed up on screen. A command
    // goes in snippet instead, and a dash is never the house voice.
    for (const source of ["app", "example", "testlab"] as const) {
      const help = buildJourney(evidenceFor({ source })).steps[1]?.pending;
      const read = [
        help?.summary ?? "",
        ...(help?.steps ?? []),
        help?.snippet?.label ?? "",
        help?.snippet?.text ?? "",
      ];
      for (const line of read) {
        expect(line).not.toMatch(/[`\u2013\u2014]/);
      }
    }
  });
});

describe("the buyer approval action", () => {
  it("reads the approve link out of the recorded create response", () => {
    const journey = buildJourney(evidenceFor({ calls: [createOrder()] }));
    expect(journey.steps[2]?.pending?.action).toEqual({
      label: "Open buyer approval",
      href: `https://www.sandbox.paypal.com/checkoutnow?token=${ORDER_ID}`,
    });
  });

  it("offers no action when the create response named no approve link", () => {
    const journey = buildJourney(
      evidenceFor({
        calls: [
          createOrder({
            body: JSON.stringify({
              id: ORDER_ID,
              status: "CREATED",
              purchase_units: [
                { amount: { currency_code: "USD", value: "84.00" } },
              ],
            }),
          }),
        ],
      }),
    );
    expect(stateOf(journey.steps, "approved")).toBe("waiting");
    expect(journey.steps[2]?.pending?.action).toBeUndefined();
  });

  it("offers no buyer link on a source with no buyer screen", () => {
    const journey = buildJourney(
      evidenceFor({ source: "testlab", calls: [createOrder()] }),
    );
    expect(stateOf(journey.steps, "approved")).toBe("waiting");
    expect(journey.steps[2]?.pending?.action).toBeUndefined();
  });
});

describe("an inspected resource's chips", () => {
  const OTHER_SUB = "I-OTHERSUB0001";
  const journey = buildJourney({
    ...evidenceFor({
      calls: [
        call({
          id: "log-sub-1",
          path: "/v1/billing/subscriptions",
          status: 201,
          createdAt: "2026-09-16T09:00:01.000Z",
          responseBody: JSON.stringify({
            id: SAMPLE_SUBSCRIBERS.chen,
            status: "APPROVAL_PENDING",
          }),
          refs: [
            {
              id: SAMPLE_SUBSCRIBERS.chen,
              kind: "subscription",
              source: "response",
            },
          ],
        }),
        call({
          id: "log-sub-2",
          path: `/v1/billing/subscriptions/${OTHER_SUB}`,
          status: 200,
          createdAt: "2026-09-16T09:00:03.000Z",
          refs: [{ id: OTHER_SUB, kind: "subscription", source: "path" }],
        }),
      ],
      deliveries: [
        delivery({
          id: "WH-PRE",
          type: "BILLING.SUBSCRIPTION.ACTIVATED",
          resourceId: SAMPLE_SUBSCRIBERS.chen,
          receivedAt: STARTED_AT,
          rawBody: JSON.stringify({
            id: "WH-PRE",
            event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
            resource: { id: SAMPLE_SUBSCRIBERS.chen },
          }),
        }),
      ],
    }),
    root: {
      kind: "subscription",
      id: SAMPLE_SUBSCRIBERS.chen,
      label: "Subscription",
    },
  });

  it("points a call's chip at that call's row in the time-sorted trace", () => {
    // A delivery arrived before the first call, so a chip indexed into the
    // call list rather than the sorted events would point at the wrong row.
    expect(journey.events[2]?.id).toBe("log-sub-2");
    const chip = journey.resources.find(
      (resource) => resource.id === OTHER_SUB,
    );
    expect(chip?.focusEvent).toBe(2);
  });

  it("points the root chip at the root's own first event", () => {
    const root = journey.resources.find(
      (resource) => resource.id === SAMPLE_SUBSCRIBERS.chen,
    );
    expect(root?.focusEvent).toBe(1);
    expect(journey.events[1]?.id).toBe("log-sub-1");
  });
});

describe("where each projection places a call, and what it calls that time (#1398)", () => {
  /* The same timing on both: the proxy recorded the call 90 ms into the
     story, after a 6 ms round trip, so it went out at 84 ms. The evidence
     panel prints `atLabel` beside `at`, falling back to "Recorded at", so
     the label is a claim about where the projection put the call. A
     checkout never mounts that panel, which is why its half is pinned here
     rather than by rendering it. */
  const RECORDED_AT = "2026-09-16T09:00:00.090Z";
  const ROUND_TRIP_MS = 6;

  it("leaves a checkout's call where it was recorded, with no Sent at", () => {
    const journey = buildJourney(
      evidenceFor({
        focusOrderId: ORDER_ID,
        calls: [
          {
            ...createOrder({ at: RECORDED_AT }),
            durationMs: ROUND_TRIP_MS,
          },
        ],
      }),
    );

    const event = journey.events.find(
      (candidate) => candidate.id === "log-create",
    );
    expect(event?.at).toBe(90);
    expect(event?.durationMs).toBe(ROUND_TRIP_MS);
    expect(event).not.toHaveProperty("atLabel");
  });

  it("places an inspected call when it went out, a round trip earlier, and says Sent at", () => {
    const journey = buildJourney({
      ...evidenceFor({
        calls: [
          call({
            id: "log-cancel",
            path: `/v1/billing/subscriptions/${SAMPLE_SUBSCRIBERS.chen}/cancel`,
            status: 204,
            createdAt: RECORDED_AT,
            durationMs: ROUND_TRIP_MS,
            refs: [
              {
                id: SAMPLE_SUBSCRIBERS.chen,
                kind: "subscription",
                source: "path",
              },
            ],
          }),
        ],
      }),
      root: {
        kind: "subscription",
        id: SAMPLE_SUBSCRIBERS.chen,
        label: "Subscription",
      },
    });

    expect(journey.events).toHaveLength(1);
    expect(journey.events[0]).toMatchObject({
      id: "log-cancel",
      at: 84,
      atLabel: "Sent at",
      durationMs: ROUND_TRIP_MS,
    });
  });
});

describe("outcomeChip", () => {
  it("reads a complete journey as Complete", () => {
    expect(
      outcomeChip({ outcome: "complete", completedSteps: 6, totalSteps: 6 }),
    ).toEqual({ state: "completed", label: "Complete" });
  });

  it("names the unobserved handler on a complete journey", () => {
    expect(
      outcomeChip({ outcome: "complete", completedSteps: 5, totalSteps: 6 }),
    ).toEqual({
      state: "completed",
      label: "Complete, handler not configured",
    });
  });

  it("reads a failed journey at its true failed step", () => {
    expect(
      outcomeChip({
        outcome: "failed",
        completedSteps: 2,
        totalSteps: 6,
        failedPosition: 4,
      }),
    ).toEqual({ state: "failed", label: "Failed at step 4 of 6" });
  });

  it("reads an incomplete journey with the later-waiting chip", () => {
    expect(
      outcomeChip({ outcome: "incomplete", completedSteps: 3, totalSteps: 6 }),
    ).toEqual({ state: "waiting-later", label: "Incomplete: 3 of 6" });
  });
});
