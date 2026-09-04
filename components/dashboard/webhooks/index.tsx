"use client";

/**
 * The Webhooks page's client root: the forward-policy banners, the numbers,
 * the endpoints, the event feed, and the drawer the feed opens. Each of those
 * lives in its own module beside this one; what is left here is the layout and
 * the single piece of state they share — which event is being inspected.
 */

import React, { useCallback, useState } from "react";
import type { WebhookEventSummary, WebhookEndpoint } from "@/types";
import type { DeleteWebhookResult } from "@/app/actions/webhook";
import {
  ForwardStatus,
  type ForwardPolicyState,
} from "@/components/dashboard/webhooks/forward-status";
import { CoverageStrip } from "@/components/dashboard/webhooks/coverage-strip";
import { EndpointsSection } from "@/components/dashboard/webhooks/endpoints";
import { EventFeed } from "@/components/dashboard/webhooks/event-feed";
import { EventDrawer } from "@/components/dashboard/webhooks/payload-drawer";

// ─── Main client component ────────────────────────────────────────────────────

interface Props {
  /** Server-rendered handler-coverage panel (RSC passed through as a slot). */
  coverage?: React.ReactNode;
  /** One page of events, payload-free — the drawer fetches full details. */
  events: WebhookEventSummary[];
  /** Total events across all pages. */
  total: number;
  page: number;
  pageSize: number;
  endpoints: WebhookEndpoint[];
  /**
   * Delivery stats computed server-side over the recent (≤200) events.
   * `blocked` counts deliveries Studio refused to forward — never mixed into
   * `failed`, which means "your handler didn't accept it".
   *
   * The three counts describe the feed as listed (seeded samples included);
   * `acceptanceRate` is the shared handler-acceptance metric from
   * lib/webhook-health, which counts real deliveries only.
   */
  stats: {
    delivered: number;
    failed: number;
    blocked: number;
    /** Deliveries Studio is holding until PayPal answers — not rejected. */
    heldForVerification: number;
    /** 2xx share of real forwarded deliveries; null when there are none. */
    acceptanceRate: number | null;
    /** How many real deliveries `acceptanceRate` is measured over. */
    acceptanceOf: number;
    /**
     * Seeded samples excluded from the rate. Named on screen so the tiles
     * above — which count the feed as listed — cannot read as a contradiction
     * of "no real deliveries yet".
     */
    seededSamples: number;
  };
  forwardPolicy: ForwardPolicyState;
  activeTunnelWebhookId: string | null;
  onDeleteEndpoint: (id: string) => Promise<DeleteWebhookResult>;
  /** Event to preselect in the drawer (from ?event= deep links). */
  initialEventId?: string | null;
}

export function WebhooksClient({
  coverage,
  events,
  total,
  page,
  pageSize,
  endpoints,
  stats,
  forwardPolicy,
  activeTunnelWebhookId,
  onDeleteEndpoint,
  initialEventId = null,
}: Props) {
  const [selectedId, setSelectedId] = useState<string | null>(initialEventId);
  const closeDrawer = useCallback(() => setSelectedId(null), []);

  const {
    delivered,
    failed,
    blocked,
    heldForVerification,
    acceptanceRate,
    acceptanceOf,
    seededSamples,
  } = stats;

  return (
    <>
      <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
        {/* Page header. One endpoint CTA lives on this page — "New endpoint"
            in the Endpoints section, which opens the inline form. The header
            used to carry a second, differently-labelled anchor to the PayPal
            Developer Dashboard for the same intent (#103). */}
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Webhooks</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Registered endpoints and recent delivery events.
          </p>
        </div>

        <ForwardStatus
          heldForVerification={heldForVerification}
          forwardPolicy={forwardPolicy}
        />

        <CoverageStrip
          total={total}
          delivered={delivered}
          failed={failed}
          blocked={blocked}
          coverage={coverage}
        />

        {/* Endpoints and the event feed, full width: the feed is the page's
            primary content and its table needs the room (#103). */}
        <div className="flex min-w-0 flex-col gap-8">
          <EndpointsSection
            endpoints={endpoints}
            activeTunnelWebhookId={activeTunnelWebhookId}
            onDeleteEndpoint={onDeleteEndpoint}
          />

          <EventFeed
            events={events}
            total={total}
            page={page}
            pageSize={pageSize}
            acceptanceRate={acceptanceRate}
            acceptanceOf={acceptanceOf}
            seededSamples={seededSamples}
            onSelect={setSelectedId}
          />
        </div>
      </div>

      {/* Drawer */}
      {selectedId && (
        <EventDrawer
          eventId={selectedId}
          onClose={closeDrawer}
          overrideActive={forwardPolicy.overrideActive}
        />
      )}
    </>
  );
}
