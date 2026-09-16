"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

type LaneId =
  "customer" | "application" | "studio" | "paypal" | "relay" | "handler";

type StepOutcome = "success" | "error" | "missing";
type ExperienceState =
  "checkout" | "connecting" | "approval" | "processing" | "success" | "error";
type Tone = "green" | "red" | "amber" | "blue" | "zinc";

interface TraceStep {
  id: string;
  time: string;
  from: LaneId;
  to: LaneId;
  title: string;
  meta: string;
  outcome: StepOutcome;
  summary: string;
  evidenceLabel: string;
  evidence: Record<string, unknown>;
  experience: ExperienceState;
}

interface ResourceState {
  at: number;
  label: string;
  tone: Tone;
}

interface TraceResource {
  kind: string;
  id: string;
  focusStep: number;
  states: ResourceState[];
}

interface Scenario {
  id: string;
  label: string;
  title: string;
  description: string;
  duration: string;
  outcome: "Passed" | "Failed";
  steps: TraceStep[];
  resources: TraceResource[];
}

const LANES: ReadonlyArray<{ id: LaneId; label: string; short: string }> = [
  { id: "customer", label: "Customer", short: "CU" },
  { id: "application", label: "Application", short: "AP" },
  { id: "studio", label: "Studio", short: "ST" },
  { id: "paypal", label: "PayPal", short: "PP" },
  { id: "relay", label: "Webhook relay", short: "WH" },
  { id: "handler", label: "App handler", short: "HD" },
];

const SCENARIOS: readonly Scenario[] = [
  {
    id: "capture-failed",
    label: "Capture failed",
    title: "Checkout capture failed",
    description:
      "The buyer approved the order, but PayPal rejected the capture because the order had already been captured.",
    duration: "2.4 s",
    outcome: "Failed",
    steps: [
      {
        id: "evt_checkout",
        time: "0 ms",
        from: "customer",
        to: "application",
        title: "Checkout submitted",
        meta: "$84.00 USD",
        outcome: "success",
        summary: "The customer submitted the merchant checkout.",
        evidenceLabel: "Observed in the example storefront",
        evidence: {
          action: "checkout.submit",
          amount: "84.00",
          currency: "USD",
        },
        experience: "connecting",
      },
      {
        id: "evt_create",
        time: "84 ms",
        from: "application",
        to: "studio",
        title: "Create order",
        meta: "POST /v2/checkout/orders",
        outcome: "success",
        summary:
          "The application sent an Orders v2 create request through Studio's recording proxy.",
        evidenceLabel: "Recorded request path",
        evidence: {
          method: "POST",
          path: "/v2/checkout/orders",
          request_id: "checkout_01JX9Y7H3",
          intent: "CAPTURE",
        },
        experience: "connecting",
      },
      {
        id: "evt_forward",
        time: "106 ms",
        from: "studio",
        to: "paypal",
        title: "Forwarded to sandbox",
        meta: "Authorization redacted",
        outcome: "success",
        summary:
          "Studio forwarded the request to PayPal's sandbox and measured the round trip.",
        evidenceLabel: "Recorded proxy target",
        evidence: { target: "api-m.sandbox.paypal.com", mode: "sandbox" },
        experience: "connecting",
      },
      {
        id: "evt_order",
        time: "487 ms",
        from: "paypal",
        to: "studio",
        title: "Order created",
        meta: "201 CREATED",
        outcome: "success",
        summary:
          "PayPal created the order and returned the approval relationship.",
        evidenceLabel: "Order id in the response body",
        evidence: {
          status: 201,
          id: "8KX43819YH227641P",
          state: "CREATED",
          debug_id: "d88a12ce0f51f",
        },
        experience: "connecting",
      },
      {
        id: "evt_approval_url",
        time: "501 ms",
        from: "studio",
        to: "application",
        title: "Approval URL returned",
        meta: "Order 8KX...641P",
        outcome: "success",
        summary:
          "Studio returned PayPal's approval URL to the merchant application.",
        evidenceLabel: "Order id in the response body",
        evidence: {
          rel: "approve",
          order_id: "8KX43819YH227641P",
          href: "https://www.sandbox.paypal.com/checkoutnow",
        },
        experience: "approval",
      },
      {
        id: "evt_approved",
        time: "1.8 s",
        from: "customer",
        to: "paypal",
        title: "Buyer approved",
        meta: "APPROVED",
        outcome: "success",
        summary: "The buyer approved the order in PayPal's sandbox experience.",
        evidenceLabel: "Order state returned after approval",
        evidence: { order_id: "8KX43819YH227641P", state: "APPROVED" },
        experience: "processing",
      },
      {
        id: "evt_capture",
        time: "2.1 s",
        from: "application",
        to: "studio",
        title: "Capture order",
        meta: "POST /capture",
        outcome: "success",
        summary: "The application asked Studio to capture the approved order.",
        evidenceLabel: "Order id in the request path",
        evidence: {
          method: "POST",
          path: "/v2/checkout/orders/8KX43819YH227641P/capture",
          request_id: "capture_01JX9Y8EK",
        },
        experience: "processing",
      },
      {
        id: "evt_capture_error",
        time: "2.4 s",
        from: "paypal",
        to: "studio",
        title: "Capture rejected",
        meta: "422 UNPROCESSABLE_ENTITY",
        outcome: "error",
        summary:
          "PayPal rejected the capture because this order was already captured. The application should not retry this operation without reading the order state.",
        evidenceLabel: "PayPal response and debug id",
        evidence: {
          status: 422,
          name: "UNPROCESSABLE_ENTITY",
          issue: "ORDER_ALREADY_CAPTURED",
          debug_id: "a3f6d7c98e214",
        },
        experience: "error",
      },
      {
        id: "evt_no_webhook",
        time: "2.4 s",
        from: "paypal",
        to: "relay",
        title: "No webhook created",
        meta: "Capture did not change state",
        outcome: "missing",
        summary:
          "No payment capture webhook was expected because PayPal rejected the operation before creating a new capture.",
        evidenceLabel: "Explicitly absent after the failed capture",
        evidence: {
          expected_event: "PAYMENT.CAPTURE.COMPLETED",
          observed: false,
        },
        experience: "error",
      },
    ],
    resources: [
      {
        kind: "Order",
        id: "8KX43819YH227641P",
        focusStep: 5,
        states: [
          { at: 3, label: "CREATED", tone: "blue" },
          { at: 5, label: "APPROVED", tone: "green" },
        ],
      },
      {
        kind: "Capture",
        id: "Not created",
        focusStep: 7,
        states: [{ at: 7, label: "REJECTED", tone: "red" }],
      },
      {
        kind: "Webhook",
        id: "No event id",
        focusStep: 8,
        states: [{ at: 8, label: "NOT EXPECTED", tone: "amber" }],
      },
    ],
  },
  {
    id: "checkout-complete",
    label: "Checkout complete",
    title: "Checkout completed",
    description:
      "The customer approved the order, the capture completed, and the application accepted the signed webhook.",
    duration: "3.2 s",
    outcome: "Passed",
    steps: [
      {
        id: "ok_checkout",
        time: "0 ms",
        from: "customer",
        to: "application",
        title: "Checkout submitted",
        meta: "$84.00 USD",
        outcome: "success",
        summary: "The customer submitted the merchant checkout.",
        evidenceLabel: "Observed in the example storefront",
        evidence: {
          action: "checkout.submit",
          amount: "84.00",
          currency: "USD",
        },
        experience: "connecting",
      },
      {
        id: "ok_create",
        time: "76 ms",
        from: "application",
        to: "studio",
        title: "Create order",
        meta: "POST /v2/checkout/orders",
        outcome: "success",
        summary: "The application sent an order create request through Studio.",
        evidenceLabel: "Recorded request path",
        evidence: {
          method: "POST",
          path: "/v2/checkout/orders",
          intent: "CAPTURE",
        },
        experience: "connecting",
      },
      {
        id: "ok_order",
        time: "442 ms",
        from: "paypal",
        to: "studio",
        title: "Order created",
        meta: "201 CREATED",
        outcome: "success",
        summary: "PayPal created an order and returned an approval URL.",
        evidenceLabel: "Order id in the response body",
        evidence: { status: 201, id: "5M751991GX735173K", state: "CREATED" },
        experience: "approval",
      },
      {
        id: "ok_approved",
        time: "1.6 s",
        from: "customer",
        to: "paypal",
        title: "Buyer approved",
        meta: "APPROVED",
        outcome: "success",
        summary: "The buyer approved the order in PayPal's sandbox experience.",
        evidenceLabel: "Order state returned after approval",
        evidence: { order_id: "5M751991GX735173K", state: "APPROVED" },
        experience: "processing",
      },
      {
        id: "ok_capture",
        time: "1.9 s",
        from: "application",
        to: "studio",
        title: "Capture order",
        meta: "POST /capture",
        outcome: "success",
        summary: "The application asked Studio to capture the approved order.",
        evidenceLabel: "Order id in the request path",
        evidence: { path: "/v2/checkout/orders/5M751991GX735173K/capture" },
        experience: "processing",
      },
      {
        id: "ok_captured",
        time: "2.3 s",
        from: "paypal",
        to: "studio",
        title: "Capture completed",
        meta: "201 COMPLETED",
        outcome: "success",
        summary: "PayPal created a completed capture for the order.",
        evidenceLabel: "Capture id in the response body",
        evidence: {
          status: 201,
          capture_id: "3GG279541U471931P",
          state: "COMPLETED",
        },
        experience: "processing",
      },
      {
        id: "ok_webhook",
        time: "2.5 s",
        from: "paypal",
        to: "relay",
        title: "Webhook received",
        meta: "PAYMENT.CAPTURE.COMPLETED",
        outcome: "success",
        summary:
          "Studio received the capture webhook and linked it to the recorded capture.",
        evidenceLabel: "Capture id in the webhook payload",
        evidence: { event_id: "WH-8TU29700", resource_id: "3GG279541U471931P" },
        experience: "processing",
      },
      {
        id: "ok_signature",
        time: "2.7 s",
        from: "relay",
        to: "handler",
        title: "Signature verified",
        meta: "VERIFIED",
        outcome: "success",
        summary:
          "The webhook signature passed verification before Studio forwarded the event.",
        evidenceLabel: "Recorded verification verdict",
        evidence: {
          verification_status: "SUCCESS",
          transmission_id: "6f283e95",
        },
        experience: "processing",
      },
      {
        id: "ok_handler",
        time: "3.2 s",
        from: "handler",
        to: "relay",
        title: "Handler accepted",
        meta: "200 OK in 184 ms",
        outcome: "success",
        summary:
          "The local application handler accepted the event on its first attempt.",
        evidenceLabel: "Recorded forwarding response",
        evidence: { attempt: 1, status: 200, duration_ms: 184 },
        experience: "success",
      },
    ],
    resources: [
      {
        kind: "Order",
        id: "5M751991GX735173K",
        focusStep: 3,
        states: [
          { at: 2, label: "CREATED", tone: "blue" },
          { at: 3, label: "APPROVED", tone: "green" },
          { at: 5, label: "COMPLETED", tone: "green" },
        ],
      },
      {
        kind: "Capture",
        id: "3GG279541U471931P",
        focusStep: 5,
        states: [{ at: 5, label: "COMPLETED", tone: "green" }],
      },
      {
        kind: "Webhook",
        id: "WH-8TU29700",
        focusStep: 6,
        states: [
          { at: 6, label: "RECEIVED", tone: "blue" },
          { at: 8, label: "DELIVERED", tone: "green" },
        ],
      },
    ],
  },
  {
    id: "webhook-retry",
    label: "Webhook retry",
    title: "Webhook recovered after retry",
    description:
      "The capture succeeded, the first handler attempt failed, and a later retry delivered the event successfully.",
    duration: "8.7 s",
    outcome: "Passed",
    steps: [
      {
        id: "retry_capture",
        time: "0 ms",
        from: "application",
        to: "studio",
        title: "Capture order",
        meta: "POST /capture",
        outcome: "success",
        summary: "The application asked Studio to capture an approved order.",
        evidenceLabel: "Order id in the request path",
        evidence: {
          order_id: "9AM32220SM224172D",
          request_id: "capture_01JXAZ",
        },
        experience: "processing",
      },
      {
        id: "retry_complete",
        time: "384 ms",
        from: "paypal",
        to: "studio",
        title: "Capture completed",
        meta: "201 COMPLETED",
        outcome: "success",
        summary: "PayPal created the capture successfully.",
        evidenceLabel: "Capture id in the response body",
        evidence: { capture_id: "71E67601D88409222", state: "COMPLETED" },
        experience: "processing",
      },
      {
        id: "retry_event",
        time: "611 ms",
        from: "paypal",
        to: "relay",
        title: "Webhook received",
        meta: "PAYMENT.CAPTURE.COMPLETED",
        outcome: "success",
        summary: "Studio received and correlated the completed capture event.",
        evidenceLabel: "Capture id in the webhook payload",
        evidence: { event_id: "WH-4VR18421", resource_id: "71E67601D88409222" },
        experience: "processing",
      },
      {
        id: "retry_verified",
        time: "790 ms",
        from: "relay",
        to: "handler",
        title: "Forward attempt 1",
        meta: "Signature verified",
        outcome: "success",
        summary:
          "Studio verified and forwarded the event to the local application.",
        evidenceLabel: "Recorded verification and forward attempt",
        evidence: {
          attempt: 1,
          verification: "SUCCESS",
          target: "localhost:3000/api/webhooks",
        },
        experience: "processing",
      },
      {
        id: "retry_failed",
        time: "1.2 s",
        from: "handler",
        to: "relay",
        title: "Handler returned 500",
        meta: "Retry scheduled",
        outcome: "error",
        summary:
          "The application failed the first delivery, so Studio scheduled another attempt.",
        evidenceLabel: "Recorded handler response",
        evidence: {
          attempt: 1,
          status: 500,
          duration_ms: 392,
          next_attempt_in_ms: 7000,
        },
        experience: "processing",
      },
      {
        id: "retry_second",
        time: "8.3 s",
        from: "relay",
        to: "handler",
        title: "Forward attempt 2",
        meta: "Same event id",
        outcome: "success",
        summary:
          "Studio retried the same webhook event against the same handler.",
        evidenceLabel: "Event id and forwarding attempt number",
        evidence: { event_id: "WH-4VR18421", attempt: 2 },
        experience: "processing",
      },
      {
        id: "retry_ok",
        time: "8.7 s",
        from: "handler",
        to: "relay",
        title: "Handler accepted",
        meta: "200 OK in 241 ms",
        outcome: "success",
        summary: "The second attempt succeeded. No further retry is required.",
        evidenceLabel: "Recorded handler response",
        evidence: { attempt: 2, status: 200, duration_ms: 241 },
        experience: "success",
      },
    ],
    resources: [
      {
        kind: "Order",
        id: "9AM32220SM224172D",
        focusStep: 0,
        states: [{ at: 0, label: "APPROVED", tone: "green" }],
      },
      {
        kind: "Capture",
        id: "71E67601D88409222",
        focusStep: 1,
        states: [{ at: 1, label: "COMPLETED", tone: "green" }],
      },
      {
        kind: "Webhook",
        id: "WH-4VR18421",
        focusStep: 4,
        states: [
          { at: 2, label: "RECEIVED", tone: "blue" },
          { at: 4, label: "RETRYING", tone: "amber" },
          { at: 6, label: "DELIVERED", tone: "green" },
        ],
      },
    ],
  },
];
const DEFAULT_SCENARIO = SCENARIOS[0]!;

const LANE_INDEX: Record<LaneId, number> = {
  customer: 0,
  application: 1,
  studio: 2,
  paypal: 3,
  relay: 4,
  handler: 5,
};

const TONE_CLASSES: Record<Tone, string> = {
  green: "border-green-800/70 bg-green-950/30 text-green-300",
  red: "border-red-900/70 bg-red-950/30 text-red-300",
  amber: "border-amber-800/70 bg-amber-950/30 text-amber-300",
  blue: "border-blue-800/70 bg-blue-950/30 text-blue-300",
  zinc: "border-zinc-700 bg-zinc-900 text-zinc-400",
};

function outcomeTone(outcome: StepOutcome): Tone {
  if (outcome === "error") return "red";
  if (outcome === "missing") return "amber";
  return "green";
}

function latestResourceState(
  resource: TraceResource,
  cursor: number,
): ResourceState | undefined {
  let latest: ResourceState | undefined;
  for (const state of resource.states) {
    if (state.at <= cursor) latest = state;
  }
  return latest;
}

function PlayIcon({ playing }: { playing: boolean }) {
  return playing ? (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="M3 2v8M9 2v8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  ) : (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path d="m3 2 7 4-7 4V2Z" fill="currentColor" />
    </svg>
  );
}

function StepIcon({ outcome }: { outcome: StepOutcome }) {
  if (outcome === "error") {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
        <path
          d="M3 3l6 6M9 3 3 9"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (outcome === "missing") {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
        <path
          d="M2 6h8"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray="2 2"
        />
      </svg>
    );
  }
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="m2.5 6 2.2 2.2L9.5 3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Storefront({ state }: { state: ExperienceState }) {
  const isFailure = state === "error";
  const isSuccess = state === "success";
  const isApproval = state === "approval";
  const isBusy = state === "connecting" || state === "processing";

  return (
    <section
      aria-labelledby="experience-title"
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl shadow-black/20"
    >
      <div className="flex items-center gap-1.5 border-b border-zinc-800 bg-zinc-900 px-3 py-2">
        <span className="h-2 w-2 rounded-full bg-red-500/70" />
        <span className="h-2 w-2 rounded-full bg-amber-500/70" />
        <span className="h-2 w-2 rounded-full bg-green-500/70" />
        <div className="ml-2 min-w-0 flex-1 truncate rounded bg-zinc-800 px-2 py-1 text-[9px] text-zinc-400">
          localhost:3000/checkout
        </div>
      </div>
      <div className="min-h-[420px] bg-gradient-to-b from-zinc-900 to-zinc-950 p-4">
        <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
          <div>
            <p className="text-[9px] font-semibold tracking-[0.2em] text-zinc-400">
              NORTHSTAR
            </p>
            <p
              id="experience-title"
              className="mt-0.5 text-xs font-semibold text-zinc-100"
            >
              Customer experience
            </p>
          </div>
          <span className="rounded-full bg-zinc-800 px-2 py-1 text-[9px] text-zinc-400">
            1 item
          </span>
        </div>

        {isApproval ? (
          <div className="mt-8 rounded-xl border border-blue-900/60 bg-blue-950/20 p-4 text-center">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-blue-800 bg-blue-950 text-sm font-bold text-blue-300">
              P
            </div>
            <p className="mt-3 text-sm font-semibold text-zinc-100">
              Approve $84.00 USD
            </p>
            <p className="mt-1 text-[10px] leading-4 text-zinc-400">
              PayPal sandbox is asking the buyer to approve this order.
            </p>
            <div className="mt-4 rounded-md bg-blue-500 px-3 py-2 text-xs font-semibold text-white">
              Approve and continue
            </div>
            <p className="mt-3 text-[9px] text-zinc-400">
              Returning to Northstar after approval
            </p>
          </div>
        ) : isSuccess ? (
          <div aria-live="polite" className="mt-8 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-green-700 bg-green-950/40 text-green-300">
              <StepIcon outcome="success" />
            </div>
            <p className="mt-4 text-base font-semibold text-zinc-50">
              Payment confirmed
            </p>
            <p className="mt-1 text-[11px] leading-5 text-zinc-400">
              Your order is confirmed and the receipt is on its way.
            </p>
            <div className="mt-5 rounded-lg border border-zinc-800 bg-zinc-900 p-3 text-left">
              <p className="text-[9px] uppercase tracking-wider text-zinc-400">
                Order total
              </p>
              <p className="mt-1 text-lg font-semibold text-zinc-100">$84.00</p>
            </div>
          </div>
        ) : isFailure ? (
          <div aria-live="polite" className="mt-8 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-red-800 bg-red-950/40 text-red-300">
              <StepIcon outcome="error" />
            </div>
            <p className="mt-4 text-base font-semibold text-zinc-50">
              Payment could not complete
            </p>
            <p className="mt-1 text-[11px] leading-5 text-zinc-400">
              The order was already captured. No second charge was made.
            </p>
            <div className="mt-5 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200">
              Return to order
            </div>
          </div>
        ) : (
          <>
            <div className="mt-5 flex gap-3">
              <div className="h-20 w-16 flex-shrink-0 rounded-lg border border-violet-800/40 bg-gradient-to-br from-violet-900/70 to-blue-950" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-zinc-100">
                  Trail shell jacket
                </p>
                <p className="mt-1 text-[10px] text-zinc-400">
                  Midnight · Medium
                </p>
                <p className="mt-3 text-sm font-semibold text-zinc-200">
                  $84.00
                </p>
              </div>
            </div>
            <div className="mt-6 space-y-2 border-t border-zinc-800 pt-4 text-[10px]">
              <div className="flex justify-between text-zinc-400">
                <span>Subtotal</span>
                <span>$78.00</span>
              </div>
              <div className="flex justify-between text-zinc-400">
                <span>Shipping</span>
                <span>$6.00</span>
              </div>
              <div className="flex justify-between text-xs font-semibold text-zinc-200">
                <span>Total</span>
                <span>$84.00</span>
              </div>
            </div>
            <div
              className={cn(
                "mt-5 rounded-md px-3 py-2.5 text-center text-xs font-semibold",
                isBusy
                  ? "border border-blue-800/60 bg-blue-950/30 text-blue-300"
                  : "bg-blue-500 text-white",
              )}
            >
              {isBusy ? "Connecting securely..." : "Pay with PayPal"}
            </div>
            {isBusy ? (
              <div className="mt-4 space-y-2">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div className="h-full w-2/3 rounded-full bg-blue-500" />
                </div>
                <p className="text-center text-[9px] text-zinc-400">
                  The trace updates while the customer waits.
                </p>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

function TraceRow({
  step,
  index,
  cursor,
  selected,
  onSelect,
}: {
  step: TraceStep;
  index: number;
  cursor: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const from = LANE_INDEX[step.from];
  const to = LANE_INDEX[step.to];
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  const reached = index <= cursor;
  const tone = outcomeTone(step.outcome);

  return (
    <li className="grid grid-cols-[44px_minmax(660px,1fr)] border-t border-zinc-800/70 first:border-t-0">
      <div className="px-2 pt-8 text-right font-mono text-[9px] text-zinc-400">
        {step.time}
      </div>
      <div
        className={cn(
          "grid min-h-24 grid-cols-6",
          reached ? "opacity-100" : "opacity-30",
        )}
      >
        {LANES.map((lane, laneIndex) => {
          const inPath = laneIndex >= low && laneIndex <= high;
          const isFrom = laneIndex === from;
          const isTo = laneIndex === to;
          return (
            <div
              key={lane.id}
              className="relative flex min-w-0 items-center justify-center px-2"
            >
              {inPath && from !== to ? (
                <span
                  aria-hidden
                  className={cn(
                    "absolute left-0 right-0 top-1/2 border-t",
                    reached
                      ? tone === "red"
                        ? "border-red-800"
                        : tone === "amber"
                          ? "border-dashed border-amber-800"
                          : "border-green-900"
                      : "border-zinc-800",
                  )}
                />
              ) : null}
              {isFrom && from !== to ? (
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-1/2 z-10 h-2 w-2 -translate-y-1/2 rounded-full border-2 border-zinc-950",
                    reached
                      ? tone === "red"
                        ? "bg-red-400"
                        : tone === "amber"
                          ? "bg-amber-400"
                          : "bg-green-400"
                      : "bg-zinc-700",
                  )}
                />
              ) : null}
              {isTo ? (
                <Button
                  variant="ghost"
                  size="none"
                  onClick={onSelect}
                  aria-pressed={selected}
                  aria-label={`${step.title}, ${step.meta}, ${step.time}`}
                  className={cn(
                    "relative z-20 w-full rounded-lg border px-3 py-2 text-left shadow-lg shadow-black/10 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                    reached ? TONE_CLASSES[tone] : TONE_CLASSES.zinc,
                    step.outcome === "missing" ? "border-dashed" : "",
                    selected
                      ? "ring-2 ring-blue-500/70 ring-offset-2 ring-offset-zinc-950"
                      : "hover:border-zinc-600",
                  )}
                >
                  <span className="flex items-center gap-1.5 text-[10px] font-semibold">
                    <StepIcon outcome={step.outcome} />
                    <span className="truncate">{step.title}</span>
                  </span>
                  <span className="mt-1 block truncate font-mono text-[9px] opacity-75">
                    {step.meta}
                  </span>
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
    </li>
  );
}

function JourneyCanvas({
  scenario,
  cursor,
  selectedIndex,
  onSelect,
}: {
  scenario: Scenario;
  cursor: number;
  selectedIndex: number;
  onSelect: (index: number) => void;
}) {
  return (
    <section
      aria-labelledby="trace-title"
      className="min-w-0 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900/70 px-4 py-3">
        <div>
          <p id="trace-title" className="text-sm font-semibold text-zinc-100">
            Integration trace
          </p>
          <p className="mt-0.5 text-[10px] text-zinc-400">
            Select any event to inspect its evidence.
          </p>
        </div>
        <span className="rounded-full border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-[9px] text-zinc-400">
          {cursor + 1} / {scenario.steps.length}
        </span>
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-[704px]">
          <div className="grid grid-cols-[44px_minmax(660px,1fr)] border-b border-zinc-800 bg-zinc-900/30">
            <div />
            <div className="grid grid-cols-6">
              {LANES.map((lane) => (
                <div
                  key={lane.id}
                  className="flex items-center justify-center gap-2 border-l border-zinc-800/60 px-2 py-3 first:border-l-0"
                >
                  <span className="flex h-6 w-6 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 font-mono text-[8px] font-semibold text-zinc-400">
                    {lane.short}
                  </span>
                  <span className="text-[10px] font-medium text-zinc-400">
                    {lane.label}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <ol aria-label="Recorded journey events">
            {scenario.steps.map((step, index) => (
              <TraceRow
                key={step.id}
                step={step}
                index={index}
                cursor={cursor}
                selected={selectedIndex === index}
                onSelect={() => onSelect(index)}
              />
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

function ResourceMap({
  scenario,
  cursor,
  onSelect,
}: {
  scenario: Scenario;
  cursor: number;
  onSelect: (index: number) => void;
}) {
  return (
    <section
      aria-labelledby="resources-title"
      className="rounded-xl border border-zinc-800 bg-zinc-950 p-4"
    >
      <div className="flex items-center justify-between">
        <div>
          <p
            id="resources-title"
            className="text-xs font-semibold text-zinc-100"
          >
            Resource map
          </p>
          <p className="mt-0.5 text-[10px] text-zinc-400">Explicit ids only</p>
        </div>
        <svg
          width="18"
          height="18"
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden
          className="text-zinc-400"
        >
          <circle cx="4" cy="4" r="2" stroke="currentColor" />
          <circle cx="14" cy="9" r="2" stroke="currentColor" />
          <circle cx="4" cy="14" r="2" stroke="currentColor" />
          <path d="M6 4.8 12 8M6 13.2 12 10" stroke="currentColor" />
        </svg>
      </div>
      <div className="mt-4 space-y-2">
        {scenario.resources.map((resource, index) => {
          const state = latestResourceState(resource, cursor);
          const visible = state !== undefined;
          return (
            <div key={`${resource.kind}:${resource.id}`}>
              {index > 0 ? (
                <div
                  aria-hidden
                  className="ml-4 h-2 border-l border-zinc-700"
                />
              ) : null}
              <Button
                variant="ghost"
                size="none"
                onClick={() => onSelect(resource.focusStep)}
                disabled={!visible}
                className={cn(
                  "w-full rounded-lg border p-3 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                  visible
                    ? "border-zinc-700 bg-zinc-900 hover:border-zinc-600"
                    : "border-dashed border-zinc-800 bg-zinc-950 opacity-40",
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                    {resource.kind}
                  </span>
                  <span
                    className={cn(
                      "rounded border px-1.5 py-0.5 text-[8px] font-semibold",
                      state ? TONE_CLASSES[state.tone] : TONE_CLASSES.zinc,
                    )}
                  >
                    {state?.label ?? "NOT OBSERVED"}
                  </span>
                </span>
                <span className="mt-1.5 block truncate font-mono text-[10px] text-zinc-300">
                  {visible ? resource.id : "Evidence not reached"}
                </span>
              </Button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function EvidencePanel({ step }: { step: TraceStep }) {
  const [tab, setTab] = useState<"summary" | "evidence">("summary");

  const source =
    LANES.find((lane) => lane.id === step.from)?.label ?? step.from;
  const target = LANES.find((lane) => lane.id === step.to)?.label ?? step.to;
  const tone = outcomeTone(step.outcome);

  return (
    <section
      aria-labelledby="event-title"
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[10px] font-medium uppercase tracking-wider text-zinc-400">
              Selected event
            </p>
            <h2
              id="event-title"
              className="mt-1 text-sm font-semibold text-zinc-100"
            >
              {step.title}
            </h2>
            <p className="mt-1 font-mono text-[10px] text-zinc-400">
              {step.id}
            </p>
          </div>
          <span
            className={cn(
              "flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border",
              TONE_CLASSES[tone],
            )}
          >
            <StepIcon outcome={step.outcome} />
          </span>
        </div>
        <div
          className="mt-4 flex rounded-lg border border-zinc-800 bg-zinc-900 p-1"
          role="tablist"
          aria-label="Event details"
        >
          {(["summary", "evidence"] as const).map((value) => (
            <Button
              key={value}
              variant="ghost"
              size="none"
              role="tab"
              aria-selected={tab === value}
              onClick={() => setTab(value)}
              className={cn(
                "flex-1 rounded px-2 py-1.5 text-[10px] font-medium capitalize transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                tab === value
                  ? "bg-zinc-700 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-300",
              )}
            >
              {value}
            </Button>
          ))}
        </div>
      </div>
      {tab === "summary" ? (
        <div className="space-y-4 p-4">
          <p className="text-xs leading-5 text-zinc-300">{step.summary}</p>
          <dl className="space-y-2 border-t border-zinc-800 pt-3 text-[10px]">
            <div className="flex justify-between gap-3">
              <dt className="text-zinc-400">From</dt>
              <dd className="text-right text-zinc-300">{source}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-zinc-400">To</dt>
              <dd className="text-right text-zinc-300">{target}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-zinc-400">At</dt>
              <dd className="font-mono text-zinc-300">{step.time}</dd>
            </div>
          </dl>
          <div className="rounded-lg border border-blue-900/50 bg-blue-950/20 p-3">
            <p className="text-[9px] font-semibold uppercase tracking-wider text-blue-400">
              Why Studio linked this
            </p>
            <p className="mt-1 text-[10px] leading-4 text-blue-200/80">
              {step.evidenceLabel}. No amount or timestamp matching.
            </p>
          </div>
        </div>
      ) : (
        <div className="p-4">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-[10px] font-medium text-zinc-400">
              Raw recorded evidence
            </p>
            <span className="rounded border border-zinc-800 px-1.5 py-0.5 text-[8px] text-zinc-400">
              Redacted
            </span>
          </div>
          <pre className="max-h-72 overflow-auto rounded-lg border border-zinc-800 bg-black/30 p-3 font-mono text-[9px] leading-4 text-zinc-300">
            <code>{JSON.stringify(step.evidence, null, 2)}</code>
          </pre>
          <p className="mt-2 text-[9px] leading-4 text-zinc-400">
            Raw payloads are available for verification, but they are not the
            primary explanation.
          </p>
        </div>
      )}
    </section>
  );
}

export function JourneyInspectorMockup() {
  const [scenarioId, setScenarioId] = useState(DEFAULT_SCENARIO.id);
  const scenario =
    SCENARIOS.find((candidate) => candidate.id === scenarioId) ??
    DEFAULT_SCENARIO;
  const [cursor, setCursor] = useState(scenario.steps.length - 1);
  const [selectedIndex, setSelectedIndex] = useState(scenario.steps.length - 2);
  const [playing, setPlaying] = useState(false);
  const lastIndex = scenario.steps.length - 1;
  const selectedStep = scenario.steps[selectedIndex] ?? scenario.steps[0]!;

  useEffect(() => {
    if (!playing || cursor >= lastIndex) return;
    const next = cursor + 1;
    const timer = window.setTimeout(() => {
      setCursor(next);
      setSelectedIndex(next);
      if (next === lastIndex) setPlaying(false);
    }, 850);
    return () => window.clearTimeout(timer);
  }, [cursor, lastIndex, playing]);

  function selectScenario(id: string) {
    const next =
      SCENARIOS.find((candidate) => candidate.id === id) ?? DEFAULT_SCENARIO;
    setScenarioId(next.id);
    setCursor(next.steps.length - 1);
    setSelectedIndex(Math.max(0, next.steps.length - 2));
    setPlaying(false);
  }

  function selectStep(index: number) {
    setCursor(index);
    setSelectedIndex(index);
    setPlaying(false);
  }

  function togglePlayback() {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (cursor >= lastIndex) {
      setCursor(0);
      setSelectedIndex(0);
    }
    setPlaying(true);
  }

  const replaying = playing || cursor < lastIndex;
  const headerOutcome = replaying ? "Replaying" : scenario.outcome;
  const headerTone: Tone = replaying
    ? "blue"
    : scenario.outcome === "Passed"
      ? "green"
      : "red";

  return (
    <div className="flex flex-col gap-5 p-4 sm:p-6 lg:p-8">
      <header className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-zinc-50">
              Journey inspector
            </h1>
            <span className="rounded-full border border-violet-800/60 bg-violet-950/30 px-2 py-0.5 text-[10px] font-medium text-violet-300">
              UI prototype
            </span>
          </div>
          <p className="mt-1 max-w-2xl text-sm text-zinc-400">
            See the customer experience and every recorded integration event as
            one connected story.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "rounded-full border px-2.5 py-1 text-xs font-semibold",
              TONE_CLASSES[headerTone],
            )}
          >
            {headerOutcome}
          </span>
          <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-mono text-xs text-zinc-400">
            Sandbox · {scenario.duration}
          </span>
        </div>
      </header>

      <section
        aria-label="Choose a journey"
        className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 p-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <div
          className="flex min-w-0 gap-1 overflow-x-auto"
          role="tablist"
          aria-label="Example journeys"
        >
          {SCENARIOS.map((candidate) => (
            <Button
              key={candidate.id}
              variant="ghost"
              size="none"
              role="tab"
              aria-selected={candidate.id === scenario.id}
              onClick={() => selectScenario(candidate.id)}
              className={cn(
                "whitespace-nowrap rounded-lg px-3 py-2 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                candidate.id === scenario.id
                  ? "bg-zinc-700 text-zinc-50"
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200",
              )}
            >
              {candidate.label}
            </Button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="md"
            variant="ghost"
            onClick={() => selectStep(Math.max(0, cursor - 1))}
            disabled={cursor === 0}
            aria-label="Previous event"
          >
            Previous
          </Button>
          <Button
            size="md"
            variant="primary"
            onClick={togglePlayback}
            aria-label={
              playing
                ? "Pause journey playback"
                : cursor >= lastIndex
                  ? "Replay journey"
                  : "Play journey"
            }
          >
            <PlayIcon playing={playing} />
            {playing ? "Pause" : cursor >= lastIndex ? "Replay" : "Play"}
          </Button>
          <Button
            size="md"
            variant="ghost"
            onClick={() => selectStep(Math.min(lastIndex, cursor + 1))}
            disabled={cursor === lastIndex}
            aria-label="Next event"
          >
            Next
          </Button>
        </div>
      </section>

      <div className="rounded-xl border border-zinc-800 bg-gradient-to-r from-zinc-900 via-zinc-900 to-blue-950/20 p-4">
        <div className="flex flex-col justify-between gap-3 md:flex-row md:items-center">
          <div>
            <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-zinc-400">
              Current story
            </p>
            <h2 className="mt-1 text-lg font-semibold text-zinc-50">
              {scenario.title}
            </h2>
            <p className="mt-1 max-w-3xl text-xs leading-5 text-zinc-400">
              {scenario.description}
            </p>
          </div>
          <div className="min-w-48">
            <div className="flex items-center justify-between text-[9px] text-zinc-400">
              <span>Journey progress</span>
              <span>
                {Math.round(((cursor + 1) / scenario.steps.length) * 100)}%
              </span>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full rounded-full bg-blue-500 transition-[width]"
                style={{
                  width: `${((cursor + 1) / scenario.steps.length) * 100}%`,
                }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="grid min-w-0 gap-4 xl:grid-cols-[15rem_minmax(0,1fr)] 2xl:grid-cols-[15rem_minmax(0,1fr)_18rem]">
        <Storefront state={scenario.steps[cursor]?.experience ?? "checkout"} />
        <JourneyCanvas
          scenario={scenario}
          cursor={cursor}
          selectedIndex={selectedIndex}
          onSelect={selectStep}
        />
        <aside
          aria-label="Journey context"
          className="space-y-4 xl:col-span-2 xl:grid xl:grid-cols-2 xl:gap-4 xl:space-y-0 2xl:col-span-1 2xl:block 2xl:space-y-4"
        >
          <ResourceMap
            scenario={scenario}
            cursor={cursor}
            onSelect={selectStep}
          />
          <EvidencePanel key={selectedStep.id} step={selectedStep} />
        </aside>
      </div>

      <p className="text-center text-[10px] text-zinc-400">
        Prototype data only. This branch defines the interaction direction for
        issue #356 and does not read Studio records yet.
      </p>
    </div>
  );
}
