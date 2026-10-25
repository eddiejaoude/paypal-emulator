"use client";

/**
 * The webhook simulator panel: fire a fabricated event seeded with a real
 * order or subscription from PayPal Emulator, so the handler under test gets a payload
 * it can actually look up.
 */

import React, { useState, useTransition } from "react";
import Link from "next/link";
import { customerLabelFor, orderIntent } from "@/types";
import type { PaymentRecord, Subscriber } from "@/types";
import { Select } from "@/components/ui/select";
import type { SimulatableEvent } from "@/app/dashboard/sandbox/page";
import {
  sandboxFireMockWebhook,
  type MockDelivery,
  type SandboxResource,
} from "@/app/actions/sandbox";
// Type-only: lib/forward is server-only, and an erased import pulls in
// nothing at runtime.
import type { DeliveryMode } from "@/lib/forward";
// Pure (no server-only), so the fault-case vocabulary is safe to ship here.
import { isFaultCase, type FaultCase } from "@/lib/webhook-policy";
import {
  Label,
  SubmitButton,
  SandboxSection,
} from "@/components/dashboard/test-lab/section";
import type { Report } from "@/components/dashboard/test-lab/response-console";
import {
  FORWARD_TARGET_HREF,
  SET_FORWARD_TARGET_ACTION,
} from "@/lib/mode-copy";

// ─── Resource picker helpers ──────────────────────────────────────────────────

/** Payment events use a payment resource; subscription events use a subscription. */
function getResourceCategory(eventType: string): "order" | "subscription" {
  return eventType.startsWith("BILLING.SUBSCRIPTION.")
    ? "subscription"
    : "order";
}

interface ResourceOption {
  value: string; // resource id
  label: string; // display label in the select
  data: SandboxResource;
}

function buildResourceOptions(
  category: "order" | "subscription",
  payments: PaymentRecord[],
  subscribers: Subscriber[],
): ResourceOption[] {
  if (category === "order") {
    return payments.map((p): ResourceOption => {
      const customerLabel = customerLabelFor(p);
      return {
        value: p.id,
        label: `…${p.id.slice(-10)}  ·  ${customerLabel.length > 28 ? customerLabel.slice(0, 28) + "…" : customerLabel}  ·  ${p.currency} ${p.amount.toFixed(2)}`,
        data: {
          id: p.id,
          type: "order",
          // Only an Orders v2 order carries an intent — a reporting row
          // leaves it unset rather than claiming CAPTURE.
          intent: orderIntent(p),
          amount: p.amount,
          currency: p.currency,
          // The raw email, not the label: a handler looks the customer up
          // by it, so "unknown" must never reach the payload. An empty one
          // stays empty, and the console's chips drop it
          // (app/actions/sandbox.ts, resourceMeta).
          customer: p.customer,
          status: p.status,
        },
      };
    });
  }

  return subscribers.map((s): ResourceOption => ({
    value: s.id,
    label: `…${s.id.slice(-10)}  ·  ${s.email.length > 28 ? s.email.slice(0, 28) + "…" : s.email}  ·  ${s.planName}`,
    data: {
      id: s.id,
      type: "subscription",
      // Amount and currency only where PayPal stated them (#881): a
      // subscription with no price fires its events without one.
      ...s.price,
      customer: s.email,
      planId: s.planId,
      planName: s.planName,
      status: s.status,
    },
  }));
}

// ─── Delivery mode ────────────────────────────────────────────────────────────

const DELIVERY_MODES: ReadonlyArray<{ value: DeliveryMode; label: string }> = [
  { value: "normal", label: "Once, immediately (normal)" },
  { value: "duplicate", label: "Twice: duplicate delivery" },
  { value: "out-of-order", label: "Two events, delivered in reverse" },
  { value: "delayed", label: "Delayed by N seconds" },
];

/**
 * The fault tests (#359), in their own group so a deliberately broken
 * delivery can never be mistaken for one of PayPal's ordinary behaviors.
 */
const FAULT_MODES: ReadonlyArray<{ value: FaultCase; label: string }> = [
  { value: "dropped", label: "Dropped: never delivered" },
  { value: "receiver-timeout", label: "Receiver timeout: stop waiting early" },
  { value: "stale-timestamp", label: "Stale timestamp: signed an hour ago" },
  { value: "tampered-body", label: "Tampered body: original signature" },
  { value: "invalid-signature", label: "Invalid signature" },
];

/**
 * The delays worth offering: long enough that the handler has certainly
 * moved on, short enough to sit and watch. The server clamps anything past
 * its own ceiling (lib/forward.ts).
 */
const DELAY_CHOICES = [5, 15, 30, 60] as const;

/**
 * Receiver deadlines, all shorter than the ordinary 5s ceiling so a handler
 * can be made to miss one with a short sleep. The server clamps anything
 * else to that ceiling (lib/forward.ts).
 */
const TIMEOUT_CHOICES = [1, 2, 3] as const;

const DELIVERY_HINTS: Record<DeliveryMode, string> = {
  normal: "One delivery, straight away: what a healthy PayPal does.",
  duplicate:
    "The same event id, POSTed twice. A handler without de-duplication will process it twice; the Webhooks feed records both attempts on one event.",
  "out-of-order":
    "Both events are applied to PayPal Emulator's data in order, then delivered in reverse: the second one arrives first, as PayPal's unordered delivery can.",
  delayed:
    "Fires in the background after the delay, so your handler sees it long after the API call that caused it returned.",
  dropped:
    "PayPal Emulator records the event and sends nothing, as if PayPal never delivered it. PayPal Emulator's data still moves, so your app has to notice the missing event and read the resource.",
  "receiver-timeout":
    "PayPal Emulator waits only this long for your app to answer, then aborts the request and records a timeout. Retry forward, in the event's drawer on the Webhooks page, delivers the same event id again, as PayPal does.",
  "stale-timestamp":
    "A valid signature, over a transmission time one hour before the delivery. Only a handler that checks PAYPAL-TRANSMISSION-TIME refuses it.",
  "tampered-body":
    "PayPal Emulator signs the event, then changes the amount (or the summary) and sends the changed body with the original signature. Your handler should refuse it. PayPal Emulator does not apply it to its own data.",
  "invalid-signature":
    "The body is untouched, but the signature was not made by the signing certificate. Your handler should refuse it. PayPal Emulator does not apply it to its own data.",
};

// ─── Webhook simulator section ────────────────────────────────────────────────

export function WebhookSection({
  events,
  forwardUrl,
  payments,
  subscribers,
  initialEventType,
  report,
}: {
  events: readonly SimulatableEvent[];
  forwardUrl: string;
  payments: PaymentRecord[];
  subscribers: Subscriber[];
  initialEventType?: string;
  report: Report;
}) {
  const [eventType, setEventType] = useState<string>(
    initialEventType ?? events[0]?.value ?? "",
  );

  const [mockPending, startMock] = useTransition();

  // Resource picker — always shown, always feeds real data into the mock payload
  const resourceCategory = getResourceCategory(eventType);
  const resourceOptions = buildResourceOptions(
    resourceCategory,
    payments,
    subscribers,
  );
  const [selectedResourceId, setSelectedResourceId] = useState<string>(
    resourceOptions[0]?.value ?? "",
  );

  const hasForward = !!forwardUrl;

  function handleEventTypeChange(newType: string) {
    setEventType(newType);
    if (getResourceCategory(newType) !== resourceCategory) {
      const newOptions = buildResourceOptions(
        getResourceCategory(newType),
        payments,
        subscribers,
      );
      setSelectedResourceId(newOptions[0]?.value ?? "");
    }
  }

  // ── Unhappy delivery ──────────────────────────────────────────────────────
  //
  // PayPal is at-least-once and unordered; PayPal Emulator's simulator was neither, so
  // a handler with no de-duplication looked exactly like a correct one (#40).
  const [mode, setMode] = useState<DeliveryMode>("normal");
  const [secondEventType, setSecondEventType] = useState<string>(
    events[1]?.value ?? events[0]?.value ?? "",
  );
  const [delaySeconds, setDelaySeconds] = useState(5);
  const [timeoutSeconds, setTimeoutSeconds] = useState(2);

  const delivery: MockDelivery = {
    mode,
    ...(mode === "out-of-order" ? { secondEventType } : {}),
    ...(mode === "delayed" ? { delaySeconds } : {}),
    ...(mode === "receiver-timeout" ? { timeoutSeconds } : {}),
  };

  // Direct mock POST seeded with real resource data
  function handleMockSubmit(e: React.FormEvent) {
    e.preventDefault();
    const resource = resourceOptions.find(
      (o) => o.value === selectedResourceId,
    )?.data;
    startMock(async () => {
      report(await sandboxFireMockWebhook(eventType, resource, delivery));
    });
  }

  return (
    <SandboxSection
      id="simulator"
      title="Webhook Simulator"
      description="Fire a test event seeded with real data from PayPal Emulator: your handler gets a payload it can actually look up."
    >
      <form onSubmit={handleMockSubmit} className="flex flex-col gap-3">
        {/* Event type */}
        <div>
          <Label htmlFor="sandbox-event-type">Event type</Label>
          <Select
            id="sandbox-event-type"
            value={eventType}
            onChange={(e) => handleEventTypeChange(e.target.value)}
          >
            {events.map((ev) => (
              <option key={ev.value} value={ev.value}>
                {ev.value}
              </option>
            ))}
          </Select>
        </div>

        {/* Resource picker */}
        <div>
          <Label htmlFor="sandbox-resource">
            {resourceCategory === "order" ? "Order" : "Subscription"}{" "}
            <span className="text-zinc-400">(embedded in payload)</span>
          </Label>
          {resourceOptions.length > 0 ? (
            <>
              <Select
                id="sandbox-resource"
                value={selectedResourceId}
                onChange={(e) => setSelectedResourceId(e.target.value)}
              >
                {resourceOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
              <p className="mt-1.5 text-[11px] text-zinc-400">
                Payload will include this{" "}
                {resourceCategory === "order"
                  ? "order's ID, amount, and customer email"
                  : "subscription's ID, plan ID, and subscriber email"}
                .
              </p>
            </>
          ) : (
            <div className="mt-1.5 rounded border border-zinc-800 bg-zinc-950/40 px-3 py-2.5">
              <p className="text-xs text-zinc-400">
                No {resourceCategory === "order" ? "payments" : "subscriptions"}{" "}
                in PayPal Emulator yet. A mock resource ID will be used. Sync
                your PayPal data to pick a real one.
              </p>
            </div>
          )}
        </div>

        {/* Delivery mode — PayPal is at-least-once and unordered (#40) */}
        <div>
          <Label htmlFor="sandbox-delivery-mode">
            Delivery{" "}
            <span className="text-zinc-400">
              (PayPal is at-least-once and unordered)
            </span>
          </Label>
          <Select
            id="sandbox-delivery-mode"
            value={mode}
            onChange={(e) => setMode(e.target.value as DeliveryMode)}
          >
            {DELIVERY_MODES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
            <optgroup label="Fault tests (PayPal Emulator-generated)">
              {FAULT_MODES.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </optgroup>
          </Select>

          {mode === "out-of-order" && (
            <div className="mt-2">
              <Label htmlFor="sandbox-second-event">
                Second event{" "}
                <span className="text-zinc-400">(delivered FIRST)</span>
              </Label>
              <Select
                id="sandbox-second-event"
                value={secondEventType}
                onChange={(e) => setSecondEventType(e.target.value)}
              >
                {events.map((ev) => (
                  <option key={ev.value} value={ev.value}>
                    {ev.value}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {mode === "delayed" && (
            <div className="mt-2">
              <Label htmlFor="sandbox-delay">Delay</Label>
              <Select
                id="sandbox-delay"
                value={String(delaySeconds)}
                onChange={(e) => setDelaySeconds(Number(e.target.value))}
              >
                {DELAY_CHOICES.map((seconds) => (
                  <option key={seconds} value={seconds}>
                    {seconds} seconds
                  </option>
                ))}
              </Select>
            </div>
          )}

          {mode === "receiver-timeout" && (
            <div className="mt-2">
              <Label htmlFor="sandbox-receiver-timeout">
                Stop waiting after
              </Label>
              <Select
                id="sandbox-receiver-timeout"
                value={String(timeoutSeconds)}
                onChange={(e) => setTimeoutSeconds(Number(e.target.value))}
              >
                {TIMEOUT_CHOICES.map((seconds) => (
                  <option key={seconds} value={seconds}>
                    {seconds} {seconds === 1 ? "second" : "seconds"}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <p className="mt-1.5 text-[11px] text-zinc-400">
            {DELIVERY_HINTS[mode]}
          </p>
          {isFaultCase(mode) && (
            <p className="mt-1 text-[11px] text-zinc-400">
              PayPal Emulator-generated test traffic: sent with an{" "}
              <code className="font-mono">x-paypal-emulator-test-case</code>{" "}
              header and labeled as a test in the Webhooks feed.
            </p>
          )}
        </div>

        {/* Send button */}
        <div>
          <SubmitButton
            pending={mockPending}
            label="Send mock event"
            pendingLabel="Sending…"
          />
          {hasForward ? (
            <p className="mt-1.5 text-[11px] text-zinc-400">
              POSTing directly to{" "}
              <span className="font-mono">{forwardUrl}</span>
            </p>
          ) : (
            <p className="mt-1.5 text-[11px] text-amber-600">
              No forward target is set, so PayPal Emulator has nowhere to
              deliver this event.{" "}
              <Link
                href={FORWARD_TARGET_HREF}
                className="underline underline-offset-2 hover:text-amber-500"
              >
                {SET_FORWARD_TARGET_ACTION}
              </Link>
            </p>
          )}
        </div>
      </form>
    </SandboxSection>
  );
}
