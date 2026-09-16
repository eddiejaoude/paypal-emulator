"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

/**
 * Journey inspector, interaction prototype for issue #356. Nothing here reads
 * Studio records: the three scenarios below are the fixture.
 *
 * The shape answers the visual review on the issue
 * (#356 comment 5694435289) point by point, and the two decisions worth
 * knowing before reading the JSX:
 *
 *   ONE ROW PER CALL. A request and its response are the same event, so a row
 *   is `request card at the source lane -> line -> status code at the
 *   destination lane`. The first draft gave each direction its own row, which
 *   turned one Orders v2 call into four rows and pushed the failure below the
 *   fold. Four lanes for the same reason: "Webhook relay" was Studio and
 *   "App handler" was the merchant app, so the hop through Studio is a badge
 *   on the line rather than two extra rows.
 *
 *   CARDS STACK, SO THEY DO NOT USE THE BUTTON BASE'S ROW FLEX. `BASE` in
 *   components/ui/button.tsx is `inline-flex items-center`, which made the
 *   card's second line (`POST /v2/checkout/orders`, `422
 *   UNPROCESSABLE_ENTITY`) a row flex item; `truncate` then let it shrink to
 *   0px, measured in the browser on every card. Every card override therefore
 *   starts `flex flex-col items-start justify-start`, and tailwind-merge drops
 *   the base's conflicting utilities (see lib/cn.ts).
 */

type LaneId = "customer" | "app" | "studio" | "paypal";

type Outcome = "success" | "error" | "missing";

type Tone = "green" | "red" | "amber" | "blue" | "zinc";

type ExperienceState =
  "checkout" | "connecting" | "approval" | "processing" | "success" | "error";

/**
 * A state a call left behind. `voice: "api"` is PayPal's own value and stays
 * verbatim in mono caps (`CREATED`); `voice: "studio"` is Studio's word and
 * follows the house sentence case (`Not created`). `absent` marks the states
 * that record something did NOT happen, which is the one visual the review
 * asked to keep, so the row chip and the resource card share it.
 */
interface ResourceTouch {
  kind: string;
  from?: string;
  to: string;
  voice: "api" | "studio";
  tone: Tone;
  absent?: boolean;
}

interface JourneyEvent {
  id: string;
  /** Milliseconds from the start of the journey. */
  at: number;
  /** Round trip for a call; omitted for a one-sided event. */
  durationMs?: number;
  from: LaneId;
  to: LaneId;
  /** Draws the "through Studio" badge instead of a Studio lane hop. */
  viaStudio?: boolean;
  title: string;
  /** Request line of a call. */
  request?: { method: string; path: string };
  /** Second line when there is no request: an amount, an event type. */
  detail?: string;
  /** Response status code, large and at the destination lane. */
  status?: string;
  /** PayPal's name for the status, shown on the card when it failed. */
  statusLabel?: string;
  /** Studio's own note about the hop: "Signature verified". */
  note?: string;
  outcome: Outcome;
  summary: string;
  evidenceLabel: string;
  requestEvidence: Record<string, unknown>;
  responseEvidence?: Record<string, unknown>;
  experience: ExperienceState;
  touches?: ResourceTouch[];
}

interface JourneyResource {
  kind: string;
  /** Absent when the resource was never created. */
  id?: string;
  /** Event this card selects, so the map is a way into the trace. */
  focusEvent: number;
}

interface Scenario {
  id: string;
  label: string;
  title: string;
  description: string;
  outcome: "Passed" | "Failed";
  events: JourneyEvent[];
  resources: JourneyResource[];
}

const LANES: ReadonlyArray<{ id: LaneId; label: string }> = [
  { id: "customer", label: "Customer" },
  { id: "app", label: "Your app" },
  { id: "studio", label: "Studio" },
  { id: "paypal", label: "PayPal" },
];

const LANE_INDEX: Record<LaneId, number> = {
  customer: 0,
  app: 1,
  studio: 2,
  paypal: 3,
};

const SCENARIOS: readonly Scenario[] = [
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

const DEFAULT_SCENARIO = SCENARIOS[0]!;

/** A gap this long between events earns its own "waiting" row (see item 6). */
const WAIT_ROW_THRESHOLD_MS = 1500;

const PLAYBACK_STEP_MS = 850;

const TONE_CLASSES: Record<Tone, string> = {
  green: "border-green-800/70 bg-green-950/30 text-green-300",
  red: "border-red-900 bg-red-950/60 text-red-200",
  amber: "border-amber-800/70 bg-amber-950/30 text-amber-300",
  blue: "border-blue-800/70 bg-blue-950/30 text-blue-300",
  zinc: "border-zinc-700 bg-zinc-900 text-zinc-400",
};

const LINE_CLASSES: Record<Tone, string> = {
  green: "bg-green-800/80",
  red: "bg-red-800",
  amber: "bg-amber-800",
  blue: "bg-blue-800",
  zinc: "bg-zinc-800",
};

const DOT_CLASSES: Record<Tone, string> = {
  green: "bg-green-400",
  red: "bg-red-400",
  amber: "bg-amber-400",
  blue: "bg-blue-400",
  zinc: "bg-zinc-600",
};

function outcomeTone(outcome: Outcome): Tone {
  if (outcome === "error") return "red";
  if (outcome === "missing") return "amber";
  return "green";
}

/** Sub-second in ms, then one decimal second: "84 ms", "2.4 s". */
function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Lane width as a percentage of the trace: a row spans from its source lane's
 * centre to its destination lane's centre, which is what makes one row read as
 * one call.
 */
const LANE_WIDTH_PCT = 100 / LANES.length;

/**
 * Floor under a row's width. A one-lane hop is 25% of the trace, which is
 * 150px at 1440 with the evidence panel beside it: not enough for a method,
 * a path and a status. Rows overhang their lane rather than crush the card.
 */
const ROW_MIN_WIDTH = "19rem";

function latestTouch(
  scenario: Scenario,
  kind: string,
  cursor: number,
): ResourceTouch | undefined {
  let latest: ResourceTouch | undefined;
  scenario.events.slice(0, cursor + 1).forEach((event) => {
    event.touches?.forEach((touch) => {
      if (touch.kind === kind) latest = touch;
    });
  });
  return latest;
}

/**
 * The event a scenario opens on: the first one that did not simply succeed,
 * because a developer opens this page when something is broken. Falls back to
 * the last event for a journey where everything passed.
 */
function openingEvent(scenario: Scenario): number {
  const failure = scenario.events.findIndex(
    (event) => event.outcome !== "success",
  );
  return failure === -1 ? scenario.events.length - 1 : failure;
}

function CheckIcon() {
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

function CrossIcon() {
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

function AbsentIcon() {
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

function OutcomeIcon({ outcome }: { outcome: Outcome }) {
  if (outcome === "error") return <CrossIcon />;
  if (outcome === "missing") return <AbsentIcon />;
  return <CheckIcon />;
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

/**
 * A tablist that behaves like one: roving tabindex, arrow keys, Home and End,
 * and every tab pointing at the panel it controls. The first draft used
 * `role="tab"` with no `aria-controls` and no `role="tabpanel"` anywhere,
 * which announces tabs that control nothing.
 */
function TabStrip<T extends string>({
  items,
  value,
  onChange,
  label,
  panelId,
  className,
  tabClassName,
}: {
  items: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  label: string;
  panelId: string;
  className?: string;
  tabClassName: (selected: boolean) => string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const index = items.findIndex((item) => item.value === value);

  function move(next: number) {
    const target = items[(next + items.length) % items.length];
    if (!target) return;
    onChange(target.value);
    refs.current[(next + items.length) % items.length]?.focus();
  }

  return (
    <div role="tablist" aria-label={label} className={className}>
      {items.map((item, itemIndex) => {
        const selected = item.value === value;
        return (
          <Button
            key={item.value}
            ref={(node) => {
              refs.current[itemIndex] = node;
            }}
            variant="ghost"
            size="none"
            role="tab"
            id={`${panelId}-tab-${item.value}`}
            aria-selected={selected}
            aria-controls={panelId}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.value)}
            onKeyDown={(event) => {
              const next =
                event.key === "ArrowRight" || event.key === "ArrowDown"
                  ? index + 1
                  : event.key === "ArrowLeft" || event.key === "ArrowUp"
                    ? index - 1
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? items.length - 1
                        : null;
              if (next === null) return;
              event.preventDefault();
              move(next);
            }}
            className={tabClassName(selected)}
          >
            {item.label}
          </Button>
        );
      })}
    </div>
  );
}

/**
 * The customer's screen as a phone, capped to its content. It used to be a
 * browser frame stretched to the trace's height: 985px of column for 348px of
 * content at 1440x900, measured.
 */
function Storefront({ state }: { state: ExperienceState }) {
  const isFailure = state === "error";
  const isSuccess = state === "success";
  const isApproval = state === "approval";
  const isBusy = state === "connecting" || state === "processing";

  return (
    <section
      aria-labelledby="experience-title"
      className="rounded-xl border border-zinc-800 bg-zinc-950 p-3"
    >
      <h2 id="experience-title" className="text-xs font-semibold text-zinc-100">
        Customer experience
      </h2>
      <p className="mt-0.5 text-[11px] text-zinc-400">
        The buyer&apos;s screen at this event
      </p>
      <div className="mx-auto mt-3 w-full max-w-52 rounded-[1.6rem] border-2 border-zinc-800 bg-zinc-900 p-1.5 shadow-xl shadow-black/30">
        <div className="flex items-center justify-center rounded-t-[1.2rem] bg-zinc-950 px-3 pt-2">
          <span className="truncate rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
            northstar.example
          </span>
        </div>
        <div
          key={state}
          className="animate-journey-fade rounded-b-[1.2rem] bg-zinc-950 px-3 pb-4 pt-3 motion-reduce:animate-none"
        >
          {isApproval ? (
            <div className="rounded-xl border border-blue-900/60 bg-blue-950/20 p-3 text-center">
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full border border-blue-800 bg-blue-950 text-xs font-bold text-blue-300">
                P
              </div>
              <p className="mt-2 text-xs font-semibold text-zinc-100">
                Approve $84.00 USD
              </p>
              <p className="mt-1 text-[11px] leading-4 text-zinc-400">
                PayPal is asking the buyer to approve this order.
              </p>
              <div className="mt-3 rounded-md bg-blue-500 px-3 py-2 text-xs font-semibold text-white">
                Approve and continue
              </div>
            </div>
          ) : isSuccess ? (
            <div className="py-4 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-green-700 bg-green-950/40 text-green-300">
                <CheckIcon />
              </div>
              <p className="mt-3 text-sm font-semibold text-zinc-50">
                Payment confirmed
              </p>
              <p className="mt-1 text-[11px] leading-4 text-zinc-400">
                The receipt is on its way.
              </p>
              <p className="mt-3 text-base font-semibold text-zinc-100">
                $84.00
              </p>
            </div>
          ) : isFailure ? (
            <div className="py-4 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-red-800 bg-red-950/40 text-red-300">
                <CrossIcon />
              </div>
              <p className="mt-3 text-sm font-semibold text-zinc-50">
                Payment could not complete
              </p>
              <p className="mt-1 text-[11px] leading-4 text-zinc-400">
                The order was already captured. No second charge was made.
              </p>
              <div className="mt-3 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200">
                Return to order
              </div>
            </div>
          ) : (
            <>
              <div className="flex gap-2.5">
                <div className="h-14 w-11 flex-shrink-0 rounded-lg border border-violet-800/40 bg-gradient-to-br from-violet-900/70 to-blue-950" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-zinc-100">
                    Trail shell jacket
                  </p>
                  <p className="mt-0.5 text-[11px] text-zinc-400">
                    Midnight · Medium
                  </p>
                  <p className="mt-1 text-xs font-semibold text-zinc-200">
                    $84.00
                  </p>
                </div>
              </div>
              <div className="mt-3 flex justify-between border-t border-zinc-800 pt-3 text-xs">
                <span className="font-medium text-zinc-400">Total</span>
                <span className="font-semibold text-zinc-100">$84.00</span>
              </div>
              <div
                className={cn(
                  "mt-3 rounded-md px-3 py-2 text-center text-xs font-semibold",
                  isBusy
                    ? "border border-blue-800/60 bg-blue-950/30 text-blue-300"
                    : "bg-blue-500 text-white",
                )}
              >
                {isBusy ? "Connecting securely..." : "Pay with PayPal"}
              </div>
              {isBusy ? (
                <p className="mt-2 text-center text-[11px] text-zinc-400">
                  The customer is waiting while the trace runs.
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * The chip a row and a resource card share: one look per state.
 *
 * `hideKind` is for the resource card, which is already titled with the kind:
 * repeating it there cost 40px the 12rem column does not have, and the chip
 * overflowed the card by 26px, measured. It also wraps rather than pushing
 * past its container, because "Order CREATED to APPROVED" is the widest thing
 * in the trace and the same chip renders in three places.
 */
function StateChip({
  touch,
  highlighted = false,
  hideKind = false,
}: {
  touch: ResourceTouch;
  highlighted?: boolean;
  hideKind?: boolean;
}) {
  const valueClass = touch.voice === "api" ? "font-mono" : "";
  return (
    <span
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-x-1 gap-y-0.5 rounded border px-1.5 py-0.5 text-[11px]",
        TONE_CLASSES[touch.tone],
        touch.absent ? "border-dashed" : "",
        highlighted ? "ring-1 ring-blue-500/70" : "",
      )}
    >
      {hideKind ? null : <span className="text-zinc-400">{touch.kind}</span>}
      {touch.from ? (
        <>
          <span className={cn("opacity-60", valueClass)}>{touch.from}</span>
          <span aria-hidden className="opacity-60">
            &rarr;
          </span>
          <span className={cn("font-semibold", valueClass)}>{touch.to}</span>
        </>
      ) : (
        <span className={cn("font-semibold", valueClass)}>{touch.to}</span>
      )}
    </span>
  );
}

/**
 * One row per event: the request card sits at the source lane, the response
 * status at the destination lane, and the arrowhead says which way it went.
 */
function EventRow({
  event,
  index,
  cursor,
  playing,
  selected,
  selectedKinds,
  onSelect,
  waitMs,
}: {
  event: JourneyEvent;
  index: number;
  cursor: number;
  playing: boolean;
  selected: boolean;
  selectedKinds: ReadonlySet<string>;
  onSelect: () => void;
  /** Idle time before this event, rendered as a band above it. */
  waitMs: number;
}) {
  const from = LANE_INDEX[event.from];
  const to = LANE_INDEX[event.to];
  const forward = to >= from;
  const left = (Math.min(from, to) + 0.5) * LANE_WIDTH_PCT;
  const right = (Math.max(from, to) + 0.5) * LANE_WIDTH_PCT;
  const reached = index <= cursor;
  const tone = reached ? outcomeTone(event.outcome) : "zinc";
  const traveling = playing && index === cursor;
  /* The card is a summary: a long path keeps its method and its last segment
     ("POST /.../capture") because the full one needs 330px at 12px mono and a
     two-lane span is 328px wide at 1440. The whole path is on the card's
     accessible name and in the evidence panel. */
  const segments = event.request?.path.split("/").filter(Boolean) ?? [];
  const shortPath =
    segments.length > 3
      ? `/.../${segments.at(-1)}`
      : (event.request?.path ?? "");
  const secondLine = event.request
    ? `${event.request.method} ${shortPath}`
    : event.detail;
  /* Anchored on the source lane, grown toward the destination, with a floor
     under the width: a one-lane hop crushed the card to 22px, measured. A
     reverse row (a webhook arriving from PayPal) has to be placed from its
     left edge too, because a block box ignores a percentage margin-right once
     its width is fixed: the row ended up 235px short of its lane. */
  const width = `max(${right - left}%, ${ROW_MIN_WIDTH})`;
  const span = {
    width,
    marginLeft: forward ? `${left}%` : `max(0px, calc(${right}% - ${width}))`,
  };

  return (
    <li
      className={cn(
        "border-t border-zinc-800/70 first:border-t-0",
        event.outcome === "error" && reached ? "bg-red-950/15" : "",
      )}
    >
      {/* The wait belongs to the event that waited, so it lives inside this
          list item: an `<ol>` whose children are not all list items is an
          accessibility violation, and a separate row was one. */}
      {waitMs >= WAIT_ROW_THRESHOLD_MS ? (
        <div
          className={cn(
            "flex items-center gap-2 border-b border-dashed border-zinc-800 py-1.5 pl-14 pr-3",
            reached ? "" : "opacity-40",
          )}
        >
          <span
            aria-hidden
            className="h-px flex-1 border-t border-dashed border-zinc-700"
          />
          <span className="whitespace-nowrap text-[11px] tabular-nums text-zinc-400">
            waiting {formatElapsed(waitMs)}
          </span>
          <span
            aria-hidden
            className="h-px flex-1 border-t border-dashed border-zinc-700"
          />
        </div>
      ) : null}
      <div className="grid grid-cols-[3.5rem_minmax(0,1fr)]">
        <div className="py-3 pr-2 text-right text-[11px] tabular-nums text-zinc-400">
          {formatElapsed(event.at)}
        </div>
        <div className={cn("relative py-3", reached ? "" : "opacity-40")}>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 grid grid-cols-4"
          >
            {LANES.map((lane) => (
              <div
                key={lane.id}
                className="border-l border-zinc-800/40 first:border-l-0"
              />
            ))}
          </div>
          <div
            className={cn(
              "relative flex items-center gap-1",
              forward ? "" : "flex-row-reverse",
            )}
            style={span}
          >
            <span
              aria-hidden
              className={cn("h-2 w-2 shrink-0 rounded-full", DOT_CLASSES[tone])}
            />
            <Button
              variant="ghost"
              size="none"
              onClick={onSelect}
              aria-pressed={selected}
              aria-label={[
                event.title,
                event.request
                  ? `${event.request.method} ${event.request.path}`
                  : event.detail,
                event.status
                  ? `status ${event.status} ${event.statusLabel}`
                  : "",
                `at ${formatElapsed(event.at)}`,
              ]
                .filter(Boolean)
                .join(", ")}
              className={cn(
                "flex min-w-0 max-w-72 flex-1 flex-col items-start justify-start gap-1 rounded-lg border px-2 py-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                TONE_CLASSES[tone],
                event.outcome === "missing" ? "border-dashed" : "",
                selected
                  ? "ring-2 ring-blue-500/70 ring-offset-2 ring-offset-zinc-950"
                  : "hover:border-zinc-600",
              )}
            >
              <span className="flex w-full min-w-0 items-center gap-1.5 text-xs font-semibold">
                <OutcomeIcon outcome={event.outcome} />
                <span className="truncate">{event.title}</span>
              </span>
              {/* The two lines a developer scans wrap rather than truncate: a
                clipped "422 UNPROCESSABLE_ENT..." is the defect this review
                item was about. */}
              {secondLine ? (
                <span className="w-full min-w-0 break-words font-mono text-xs text-zinc-300">
                  {secondLine}
                </span>
              ) : null}
              {event.outcome === "error" && event.statusLabel ? (
                <span className="w-full min-w-0 break-words font-mono text-xs font-semibold">
                  {event.statusLabel}
                </span>
              ) : null}
              {event.note ? (
                <span className="text-[11px] text-zinc-400">{event.note}</span>
              ) : null}
              {event.touches?.length ? (
                <span className="flex flex-wrap gap-1">
                  {event.touches.map((touch) => (
                    <StateChip
                      key={`${touch.kind}:${touch.to}`}
                      touch={touch}
                      highlighted={selected && selectedKinds.has(touch.kind)}
                    />
                  ))}
                </span>
              ) : null}
            </Button>
            <span
              className={cn(
                "relative flex shrink-0 items-center",
                event.viaStudio ? "w-14" : "w-8",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "h-px w-full",
                  LINE_CLASSES[tone],
                  event.outcome === "missing"
                    ? "border-t border-dashed border-amber-800 bg-transparent"
                    : "",
                )}
              />
              {/* Above the line, not on it: centred on the line the badge covered
                the arrowhead, which is what says which way the call went. */}
              {event.viaStudio ? (
                <span className="absolute -top-1 left-1/2 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-full border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[11px] text-zinc-400">
                  via Studio
                </span>
              ) : null}
              {traveling ? (
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full motion-reduce:hidden",
                    DOT_CLASSES[outcomeTone(event.outcome)],
                    forward
                      ? "animate-journey-travel"
                      : "animate-journey-travel-back",
                  )}
                />
              ) : null}
              <span
                aria-hidden
                className={cn(
                  "absolute top-1/2 h-0 w-0 -translate-y-1/2 border-y-[3px] border-y-transparent",
                  forward ? "right-0 border-l-4" : "left-0 border-r-4",
                  tone === "red"
                    ? forward
                      ? "border-l-red-700"
                      : "border-r-red-700"
                    : tone === "amber"
                      ? forward
                        ? "border-l-amber-700"
                        : "border-r-amber-700"
                      : tone === "zinc"
                        ? forward
                          ? "border-l-zinc-700"
                          : "border-r-zinc-700"
                        : forward
                          ? "border-l-green-700"
                          : "border-r-green-700",
                )}
              />
            </span>
            {event.status ? (
              <span
                className={cn(
                  "flex shrink-0 flex-col items-center rounded-lg border px-1.5 py-1",
                  TONE_CLASSES[tone],
                )}
              >
                <span className="font-mono text-sm font-semibold leading-none">
                  {event.status}
                </span>
                {event.durationMs ? (
                  <span className="mt-1 text-[11px] leading-none tabular-nums opacity-70">
                    {formatElapsed(event.durationMs)}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}

function JourneyTrace({
  scenario,
  cursor,
  playing,
  selectedIndex,
  selectedKinds,
  onSelect,
}: {
  scenario: Scenario;
  cursor: number;
  playing: boolean;
  selectedIndex: number;
  selectedKinds: ReadonlySet<string>;
  onSelect: (index: number) => void;
}) {
  return (
    <section
      aria-labelledby="trace-title"
      className="flex min-w-0 flex-col rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 bg-zinc-900/70 px-4 py-3">
        <h2 id="trace-title" className="text-sm font-semibold text-zinc-100">
          Integration trace
        </h2>
        <p className="mt-0.5 text-[11px] text-zinc-400">
          One row per call: request at the caller, status at the responder.
          Select a row to inspect its evidence.
        </p>
      </div>
      <div className="min-w-0 overflow-x-auto">
        <div className="min-w-[38rem]">
          <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] border-b border-zinc-800 bg-zinc-900/30">
            <div />
            <div className="grid grid-cols-4">
              {LANES.map((lane) => (
                <div
                  key={lane.id}
                  className="border-l border-zinc-800/60 px-2 py-2 text-center text-[11px] font-medium text-zinc-400 first:border-l-0"
                >
                  {lane.label}
                </div>
              ))}
            </div>
          </div>
          {/* A fixed stage: the trace scrolls inside it so the evidence panel
              beside it stays put (item 3). */}
          <ol
            aria-label="Recorded journey events"
            className="max-h-[32rem] overflow-y-auto"
          >
            {scenario.events.map((event, index) => {
              const previous = scenario.events[index - 1];
              return (
                <EventRow
                  key={event.id}
                  event={event}
                  index={index}
                  cursor={cursor}
                  playing={playing}
                  selected={selectedIndex === index}
                  selectedKinds={selectedKinds}
                  onSelect={() => onSelect(index)}
                  waitMs={
                    previous
                      ? event.at - (previous.at + (previous.durationMs ?? 0))
                      : 0
                  }
                />
              );
            })}
          </ol>
        </div>
      </div>
    </section>
  );
}

function ResourceMap({
  scenario,
  cursor,
  selectedKinds,
  onSelect,
}: {
  scenario: Scenario;
  cursor: number;
  selectedKinds: ReadonlySet<string>;
  onSelect: (index: number) => void;
}) {
  return (
    <section
      aria-labelledby="resources-title"
      className="rounded-xl border border-zinc-800 bg-zinc-950 p-4"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2
          id="resources-title"
          className="text-sm font-semibold text-zinc-100"
        >
          Resource map
        </h2>
        <p className="text-[11px] text-zinc-400">Linked by explicit id only</p>
      </div>
      <div className="mt-3 space-y-2">
        {scenario.resources.map((resource) => {
          const touch = latestTouch(scenario, resource.kind, cursor);
          const linked = selectedKinds.has(resource.kind);
          return (
            <Button
              key={resource.kind}
              variant="ghost"
              size="none"
              onClick={() => onSelect(resource.focusEvent)}
              className={cn(
                "flex w-full flex-col items-start justify-start gap-1.5 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                touch
                  ? touch.absent
                    ? "border-dashed border-amber-800/70 bg-amber-950/10 hover:border-amber-700"
                    : "border-zinc-700 bg-zinc-900 hover:border-zinc-600"
                  : "border-dashed border-zinc-800 bg-zinc-950 opacity-50",
                linked ? "ring-2 ring-blue-500/60" : "",
              )}
            >
              <span className="flex w-full items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-zinc-300">
                  {resource.kind}
                </span>
                <span className="min-w-0 truncate font-mono text-[11px] text-zinc-400">
                  {resource.id ?? "No id recorded"}
                </span>
              </span>
              {touch ? (
                <StateChip touch={touch} hideKind />
              ) : (
                <span className="rounded border border-dashed border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-400">
                  Not observed yet
                </span>
              )}
              {linked ? (
                <span className="text-[11px] text-blue-300">
                  Changed by the selected event
                </span>
              ) : null}
            </Button>
          );
        })}
      </div>
    </section>
  );
}

function EvidencePanel({
  event,
  step,
  total,
}: {
  event: JourneyEvent;
  step: number;
  total: number;
}) {
  const [tab, setTab] = useState<"summary" | "evidence">("summary");
  const source = LANES.find((lane) => lane.id === event.from)?.label;
  const target = LANES.find((lane) => lane.id === event.to)?.label;

  return (
    <section
      aria-labelledby="event-title"
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 p-4">
        <p className="text-[11px] font-medium text-zinc-400">
          Selected event · step {step} of {total}
        </p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <h2
            id="event-title"
            className="min-w-0 text-sm font-semibold text-zinc-100"
          >
            {event.title}
          </h2>
          <span
            className={cn(
              "flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border",
              TONE_CLASSES[outcomeTone(event.outcome)],
            )}
          >
            <OutcomeIcon outcome={event.outcome} />
          </span>
        </div>
        <p className="mt-1 font-mono text-xs text-zinc-400">{event.id}</p>
        <TabStrip
          items={[
            { value: "summary", label: "Summary" },
            { value: "evidence", label: "Evidence" },
          ]}
          value={tab}
          onChange={setTab}
          label="Event details"
          panelId="evidence-panel"
          className="mt-3 flex rounded-lg border border-zinc-800 bg-zinc-900 p-1"
          tabClassName={(selected) =>
            cn(
              "flex-1 rounded px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
              selected
                ? "bg-zinc-700 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200",
            )
          }
        />
      </div>
      <div
        role="tabpanel"
        id="evidence-panel"
        aria-labelledby={`evidence-panel-tab-${tab}`}
      >
        {tab === "summary" ? (
          <div className="space-y-4 p-4">
            <p className="text-xs leading-5 text-zinc-300">{event.summary}</p>
            <dl className="space-y-2 border-t border-zinc-800 pt-3 text-xs">
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">From</dt>
                <dd className="text-right text-zinc-300">{source}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">To</dt>
                <dd className="text-right text-zinc-300">
                  {target}
                  {event.viaStudio ? " (through Studio)" : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">At</dt>
                <dd className="tabular-nums text-zinc-300">
                  {formatElapsed(event.at)}
                </dd>
              </div>
              {event.durationMs ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-zinc-400">Took</dt>
                  <dd className="tabular-nums text-zinc-300">
                    {formatElapsed(event.durationMs)}
                  </dd>
                </div>
              ) : null}
            </dl>
            {event.touches?.length ? (
              <div className="flex flex-wrap gap-1.5 border-t border-zinc-800 pt-3">
                {event.touches.map((touch) => (
                  <StateChip key={`${touch.kind}:${touch.to}`} touch={touch} />
                ))}
              </div>
            ) : null}
            <div className="rounded-lg border border-blue-900/50 bg-blue-950/20 p-3">
              <p className="text-xs font-semibold text-blue-300">
                Why Studio linked this
              </p>
              <p className="mt-1 text-xs leading-5 text-blue-200/80">
                {event.evidenceLabel}. No amount or timestamp matching.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3 p-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-zinc-400">
                Recorded request
              </p>
              <span className="rounded border border-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
                Redacted
              </span>
            </div>
            <pre
              tabIndex={0}
              aria-label="Recorded request payload"
              className="max-h-48 overflow-auto rounded-lg border border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
            >
              <code>{JSON.stringify(event.requestEvidence, null, 2)}</code>
            </pre>
            {event.responseEvidence ? (
              <>
                <p className="text-xs font-medium text-zinc-400">
                  Recorded response
                </p>
                <pre
                  tabIndex={0}
                  aria-label="Recorded response payload"
                  className="max-h-48 overflow-auto rounded-lg border border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                >
                  <code>{JSON.stringify(event.responseEvidence, null, 2)}</code>
                </pre>
              </>
            ) : null}
            <p className="text-xs leading-5 text-zinc-400">
              Raw payloads are available for verification, but they are not the
              primary explanation.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

export function JourneyInspectorMockup() {
  const [scenarioId, setScenarioId] = useState(DEFAULT_SCENARIO.id);
  const scenario =
    SCENARIOS.find((candidate) => candidate.id === scenarioId) ??
    DEFAULT_SCENARIO;
  const lastIndex = scenario.events.length - 1;
  const [cursor, setCursor] = useState(lastIndex);
  const [selectedIndex, setSelectedIndex] = useState(() =>
    openingEvent(DEFAULT_SCENARIO),
  );
  const [playing, setPlaying] = useState(false);
  const selectedEvent = scenario.events[selectedIndex] ?? scenario.events[0]!;
  const selectedKinds = new Set(
    (selectedEvent.touches ?? []).map((touch) => touch.kind),
  );
  const finalEvent = scenario.events[lastIndex]!;
  const totalMs = finalEvent.at + (finalEvent.durationMs ?? 0);

  useEffect(() => {
    if (!playing || cursor >= lastIndex) return;
    const next = cursor + 1;
    const timer = window.setTimeout(() => {
      setCursor(next);
      setSelectedIndex(next);
      if (next === lastIndex) setPlaying(false);
    }, PLAYBACK_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [cursor, lastIndex, playing]);

  function selectScenario(id: string) {
    const next =
      SCENARIOS.find((candidate) => candidate.id === id) ?? DEFAULT_SCENARIO;
    setScenarioId(next.id);
    setCursor(next.events.length - 1);
    setSelectedIndex(openingEvent(next));
    setPlaying(false);
  }

  function selectEvent(index: number) {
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

  const complete = !playing && cursor >= lastIndex;
  const failureIndex = scenario.events.findIndex(
    (event) => event.outcome !== "success",
  );
  const tone: Tone = complete
    ? scenario.outcome === "Passed"
      ? "green"
      : "red"
    : "blue";
  /* One place for progress and outcome (item 10). The old header carried a
     "Failed" pill, a 100% progress bar and a 9 / 9 counter at once, so a
     failed journey read as a completed one. */
  const status = complete
    ? scenario.outcome === "Failed"
      ? `Failed at step ${failureIndex + 1} of ${scenario.events.length}`
      : `Passed in ${scenario.events.length} steps`
    : `Step ${cursor + 1} of ${scenario.events.length}`;

  return (
    <div className="flex flex-col gap-4 p-4 sm:p-6">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold text-zinc-50">
            Journey inspector
          </h1>
          <span className="rounded-full border border-violet-800/60 bg-violet-950/30 px-2 py-0.5 text-[11px] font-medium text-violet-300">
            UI prototype
          </span>
        </div>
        <p className="mt-1 max-w-2xl text-sm text-zinc-400">
          See the customer experience and every recorded integration event as
          one connected story.
        </p>
      </header>

      <section
        aria-label="Choose a journey"
        className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 p-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <TabStrip
          items={SCENARIOS.map((candidate) => ({
            value: candidate.id,
            label: candidate.label,
          }))}
          value={scenario.id}
          onChange={selectScenario}
          label="Example journeys"
          panelId="journey-stage"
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
        <div className="flex items-center gap-2">
          <Button
            size="md"
            variant="ghost"
            onClick={() => selectEvent(Math.max(0, cursor - 1))}
            disabled={cursor === 0}
          >
            Previous
          </Button>
          <Button size="md" variant="primary" onClick={togglePlayback}>
            <PlayIcon playing={playing} />
            {playing ? "Pause" : cursor >= lastIndex ? "Replay" : "Play"}
          </Button>
          <Button
            size="md"
            variant="ghost"
            onClick={() => selectEvent(Math.min(lastIndex, cursor + 1))}
            disabled={cursor === lastIndex}
          >
            Next
          </Button>
        </div>
      </section>

      <div
        id="journey-stage"
        role="tabpanel"
        aria-labelledby={`journey-stage-tab-${scenario.id}`}
        className="flex flex-col gap-4"
      >
        <div
          className={cn(
            "flex flex-col gap-2 rounded-xl border-l-2 bg-zinc-900 px-4 py-3 md:flex-row md:items-center md:justify-between",
            tone === "red"
              ? "border-l-red-700"
              : tone === "green"
                ? "border-l-green-700"
                : "border-l-blue-600",
          )}
        >
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-zinc-50">
              {scenario.title}
            </h2>
            <p className="mt-1 max-w-3xl text-xs leading-5 text-zinc-400">
              {scenario.description}
            </p>
          </div>
          <p
            className={cn(
              "shrink-0 rounded-full border px-3 py-1 text-xs font-semibold tabular-nums",
              TONE_CLASSES[tone],
            )}
          >
            {status} · {formatElapsed(totalMs)} · Sandbox
          </p>
        </div>

        <p aria-live="polite" role="status" className="sr-only">
          {`Step ${cursor + 1} of ${scenario.events.length}. ${
            scenario.events[cursor]?.title ?? ""
          }${
            scenario.events[cursor]?.status
              ? `. Status ${scenario.events[cursor]?.status} ${
                  scenario.events[cursor]?.statusLabel ?? ""
                }`
              : ""
          }`}
        </p>

        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[12rem_minmax(0,1fr)] xl:grid-cols-[12rem_minmax(0,1fr)_17rem]">
          {/* Storefront and resource map are both "state at this moment", so
              they share the left column and the trace keeps the width. */}
          <div className="flex min-w-0 flex-col gap-4">
            <Storefront
              state={scenario.events[cursor]?.experience ?? "checkout"}
            />
            <ResourceMap
              scenario={scenario}
              cursor={cursor}
              selectedKinds={selectedKinds}
              onSelect={selectEvent}
            />
          </div>
          <JourneyTrace
            scenario={scenario}
            cursor={cursor}
            playing={playing}
            selectedIndex={selectedIndex}
            selectedKinds={selectedKinds}
            onSelect={selectEvent}
          />
          <aside
            aria-label="Selected event"
            className="lg:col-span-2 xl:sticky xl:top-4 xl:col-span-1"
          >
            <EvidencePanel
              key={selectedEvent.id}
              event={selectedEvent}
              step={selectedIndex + 1}
              total={scenario.events.length}
            />
          </aside>
        </div>
      </div>

      <p className="text-center text-[11px] text-zinc-400">
        Prototype data only. This branch defines the interaction direction for
        issue #356 and does not read Studio records yet.
      </p>
    </div>
  );
}
