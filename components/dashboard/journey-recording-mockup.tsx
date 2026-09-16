"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AbsentIcon,
  CheckIcon,
  CrossIcon,
  formatElapsed,
  JourneyTrace,
  PlayIcon,
  ResourceMap,
  Storefront,
  TabStrip,
  TONE_CLASSES,
  type ExperienceState,
  type JourneyEvent,
  type JourneyResource,
  type Tone,
} from "@/components/dashboard/journey-visuals";
import { Button, ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { cn } from "@/lib/cn";
import {
  SAMPLE_CAPTURES,
  SAMPLE_EVENTS,
  SAMPLE_ORDERS,
} from "@/lib/sample-ids";

/**
 * Guided recording session, interaction prototype for issue #444.
 *
 * Nothing here reads Studio records. The three recordings below are the
 * fixture, and the "simulate" strip stands in for the activity stream the real
 * page subscribes to: in the product a step flips because the server
 * correlated recorded evidence, never because the developer pressed a button.
 *
 * Three decisions the fixture encodes, because they are the point of the
 * issue rather than decoration:
 *
 *   EVERY STEP IS SETTLED BY EVIDENCE OR NOT AT ALL. A step names the event
 *   that settles it (`settledBy`), so a step cannot be completed without a
 *   recorded request, response, resource state, webhook or handler attempt to
 *   point at. `{ by: "nothing" }` is the honest third answer: this recording
 *   can never settle that step.
 *
 *   WAITING NEVER DECAYS INTO FAILURE. The sandbox recording ends with a
 *   webhook that has not arrived. It stays "waiting" with delivery help, and
 *   the guide offers "Stop and save" rather than inventing a verdict.
 *
 *   SOURCE AND COVERAGE TRAVEL TOGETHER. The example store and Test Lab are
 *   labelled on the session strip, on the trace, and on the saved journey, and
 *   both say what they do not prove.
 */

type Stage = "empty" | "choose" | "recording" | "saved";

type SourceId = "app" | "example" | "testlab";

type StepState =
  "waiting" | "completed" | "failed" | "not-configured" | "not-expected";

/** The states a step can hold before, or instead of, evidence arriving. */
type PendingState = "waiting" | "not-configured" | "not-expected";

interface Source {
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

const SOURCES: readonly Source[] = [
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

const DEFAULT_SOURCE = SOURCES[0]!;

interface EvidenceField {
  name: string;
  value: string;
  /** PayPal's own values stay verbatim in mono. */
  mono?: boolean;
}

interface StepEvidence {
  label: string;
  fields: readonly EvidenceField[];
  /** The full redacted record behind the claim. */
  record?: { label: string; href: string };
  payload?: Record<string, unknown>;
}

/** A line the developer can copy: a proxy base URL, a forwarding target. */
interface Snippet {
  label: string;
  text: string;
}

interface StepHelp {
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
type Settles =
  { by: "session" } | { by: "event"; index: number } | { by: "nothing" };

interface GuideStep {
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

interface Recording {
  id: string;
  label: string;
  sessionId: string;
  mode: "Emulator" | "Sandbox";
  proxyBase: string;
  events: readonly JourneyEvent[];
  resources: readonly JourneyResource[];
  steps: readonly GuideStep[];
}

const PROXY_BASE = "http://127.0.0.1:2999/api/paypal";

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

const RECORDINGS: readonly Recording[] = [
  COMPLETE_RECORDING,
  DELAYED_RECORDING,
  REJECTED_RECORDING,
];

const DEFAULT_RECORDING = COMPLETE_RECORDING;

/** How fast the prototype pretends activity is arriving. */
const SIMULATION_STEP_MS = 1100;

const STORAGE_KEY = "studio.journeys.recording-prototype";

const STATE_COPY: Record<StepState, { label: string; tone: Tone }> = {
  completed: { label: "Completed", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  waiting: { label: "Waiting", tone: "blue" },
  "not-configured": { label: "Not configured", tone: "amber" },
  "not-expected": { label: "Not expected", tone: "zinc" },
};

function StepIcon({ state }: { state: StepState }) {
  if (state === "completed") return <CheckIcon />;
  if (state === "failed") return <CrossIcon />;
  if (state === "waiting")
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
        <circle
          cx="6"
          cy="6"
          r="4.25"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M6 3.5V6l1.75 1"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  return <AbsentIcon />;
}

/**
 * The state of a step, from evidence only. A step with `{ by: "event" }` whose
 * event has not been recorded yet keeps its pending state, and an event
 * recorded as missing settles the step as pending too: that is how "waiting"
 * and "not expected" stay distinguishable without a timer deciding.
 */
function stepState(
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

function StateBadge({ state }: { state: StepState }) {
  const copy = STATE_COPY[state];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
        TONE_CLASSES[copy.tone],
        state === "not-expected" || state === "not-configured"
          ? "border-dashed"
          : "",
      )}
    >
      <StepIcon state={state} />
      {copy.label}
    </span>
  );
}

function SnippetLine({ snippet }: { snippet: Snippet }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-black/30 p-2">
      <p className="text-[11px] text-zinc-400">{snippet.label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all font-mono text-xs text-zinc-200">
          {snippet.text}
        </code>
        <CopyButton
          text={snippet.text}
          label="Copy"
          ariaLabel={snippet.label}
        />
      </div>
    </div>
  );
}

function EvidenceBlock({ evidence }: { evidence: StepEvidence }) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-zinc-100">{evidence.label}</p>
        <span className="shrink-0 rounded border border-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
          Redacted
        </span>
      </div>
      <dl className="space-y-1.5 text-xs">
        {evidence.fields.map((field) => (
          <div key={field.name} className="flex justify-between gap-3">
            <dt className="shrink-0 text-zinc-400">{field.name}</dt>
            <dd
              className={cn(
                "min-w-0 break-all text-right text-zinc-200",
                field.mono ? "font-mono" : "",
              )}
            >
              {field.value}
            </dd>
          </div>
        ))}
      </dl>
      {evidence.record ? (
        <ButtonLink
          href={evidence.record.href}
          variant="ghost"
          size="sm"
          className="border border-zinc-700"
        >
          {evidence.record.label}
        </ButtonLink>
      ) : null}
      {evidence.payload ? (
        <details className="rounded-lg border border-zinc-800 bg-zinc-900/60">
          <summary className="cursor-pointer px-3 py-2 text-xs text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
            Recorded payload
          </summary>
          <pre
            tabIndex={0}
            aria-label="Recorded payload"
            className="max-h-48 overflow-auto border-t border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
          >
            <code>{JSON.stringify(evidence.payload, null, 2)}</code>
          </pre>
        </details>
      ) : null}
    </div>
  );
}

function HelpBlock({ help, tone }: { help: StepHelp; tone: Tone }) {
  return (
    <div className="space-y-3">
      <p
        className={cn(
          "rounded-lg border px-3 py-2 text-xs leading-5",
          TONE_CLASSES[tone],
        )}
      >
        {help.summary}
      </p>
      {help.action ? (
        help.action.external ? (
          <a
            href={help.action.href}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition-colors hover:border-zinc-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
          >
            {help.action.label}
          </a>
        ) : (
          <ButtonLink href={help.action.href} variant="primary" size="sm">
            {help.action.label}
          </ButtonLink>
        )
      ) : null}
      {help.snippet ? <SnippetLine snippet={help.snippet} /> : null}
      <ul className="space-y-2 text-xs leading-5 text-zinc-300">
        {help.steps.map((line) => (
          <li key={line} className="flex gap-2">
            <span
              aria-hidden
              className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-zinc-500"
            />
            <span className="min-w-0">{line}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The checklist: one row per step, its state, and the evidence in one line. */
function Checklist({
  recording,
  cursor,
  selectedStepId,
  onSelect,
}: {
  recording: Recording;
  cursor: number;
  selectedStepId: string;
  onSelect: (id: string) => void;
}) {
  return (
    <section
      aria-labelledby="checklist-title"
      className="flex min-w-0 flex-col rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 bg-zinc-900/70 px-4 py-3">
        <h2
          id="checklist-title"
          className="text-sm font-semibold text-zinc-100"
        >
          Checkout guide
        </h2>
        <p className="mt-0.5 text-[11px] text-zinc-400">
          Each step is checked from recorded evidence. Nothing here can be
          marked done by hand.
        </p>
      </div>
      {/* The stage is capped so the trace under it stays reachable without a
          long page scroll: nine steps are 670px unbounded, measured. */}
      <ol className="max-h-[23rem] divide-y divide-zinc-800/70 overflow-y-auto">
        {recording.steps.map((step, index) => {
          const state = stepState(step, recording, cursor);
          const selected = step.id === selectedStepId;
          const evidence =
            state === "failed" ? step.failure?.evidence : step.evidence;
          const settled = state === "completed" || state === "failed";
          const detail = settled
            ? evidence?.fields[0]
              ? `${evidence.fields[0].name}: ${evidence.fields[0].value}`
              : evidence?.label
            : step.pending.summary;
          return (
            <li key={step.id}>
              <Button
                variant="ghost"
                size="none"
                onClick={() => onSelect(step.id)}
                aria-pressed={selected}
                className={cn(
                  "flex w-full flex-col items-start justify-start gap-1 px-4 py-3 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                  selected
                    ? "bg-zinc-900 ring-2 ring-inset ring-blue-500/70"
                    : "hover:bg-zinc-900/60",
                )}
              >
                <span className="flex w-full items-start justify-between gap-2">
                  <span className="flex min-w-0 gap-2">
                    <span className="mt-0.5 text-[11px] tabular-nums text-zinc-500">
                      {index + 1}
                    </span>
                    <span className="min-w-0 text-xs font-semibold text-zinc-100">
                      {step.title}
                    </span>
                  </span>
                  <StateBadge state={state} />
                </span>
                {detail ? (
                  <span
                    className={cn(
                      "w-full min-w-0 break-words pl-5 text-[11px] leading-4",
                      settled ? "text-zinc-400" : "text-zinc-300",
                    )}
                  >
                    {detail}
                  </span>
                ) : null}
              </Button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Summary first, then the evidence or the way out of a waiting step. */
function StepPanel({
  step,
  state,
  position,
  total,
}: {
  step: GuideStep;
  state: StepState;
  position: number;
  total: number;
}) {
  const evidence =
    state === "failed" ? step.failure?.evidence : (step.evidence ?? undefined);
  const settled = state === "completed" || state === "failed";
  const help = state === "failed" ? step.failure : step.pending;

  return (
    <section
      aria-labelledby="step-title"
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 p-4">
        <p className="text-[11px] font-medium text-zinc-400">
          Step {position} of {total}
        </p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <h2
            id="step-title"
            className="min-w-0 text-sm font-semibold text-zinc-100"
          >
            {step.title}
          </h2>
          <StateBadge state={state} />
        </div>
      </div>
      <div className="space-y-4 p-4">
        <div className="rounded-lg border border-blue-900/50 bg-blue-950/20 p-3">
          <p className="text-xs font-semibold text-blue-300">
            Why this step matters
          </p>
          <p className="mt-1 text-xs leading-5 text-blue-200/80">{step.why}</p>
        </div>
        {settled && evidence ? <EvidenceBlock evidence={evidence} /> : null}
        {state === "failed" && step.failure ? (
          <HelpBlock help={step.failure} tone="red" />
        ) : null}
        {!settled && help ? (
          <HelpBlock help={help} tone={STATE_COPY[state].tone} />
        ) : null}
        {settled && evidence ? (
          <p className="border-t border-zinc-800 pt-3 text-[11px] leading-5 text-zinc-400">
            Matched on explicit request, response, resource, webhook, and
            handler values only. No amount, timestamp, or id-shape matching.
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** The empty Journeys page: what a fresh installation opens on. */
function EmptyJourneys({
  onRecord,
  onExample,
}: {
  onRecord: () => void;
  onExample: () => void;
}) {
  return (
    <section
      aria-labelledby="empty-title"
      className="rounded-xl border border-zinc-800 bg-zinc-900 px-6 py-10 text-center"
    >
      <h2 id="empty-title" className="text-base font-semibold text-zinc-50">
        No journeys recorded yet
      </h2>
      <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-zinc-400">
        A journey is one recorded checkout: the calls your application made, the
        PayPal resources they created, the webhook that followed, and what your
        handler did with it. Record one to see your own checkout end to end.
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
        <Button variant="primary" size="md" onClick={onRecord}>
          Record a journey
        </Button>
        <ButtonLink href="/dashboard/connect" variant="default" size="md">
          Connect your app
        </ButtonLink>
        <Button variant="ghost" size="md" onClick={onExample}>
          Try the example store
        </Button>
      </div>
      <p className="mx-auto mt-6 max-w-xl text-[11px] leading-5 text-zinc-400">
        The example store is a bundled application. Its recordings are labelled
        as examples and are never listed as your own history.
      </p>
    </section>
  );
}

function SourceChooser({
  sourceId,
  onSource,
  recordingId,
  onStart,
  onBack,
}: {
  sourceId: SourceId;
  onSource: (id: SourceId) => void;
  recordingId: string;
  onStart: () => void;
  onBack: () => void;
}) {
  const recording =
    RECORDINGS.find((candidate) => candidate.id === recordingId) ??
    DEFAULT_RECORDING;

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <fieldset>
        <legend className="text-sm font-semibold text-zinc-100">
          What should Studio watch?
        </legend>
        <p className="mt-1 text-xs text-zinc-400">
          Only the first option proves your own checkout UI. The other two are
          labelled for what they are wherever they appear.
        </p>
        <div className="mt-4 grid gap-3 lg:grid-cols-3">
          {SOURCES.map((source) => {
            const selected = source.id === sourceId;
            return (
              <label
                key={source.id}
                className={cn(
                  "flex cursor-pointer flex-col gap-2 rounded-xl border p-3 transition-colors",
                  selected
                    ? "border-blue-700 bg-blue-950/20"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700",
                )}
              >
                <span className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="journey-source"
                    value={source.id}
                    checked={selected}
                    onChange={() => onSource(source.id)}
                    className="mt-0.5 accent-blue-500"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-zinc-100">
                      {source.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-zinc-400">
                      {source.recommendation}
                    </span>
                  </span>
                </span>
                <span
                  className={cn(
                    "inline-flex w-fit rounded border px-1.5 py-0.5 text-[11px]",
                    TONE_CLASSES[source.coverageTone],
                  )}
                >
                  {source.coverage}
                </span>
                <span className="text-[11px] leading-5 text-zinc-400">
                  {source.description}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
        <p className="text-[11px] text-zinc-400">
          Studio will record against{" "}
          {recording.mode === "Emulator"
            ? "the local emulator"
            : "PayPal sandbox"}
          . Sandbox journeys can contain delayed or missing evidence, and the
          guide keeps those gaps visible.
        </p>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="md" onClick={onBack}>
            Back to journeys
          </Button>
          <Button variant="primary" size="md" onClick={onStart}>
            Start recording
          </Button>
        </div>
      </div>
    </section>
  );
}

/**
 * How the recording is labelled once it is saved. A capture that PayPal
 * rejected is a finished journey with a failure in it, not an unfinished one:
 * conflating the two is how a developer reads "incomplete" and goes looking
 * for evidence that was never due.
 */
type SavedOutcome = "complete" | "failed" | "incomplete";

function SavedJourney({
  recording,
  source,
  outcome,
  completedCount,
  failedStep,
  onRecordAnother,
}: {
  recording: Recording;
  source: Source;
  outcome: SavedOutcome;
  completedCount: number;
  failedStep?: { title: string; position: number };
  onRecordAnother: () => void;
}) {
  const total = recording.steps.length;
  const tone: Tone =
    outcome === "complete" ? "green" : outcome === "failed" ? "red" : "amber";
  const heading =
    outcome === "complete"
      ? "Journey saved"
      : outcome === "failed"
        ? "Journey saved with a failure"
        : "Incomplete journey saved";
  const summary =
    outcome === "complete"
      ? `All ${total} steps were checked from recorded evidence. The journey is now immutable history.`
      : outcome === "failed"
        ? `Every step is settled and step ${failedStep?.position} failed: ${failedStep?.title}. The failure and its evidence are kept rather than hidden.`
        : `Stopped with ${completedCount} of ${total} steps checked. It is stored and labelled incomplete, so it never reads as a finished checkout.`;
  const chip =
    outcome === "complete"
      ? "Complete"
      : outcome === "failed"
        ? `Failed at step ${failedStep?.position} of ${total}`
        : `Incomplete: ${completedCount} of ${total}`;

  return (
    <section
      aria-labelledby="saved-title"
      className={cn(
        "rounded-xl border-y border-r border-l-2 border-zinc-800 bg-zinc-900 p-4",
        tone === "green"
          ? "border-l-green-700"
          : tone === "red"
            ? "border-l-red-700"
            : "border-l-amber-600",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="saved-title" className="text-base font-semibold text-zinc-50">
            {heading}
          </h2>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-zinc-400">
            {summary}
          </p>
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full border px-3 py-1 text-xs font-semibold",
            TONE_CLASSES[tone],
          )}
        >
          {chip}
        </span>
      </div>
      <dl className="mt-4 grid gap-3 border-t border-zinc-800 pt-4 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-zinc-400">Recording</dt>
          <dd className="mt-0.5 font-mono text-zinc-200">
            {recording.sessionId}
          </dd>
        </div>
        <div>
          <dt className="text-zinc-400">Source</dt>
          <dd className="mt-0.5 text-zinc-200">{source.badge}</dd>
        </div>
        <div>
          <dt className="text-zinc-400">Coverage</dt>
          <dd className="mt-0.5 text-zinc-200">{source.coverage}</dd>
        </div>
      </dl>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <ButtonLink href="/dashboard/journeys" variant="primary" size="md">
          Open journey
        </ButtonLink>
        <Button variant="ghost" size="md" onClick={onRecordAnother}>
          Record another
        </Button>
      </div>
      <p className="mt-3 text-[11px] leading-5 text-zinc-400">
        In the product this opens the saved journey at /dashboard/journeys/
        {recording.sessionId}. In this prototype the button opens the journey
        inspector from issue #356.
      </p>
    </section>
  );
}

type SecondRoot = "none" | "offered" | "kept" | "switched";

/** What Studio persists so a refresh resumes rather than restarts. */
interface StoredSession {
  stage: Stage;
  sourceId: SourceId;
  recordingId: string;
  cursor: number;
  secondRoot: SecondRoot;
}

const STAGES: readonly Stage[] = ["empty", "choose", "recording", "saved"];

const SECOND_ROOTS: readonly SecondRoot[] = [
  "none",
  "offered",
  "kept",
  "switched",
];

/** Narrow whatever is in storage: a hand-edited value must not crash the page. */
function readStored(raw: string): StoredSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  const stage = STAGES.find((value) => value === candidate.stage);
  const source = SOURCES.find((value) => value.id === candidate.sourceId);
  const recording = RECORDINGS.find(
    (value) => value.id === candidate.recordingId,
  );
  const secondRoot = SECOND_ROOTS.find(
    (value) => value === candidate.secondRoot,
  );
  const cursor = candidate.cursor;
  if (!stage || !source || !recording || !secondRoot) return null;
  if (typeof cursor !== "number" || !Number.isInteger(cursor)) return null;
  return {
    stage,
    sourceId: source.id,
    recordingId: recording.id,
    cursor: Math.min(Math.max(cursor, -1), recording.events.length - 1),
    secondRoot,
  };
}
const SESSION_DEFAULT: StoredSession = {
  stage: "empty",
  sourceId: DEFAULT_SOURCE.id,
  recordingId: DEFAULT_RECORDING.id,
  cursor: -1,
  secondRoot: "none",
};
/**
 * The session is persisted in localStorage so a reload resumes the recording
 * instead of restarting the guide, which is one of the issue's acceptance
 * criteria. The product will hold this server side against the
 * recording-session id; the mechanism differs, the behavior does not.
 *
 * Reading it is deferred to a queued callback after mount rather than done
 * during render, because the server render has no storage and a value read
 * during hydration would not match it. `useSyncExternalStore` is the
 * documented alternative and was tried first: on React 19.2 the hydrating
 * render keeps the server snapshot, and neither an inline nor a timer-queued
 * notification from `subscribe` made React re-read the client snapshot, so a
 * restored session stayed invisible until an unrelated store event arrived.
 * Measured on this page, not assumed.
 *
 * `null` therefore means "not read yet" and renders a restoring notice, which
 * keeps it distinct from "nothing stored" flashing the empty state over a
 * live recording.
 */
function restoreSession(): StoredSession {
  const raw = window.localStorage.getItem(STORAGE_KEY);
  return (raw ? readStored(raw) : null) ?? SESSION_DEFAULT;
}

export function JourneyRecordingMockup() {
  const [stored, setStored] = useState<StoredSession | null>(null);
  const restoring = stored === null;
  const session = stored ?? SESSION_DEFAULT;

  useEffect(() => {
    /* Queued, so the state change lands after the commit rather than inside
       it: a synchronous setState here is a cascading render. */
    queueMicrotask(() => setStored(restoreSession()));
  }, []);
  const { stage, sourceId, recordingId, cursor, secondRoot } = session;
  /* Selection and the simulate timer are this tab's business, so they stay in
     component state: a reload should resume the recording, not the cursor the
     developer happened to be reading. */
  const [selectedStepId, setSelectedStepId] = useState(
    DEFAULT_RECORDING.steps[0]!.id,
  );
  const [simulating, setSimulating] = useState(false);
  /* A recording this tab started is not a resumed one, which is how the
     resume notice stays honest without persisting a flag. */
  const [startedHere, setStartedHere] = useState(false);

  const recording =
    RECORDINGS.find((candidate) => candidate.id === recordingId) ??
    DEFAULT_RECORDING;
  const source =
    SOURCES.find((candidate) => candidate.id === sourceId) ?? DEFAULT_SOURCE;
  const lastIndex = recording.events.length - 1;
  const resumed = stage === "recording" && !startedHere;

  const update = useCallback(
    (patch: Partial<StoredSession>) => {
      const next = { ...session, ...patch };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      setStored(next);
    },
    [session],
  );

  useEffect(() => {
    if (!simulating || stage !== "recording" || cursor >= lastIndex) return;
    const timer = window.setTimeout(() => {
      const next = Math.min(lastIndex, cursor + 1);
      update({ cursor: next });
      if (next >= lastIndex) setSimulating(false);
    }, SIMULATION_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [cursor, lastIndex, simulating, stage, update]);

  const selectedStep =
    recording.steps.find((step) => step.id === selectedStepId) ??
    recording.steps[0]!;
  const selectedState = stepState(selectedStep, recording, cursor);
  const selectedPosition =
    recording.steps.findIndex((step) => step.id === selectedStep.id) + 1;
  /* The trace row the selected step points at, or -1 when its evidence has
     not arrived: a waiting step highlights nothing rather than a guess. */
  const focusIndex =
    selectedStep.settledBy.by === "event" &&
    selectedStep.settledBy.index <= cursor
      ? selectedStep.settledBy.index
      : -1;
  const reachedEvents = recording.events.slice(0, cursor + 1);
  const latestEvent = recording.events[cursor];
  const elapsedMs = latestEvent
    ? latestEvent.at + (latestEvent.durationMs ?? 0)
    : 0;
  const selectedKinds = new Set(
    (recording.events[focusIndex]?.touches ?? []).map((touch) => touch.kind),
  );
  const states = recording.steps.map((step) =>
    stepState(step, recording, cursor),
  );
  const completedCount = states.filter((state) => state === "completed").length;
  const failedCount = states.filter((state) => state === "failed").length;
  const failedIndex = states.findIndex((state) => state === "failed");
  const failedStep =
    failedIndex === -1
      ? undefined
      : {
          title: recording.steps[failedIndex]!.title,
          position: failedIndex + 1,
        };
  const waitingIndex = states.findIndex((state) => state === "waiting");
  const waitingStep =
    waitingIndex === -1 ? undefined : recording.steps[waitingIndex];
  const settledAll = waitingIndex === -1;
  /* Derived rather than stored, so the saved view stays consistent with the
     evidence the recording actually holds. */
  const outcome: SavedOutcome = !settledAll
    ? "incomplete"
    : failedIndex === -1
      ? "complete"
      : "failed";
  const experience: ExperienceState =
    recording.events[cursor]?.experience ?? "checkout";

  function startRecording(nextSource?: SourceId) {
    update({
      stage: "recording",
      cursor: -1,
      secondRoot: "none",
      ...(nextSource ? { sourceId: nextSource } : {}),
    });
    setSelectedStepId(recording.steps[0]!.id);
    setStartedHere(true);
    setSimulating(true);
  }

  function chooseRecording(nextId: string) {
    const next =
      RECORDINGS.find((candidate) => candidate.id === nextId) ??
      DEFAULT_RECORDING;
    update({ recordingId: next.id, cursor: -1, secondRoot: "none" });
    setSelectedStepId(next.steps[0]!.id);
    setSimulating(false);
  }

  function stopRecording() {
    setSimulating(false);
    update({ stage: "saved" });
  }

  /* The way out that is not a save. Without it an open session is a trap: the
     stage is persisted, so a developer who started a recording never saw the
     empty state or its Record a journey action again, in this tab or any
     other. In the product this discards recorded evidence, so it needs a
     confirm step there; here it only drops the fixture's cursor. */
  function discardRecording() {
    setSimulating(false);
    setStartedHere(false);
    update({ stage: "empty", cursor: -1, secondRoot: "none" });
  }

  function selectTraceRow(index: number) {
    const step = recording.steps.find(
      (candidate) =>
        candidate.settledBy.by === "event" &&
        candidate.settledBy.index === index,
    );
    if (step) setSelectedStepId(step.id);
  }

  const status = resumed
    ? "Session resumed"
    : stage === "recording"
      ? simulating
        ? "Recording"
        : "Recording, idle"
      : "Saved";

  return (
    <div className="flex flex-col gap-4 p-4 sm:p-6">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold text-zinc-50">
            Record a journey
          </h1>
          <span className="rounded-full border border-violet-800/60 bg-violet-950/30 px-2 py-0.5 text-[11px] font-medium text-violet-300">
            UI prototype
          </span>
        </div>
        <p className="mt-1 max-w-3xl text-sm text-zinc-400">
          A live recording session: Studio watches its own activity and checks
          each step off from the evidence it recorded, so the guide never asks
          you to confirm what it cannot see.
        </p>
      </header>

      <section
        aria-label="Prototype controls"
        className="flex flex-col gap-3 rounded-xl border border-dashed border-violet-900/60 bg-violet-950/10 p-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <div className="min-w-0">
          <p className="text-[11px] font-semibold text-violet-300">
            Prototype: which recording to replay
          </p>
          <p className="mt-0.5 text-[11px] leading-5 text-zinc-400">
            The product has no play control. These buttons stand in for activity
            arriving from your application, which is what flips a step in the
            real page.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <TabStrip
            items={RECORDINGS.map((candidate) => ({
              value: candidate.id,
              label: candidate.label,
            }))}
            value={recording.id}
            onChange={chooseRecording}
            label="Prototype recordings"
            panelId="recording-stage"
            className="flex min-w-0 gap-1 overflow-x-auto"
            tabClassName={(selected) =>
              cn(
                "whitespace-nowrap rounded-lg px-3 py-2 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                selected
                  ? "bg-zinc-700 text-zinc-50"
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200",
              )
            }
          />
          <div className="flex items-center gap-1.5">
            <Button
              size="md"
              variant="ghost"
              onClick={() => {
                setSimulating(false);
                update({ cursor: Math.min(lastIndex, cursor + 1) });
              }}
              disabled={stage !== "recording" || cursor >= lastIndex}
            >
              Step
            </Button>
            <Button
              size="md"
              variant="default"
              onClick={() => setSimulating((current) => !current)}
              disabled={stage !== "recording" || cursor >= lastIndex}
            >
              <PlayIcon playing={simulating} />
              {simulating ? "Pause" : "Simulate"}
            </Button>
            <Button
              size="md"
              variant="ghost"
              onClick={() =>
                update({
                  secondRoot: secondRoot === "none" ? "offered" : "none",
                })
              }
              disabled={stage !== "recording"}
            >
              Second checkout
            </Button>
          </div>
        </div>
      </section>

      {/* One panel for every stage, because the prototype tabs point at it:
          an aria-controls naming an element that only exists mid-recording is
          a dangling reference, which axe reports as critical. */}
      <div
        id="recording-stage"
        role="tabpanel"
        aria-labelledby={`recording-stage-tab-${recording.id}`}
        className="flex min-w-0 flex-col gap-4"
      >
        {restoring ? (
          <p
            role="status"
            className="rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-6 text-center text-xs text-zinc-300"
          >
            Restoring your recording session.
          </p>
        ) : null}

        {!restoring && stage === "empty" ? (
          <EmptyJourneys
            onRecord={() => update({ stage: "choose" })}
            onExample={() => startRecording("example")}
          />
        ) : null}

        {!restoring && stage === "choose" ? (
          <SourceChooser
            sourceId={sourceId}
            onSource={(next) => update({ sourceId: next })}
            recordingId={recording.id}
            onStart={() => startRecording()}
            onBack={() => update({ stage: "empty" })}
          />
        ) : null}

        {!restoring && stage === "saved" ? (
          <SavedJourney
            recording={recording}
            source={source}
            outcome={outcome}
            completedCount={completedCount}
            {...(failedStep ? { failedStep } : {})}
            onRecordAnother={() => update({ stage: "choose" })}
          />
        ) : null}

        {!restoring && stage === "recording" ? (
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold",
                    TONE_CLASSES[simulating ? "red" : "blue"],
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "h-2 w-2 rounded-full",
                      simulating
                        ? "animate-pulse bg-red-400 motion-reduce:animate-none"
                        : "bg-blue-400",
                    )}
                  />
                  {status}
                </span>
                <span className="font-mono text-xs text-zinc-400">
                  {recording.sessionId}
                </span>
                <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {source.badge}
                </span>
                <span
                  className={cn(
                    "rounded border px-1.5 py-0.5 text-[11px]",
                    TONE_CLASSES[source.coverageTone],
                  )}
                >
                  {source.coverage}
                </span>
                <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {recording.mode}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs tabular-nums text-zinc-400">
                  {completedCount} of {recording.steps.length} steps checked
                  {failedCount > 0 ? `, ${failedCount} failed` : ""} ·{" "}
                  {formatElapsed(elapsedMs)}
                </p>
                <Button
                  variant="ghost"
                  size="md"
                  onClick={discardRecording}
                  className="border border-zinc-700"
                >
                  Discard recording
                </Button>
                <Button variant="primary" size="md" onClick={stopRecording}>
                  Stop and save
                </Button>
              </div>
            </div>

            {resumed ? (
              <p className="rounded-xl border border-blue-900/60 bg-blue-950/20 px-4 py-2.5 text-xs leading-5 text-blue-200">
                This session was restored after a reload. Every step already
                checked stays checked, because the evidence behind it is stored
                with the recording rather than in this page.
              </p>
            ) : null}

            {waitingStep ? (
              <p className="text-xs leading-5 text-zinc-400">
                Waiting for:{" "}
                <span className="text-zinc-200">{waitingStep.title}</span>.{" "}
                {waitingStep.pending.summary}
              </p>
            ) : settledAll ? (
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3",
                  TONE_CLASSES[outcome === "failed" ? "red" : "green"],
                )}
              >
                <p className="min-w-0 text-xs leading-5">
                  {outcome === "failed"
                    ? `Every step is settled and step ${failedStep?.position} failed. Save the journey to keep the failure and its evidence.`
                    : "Every step is checked from recorded evidence. Save the journey to keep it as history."}
                </p>
                <Button variant="primary" size="md" onClick={stopRecording}>
                  Open saved journey
                </Button>
              </div>
            ) : null}

            {secondRoot === "offered" ? (
              <div
                role="alert"
                className="rounded-xl border border-amber-800/70 bg-amber-950/20 p-4"
              >
                <p className="text-xs font-semibold text-amber-200">
                  Another checkout started while this one was recording
                </p>
                <p className="mt-1 max-w-3xl text-xs leading-5 text-amber-100/80">
                  A second create order request arrived from 127.0.0.1 and does
                  not name this recording&apos;s order. Studio will not merge
                  two checkouts, so this one keeps its focus until you say
                  otherwise.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => update({ secondRoot: "switched" })}
                  >
                    Switch focus to the new checkout
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="border border-amber-800/70"
                    onClick={() => update({ secondRoot: "kept" })}
                  >
                    Keep it as a separate journey
                  </Button>
                </div>
              </div>
            ) : null}

            {secondRoot === "kept" || secondRoot === "switched" ? (
              <p className="rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-2.5 text-xs leading-5 text-zinc-300">
                {secondRoot === "kept"
                  ? "The second checkout is recording as its own journey. Neither recording borrows evidence from the other."
                  : "Focus moved to the new checkout. The first one was preserved as its own journey, with the steps it had already checked."}
              </p>
            ) : null}

            <p aria-live="polite" role="status" className="sr-only">
              {`${completedCount} of ${recording.steps.length} steps checked. ${
                waitingStep
                  ? `Waiting for ${waitingStep.title}.`
                  : "No step is waiting."
              }`}
            </p>

            <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[13rem_minmax(0,1fr)_20rem]">
              <div className="flex min-w-0 flex-col gap-4">
                <Storefront state={experience} />
                <ResourceMap
                  resources={recording.resources}
                  events={reachedEvents}
                  cursor={cursor}
                  selectedKinds={selectedKinds}
                  onSelect={selectTraceRow}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-4">
                <Checklist
                  recording={recording}
                  cursor={cursor}
                  selectedStepId={selectedStep.id}
                  onSelect={setSelectedStepId}
                />
                <JourneyTrace
                  events={reachedEvents}
                  cursor={cursor}
                  playing={simulating}
                  selectedIndex={focusIndex}
                  selectedKinds={selectedKinds}
                  onSelect={selectTraceRow}
                  caption={source.traceCaption}
                  emptyLabel="Nothing recorded yet. The first request your application sends through Studio's proxy starts this trace."
                  listClassName="max-h-[19rem]"
                />
              </div>
              <aside
                aria-label="Selected step"
                className="lg:col-span-2 xl:sticky xl:top-4 xl:col-span-1"
              >
                <StepPanel
                  key={selectedStep.id}
                  step={selectedStep}
                  state={selectedState}
                  position={selectedPosition}
                  total={recording.steps.length}
                />
              </aside>
            </div>
          </div>
        ) : null}
      </div>

      <p className="text-center text-[11px] text-zinc-400">
        Prototype data only. This branch defines the interaction for issue #444
        and does not read Studio&apos;s activity stream, proxy records, or
        webhook store yet.
      </p>
    </div>
  );
}
