"use client";

/**
 * The webhook simulator panel: fire a fabricated event seeded with a real
 * order or subscription from Studio, so the handler under test gets a payload
 * it can actually look up.
 */

import React, { useState, useTransition } from "react";
import { orderIntent } from "@/types";
import type { PaymentRecord, Subscriber } from "@/types";
import { Select } from "@/components/ui/select";
import type { SimulatableEvent } from "@/app/dashboard/sandbox/page";
import {
  sandboxFireMockWebhook,
  type SandboxResource,
} from "@/app/actions/sandbox";
import {
  Label,
  SubmitButton,
  SandboxSection,
} from "@/components/dashboard/test-lab/section";
import {
  ConfirmPrompt,
  LockedNotice,
  useLiveConfirm,
  type WriteGate,
} from "@/components/dashboard/test-lab/live-gate";
import type { Report } from "@/components/dashboard/test-lab/response-console";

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
    return payments.map(
      (p): ResourceOption => ({
        value: p.id,
        label: `…${p.id.slice(-10)}  ·  ${p.customer.length > 28 ? p.customer.slice(0, 28) + "…" : p.customer}  ·  ${p.currency} ${p.amount.toFixed(2)}`,
        data: {
          id: p.id,
          type: "order",
          // Only an Orders v2 order carries an intent — a reporting row
          // leaves it unset rather than claiming CAPTURE.
          intent: orderIntent(p),
          amount: p.amount,
          currency: p.currency,
          customer: p.customer,
          status: p.status,
        },
      }),
    );
  }

  return subscribers.map(
    (s): ResourceOption => ({
      value: s.id,
      label: `…${s.id.slice(-10)}  ·  ${s.email.length > 28 ? s.email.slice(0, 28) + "…" : s.email}  ·  ${s.planName}`,
      data: {
        id: s.id,
        type: "subscription",
        amount: s.amount,
        currency: s.currency,
        customer: s.email,
        planId: s.planId,
        planName: s.planName,
        status: s.status,
      },
    }),
  );
}

// ─── Webhook simulator section ────────────────────────────────────────────────

export function WebhookSection({
  events,
  forwardUrl,
  payments,
  subscribers,
  initialEventType,
  report,
  gate,
}: {
  events: readonly SimulatableEvent[];
  forwardUrl: string;
  payments: PaymentRecord[];
  subscribers: Subscriber[];
  initialEventType?: string;
  report: Report;
  gate: WriteGate;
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

  const confirm = useLiveConfirm(gate.confirmLive);

  // Direct mock POST seeded with real resource data
  function handleMockSubmit(e: React.FormEvent) {
    e.preventDefault();
    const resource = resourceOptions.find(
      (o) => o.value === selectedResourceId,
    )?.data;
    confirm.request(
      `Deliver a fabricated ${eventType} for ${resource?.id ?? "a mock resource"} to ${forwardUrl}, and move Studio's stored copy of it to match?`,
      () =>
        startMock(async () => {
          report(await sandboxFireMockWebhook(eventType, resource));
        }),
    );
  }

  return (
    <SandboxSection
      id="simulator"
      title="Webhook Simulator"
      description="Fire a test event seeded with real data from Studio — your handler gets a payload it can actually look up."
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
            <span className="text-zinc-400">— embedded in payload</span>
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
                in Studio yet — a mock resource ID will be used. Sync your
                PayPal data to pick a real one.
              </p>
            </div>
          )}
        </div>

        {/* Send button */}
        <div>
          <SubmitButton
            pending={mockPending}
            label="Send mock event"
            pendingLabel="Sending…"
            locked={gate.blocked}
          />
          {hasForward ? (
            <p className="mt-1.5 text-[11px] text-zinc-400">
              POSTing directly to{" "}
              <span className="font-mono">{forwardUrl}</span>
            </p>
          ) : (
            <p className="mt-1.5 text-[11px] text-amber-600">
              Set <code className="font-mono">STUDIO_FORWARD_URL</code> in your
              .env so Studio knows where to deliver this event.
            </p>
          )}
        </div>
      </form>
      {gate.blocked && (
        <>
          <LockedNotice />
          <p className="text-[11px] text-zinc-400">
            A simulated event also moves Studio&apos;s stored copy of the
            resource it names — an invented capture on a real live payment — so
            it is refused with the rest.
          </p>
        </>
      )}
      {confirm.pending && (
        <ConfirmPrompt pending={confirm.pending} onDismiss={confirm.dismiss} />
      )}
    </SandboxSection>
  );
}
