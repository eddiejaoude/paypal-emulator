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
import { sandboxSimulateWebhook } from "@/app/actions/sandbox";
import { Label, SandboxSection } from "@/components/dashboard/test-lab/section";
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
}: {
  endpoints: WebhookEndpoint[];
  events: readonly SimulatableEvent[];
  initialEventType?: string;
  report: Report;
}) {
  const [eventType, setEventType] = useState<string>(
    initialEventType ?? events[0]?.value ?? "",
  );
  const [endpointId, setEndpointId] = useState(endpoints[0]?.id ?? "");
  const [pingPending, startPing] = useTransition();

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
    startPing(async () => {
      report(await sandboxSimulateWebhook(endpointId, eventType));
    });
  }

  return (
    <SandboxSection
      id="endpoint-ping"
      title="Endpoint reachability"
      description="Ask PayPal to deliver a simulated event to your registered endpoint: verifies delivery and signature validation end-to-end. PayPal generates the payload, so resource IDs won't match PayPal Emulator data."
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
            disabled={pingPending}
            className="font-medium"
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
            {pingPending ? (
              "Pinging…"
            ) : (
              // One flex item, so the Button's gap does not widen the space
              // before the arrow. The arrow is drawn, not read (#866).
              <span>
                Ping endpoint via PayPal <span aria-hidden="true">→</span>
              </span>
            )}
          </Button>
        </div>
      </form>
    </SandboxSection>
  );
}
