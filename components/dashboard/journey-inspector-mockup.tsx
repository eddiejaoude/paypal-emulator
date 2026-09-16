"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  formatElapsed,
  JourneyTrace,
  LANES,
  OutcomeIcon,
  outcomeTone,
  ResourceMap,
  StateChip,
  Storefront,
  TabStrip,
  TONE_CLASSES,
  PlayIcon,
  type ExperienceState,
  type JourneyEvent,
  type JourneyResource,
  type Outcome,
  type ResourceTouch,
  type Tone,
} from "@/components/dashboard/journey-visuals";
import { cn } from "@/lib/cn";

/**
 * Journey inspector, interaction prototype for issue #356. Nothing here reads
 * Studio records: the three scenarios below are the fixture.
 *
 * The lanes, tones, state chips, customer screen and swimlane trace live in
 * components/dashboard/journey-visuals.tsx, because the guided recording
 * prototype for #444 draws the same journey while it is still being recorded.
 * This file owns the fixture, the evidence panel and the page shell.
 */

interface Scenario {
  id: string;
  label: string;
  title: string;
  description: string;
  outcome: "Passed" | "Failed";
  events: JourneyEvent[];
  resources: JourneyResource[];
}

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

const PLAYBACK_STEP_MS = 850;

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
              resources={scenario.resources}
              events={scenario.events}
              cursor={cursor}
              selectedKinds={selectedKinds}
              onSelect={selectEvent}
            />
          </div>
          <JourneyTrace
            events={scenario.events}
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
