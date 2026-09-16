import type {
  JourneyEvent,
  JourneyResource,
  Tone,
} from "@/components/dashboard/journey-visuals";
import {
  SAMPLE_CAPTURES,
  SAMPLE_EVENTS,
  SAMPLE_ORDERS,
} from "@/lib/sample-ids";

/**
 * The fixed recordings behind the journey prototypes for issues #444 and
 * #356, and the rules for reading a step's state out of them.
 *
 * Data only, in its own module rather than inside the recording page,
 * because three surfaces now read it: the Journeys list, one saved journey,
 * and the live guide. The product replaces this file with a query; the shapes
 * it returns are the shapes here.
 */

export type SourceId = "app" | "example" | "testlab";

export type StepState =
  "waiting" | "completed" | "failed" | "not-configured" | "not-expected";

/** The states a step can hold before, or instead of, evidence arriving. */
export type PendingState = "waiting" | "not-configured" | "not-expected";

export interface Source {
  id: SourceId;
  label: string;
  /** How the recording is labelled everywhere it appears. */
  badge: string;
  recommendation: string;
  /** What this source does and does not prove. Never implied. */
  coverage: string;
  coverageTone: Tone;
  description: string;
  traceCaption: string;
}

export const SOURCES: readonly Source[] = [
  {
    id: "app",
    label: "My application",
    badge: "Your application",
    recommendation: "Recommended",
    coverage: "Proves your own checkout UI end to end.",
    coverageTone: "green",
    description:
      "Studio watches its proxy while you check out in your own application, so the recording is your integration rather than a simulation of it.",
    traceCaption:
      "Recorded from your application through Studio's proxy. Select a row to inspect its evidence.",
  },
  {
    id: "example",
    label: "Example store",
    badge: "Example application",
    recommendation: "Fastest",
    coverage: "Proves Studio and PayPal, not your UI.",
    coverageTone: "amber",
    description:
      "The bundled storefront at 127.0.0.1:2998 already points at Studio's proxy. Its recordings are kept as examples and are never listed as your own history.",
    traceCaption:
      "Recorded from the bundled example store. It proves Studio and PayPal, not your application UI.",
  },
  {
    id: "testlab",
    label: "Test Lab scenario",
    badge: "Test Lab",
    recommendation: "Studio-generated",
    coverage: "Does not exercise your application UI.",
    coverageTone: "amber",
    description:
      "Studio makes the calls itself. Useful when you need activity to inspect, and honest about what it leaves untested: no request comes from your application.",
    traceCaption:
      "Test Lab drove these calls. Nothing here proves your application UI.",
  },
];

export const DEFAULT_SOURCE = SOURCES[0]!;

export interface EvidenceField {
  name: string;
  value: string;
  /** PayPal's own values stay verbatim in mono. */
  mono?: boolean;
}

export interface StepEvidence {
  label: string;
  fields: readonly EvidenceField[];
  /** The full redacted record behind the claim. */
  record?: { label: string; href: string };
  payload?: Record<string, unknown>;
}

/** A line the developer can copy: a proxy base URL, a forwarding target. */
export interface Snippet {
  label: string;
  text: string;
}

export interface StepHelp {
  summary: string;
  action?: { label: string; href: string; external?: boolean };
  snippet?: Snippet;
  steps: readonly string[];
}

/**
 * What settles a step. `session` is true for as long as the recording session
 * is open; `event` names the recorded event; `nothing` says that this
 * recording can never settle the step, which is the difference between "not
 * yet" and "not in this story".
 */
export type Settles =
  { by: "session" } | { by: "event"; index: number } | { by: "nothing" };

export interface GuideStep {
  id: string;
  title: string;
  /** Plain language: why a developer should care that this step passed. */
  why: string;
  settledBy: Settles;
  evidence?: StepEvidence;
  /** Shown while the step has no evidence, or none can arrive. */
  pending: { state: PendingState } & StepHelp;
  /** Shown when the settling event failed. */
  failure?: { evidence: StepEvidence } & StepHelp;
}

export interface Recording {
  id: string;
  /** Prototype vocabulary: which fixture this is, for the replay strip. */
  label: string;
  /** What the journey is called wherever a developer reads it. */
  title: string;
  sessionId: string;
  mode: "Emulator" | "Sandbox";
  proxyBase: string;
  events: readonly JourneyEvent[];
  resources: readonly JourneyResource[];
  steps: readonly GuideStep[];
}

export const PROXY_BASE = "http://127.0.0.1:2999/api/paypal";

/* The sample order and capture the rest of the dashboard already shows, so
   "Open payment record" leads somewhere real and the ids match what the
   emulator mints (tests/unit/sample-ids.test.ts enforces the import). */
const ORDER_ID = SAMPLE_ORDERS.chenCaptured;

const CAPTURE_ID = SAMPLE_CAPTURES.chenCaptured;

const WEBHOOK_ID = SAMPLE_EVENTS.captureCompleted;

const CONNECT_HELP: StepHelp = {
  summary: "Studio has not received a request from your application yet.",
  action: { label: "Open connection help", href: "/dashboard/connect" },
  snippet: { label: "Point your application here", text: PROXY_BASE },
  steps: [
    "Set PAYPAL_API_BASE to Studio's proxy, then restart your dev server. Next.js reads .env.local at boot, so a running server keeps the old base URL.",
    "A call that reaches api-m.sandbox.paypal.com directly is invisible to Studio, so this step stays waiting until a request arrives on the proxy.",
    "Studio completes this step from the recorded request itself, not from a reachability check.",
  ],
};

/** Emulator: every step settles, including approval and the generated webhook. */
const COMPLETE_RECORDING: Recording = {
  id: "emulator-complete",
  label: "Emulator: complete",
  title: "Checkout for 84.00 USD, captured",
  sessionId: "rec_7ka2f1",
  mode: "Emulator",
  proxyBase: PROXY_BASE,
  events: [
    {
      id: "create-order",
      at: 0,
      durationMs: 412,
      from: "app",
      to: "paypal",
      viaStudio: true,
      title: "Create order",
      request: { method: "POST", path: "/v2/checkout/orders" },
      status: "201",
      outcome: "success",
      note: "First request on Studio's proxy",
      summary:
        "Your application asked for an order through Studio's proxy, and the emulator answered with an order id.",
      evidenceLabel: `Request recorded on Studio's proxy, and order ${ORDER_ID} read from the response body`,
      requestEvidence: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "84.00" } }],
      },
      responseEvidence: {
        id: ORDER_ID,
        status: "CREATED",
        links: [{ rel: "approve", href: "http://127.0.0.1:2999/approve" }],
      },
      experience: "connecting",
      touches: [{ kind: "Order", to: "CREATED", voice: "api", tone: "green" }],
    },
    {
      id: "approval-opened",
      at: 640,
      from: "paypal",
      to: "customer",
      title: "Buyer approval opened",
      detail: "Emulator approval page",
      outcome: "success",
      summary:
        "The approve link returned with the order was opened, which is where the buyer says yes.",
      evidenceLabel: "approve link in the create order response body",
      requestEvidence: {
        rel: "approve",
        href: "http://127.0.0.1:2999/approve?token=" + ORDER_ID,
      },
      experience: "approval",
    },
    {
      id: "buyer-approved",
      at: 5210,
      from: "customer",
      to: "paypal",
      viaStudio: true,
      title: "Buyer approved",
      detail: "Approval event",
      note: "An event, not an elapsed-time guess",
      outcome: "success",
      summary:
        "The emulator recorded an approval event naming this order, so the order moved to APPROVED.",
      evidenceLabel: `emulator approval event naming order ${ORDER_ID}`,
      requestEvidence: {
        event: "checkout.order.approved",
        order_id: ORDER_ID,
        payer: { payer_id: "QYR5Z8XDVJNXQ" },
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
    },
    {
      id: "capture-order",
      at: 6120,
      durationMs: 486,
      from: "app",
      to: "paypal",
      viaStudio: true,
      title: "Capture order",
      request: {
        method: "POST",
        path: `/v2/checkout/orders/${ORDER_ID}/capture`,
      },
      status: "201",
      outcome: "success",
      summary:
        "Your application captured the approved order, and the emulator returned a completed capture.",
      evidenceLabel: `order id in the request path, capture id ${CAPTURE_ID} in the response body`,
      requestEvidence: { order_id: ORDER_ID },
      responseEvidence: {
        id: ORDER_ID,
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
      },
      experience: "success",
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
    },
    {
      id: "webhook-received",
      at: 7890,
      from: "paypal",
      to: "studio",
      title: "Webhook received",
      detail: "PAYMENT.CAPTURE.COMPLETED",
      outcome: "success",
      summary:
        "The emulator generated the capture webhook, and its payload names this capture.",
      evidenceLabel: `capture id ${CAPTURE_ID} in the webhook resource`,
      requestEvidence: {
        id: WEBHOOK_ID,
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: CAPTURE_ID, status: "COMPLETED" },
      },
      experience: "success",
      touches: [
        { kind: "Webhook", to: "Received", voice: "studio", tone: "green" },
      ],
    },
    {
      id: "signature-verified",
      at: 7940,
      from: "studio",
      to: "studio",
      title: "Signature verified",
      detail: "SUCCESS",
      note: "Verification result stored with the event",
      outcome: "success",
      summary:
        "Studio verified the transmission signature against the raw body before parsing it, and stored the verdict.",
      evidenceLabel: "stored verification result for this webhook id",
      requestEvidence: {
        verification_status: "SUCCESS",
        transmission_id: "b8c1f0e2-4d31-11f0-9c8a-0242ac120002",
      },
      experience: "success",
    },
    {
      id: "handler-accepted",
      at: 8010,
      durationMs: 142,
      from: "studio",
      to: "app",
      title: "Handler accepted",
      request: { method: "POST", path: "/api/webhooks/paypal" },
      status: "200",
      outcome: "success",
      note: "Attempt 1 of 1",
      summary:
        "Studio forwarded the verified event to your handler, and your handler accepted it.",
      evidenceLabel: "forwarding attempt recorded against this webhook id",
      requestEvidence: {
        target: "http://localhost:3000/api/webhooks/paypal",
        attempt: 1,
      },
      responseEvidence: { status: 200, duration_ms: 142, body: '{"ok":true}' },
      experience: "success",
      touches: [
        {
          kind: "Webhook",
          from: "Received",
          to: "Forwarded",
          voice: "studio",
          tone: "green",
        },
      ],
    },
  ],
  resources: [
    { kind: "Order", id: ORDER_ID, focusEvent: 0 },
    { kind: "Capture", id: CAPTURE_ID, focusEvent: 3 },
    { kind: "Webhook", id: WEBHOOK_ID, focusEvent: 4 },
  ],
  steps: [
    {
      id: "listening",
      title: "Studio is listening",
      why: "A recording only holds calls that reached Studio's proxy, so the session has to be open before your application sends anything.",
      settledBy: { by: "session" },
      evidence: {
        label: "Recording session",
        fields: [
          { name: "Session", value: "rec_7ka2f1", mono: true },
          { name: "Proxy base URL", value: PROXY_BASE, mono: true },
          { name: "Target", value: "Local emulator" },
        ],
      },
      pending: {
        state: "waiting",
        summary: "The recording session is not open yet.",
        steps: ["Start the recording to open a session and watch the proxy."],
      },
    },
    {
      id: "connected",
      title: "Application connected",
      why: "This is the step that proves your application talked to PayPal through Studio. Without it the rest of the story would be Studio talking to itself.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "First request on Studio's proxy",
        fields: [
          { name: "Received on", value: "127.0.0.1:2999", mono: true },
          { name: "Path", value: "/api/paypal/v2/checkout/orders", mono: true },
          { name: "Forwarded to", value: "Local emulator" },
        ],
        record: { label: "Open recorded request", href: "/dashboard/requests" },
        payload: {
          method: "POST",
          path: "/api/paypal/v2/checkout/orders",
          proxy_hop: "studio",
        },
      },
      pending: { state: "waiting", ...CONNECT_HELP },
    },
    {
      id: "create-order-observed",
      title: "Create order request observed",
      why: "Studio matches the recorded endpoint and request body, so the journey follows a real Orders v2 call rather than a guess about what your code intended.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "Recorded create order request",
        fields: [
          { name: "Endpoint", value: "POST /v2/checkout/orders", mono: true },
          { name: "Intent", value: "CAPTURE", mono: true },
          { name: "Amount", value: "84.00 USD" },
        ],
        record: { label: "Open recorded request", href: "/dashboard/requests" },
        payload: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "84.00" } },
          ],
        },
      },
      pending: {
        state: "waiting",
        summary: "No create order request has arrived on the proxy yet.",
        steps: [
          "Start a checkout in your application and choose PayPal.",
          "Studio watches for POST /v2/checkout/orders on its proxy and picks the first one as this recording's focus.",
        ],
      },
    },
    {
      id: "order-created",
      title: "Order created",
      why: "The order id from the response is what every later step is matched against: the capture path, the webhook resource, and the handler attempt.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "Order id from the recorded response",
        fields: [
          { name: "Order", value: ORDER_ID, mono: true },
          { name: "Status", value: "CREATED", mono: true },
          { name: "Read from", value: "Response body" },
        ],
        record: {
          label: "Open recorded response",
          href: "/dashboard/requests",
        },
        payload: { id: ORDER_ID, status: "CREATED" },
      },
      pending: {
        state: "waiting",
        summary: "PayPal has not returned an order id yet.",
        steps: [
          "A 4xx response here means the order was never created: open the recorded response to see which field PayPal rejected.",
        ],
      },
    },
    {
      id: "approved",
      title: "Buyer approved",
      why: "An order that nobody approved cannot be captured. Studio takes approval from an event or a resource state, never from how long the order has been sitting there.",
      settledBy: { by: "event", index: 2 },
      evidence: {
        label: "Approval event",
        fields: [
          { name: "Event", value: "checkout.order.approved", mono: true },
          { name: "Order", value: ORDER_ID, mono: true },
          { name: "Source", value: "Emulator approval page" },
        ],
        record: { label: "Open recorded event", href: "/dashboard/requests" },
        payload: { event: "checkout.order.approved", order_id: ORDER_ID },
      },
      pending: {
        state: "waiting",
        summary: "The order is created and waiting for the buyer.",
        action: { label: "Open buyer approval", href: "/approve" },
        steps: [
          "Open the approve link from the create order response, or send the buyer to it from your application.",
          "Studio completes this step from an approval event, an explicit PayPal resource state, or a later capture request for this order. Elapsed time is never evidence.",
        ],
      },
    },
    {
      id: "captured",
      title: "Capture completed or failed",
      why: "Capture is where money moves. A failed capture is a finished step with a reason, not a gap in the story.",
      settledBy: { by: "event", index: 3 },
      evidence: {
        label: "Capture response",
        fields: [
          { name: "Capture", value: CAPTURE_ID, mono: true },
          { name: "Status", value: "COMPLETED", mono: true },
          { name: "Amount", value: "84.00 USD" },
        ],
        record: { label: "Open payment record", href: "/dashboard/payments" },
        payload: {
          id: CAPTURE_ID,
          status: "COMPLETED",
          amount: { currency_code: "USD", value: "84.00" },
        },
      },
      pending: {
        state: "waiting",
        summary:
          "The buyer approved, and your application has not captured yet.",
        action: {
          label: "Open application",
          href: "http://127.0.0.1:2998",
          external: true,
        },
        steps: [
          "Return to your application so its approval return route runs and calls capture.",
          "Studio matches the capture by the order id in the request path, so a capture for another order starts its own journey.",
        ],
      },
    },
    {
      id: "webhook",
      title: "Webhook received",
      why: "Most integrations settle on the webhook rather than the capture response, so a story that stops before it leaves you guessing in production.",
      settledBy: { by: "event", index: 4 },
      evidence: {
        label: "Webhook payload",
        fields: [
          {
            name: "Event type",
            value: "PAYMENT.CAPTURE.COMPLETED",
            mono: true,
          },
          { name: "Names capture", value: CAPTURE_ID, mono: true },
          { name: "Delivery", value: "Emulator" },
        ],
        record: { label: "Open webhook event", href: "/dashboard/webhooks" },
        payload: {
          event_type: "PAYMENT.CAPTURE.COMPLETED",
          resource: { id: CAPTURE_ID, status: "COMPLETED" },
        },
      },
      pending: {
        state: "waiting",
        summary: "No webhook naming this order or capture has arrived yet.",
        action: { label: "Open webhooks", href: "/dashboard/webhooks" },
        steps: [
          "Studio only completes this step when the payload names the order or the capture, so an unrelated event cannot close it.",
        ],
      },
    },
    {
      id: "signature",
      title: "Signature verified or rejected",
      why: "An event Studio could not authenticate is never forwarded to your handler, so the verdict is the difference between a delivery problem and a security one.",
      settledBy: { by: "event", index: 5 },
      evidence: {
        label: "Stored verification result",
        fields: [
          { name: "Result", value: "SUCCESS", mono: true },
          { name: "Checked against", value: "Raw body, before parsing" },
          {
            name: "Transmission",
            value: "b8c1f0e2-4d31-11f0-9c8a-0242ac120002",
            mono: true,
          },
        ],
        record: { label: "Open webhook event", href: "/dashboard/webhooks" },
        payload: { verification_status: "SUCCESS" },
      },
      pending: {
        state: "waiting",
        summary: "There is no stored verification result yet.",
        steps: [
          "Studio verifies a signature when a payload arrives, so this step waits on the webhook above rather than on anything you can change.",
        ],
      },
    },
    {
      id: "handler",
      title: "Application handler accepted or rejected",
      why: "This is your code's own verdict. Studio shows the target, the status, how long it took, and every attempt, so a 500 in your handler does not read as a PayPal problem.",
      settledBy: { by: "event", index: 6 },
      evidence: {
        label: "Forwarding attempt",
        fields: [
          {
            name: "Target",
            value: "http://localhost:3000/api/webhooks/paypal",
            mono: true,
          },
          { name: "Status", value: "200 OK", mono: true },
          { name: "Took", value: "142 ms" },
          { name: "Attempts", value: "1 of 1" },
        ],
        record: {
          label: "Open forwarding attempts",
          href: "/dashboard/webhooks",
        },
        payload: { attempt: 1, status: 200, duration_ms: 142 },
      },
      pending: {
        state: "waiting",
        summary: "Studio has not forwarded this event yet.",
        steps: [
          "A verified event is forwarded once it arrives, so this step waits on the two steps above it.",
        ],
      },
    },
  ],
};

/** Sandbox: real delivery is asynchronous, so the story ends with a gap. */
const DELAYED_RECORDING: Recording = {
  id: "sandbox-delayed",
  label: "Sandbox: webhook not delivered",
  title: "Checkout for 84.00 USD, waiting on a webhook",
  sessionId: "rec_2m93be",
  mode: "Sandbox",
  proxyBase: PROXY_BASE,
  events: [
    {
      id: "create-order",
      at: 0,
      durationMs: 918,
      from: "app",
      to: "paypal",
      viaStudio: true,
      title: "Create order",
      request: { method: "POST", path: "/v2/checkout/orders" },
      status: "201",
      outcome: "success",
      note: "First request on Studio's proxy",
      summary:
        "Your application created a sandbox order through Studio's proxy.",
      evidenceLabel: `Request recorded on Studio's proxy, and order ${ORDER_ID} read from the response body`,
      requestEvidence: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "84.00" } }],
      },
      responseEvidence: { id: ORDER_ID, status: "CREATED" },
      experience: "connecting",
      touches: [{ kind: "Order", to: "CREATED", voice: "api", tone: "green" }],
    },
    {
      id: "approval-opened",
      at: 1180,
      from: "paypal",
      to: "customer",
      title: "Buyer approval opened",
      detail: "PayPal checkout page",
      outcome: "success",
      summary: "The buyer was sent to PayPal's own approval page.",
      evidenceLabel: "approve link in the create order response body",
      requestEvidence: {
        rel: "approve",
        href: "https://www.sandbox.paypal.com/checkoutnow",
      },
      experience: "approval",
    },
    {
      id: "capture-order",
      at: 24400,
      durationMs: 1244,
      from: "app",
      to: "paypal",
      viaStudio: true,
      title: "Capture order",
      request: {
        method: "POST",
        path: `/v2/checkout/orders/${ORDER_ID}/capture`,
      },
      status: "201",
      outcome: "success",
      summary:
        "The capture succeeded, which is also the evidence that the buyer approved: PayPal rejects a capture for an unapproved order.",
      evidenceLabel: `order id in the request path, capture id ${CAPTURE_ID} in the response body`,
      requestEvidence: { order_id: ORDER_ID },
      responseEvidence: {
        status: "COMPLETED",
        purchase_units: [
          { payments: { captures: [{ id: CAPTURE_ID, status: "COMPLETED" }] } },
        ],
      },
      experience: "success",
      touches: [
        {
          kind: "Order",
          from: "CREATED",
          to: "COMPLETED",
          voice: "api",
          tone: "green",
        },
        { kind: "Capture", to: "COMPLETED", voice: "api", tone: "green" },
      ],
    },
    {
      id: "webhook-waiting",
      at: 27000,
      from: "paypal",
      to: "studio",
      title: "No webhook received yet",
      detail: "Waiting for PAYMENT.CAPTURE.COMPLETED",
      outcome: "missing",
      summary:
        "Sandbox delivery is asynchronous. Studio keeps this open rather than deciding that the webhook will never come.",
      evidenceLabel: "no stored webhook names this order or capture",
      requestEvidence: {
        searched_for: { order_id: ORDER_ID, capture_id: CAPTURE_ID },
        matches: 0,
      },
      experience: "success",
      touches: [
        {
          kind: "Webhook",
          to: "Not received",
          voice: "studio",
          tone: "amber",
          absent: true,
        },
      ],
    },
  ],
  resources: [
    { kind: "Order", id: ORDER_ID, focusEvent: 0 },
    { kind: "Capture", id: CAPTURE_ID, focusEvent: 2 },
    { kind: "Webhook", focusEvent: 3 },
  ],
  steps: [
    {
      id: "listening",
      title: "Studio is listening",
      why: "A recording only holds calls that reached Studio's proxy, so the session has to be open before your application sends anything.",
      settledBy: { by: "session" },
      evidence: {
        label: "Recording session",
        fields: [
          { name: "Session", value: "rec_2m93be", mono: true },
          { name: "Proxy base URL", value: PROXY_BASE, mono: true },
          { name: "Target", value: "PayPal sandbox" },
        ],
      },
      pending: {
        state: "waiting",
        summary: "The recording session is not open yet.",
        steps: ["Start the recording to open a session and watch the proxy."],
      },
    },
    {
      id: "connected",
      title: "Application connected",
      why: "This is the step that proves your application talked to PayPal through Studio. Without it the rest of the story would be Studio talking to itself.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "First request on Studio's proxy",
        fields: [
          { name: "Received on", value: "127.0.0.1:2999", mono: true },
          { name: "Path", value: "/api/paypal/v2/checkout/orders", mono: true },
          { name: "Forwarded to", value: "api-m.sandbox.paypal.com" },
        ],
        record: { label: "Open recorded request", href: "/dashboard/requests" },
        payload: {
          method: "POST",
          path: "/api/paypal/v2/checkout/orders",
          proxy_hop: "studio",
        },
      },
      pending: { state: "waiting", ...CONNECT_HELP },
    },
    {
      id: "create-order-observed",
      title: "Create order request observed",
      why: "Studio matches the recorded endpoint and request body, so the journey follows a real Orders v2 call rather than a guess about what your code intended.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "Recorded create order request",
        fields: [
          { name: "Endpoint", value: "POST /v2/checkout/orders", mono: true },
          { name: "Intent", value: "CAPTURE", mono: true },
          { name: "Amount", value: "84.00 USD" },
        ],
        record: { label: "Open recorded request", href: "/dashboard/requests" },
      },
      pending: {
        state: "waiting",
        summary: "No create order request has arrived on the proxy yet.",
        steps: [
          "Start a checkout in your application and choose PayPal.",
          "Studio watches for POST /v2/checkout/orders on its proxy and picks the first one as this recording's focus.",
        ],
      },
    },
    {
      id: "order-created",
      title: "Order created",
      why: "The order id from the response is what every later step is matched against: the capture path, the webhook resource, and the handler attempt.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "Order id from the recorded response",
        fields: [
          { name: "Order", value: ORDER_ID, mono: true },
          { name: "Status", value: "CREATED", mono: true },
          { name: "Read from", value: "Response body" },
        ],
        record: {
          label: "Open recorded response",
          href: "/dashboard/requests",
        },
      },
      pending: {
        state: "waiting",
        summary: "PayPal has not returned an order id yet.",
        steps: [
          "A 4xx response here means the order was never created: open the recorded response to see which field PayPal rejected.",
        ],
      },
    },
    {
      id: "approved",
      title: "Buyer approved",
      why: "An order that nobody approved cannot be captured. Studio takes approval from an event or a resource state, never from how long the order has been sitting there.",
      settledBy: { by: "event", index: 2 },
      evidence: {
        label: "Later capture request for this order",
        fields: [
          { name: "Evidence", value: "Capture accepted for this order" },
          {
            name: "Request",
            value: `POST /v2/checkout/orders/${ORDER_ID}/capture`,
            mono: true,
          },
          {
            name: "Why it counts",
            value: "PayPal refuses to capture an unapproved order",
          },
        ],
        record: { label: "Open recorded request", href: "/dashboard/requests" },
      },
      pending: {
        state: "waiting",
        summary:
          "Sandbox does not send Studio an approval event, so this step waits for an explicit resource state or a capture for this order.",
        action: { label: "Open buyer approval", href: "/approve" },
        steps: [
          "Approve as your sandbox buyer, then return to your application.",
          "Studio will not mark approval from elapsed time, so a long wait stays a wait.",
        ],
      },
    },
    {
      id: "captured",
      title: "Capture completed or failed",
      why: "Capture is where money moves. A failed capture is a finished step with a reason, not a gap in the story.",
      settledBy: { by: "event", index: 2 },
      evidence: {
        label: "Capture response",
        fields: [
          { name: "Capture", value: CAPTURE_ID, mono: true },
          { name: "Status", value: "COMPLETED", mono: true },
          { name: "Took", value: "1.2 s" },
        ],
        record: { label: "Open payment record", href: "/dashboard/payments" },
      },
      pending: {
        state: "waiting",
        summary:
          "The buyer approved, and your application has not captured yet.",
        steps: [
          "Return to your application so its approval return route runs and calls capture.",
        ],
      },
    },
    {
      id: "webhook",
      title: "Webhook received",
      why: "Most integrations settle on the webhook rather than the capture response, so a story that stops before it leaves you guessing in production.",
      settledBy: { by: "event", index: 3 },
      pending: {
        state: "waiting",
        summary:
          "No stored webhook names this order or capture. Sandbox delivery is asynchronous and can take minutes.",
        action: { label: "Open webhooks", href: "/dashboard/webhooks" },
        steps: [
          "Check that your sandbox webhook subscription includes PAYMENT.CAPTURE.COMPLETED and points at this Studio.",
          "Waiting never becomes a failure here: a missing webhook is shown as missing until one arrives.",
          "Stop and save keeps this recording honestly labelled as incomplete if you would rather come back to it.",
        ],
      },
    },
    {
      id: "signature",
      title: "Signature verified or rejected",
      why: "An event Studio could not authenticate is never forwarded to your handler, so the verdict is the difference between a delivery problem and a security one.",
      settledBy: { by: "nothing" },
      pending: {
        state: "waiting",
        summary:
          "There is no payload to verify yet, so there is no verdict to show.",
        steps: [
          "This step settles as soon as a webhook arrives, whether the signature passes or fails.",
        ],
      },
    },
    {
      id: "handler",
      title: "Application handler accepted or rejected",
      why: "This is your code's own verdict. Studio shows the target, the status, how long it took, and every attempt, so a 500 in your handler does not read as a PayPal problem.",
      settledBy: { by: "nothing" },
      pending: {
        state: "not-configured",
        summary:
          "No forwarding target is configured, so Studio has nowhere to send a verified event.",
        action: { label: "Open webhook settings", href: "/dashboard/settings" },
        snippet: {
          label: "Set a forwarding target",
          text: "STUDIO_FORWARD_URL=http://localhost:3000/api/webhooks/paypal",
        },
        steps: [
          "Studio stores and shows every event either way, so nothing is lost while this is unset.",
          "With a target set, Studio records the status, the duration, and each attempt against the event.",
        ],
      },
    },
  ],
};

/** Emulator: the capture is rejected, so later steps are not expected. */
const REJECTED_RECORDING: Recording = {
  id: "emulator-rejected",
  label: "Emulator: capture rejected",
  title: "Checkout for 84.00 USD, capture rejected",
  sessionId: "rec_51c7ad",
  mode: "Emulator",
  proxyBase: PROXY_BASE,
  events: [
    {
      id: "create-order",
      at: 0,
      durationMs: 388,
      from: "app",
      to: "paypal",
      viaStudio: true,
      title: "Create order",
      request: { method: "POST", path: "/v2/checkout/orders" },
      status: "201",
      outcome: "success",
      note: "First request on Studio's proxy",
      summary: "Your application created an order through Studio's proxy.",
      evidenceLabel: `Request recorded on Studio's proxy, and order ${ORDER_ID} read from the response body`,
      requestEvidence: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "84.00" } }],
      },
      responseEvidence: { id: ORDER_ID, status: "CREATED" },
      experience: "connecting",
      touches: [{ kind: "Order", to: "CREATED", voice: "api", tone: "green" }],
    },
    {
      id: "buyer-approved",
      at: 4100,
      from: "customer",
      to: "paypal",
      viaStudio: true,
      title: "Buyer approved",
      detail: "Approval event",
      outcome: "success",
      summary: "The emulator recorded an approval event naming this order.",
      evidenceLabel: `emulator approval event naming order ${ORDER_ID}`,
      requestEvidence: { event: "checkout.order.approved", order_id: ORDER_ID },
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
    },
    {
      id: "capture-rejected",
      at: 4620,
      durationMs: 244,
      from: "app",
      to: "paypal",
      viaStudio: true,
      title: "Capture rejected",
      request: {
        method: "POST",
        path: `/v2/checkout/orders/${ORDER_ID}/capture`,
      },
      status: "422",
      statusLabel: "UNPROCESSABLE_ENTITY",
      outcome: "error",
      note: "ORDER_ALREADY_CAPTURED",
      summary:
        "The order had already been captured, so PayPal refused the second capture. No second charge was made.",
      evidenceLabel:
        "order id in the request path, issue name in the response body",
      requestEvidence: { order_id: ORDER_ID },
      responseEvidence: {
        name: "UNPROCESSABLE_ENTITY",
        details: [
          {
            issue: "ORDER_ALREADY_CAPTURED",
            description: "Order already captured.",
          },
        ],
        debug_id: "f2c4a8e1d9b3",
      },
      experience: "error",
      touches: [
        {
          kind: "Capture",
          to: "Not created",
          voice: "studio",
          tone: "red",
          absent: true,
        },
      ],
    },
    {
      id: "webhook-not-expected",
      at: 4900,
      from: "paypal",
      to: "studio",
      title: "No capture webhook expected",
      detail: "No capture was created",
      outcome: "missing",
      summary:
        "There is no capture, so no capture webhook is due. Studio marks this not expected rather than waiting, so a rejected capture does not read as a delivery problem.",
      evidenceLabel: "no capture id exists for this order in this recording",
      requestEvidence: { capture_id: null, reason: "capture rejected" },
      experience: "error",
      touches: [
        {
          kind: "Webhook",
          to: "Not expected",
          voice: "studio",
          tone: "amber",
          absent: true,
        },
      ],
    },
  ],
  resources: [
    { kind: "Order", id: ORDER_ID, focusEvent: 0 },
    { kind: "Capture", focusEvent: 2 },
    { kind: "Webhook", focusEvent: 3 },
  ],
  steps: [
    {
      id: "listening",
      title: "Studio is listening",
      why: "A recording only holds calls that reached Studio's proxy, so the session has to be open before your application sends anything.",
      settledBy: { by: "session" },
      evidence: {
        label: "Recording session",
        fields: [
          { name: "Session", value: "rec_51c7ad", mono: true },
          { name: "Proxy base URL", value: PROXY_BASE, mono: true },
          { name: "Target", value: "Local emulator" },
        ],
      },
      pending: {
        state: "waiting",
        summary: "The recording session is not open yet.",
        steps: ["Start the recording to open a session and watch the proxy."],
      },
    },
    {
      id: "connected",
      title: "Application connected",
      why: "This is the step that proves your application talked to PayPal through Studio. Without it the rest of the story would be Studio talking to itself.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "First request on Studio's proxy",
        fields: [
          { name: "Received on", value: "127.0.0.1:2999", mono: true },
          { name: "Path", value: "/api/paypal/v2/checkout/orders", mono: true },
          { name: "Forwarded to", value: "Local emulator" },
        ],
        record: { label: "Open recorded request", href: "/dashboard/requests" },
      },
      pending: { state: "waiting", ...CONNECT_HELP },
    },
    {
      id: "create-order-observed",
      title: "Create order request observed",
      why: "Studio matches the recorded endpoint and request body, so the journey follows a real Orders v2 call rather than a guess about what your code intended.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "Recorded create order request",
        fields: [
          { name: "Endpoint", value: "POST /v2/checkout/orders", mono: true },
          { name: "Intent", value: "CAPTURE", mono: true },
          { name: "Amount", value: "84.00 USD" },
        ],
        record: { label: "Open recorded request", href: "/dashboard/requests" },
      },
      pending: {
        state: "waiting",
        summary: "No create order request has arrived on the proxy yet.",
        steps: ["Start a checkout in your application and choose PayPal."],
      },
    },
    {
      id: "order-created",
      title: "Order created",
      why: "The order id from the response is what every later step is matched against: the capture path, the webhook resource, and the handler attempt.",
      settledBy: { by: "event", index: 0 },
      evidence: {
        label: "Order id from the recorded response",
        fields: [
          { name: "Order", value: ORDER_ID, mono: true },
          { name: "Status", value: "CREATED", mono: true },
          { name: "Read from", value: "Response body" },
        ],
        record: {
          label: "Open recorded response",
          href: "/dashboard/requests",
        },
      },
      pending: {
        state: "waiting",
        summary: "PayPal has not returned an order id yet.",
        steps: [
          "A 4xx response here means the order was never created: open the recorded response to see which field PayPal rejected.",
        ],
      },
    },
    {
      id: "approved",
      title: "Buyer approved",
      why: "An order that nobody approved cannot be captured. Studio takes approval from an event or a resource state, never from how long the order has been sitting there.",
      settledBy: { by: "event", index: 1 },
      evidence: {
        label: "Approval event",
        fields: [
          { name: "Event", value: "checkout.order.approved", mono: true },
          { name: "Order", value: ORDER_ID, mono: true },
          { name: "Source", value: "Emulator approval page" },
        ],
        record: { label: "Open recorded event", href: "/dashboard/requests" },
      },
      pending: {
        state: "waiting",
        summary: "The order is created and waiting for the buyer.",
        action: { label: "Open buyer approval", href: "/approve" },
        steps: [
          "Open the approve link from the create order response, or send the buyer to it from your application.",
        ],
      },
    },
    {
      id: "captured",
      title: "Capture completed or failed",
      why: "Capture is where money moves. A failed capture is a finished step with a reason, not a gap in the story.",
      settledBy: { by: "event", index: 2 },
      failure: {
        evidence: {
          label: "Capture response",
          fields: [
            { name: "Status", value: "422 UNPROCESSABLE_ENTITY", mono: true },
            { name: "Issue", value: "ORDER_ALREADY_CAPTURED", mono: true },
            { name: "Debug id", value: "f2c4a8e1d9b3", mono: true },
            { name: "Money moved", value: "None" },
          ],
          record: {
            label: "Open recorded response",
            href: "/dashboard/requests",
          },
          payload: {
            name: "UNPROCESSABLE_ENTITY",
            details: [{ issue: "ORDER_ALREADY_CAPTURED" }],
            debug_id: "f2c4a8e1d9b3",
          },
        },
        summary:
          "PayPal refused the capture because this order was already captured. The buyer was not charged twice.",
        action: {
          label: "Open recorded response",
          href: "/dashboard/requests",
        },
        steps: [
          "Capture each order once: a retry after a successful capture returns this issue rather than a second payment.",
          "If your approval return route can run twice, make capture idempotent behind your own order record.",
          "Studio keeps the failure as the step's result, so the journey stays readable instead of looking unfinished.",
        ],
      },
      pending: {
        state: "waiting",
        summary:
          "The buyer approved, and your application has not captured yet.",
        steps: [
          "Return to your application so its approval return route runs and calls capture.",
        ],
      },
    },
    {
      id: "webhook",
      title: "Webhook received",
      why: "Most integrations settle on the webhook rather than the capture response, so a story that stops before it leaves you guessing in production.",
      settledBy: { by: "event", index: 3 },
      pending: {
        state: "not-expected",
        summary:
          "No capture exists, so no capture webhook is due. This is not a delivery problem.",
        steps: [
          "Repair the capture above and record again to see the webhook, signature, and handler steps settle.",
        ],
      },
    },
    {
      id: "signature",
      title: "Signature verified or rejected",
      why: "An event Studio could not authenticate is never forwarded to your handler, so the verdict is the difference between a delivery problem and a security one.",
      settledBy: { by: "nothing" },
      pending: {
        state: "not-expected",
        summary: "There is no payload to verify, because no event arrived.",
        steps: [
          "This step settles once a webhook arrives, whether its signature passes or fails.",
        ],
      },
    },
    {
      id: "handler",
      title: "Application handler accepted or rejected",
      why: "This is your code's own verdict. Studio shows the target, the status, how long it took, and every attempt, so a 500 in your handler does not read as a PayPal problem.",
      settledBy: { by: "nothing" },
      pending: {
        state: "not-expected",
        summary: "Nothing was forwarded, because no event arrived.",
        steps: [
          "Your handler is configured at http://localhost:3000/api/webhooks/paypal and was never called in this recording.",
        ],
      },
    },
  ],
};

export const RECORDINGS: readonly Recording[] = [
  COMPLETE_RECORDING,
  DELAYED_RECORDING,
  REJECTED_RECORDING,
];

export const DEFAULT_RECORDING = COMPLETE_RECORDING;

/**
 * The state of a step, from evidence only. A step with `{ by: "event" }` whose
 * event has not been recorded yet keeps its pending state, and an event
 * recorded as missing settles the step as pending too: that is how "waiting"
 * and "not expected" stay distinguishable without a timer deciding.
 */
export function stepState(
  step: GuideStep,
  recording: Recording,
  cursor: number,
): StepState {
  if (step.settledBy.by === "session") return "completed";
  if (step.settledBy.by === "nothing") return step.pending.state;
  const event = recording.events[step.settledBy.index];
  if (!event || cursor < step.settledBy.index) return step.pending.state;
  if (event.outcome === "error") return "failed";
  if (event.outcome === "missing") return step.pending.state;
  return "completed";
}

/**
 * The three clearly labelled example journeys. They are Studio's own sample
 * data, never the developer's history, and the list says so where it shows
 * them.
 */
export interface ExampleJourney {
  /** Short name for the tab strip and the list row. */
  id: string;
  label: string;
  title: string;
  description: string;
  outcome: "Passed" | "Failed";
  events: JourneyEvent[];
  resources: JourneyResource[];
}

export const EXAMPLE_JOURNEYS: readonly ExampleJourney[] = [
  {
    id: "capture-failed",
    label: "Capture failed",
    title: "Checkout capture failed",
    description:
      "The buyer approved the order, but PayPal rejected the capture because the order had already been captured.",
    outcome: "Failed",
    events: [
      {
        id: "evt_checkout",
        at: 0,
        from: "customer",
        to: "app",
        title: "Checkout submitted",
        detail: "$84.00 USD",
        outcome: "success",
        summary: "The customer submitted the merchant checkout.",
        evidenceLabel: "Observed in the example storefront",
        requestEvidence: {
          action: "checkout.submit",
          amount: "84.00",
          currency: "USD",
        },
        experience: "connecting",
      },
      {
        id: "evt_create",
        at: 84,
        durationMs: 403,
        from: "app",
        to: "paypal",
        viaStudio: true,
        title: "Create order",
        request: { method: "POST", path: "/v2/checkout/orders" },
        status: "201",
        statusLabel: "CREATED",
        outcome: "success",
        summary:
          "The application created an order through Studio's recording proxy, and Studio returned PayPal's approval URL to it.",
        evidenceLabel: "Order id in the response body",
        requestEvidence: {
          method: "POST",
          path: "/v2/checkout/orders",
          request_id: "checkout_01JX9Y7H3",
          intent: "CAPTURE",
          target: "api-m.sandbox.paypal.com",
          mode: "sandbox",
        },
        responseEvidence: {
          status: 201,
          id: "8KX43819YH227641P",
          state: "CREATED",
          debug_id: "d88a12ce0f51f",
          approve: "https://www.sandbox.paypal.com/checkoutnow",
        },
        experience: "approval",
        touches: [{ kind: "Order", to: "CREATED", voice: "api", tone: "blue" }],
      },
      {
        id: "evt_approved",
        at: 1800,
        from: "customer",
        to: "paypal",
        title: "Buyer approved",
        detail: "APPROVED",
        outcome: "success",
        summary: "The buyer approved the order in PayPal's sandbox experience.",
        evidenceLabel: "Order state returned after approval",
        requestEvidence: {
          order_id: "8KX43819YH227641P",
          state: "APPROVED",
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
      },
      {
        id: "evt_capture",
        at: 2100,
        durationMs: 300,
        from: "app",
        to: "paypal",
        viaStudio: true,
        title: "Capture order",
        request: {
          method: "POST",
          path: "/v2/checkout/orders/8KX43819YH227641P/capture",
        },
        status: "422",
        statusLabel: "UNPROCESSABLE_ENTITY",
        outcome: "error",
        summary:
          "PayPal rejected the capture because this order was already captured. The application should read the order state before retrying, because a retry fails the same way.",
        evidenceLabel: "PayPal response and debug id",
        requestEvidence: {
          method: "POST",
          path: "/v2/checkout/orders/8KX43819YH227641P/capture",
          request_id: "capture_01JX9Y8EK",
        },
        responseEvidence: {
          status: 422,
          name: "UNPROCESSABLE_ENTITY",
          issue: "ORDER_ALREADY_CAPTURED",
          debug_id: "a3f6d7c98e214",
        },
        experience: "error",
        touches: [
          {
            kind: "Capture",
            to: "Not created",
            voice: "studio",
            tone: "red",
            absent: true,
          },
        ],
      },
      {
        id: "evt_no_webhook",
        at: 2400,
        from: "paypal",
        to: "studio",
        title: "No capture webhook",
        detail: "PAYMENT.CAPTURE.COMPLETED",
        outcome: "missing",
        summary:
          "No capture webhook was expected, because PayPal rejected the operation before creating a capture. Studio records the absence rather than leaving a gap.",
        evidenceLabel: "Explicitly absent after the failed capture",
        requestEvidence: {
          expected_event: "PAYMENT.CAPTURE.COMPLETED",
          observed: false,
        },
        experience: "error",
        touches: [
          {
            kind: "Webhook",
            to: "Not expected",
            voice: "studio",
            tone: "amber",
            absent: true,
          },
        ],
      },
    ],
    resources: [
      { kind: "Order", id: "8KX43819YH227641P", focusEvent: 2 },
      { kind: "Capture", focusEvent: 3 },
      { kind: "Webhook", focusEvent: 4 },
    ],
  },
  {
    id: "checkout-complete",
    label: "Checkout complete",
    title: "Checkout completed",
    description:
      "The customer approved the order, the capture completed, and the application accepted the signed webhook first time.",
    outcome: "Passed",
    events: [
      {
        id: "ok_checkout",
        at: 0,
        from: "customer",
        to: "app",
        title: "Checkout submitted",
        detail: "$84.00 USD",
        outcome: "success",
        summary: "The customer submitted the merchant checkout.",
        evidenceLabel: "Observed in the example storefront",
        requestEvidence: {
          action: "checkout.submit",
          amount: "84.00",
          currency: "USD",
        },
        experience: "connecting",
      },
      {
        id: "ok_create",
        at: 76,
        durationMs: 366,
        from: "app",
        to: "paypal",
        viaStudio: true,
        title: "Create order",
        request: { method: "POST", path: "/v2/checkout/orders" },
        status: "201",
        statusLabel: "CREATED",
        outcome: "success",
        summary:
          "The application created an order through Studio, which returned PayPal's approval URL to it.",
        evidenceLabel: "Order id in the response body",
        requestEvidence: {
          method: "POST",
          path: "/v2/checkout/orders",
          intent: "CAPTURE",
          mode: "sandbox",
        },
        responseEvidence: {
          status: 201,
          id: "5M751991GX735173K",
          state: "CREATED",
        },
        experience: "approval",
        touches: [{ kind: "Order", to: "CREATED", voice: "api", tone: "blue" }],
      },
      {
        id: "ok_approved",
        at: 1600,
        from: "customer",
        to: "paypal",
        title: "Buyer approved",
        detail: "APPROVED",
        outcome: "success",
        summary: "The buyer approved the order in PayPal's sandbox experience.",
        evidenceLabel: "Order state returned after approval",
        requestEvidence: {
          order_id: "5M751991GX735173K",
          state: "APPROVED",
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
      },
      {
        id: "ok_capture",
        at: 1900,
        durationMs: 400,
        from: "app",
        to: "paypal",
        viaStudio: true,
        title: "Capture order",
        request: {
          method: "POST",
          path: "/v2/checkout/orders/5M751991GX735173K/capture",
        },
        status: "201",
        statusLabel: "COMPLETED",
        outcome: "success",
        summary: "PayPal created a completed capture for the approved order.",
        evidenceLabel: "Capture id in the response body",
        requestEvidence: {
          method: "POST",
          path: "/v2/checkout/orders/5M751991GX735173K/capture",
        },
        responseEvidence: {
          status: 201,
          capture_id: "3GG279541U471931P",
          state: "COMPLETED",
        },
        experience: "processing",
        touches: [
          { kind: "Capture", to: "COMPLETED", voice: "api", tone: "green" },
          {
            kind: "Order",
            from: "APPROVED",
            to: "COMPLETED",
            voice: "api",
            tone: "green",
          },
        ],
      },
      {
        id: "ok_webhook",
        at: 2500,
        durationMs: 700,
        from: "paypal",
        to: "app",
        viaStudio: true,
        title: "Capture webhook delivered",
        detail: "PAYMENT.CAPTURE.COMPLETED",
        note: "Signature verified",
        status: "200",
        statusLabel: "OK",
        outcome: "success",
        summary:
          "Studio verified the webhook signature, linked the event to the recorded capture, and the application handler accepted it on its first attempt.",
        evidenceLabel: "Capture id in the webhook payload",
        requestEvidence: {
          event_id: "WH-8TU29700",
          resource_id: "3GG279541U471931P",
          transmission_id: "6f283e95",
          verification_status: "SUCCESS",
        },
        responseEvidence: { attempt: 1, status: 200, duration_ms: 184 },
        experience: "success",
        touches: [
          { kind: "Webhook", to: "Delivered", voice: "studio", tone: "green" },
        ],
      },
    ],
    resources: [
      { kind: "Order", id: "5M751991GX735173K", focusEvent: 3 },
      { kind: "Capture", id: "3GG279541U471931P", focusEvent: 3 },
      { kind: "Webhook", id: "WH-8TU29700", focusEvent: 4 },
    ],
  },
  {
    id: "webhook-retry",
    label: "Webhook retry",
    title: "Webhook recovered after retry",
    description:
      "The capture succeeded, the first delivery to the application failed, and Studio's retry 7.1 s later was accepted.",
    outcome: "Passed",
    events: [
      {
        id: "retry_capture",
        at: 0,
        durationMs: 384,
        from: "app",
        to: "paypal",
        viaStudio: true,
        title: "Capture order",
        request: {
          method: "POST",
          path: "/v2/checkout/orders/9AM32220SM224172D/capture",
        },
        status: "201",
        statusLabel: "COMPLETED",
        outcome: "success",
        summary: "PayPal created the capture for an already approved order.",
        evidenceLabel: "Capture id in the response body",
        requestEvidence: {
          order_id: "9AM32220SM224172D",
          request_id: "capture_01JXAZ",
        },
        responseEvidence: {
          status: 201,
          capture_id: "71E67601D88409222",
          state: "COMPLETED",
        },
        experience: "processing",
        touches: [
          { kind: "Capture", to: "COMPLETED", voice: "api", tone: "green" },
          {
            kind: "Order",
            from: "APPROVED",
            to: "COMPLETED",
            voice: "api",
            tone: "green",
          },
        ],
      },
      {
        id: "retry_attempt_1",
        at: 611,
        durationMs: 589,
        from: "paypal",
        to: "app",
        viaStudio: true,
        title: "Forward attempt 1",
        detail: "PAYMENT.CAPTURE.COMPLETED",
        note: "Signature verified",
        status: "500",
        statusLabel: "HANDLER_ERROR",
        outcome: "error",
        summary:
          "The application handler failed the first delivery, so Studio scheduled another attempt 7 s later. The event id does not change between attempts.",
        evidenceLabel: "Recorded handler response for attempt 1",
        requestEvidence: {
          event_id: "WH-4VR18421",
          attempt: 1,
          target: "localhost:3000/api/webhooks",
        },
        responseEvidence: {
          status: 500,
          duration_ms: 392,
          next_attempt_in_ms: 7000,
        },
        experience: "processing",
        touches: [
          { kind: "Webhook", to: "Retrying", voice: "studio", tone: "amber" },
        ],
      },
      {
        id: "retry_attempt_2",
        at: 8300,
        durationMs: 400,
        from: "paypal",
        to: "app",
        viaStudio: true,
        title: "Forward attempt 2",
        detail: "PAYMENT.CAPTURE.COMPLETED",
        note: "Same event id",
        status: "200",
        statusLabel: "OK",
        outcome: "success",
        summary:
          "Studio retried the same event against the same handler and it was accepted. No further retry is required.",
        evidenceLabel: "Event id and forwarding attempt number",
        requestEvidence: { event_id: "WH-4VR18421", attempt: 2 },
        responseEvidence: { status: 200, duration_ms: 241 },
        experience: "success",
        touches: [
          { kind: "Webhook", to: "Delivered", voice: "studio", tone: "green" },
        ],
      },
    ],
    resources: [
      { kind: "Order", id: "9AM32220SM224172D", focusEvent: 0 },
      { kind: "Capture", id: "71E67601D88409222", focusEvent: 0 },
      { kind: "Webhook", id: "WH-4VR18421", focusEvent: 2 },
    ],
  },
];

/**
 * The event a journey opens on: the first one that did not simply succeed,
 * because a developer opens a journey when something is broken. Falls back to
 * the last event for a journey where everything passed.
 */
export function openingEvent(events: readonly JourneyEvent[]): number {
  const failure = events.findIndex((event) => event.outcome !== "success");
  return failure === -1 ? events.length - 1 : failure;
}
