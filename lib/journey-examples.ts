import type {
  Journey,
  JourneyEvent,
  JourneyStep,
  RecordedMoney,
} from "@/lib/journey-model";

/** The provenance sentence every illustrative surface repeats verbatim. */
export const ILLUSTRATIVE_NOTICE =
  "Synthetic reference. It did not come from your application or PayPal sandbox.";

export interface JourneyExampleAction {
  label: string;
  href: string;
}

export interface JourneyExample {
  description: string;
  journey: Journey;
  action: JourneyExampleAction | null;
  /** What the runnable counterpart does and does not prove. */
  actionDescription: string;
}

const STARTED_AT = "2026-01-15T10:00:00.000Z";
const PROXY_BASE = "https://paypal-emulator.example.invalid/api/paypal";
const HANDLER_TARGET = "https://merchant.example.invalid/webhooks/paypal";

function listeningStep(exampleId: string): JourneyStep {
  return {
    id: "listening",
    title: "PayPal Emulator is listening",
    why: "The reference begins at PayPal Emulator's proxy, where a real journey would first become observable.",
    state: "completed",
    focusEvent: -1,
    evidence: {
      label: "Illustrative proxy entry",
      fields: [
        { name: "Reference", value: exampleId, mono: true },
        { name: "Proxy base URL", value: PROXY_BASE, mono: true },
        { name: "Data", value: "Synthetic reference" },
      ],
    },
  };
}

function orderCreatedStep(orderId: string, amount: RecordedMoney): JourneyStep {
  return {
    id: "order-created",
    title: "Order created through PayPal Emulator",
    why: "The create response names the order that every later event must match.",
    state: "completed",
    focusEvent: 0,
    evidence: {
      label: "Illustrative create order response",
      fields: [
        { name: "Request", value: "POST /v2/checkout/orders", mono: true },
        { name: "Order", value: orderId, mono: true },
        { name: "Status", value: "201 CREATED", mono: true },
        { name: "Amount", value: `${amount.value} ${amount.currency}` },
      ],
      payload: {
        request: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: amount.currency, value: amount.value } },
          ],
        },
        response: { id: orderId, status: "CREATED" },
      },
    },
  };
}

function approvedStep(orderId: string): JourneyStep {
  return {
    id: "approved",
    title: "Buyer approved",
    why: "Approval must be explicit before an application can capture the order.",
    state: "completed",
    focusEvent: 1,
    evidence: {
      label: "Illustrative approval event",
      fields: [
        { name: "Order", value: orderId, mono: true },
        { name: "Status", value: "APPROVED", mono: true },
      ],
      payload: {
        raw: { event: "CHECKOUT.ORDER.APPROVED", resource: { id: orderId } },
      },
    },
  };
}

function createOrderEvent(
  prefix: string,
  orderId: string,
  amount: RecordedMoney,
): JourneyEvent {
  return {
    id: `${prefix}-create-order`,
    at: 0,
    durationMs: 180,
    from: "app",
    to: "paypal",
    viaPayPalEmulator: true,
    title: "Create order",
    request: { method: "POST", path: "/v2/checkout/orders" },
    status: "201",
    statusLabel: "CREATED",
    outcome: "success",
    summary:
      "The illustrative application created an order through PayPal Emulator's proxy.",
    evidenceLabel: "Synthetic order id in the illustrative response",
    requestEvidence: {
      intent: "CAPTURE",
      purchase_units: [
        { amount: { currency_code: amount.currency, value: amount.value } },
      ],
    },
    responseEvidence: { id: orderId, status: "CREATED" },
    experience: "approval",
    touches: [{ kind: "Order", to: "CREATED", voice: "api", tone: "green" }],
  };
}

function approvedEvent(
  prefix: string,
  orderId: string,
  at: number,
): JourneyEvent {
  return {
    id: `${prefix}-buyer-approved`,
    at,
    from: "customer",
    to: "paypal",
    title: "Buyer approved",
    detail: "CHECKOUT.ORDER.APPROVED",
    outcome: "success",
    summary: "The illustrative buyer approved the order.",
    evidenceLabel: "Synthetic approval event naming the order",
    requestEvidence: {
      event_type: "CHECKOUT.ORDER.APPROVED",
      resource: { id: orderId, status: "APPROVED" },
    },
    experience: "processing",
    touches: [
      {
        kind: "Order",
        from: "CREATED",
        to: "APPROVED",
        voice: "api",
        tone: "green",
      },
    ],
  };
}

function completedCaptureEvent(
  prefix: string,
  orderId: string,
  captureId: string,
  amount: RecordedMoney,
  at: number,
): JourneyEvent {
  return {
    id: `${prefix}-capture-order`,
    at,
    durationMs: 220,
    from: "app",
    to: "paypal",
    viaPayPalEmulator: true,
    title: "Capture order",
    request: {
      method: "POST",
      path: `/v2/checkout/orders/${orderId}/capture`,
    },
    status: "201",
    statusLabel: "COMPLETED",
    outcome: "success",
    summary:
      "The illustrative capture completed and names the payment that the webhook later carries.",
    evidenceLabel: "Synthetic completed capture in the response",
    requestEvidence: { order_id: orderId },
    responseEvidence: {
      id: captureId,
      status: "COMPLETED",
      amount: { currency_code: amount.currency, value: amount.value },
    },
    experience: "processing",
    touches: [
      {
        kind: "Order",
        from: "APPROVED",
        to: "COMPLETED",
        voice: "api",
        tone: "green",
      },
      { kind: "Capture", to: "COMPLETED", voice: "api", tone: "green" },
    ],
  };
}

function webhookVerifiedEvent(
  prefix: string,
  eventId: string,
  captureId: string,
  at: number,
): JourneyEvent {
  return {
    id: `${prefix}-webhook-verified`,
    at,
    from: "paypal",
    to: "paypalEmulator",
    title: "Webhook received and verified",
    detail: "PAYMENT.CAPTURE.COMPLETED",
    note: "Signature verified",
    outcome: "success",
    summary:
      "PayPal Emulator received the illustrative event and verified its signature before forwarding it.",
    evidenceLabel: "Synthetic webhook payload and verification result",
    requestEvidence: {
      id: eventId,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: captureId, status: "COMPLETED" },
      verification_status: "SUCCESS",
    },
    experience: "processing",
    touches: [
      {
        kind: "Webhook",
        to: "Verified",
        voice: "paypalEmulator",
        tone: "green",
      },
    ],
  };
}

function completedCaptureStep(
  captureId: string,
  amount: RecordedMoney,
): JourneyStep {
  return {
    id: "captured",
    title: "Capture completed or failed",
    why: "Capture is the point where money moves, so its response must carry a definitive result.",
    state: "completed",
    focusEvent: 2,
    evidence: {
      label: "Illustrative capture response",
      fields: [
        { name: "Capture", value: captureId, mono: true },
        { name: "Status", value: "COMPLETED", mono: true },
        { name: "Amount", value: `${amount.value} ${amount.currency}` },
      ],
      payload: {
        response: {
          id: captureId,
          status: "COMPLETED",
          amount: { currency_code: amount.currency, value: amount.value },
        },
      },
    },
  };
}

function verifiedWebhookStep(eventId: string, captureId: string): JourneyStep {
  return {
    id: "webhook",
    title: "Webhook received and verified",
    why: "A handler should only receive an event after PayPal Emulator has authenticated it.",
    state: "completed",
    focusEvent: 3,
    evidence: {
      label: "Illustrative verified webhook",
      fields: [
        { name: "Event", value: eventId, mono: true },
        { name: "Names capture", value: captureId, mono: true },
        { name: "Signature", value: "SUCCESS", mono: true },
      ],
      payload: {
        raw: {
          id: eventId,
          event_type: "PAYMENT.CAPTURE.COMPLETED",
          resource: { id: captureId },
          verification_status: "SUCCESS",
        },
      },
    },
  };
}

const SUCCESS_AMOUNT: RecordedMoney = { value: "84.00", currency: "USD" };
const SUCCESS_ORDER_ID = "EXAMPLE-ORDER-SUCCESS-001";
const SUCCESS_CAPTURE_ID = "EXAMPLE-CAPTURE-SUCCESS-001";
const SUCCESS_EVENT_ID = "EXAMPLE-EVENT-SUCCESS-001";

const successfulEvents: readonly JourneyEvent[] = [
  createOrderEvent("success", SUCCESS_ORDER_ID, SUCCESS_AMOUNT),
  approvedEvent("success", SUCCESS_ORDER_ID, 900),
  completedCaptureEvent(
    "success",
    SUCCESS_ORDER_ID,
    SUCCESS_CAPTURE_ID,
    SUCCESS_AMOUNT,
    1500,
  ),
  webhookVerifiedEvent("success", SUCCESS_EVENT_ID, SUCCESS_CAPTURE_ID, 2200),
  {
    id: "success-handler-accepted",
    at: 2400,
    durationMs: 90,
    from: "paypalEmulator",
    to: "app",
    title: "Handler accepted",
    request: { method: "POST", path: "/webhooks/paypal" },
    status: "200",
    statusLabel: "OK",
    outcome: "success",
    summary:
      "The illustrative application handler accepted the verified event on its first attempt.",
    evidenceLabel: "Synthetic forwarding attempt accepted by the handler",
    requestEvidence: {
      event_id: SUCCESS_EVENT_ID,
      target: HANDLER_TARGET,
      attempt: 1,
    },
    responseEvidence: { status: 200, duration_ms: 90 },
    experience: "success",
    touches: [
      {
        kind: "Webhook",
        from: "Verified",
        to: "Accepted",
        voice: "paypalEmulator",
        tone: "green",
      },
    ],
  },
];

const successfulSteps: readonly JourneyStep[] = [
  listeningStep("successful-checkout"),
  orderCreatedStep(SUCCESS_ORDER_ID, SUCCESS_AMOUNT),
  approvedStep(SUCCESS_ORDER_ID),
  completedCaptureStep(SUCCESS_CAPTURE_ID, SUCCESS_AMOUNT),
  verifiedWebhookStep(SUCCESS_EVENT_ID, SUCCESS_CAPTURE_ID),
  {
    id: "handler",
    title: "Application handler accepted or rejected",
    why: "The handler response is your application's verdict on the verified event.",
    state: "completed",
    focusEvent: 4,
    evidence: {
      label: "Illustrative handler response",
      fields: [
        { name: "Event", value: SUCCESS_EVENT_ID, mono: true },
        { name: "Target", value: HANDLER_TARGET, mono: true },
        { name: "Status", value: "200 OK", mono: true },
        { name: "Attempts", value: "1 of 1" },
      ],
      payload: { response: { attempt: 1, status: 200, duration_ms: 90 } },
    },
  },
];

const SUCCESSFUL_CHECKOUT: Journey = {
  id: "successful-checkout",
  recordingId: "illustrative-successful-checkout",
  source: "illustrative",
  mode: "synthetic",
  status: "illustrative",
  title: "Successful checkout",
  startedAt: STARTED_AT,
  amount: SUCCESS_AMOUNT,
  focusOrderId: SUCCESS_ORDER_ID,
  root: { kind: "order", id: SUCCESS_ORDER_ID, label: "Order" },
  proxyBase: PROXY_BASE,
  events: successfulEvents,
  resources: [
    { kind: "Order", id: SUCCESS_ORDER_ID, focusEvent: 2 },
    { kind: "Capture", id: SUCCESS_CAPTURE_ID, focusEvent: 2 },
    { kind: "Webhook", id: SUCCESS_EVENT_ID, focusEvent: 4 },
  ],
  steps: successfulSteps,
  otherRoots: [],
  outcome: "complete",
};

const REJECTED_AMOUNT: RecordedMoney = { value: "84.19", currency: "USD" };
const REJECTED_ORDER_ID = "EXAMPLE-ORDER-REJECTED-001";

const rejectedEvents: readonly JourneyEvent[] = [
  createOrderEvent("rejected", REJECTED_ORDER_ID, REJECTED_AMOUNT),
  approvedEvent("rejected", REJECTED_ORDER_ID, 900),
  {
    id: "rejected-capture-order",
    at: 1500,
    durationMs: 210,
    from: "app",
    to: "paypal",
    viaPayPalEmulator: true,
    title: "Capture rejected",
    request: {
      method: "POST",
      path: `/v2/checkout/orders/${REJECTED_ORDER_ID}/capture`,
    },
    status: "422",
    statusLabel: "UNPROCESSABLE_ENTITY",
    note: "INSTRUMENT_DECLINED",
    outcome: "error",
    summary:
      "PayPal definitively rejected the illustrative capture. No capture was created and no money moved.",
    evidenceLabel: "Synthetic 422 capture response",
    requestEvidence: { order_id: REJECTED_ORDER_ID },
    responseEvidence: {
      name: "UNPROCESSABLE_ENTITY",
      details: [
        {
          issue: "INSTRUMENT_DECLINED",
          description: "The funding instrument was declined.",
        },
      ],
      debug_id: "EXAMPLE-DEBUG-REJECTED-001",
    },
    experience: "error",
    touches: [
      {
        kind: "Capture",
        to: "Not created",
        voice: "paypalEmulator",
        tone: "red",
        absent: true,
      },
    ],
  },
  {
    id: "rejected-webhook-not-due",
    at: 1800,
    from: "paypal",
    to: "paypalEmulator",
    title: "No capture webhook due",
    detail: "No capture was created",
    outcome: "missing",
    summary:
      "The rejected operation created no capture, so no capture webhook is due.",
    evidenceLabel: "Explicit consequence of the definitive 422 response",
    requestEvidence: {
      capture_id: null,
      expected_event: "PAYMENT.CAPTURE.COMPLETED",
      due: false,
    },
    experience: "error",
    touches: [
      {
        kind: "Webhook",
        to: "Not expected",
        voice: "paypalEmulator",
        tone: "zinc",
        absent: true,
      },
    ],
  },
];

const REJECTED_CAPTURE: Journey = {
  id: "capture-rejected",
  recordingId: "illustrative-capture-rejected",
  source: "illustrative",
  mode: "synthetic",
  status: "illustrative",
  title: "Capture rejected",
  startedAt: STARTED_AT,
  amount: REJECTED_AMOUNT,
  focusOrderId: REJECTED_ORDER_ID,
  root: { kind: "order", id: REJECTED_ORDER_ID, label: "Order" },
  proxyBase: PROXY_BASE,
  events: rejectedEvents,
  resources: [
    { kind: "Order", id: REJECTED_ORDER_ID, focusEvent: 1 },
    { kind: "Capture", focusEvent: 2 },
    { kind: "Webhook", focusEvent: 3 },
  ],
  steps: [
    listeningStep("capture-rejected"),
    orderCreatedStep(REJECTED_ORDER_ID, REJECTED_AMOUNT),
    approvedStep(REJECTED_ORDER_ID),
    {
      id: "captured",
      title: "Capture completed or failed",
      why: "A definitive capture refusal is a finished failure, not missing evidence.",
      state: "failed",
      focusEvent: 2,
      failure: {
        summary:
          "PayPal rejected the capture with a definitive 422. No capture exists and no money moved.",
        evidence: {
          label: "Illustrative capture refusal",
          fields: [
            { name: "Status", value: "422 UNPROCESSABLE_ENTITY", mono: true },
            { name: "Issue", value: "INSTRUMENT_DECLINED", mono: true },
            { name: "Money moved", value: "None" },
          ],
          payload: { response: rejectedEvents[2]?.responseEvidence ?? {} },
        },
        steps: [
          "Treat this response as definitive rather than retrying the same funding instrument.",
          "Restart approval so the buyer can choose another funding source.",
        ],
      },
    },
    {
      id: "webhook",
      title: "Webhook received and verified",
      why: "A capture webhook is only due when a capture exists.",
      state: "not-expected",
      focusEvent: 3,
      pending: {
        state: "not-expected",
        summary:
          "No capture was created, so no capture webhook is due. This is not a delivery problem.",
        steps: [
          "Resolve the capture refusal and record a new checkout to exercise webhook delivery.",
        ],
      },
    },
    {
      id: "handler",
      title: "Application handler accepted or rejected",
      why: "The handler can only answer an event that exists and was verified.",
      state: "not-expected",
      focusEvent: -1,
      pending: {
        state: "not-expected",
        summary: "Nothing was forwarded because no capture webhook was due.",
        steps: ["The handler is not part of this rejected-capture story."],
      },
    },
  ],
  otherRoots: [],
  outcome: "failed",
};

const RETRY_AMOUNT: RecordedMoney = { value: "42.00", currency: "USD" };
const RETRY_ORDER_ID = "EXAMPLE-ORDER-RETRY-001";
const RETRY_CAPTURE_ID = "EXAMPLE-CAPTURE-RETRY-001";
const RETRY_EVENT_ID = "EXAMPLE-EVENT-RETRY-001";

const retryEvents: readonly JourneyEvent[] = [
  createOrderEvent("retry", RETRY_ORDER_ID, RETRY_AMOUNT),
  approvedEvent("retry", RETRY_ORDER_ID, 900),
  completedCaptureEvent(
    "retry",
    RETRY_ORDER_ID,
    RETRY_CAPTURE_ID,
    RETRY_AMOUNT,
    1500,
  ),
  webhookVerifiedEvent("retry", RETRY_EVENT_ID, RETRY_CAPTURE_ID, 2200),
  {
    id: "retry-handler-attempt-1",
    at: 2400,
    durationMs: 100,
    from: "paypalEmulator",
    to: "app",
    title: "Handler rejected",
    request: { method: "POST", path: "/webhooks/paypal" },
    status: "500",
    note: "Sent again manually 7.0 s later",
    outcome: "error",
    summary:
      "The illustrative handler returned 500 for the first attempt. The same event was sent again manually 7.0 seconds later.",
    evidenceLabel: "Synthetic first forwarding attempt",
    requestEvidence: {
      event_id: RETRY_EVENT_ID,
      target: HANDLER_TARGET,
      attempt: 1,
    },
    responseEvidence: {
      status: 500,
      duration_ms: 100,
      elapsed_before_resend_ms: 7000,
    },
    experience: "processing",
    touches: [
      {
        kind: "Webhook",
        from: "Verified",
        to: "Not accepted",
        voice: "paypalEmulator",
        tone: "red",
        absent: true,
      },
    ],
  },
  {
    id: "retry-handler-attempt-2",
    at: 9500,
    durationMs: 80,
    from: "paypalEmulator",
    to: "app",
    title: "Handler accepted",
    request: { method: "POST", path: "/webhooks/paypal" },
    status: "200",
    statusLabel: "OK",
    note: "Same event id",
    outcome: "success",
    summary:
      "The same illustrative event was sent again manually after 7.0 seconds, and the handler accepted it.",
    evidenceLabel: "Synthetic recovered forwarding attempt",
    requestEvidence: {
      event_id: RETRY_EVENT_ID,
      target: HANDLER_TARGET,
      attempt: 2,
    },
    responseEvidence: { status: 200, duration_ms: 80 },
    experience: "success",
    touches: [
      {
        kind: "Webhook",
        from: "Not accepted",
        to: "Accepted",
        voice: "paypalEmulator",
        tone: "green",
      },
    ],
  },
];

const WEBHOOK_RETRY_RECOVERED: Journey = {
  id: "webhook-retry-recovered",
  recordingId: "illustrative-webhook-retry-recovered",
  source: "illustrative",
  mode: "synthetic",
  status: "illustrative",
  title: "Webhook retry recovered",
  startedAt: STARTED_AT,
  amount: RETRY_AMOUNT,
  focusOrderId: RETRY_ORDER_ID,
  root: { kind: "order", id: RETRY_ORDER_ID, label: "Order" },
  proxyBase: PROXY_BASE,
  events: retryEvents,
  resources: [
    { kind: "Order", id: RETRY_ORDER_ID, focusEvent: 2 },
    { kind: "Capture", id: RETRY_CAPTURE_ID, focusEvent: 2 },
    { kind: "Webhook", id: RETRY_EVENT_ID, focusEvent: 5 },
  ],
  steps: [
    listeningStep("webhook-retry-recovered"),
    orderCreatedStep(RETRY_ORDER_ID, RETRY_AMOUNT),
    approvedStep(RETRY_ORDER_ID),
    completedCaptureStep(RETRY_CAPTURE_ID, RETRY_AMOUNT),
    verifiedWebhookStep(RETRY_EVENT_ID, RETRY_CAPTURE_ID),
    {
      id: "handler",
      title: "Application handler accepted or rejected",
      why: "The handler's final answer determines whether another delivery attempt is needed.",
      state: "completed",
      focusEvent: 5,
      evidence: {
        label: "Illustrative retry recovery",
        fields: [
          { name: "Event", value: RETRY_EVENT_ID, mono: true },
          { name: "Attempt 1", value: "500", mono: true },
          { name: "Second attempt after", value: "7.0 s" },
          { name: "Attempt 2", value: "200 OK", mono: true },
        ],
        payload: {
          raw: {
            event_id: RETRY_EVENT_ID,
            attempts: [
              { attempt: 1, status: 500 },
              { attempt: 2, status: 200 },
            ],
          },
        },
      },
    },
  ],
  otherRoots: [],
  outcome: "complete",
};

export const JOURNEY_EXAMPLES: readonly JourneyExample[] = [
  {
    description:
      "Order created, buyer approved, capture completed, webhook verified, and handler accepted.",
    journey: SUCCESSFUL_CHECKOUT,
    action: {
      label: "Record with the example store",
      href: "/dashboard/journeys/record?source=example",
    },
    actionDescription:
      "Run the bundled example store against the local emulator, or switch PayPal Emulator's target to PayPal sandbox before recording.",
  },
  {
    description:
      "A definitive 422 means no money moved and no capture webhook is due.",
    journey: REJECTED_CAPTURE,
    action: {
      label: "Run failure scenarios",
      href: "/dashboard/sandbox?tab=scenarios#journey-failure-recovery",
    },
    actionDescription:
      "Test Lab creates local-emulator evidence. It does not validate PayPal sandbox or your checkout UI.",
  },
  {
    description:
      "One event id, a 500 handler response, a manual resend 7.0 s later, and a later 200 response.",
    journey: WEBHOOK_RETRY_RECOVERED,
    action: null,
    actionDescription:
      "No run action is available because PayPal Emulator does not yet have a deterministic handler that fails once and then accepts a manual retry.",
  },
];

/** Resolve only the collision-free illustrative route namespace. */
export function getJourneyExample(id: string): JourneyExample | undefined {
  return JOURNEY_EXAMPLES.find((example) => example.journey.id === id);
}
