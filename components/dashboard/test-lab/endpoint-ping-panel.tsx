"use client";

/**
 * The endpoint-reachability panel: ask PayPal to deliver a simulated event to
 * a registered endpoint. Unlike the simulator it needs a registered endpoint
 * and PayPal writes the payload, so the root renders it last — and only when
 * there is an endpoint to aim at.
 */

import React, { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import type { WebhookEndpoint } from "@/types";
import type { SimulatableEvent } from "@/app/dashboard/sandbox/page";
import { MUTATIONS_BLOCKED_REASON } from "@/lib/test-lab";
import { sandboxSimulateWebhook } from "@/app/actions/sandbox";
import { Label, SandboxSection } from "@/components/dashboard/test-lab/section";
import {
  ConfirmPrompt,
  LockedNotice,
  useLiveConfirm,
  type WriteGate,
} from "@/components/dashboard/test-lab/live-gate";
import type { Report } from "@/components/dashboard/test-lab/response-console";

/**
 * Asks PayPal to deliver a simulated event to a registered webhook endpoint.
 * Its own section, after the scripted scenarios: unlike the simulator above
 * it needs a registered endpoint, PayPal generates the payload, and it is the
 * page's least-used control — so it sits last rather than in the middle of the
 * tester.
 */
export function EndpointPingSection({
  endpoints,
  events,
  initialEventType,
  report,
  gate,
}: {
  endpoints: WebhookEndpoint[];
  events: readonly SimulatableEvent[];
  initialEventType?: string;
  report: Report;
  gate: WriteGate;
}) {
  const [eventType, setEventType] = useState<string>(
    initialEventType ?? events[0]?.value ?? "",
  );
  const [endpointId, setEndpointId] = useState(endpoints[0]?.id ?? "");
  const [pingPending, startPing] = useTransition();

  const confirm = useLiveConfirm(gate.confirmLive);

  // Same reconciliation as the plan select: `endpoints[0]` seeds this once, so
  // deleting or re-registering an endpoint left the form holding an id PayPal
  // no longer knows. Re-seed during render only when the selected endpoint is
  // gone, so adding a second one does not move the user's choice.
  const endpointFallback = endpoints[0]?.id ?? "";
  if (
    endpointId !== endpointFallback &&
    !endpoints.some((ep) => ep.id === endpointId)
  ) {
    setEndpointId(endpointFallback);
  }

  function handlePing(e: React.FormEvent) {
    e.preventDefault();
    const endpoint = endpoints.find((ep) => ep.id === endpointId);
    confirm.request(
      `Ask live PayPal to deliver a simulated ${eventType} to ${endpoint?.url ?? endpointId}?`,
      () =>
        startPing(async () => {
          report(await sandboxSimulateWebhook(endpointId, eventType));
        }),
    );
  }

  return (
    <SandboxSection
      id="endpoint-ping"
      title="Endpoint reachability"
      description="Ask PayPal to deliver a simulated event to your registered endpoint — verifies delivery and signature validation end-to-end. PayPal generates the payload, so resource IDs won't match Studio data."
    >
      <form onSubmit={handlePing} className="flex flex-col gap-3">
        <div>
          <Label htmlFor="sandbox-ping-event-type">Event to deliver</Label>
          <Select
            id="sandbox-ping-event-type"
            value={eventType}
            onChange={(e) => setEventType(e.target.value)}
          >
            {events.map((ev) => (
              <option key={ev.value} value={ev.value}>
                {ev.value}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="sandbox-endpoint">Registered endpoint</Label>
          <Select
            id="sandbox-endpoint"
            value={endpointId}
            onChange={(e) => setEndpointId(e.target.value)}
          >
            {endpoints.map((ep) => (
              <option key={ep.id} value={ep.id}>
                {ep.url}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Button
            type="submit"
            size="lg"
            disabled={pingPending || gate.blocked}
            title={gate.blocked ? MUTATIONS_BLOCKED_REASON : undefined}
            className={`font-medium ${gate.blocked ? "disabled:cursor-not-allowed" : ""}`}
          >
            {pingPending && (
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden
                className="animate-spin"
              >
                <path
                  d="M14 8A6 6 0 1 1 8 2"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
                <path
                  d="M8 2l2.5 2.5L8 7"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
            {pingPending ? "Pinging…" : "Ping endpoint via PayPal →"}
          </Button>
        </div>
      </form>
      {gate.blocked && <LockedNotice />}
      {confirm.pending && (
        <ConfirmPrompt pending={confirm.pending} onDismiss={confirm.dismiss} />
      )}
    </SandboxSection>
  );
}
