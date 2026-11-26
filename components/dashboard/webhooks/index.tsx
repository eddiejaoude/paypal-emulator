"use client";

/**
 * The Webhooks page's client root: the forward-policy banners, the numbers,
 * the endpoints, the event feed, and the drawer the feed opens. Each of those
 * lives in its own module beside this one; what is left here is the layout and
 * the single piece of state they share — which event is being inspected,
 * which is `?event=` in the URL.
 */

import React, { useCallback, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import type {
  WebhookEvent,
  WebhookEventSummary,
  WebhookEndpoint,
} from "@/types";
import type { DeleteWebhookResult } from "@/app/actions/webhook";
import { ForwardStatus } from "@/components/dashboard/webhooks/forward-status";
import { CoverageStrip } from "@/components/dashboard/webhooks/coverage-strip";
import { EndpointsSection } from "@/components/dashboard/webhooks/endpoints";
import { EventFeed } from "@/components/dashboard/webhooks/event-feed";
import { EventDrawer } from "@/components/dashboard/webhooks/payload-drawer";
import { exportFixtureLibrary } from "@/app/actions/fixtures";
import { Button, ButtonLink } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useServerAction } from "@/components/ui/use-server-action";
import { firstParam } from "@/lib/search-params";
import { WEBHOOK_EVENT_PARAM } from "@/lib/webhook-event-href";

// ─── Fixture library export ───────────────────────────────────────────────────

/**
 * "Export fixture library": every tracked event type as a signed delivery —
 * headers, envelope and a generated `fixtures/index.ts` — in one zip.
 *
 * The drawer already downloads ONE payload; a handler test suite wants the
 * whole set, which is what this is. The archive is built server-side (the
 * payloads come from the emulator's builders and the signatures from its
 * per-install key) and saved client-side, the way the diagnostic bundle is.
 */
function FixtureLibraryButton() {
  const [saved, setSaved] = useState<number | null>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not build the fixture library. Nothing was downloaded: " +
      "try the export again.",
  });

  function save() {
    setSaved(null);
    run(() => exportFixtureLibrary(), {
      onSuccess: (result) => {
        const archive = result.archive;
        if (!archive) return;
        const bytes = Uint8Array.from(atob(archive.base64), (c) =>
          c.charCodeAt(0),
        );
        const url = URL.createObjectURL(
          new Blob([bytes], { type: "application/zip" }),
        );
        const a = document.createElement("a");
        a.href = url;
        a.download = archive.fileName;
        a.click();
        URL.revokeObjectURL(url);
        setSaved(archive.types.length);
      },
    });
  }

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <Button
        onClick={save}
        disabled={isPending}
        title="Every tracked event type as a signed JSON fixture (envelope + headers), plus a fixtures/index.ts helper for your handler tests"
      >
        {isPending ? "Building…" : "Export fixture library"}
      </Button>
      {saved !== null && (
        <span className="text-xs text-zinc-400">
          {saved} event types exported
        </span>
      )}
      {error && (
        <span role="alert" className="text-xs text-red-400">
          {error}
        </span>
      )}
    </div>
  );
}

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
   * PayPal Emulator's tracked event catalogue, for the endpoint event-type editor.
   * Passed in rather than imported: the catalogue lives behind
   * lib/webhook-subscriptions, which is server-only.
   */
  trackedEventTypes: readonly string[];
  /**
   * Delivery stats computed server-side over the recent (≤200) events.
   * `blocked` counts deliveries PayPal Emulator refused to forward — never mixed into
   * `failed`, which means "your handler didn't accept it".
   *
   * The three counts describe the feed as listed (seeded samples included);
   * `acceptanceRate` is the shared handler-acceptance metric from
   * lib/webhook-health, which counts real deliveries only.
   */
  stats: {
    delivered: number;
    /** How many of `delivered` are seeded samples, named on the tile. */
    deliveredSamples: number;
    failed: number;
    blocked: number;
    /** Deliveries PayPal Emulator is holding until PayPal answers — not rejected. */
    heldForVerification: number;
    /** 2xx share of real deliveries the handler answered; null when none was. */
    acceptanceRate: number | null;
    /** How many real deliveries the handler answered: what the rate is over. */
    acceptanceOf: number;
    /** Real forwarded deliveries nothing answered at all (#1181). */
    acceptanceNoAnswer: number;
    /**
     * Seeded samples excluded from the rate. Named on screen so the tiles
     * above — which count the feed as listed — cannot read as a contradiction
     * of "no real deliveries yet".
     */
    seededSamples: number;
  };
  /** Resolved PAYPAL_EMULATOR_FORWARD_UNVERIFIED bypass (see lib/webhook-policy). */
  overrideActive: boolean;
  activeTunnelWebhookId: string | null;
  onDeleteEndpoint: (id: string) => Promise<DeleteWebhookResult>;
  /**
   * The `?event=` id the page was rendered with: the id `initialEvent`
   * belongs to. The open drawer itself is read from the URL, not from this.
   */
  initialEventId?: string | null;
  /**
   * That event in full, read on the server with the page so the deep link
   * opens on its content (`null` when the id names no event). Handed to the
   * drawer for the open the URL asked for and no other: once that drawer
   * closes, or a row is picked, every open from the feed fetches.
   */
  initialEvent?: WebhookEvent | null;
  /**
   * Set while the feed holds the deliveries behind one count on the Health
   * page (#353): what the list is, how many it holds, and the query that
   * keeps it on paging. `total` above still counts every stored event, which
   * is what the tiles report.
   */
  healthFilter?: {
    title: string;
    description: string;
    total: number;
    params: Record<string, string>;
  } | null;
}

export function WebhooksClient({
  coverage,
  events,
  total,
  page,
  pageSize,
  endpoints,
  trackedEventTypes,
  stats,
  overrideActive,
  activeTunnelWebhookId,
  onDeleteEndpoint,
  initialEventId = null,
  initialEvent,
  healthFilter = null,
}: Props) {
  const searchParams = useSearchParams();
  // The open event IS `?event=`, not a copy of it, the same way the
  // Explorer's selection is `?op=`: window.history.pushState integrates with
  // the App Router, so useSearchParams re-renders this on an open AND on
  // Back, and a deep link opens the drawer on the server render. The route
  // is dynamic (the page awaits searchParams), so the first paint has it.
  // Read through firstParam, as the page reads it for the seed: trimmed and
  // bounded, so a padded `?event=%20WH-1%20` opens WH-1 on the page's copy
  // rather than fetching an id no event has.
  const selectedId =
    firstParam(searchParams.get(WEBHOOK_EVENT_PARAM) ?? undefined) ?? null;
  // Whether the open drawer is the one this page was loaded with. That is
  // the only drawer with no history entry of its own: every other way in
  // on this page (a feed row, the sidebar's Activity links, the palette's
  // router.push) is a same-document navigation that pushed one, so closing
  // pops it. A landed drawer (a link from another page, a pasted URL) is
  // closed in place instead, because popping would leave the page. Cleared
  // on its first close; nothing after that was loaded with the document.
  const landedWithEvent = useRef(selectedId !== null);
  // The server's copy is as old as the page load. A Retry forward in the
  // deep-linked drawer re-reads the event and refreshes the page, but a row
  // reopened before that refresh lands would remount on the stale copy, and
  // a mounted drawer reads its seed once. So the seed is spent by the first
  // close or pick, and from then on the drawer fetches like any other open
  // (#923). Back to the deep-linked entry after that fetches too.
  const [seedSpent, setSeedSpent] = useState(false);

  const openEvent = useCallback(
    (id: string) => {
      setSeedSpent(true);
      // Every other parameter (page, health, from, to) is kept.
      const query = new URLSearchParams(searchParams.toString());
      query.set(WEBHOOK_EVENT_PARAM, id);
      window.history.pushState(
        null,
        "",
        `${window.location.pathname}?${query}`,
      );
    },
    [searchParams],
  );

  // Stable, and reads the ref and the live URL rather than state: the
  // drawer's focus effect depends on onClose, and re-running it would move
  // focus back into the dialog mid-close.
  const closeDrawer = useCallback(() => {
    setSeedSpent(true);
    if (!landedWithEvent.current) {
      // The same as the browser's Back: the feed's URL comes back, and a
      // later Back leaves the page rather than reopening the drawer.
      window.history.back();
      return;
    }
    landedWithEvent.current = false;
    const query = new URLSearchParams(window.location.search);
    query.delete(WEBHOOK_EVENT_PARAM);
    const rest = query.toString();
    window.history.replaceState(
      null,
      "",
      rest ? `${window.location.pathname}?${rest}` : window.location.pathname,
    );
  }, []);

  const {
    delivered,
    deliveredSamples,
    failed,
    blocked,
    heldForVerification,
    acceptanceRate,
    acceptanceOf,
    acceptanceNoAnswer,
    seededSamples,
  } = stats;

  return (
    <>
      <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
        {/* Page header. One endpoint CTA lives on this page — "New endpoint"
            in the Endpoints section, which opens the inline form. The header
            used to carry a second, differently-labelled anchor to the PayPal
            Developer Dashboard for the same intent (#103). The one control
            here is an EXPORT, not a second way to register an endpoint. */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h1 className="text-xl font-semibold text-zinc-50">Webhooks</h1>
            <p className="mt-1 text-sm text-zinc-400">
              Registered endpoints and recent delivery events.
            </p>
          </div>
          <FixtureLibraryButton />
        </div>

        <ForwardStatus
          heldForVerification={heldForVerification}
          overrideActive={overrideActive}
        />

        <CoverageStrip
          total={total}
          delivered={delivered}
          deliveredSamples={deliveredSamples}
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
            trackedEventTypes={trackedEventTypes}
          />
          {healthFilter && (
            <Card>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-zinc-100">
                    {healthFilter.title}
                  </p>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    {healthFilter.description}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <ButtonLink
                    href="/dashboard/health"
                    variant="link"
                    className="text-xs text-blue-400 hover:text-blue-300"
                  >
                    Back to health
                  </ButtonLink>
                  <ButtonLink
                    href="/dashboard/webhooks"
                    variant="link"
                    className="text-xs text-blue-400 hover:text-blue-300"
                  >
                    Show all events
                  </ButtonLink>
                </div>
              </div>
            </Card>
          )}

          <EventFeed
            events={events}
            total={healthFilter?.total ?? total}
            page={page}
            pageSize={pageSize}
            acceptanceRate={acceptanceRate}
            acceptanceOf={acceptanceOf}
            acceptanceNoAnswer={acceptanceNoAnswer}
            seededSamples={seededSamples}
            filterParams={healthFilter?.params}
            onSelect={openEvent}
          />
        </div>
      </div>

      {/* Drawer */}
      {selectedId && (
        <EventDrawer
          eventId={selectedId}
          initialEvent={
            seedSpent || selectedId !== initialEventId
              ? undefined
              : initialEvent
          }
          onClose={closeDrawer}
          overrideActive={overrideActive}
        />
      )}
    </>
  );
}
