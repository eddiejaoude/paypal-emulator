import {
  listWebhookEvents,
  listWebhookEventsForHealth,
  listWebhookEventsPage,
  listWebhookEndpoints,
} from "@/lib/paypal";
import {
  healthFilterLabel,
  healthFilterParams,
  parseHealthFilter,
  type WebhookHealthFilter,
} from "@/lib/health-history";
import { fmtIsoLondon } from "@/lib/format";
import { getTunnelStatus } from "@/app/actions/tunnel";
import { getUnverifiedForwardOverride, hasForwardUrl } from "@/lib/env";
import type { WebhookEvent } from "@/types";
import {
  deleteWebhookEndpoint,
  getWebhookEventDetail,
} from "@/app/actions/webhook";
import { getCoverageReport } from "@/lib/coverage";
import { firstParam } from "@/lib/search-params";
import { HandlerCoverage } from "@/components/dashboard/handler-coverage";
import { WebhooksClient } from "@/components/dashboard/webhooks";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import {
  isMockEvent,
  outcomeOfWebhookEvent,
  webhookHealth,
  WEBHOOK_HEALTH_WINDOW,
} from "@/lib/webhook-health";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("webhooks") };

const PAGE_SIZE = 20;

/**
 * The `?event=` deep link's event in full, or `null` for the drawer's "This
 * event could not be loaded" state.
 *
 * A failed read is that state too, not the page's error boundary. Before the
 * page read this event (#923) the drawer fetched it and turned any throw
 * into that message, with the feed and endpoints still on screen; letting
 * the throw reject the page's `Promise.all` instead would take all of them
 * down for one event. The failure is logged, because the drawer's sentence
 * is all the developer sees of it.
 */
async function readDeepLinkedEvent(id: string): Promise<WebhookEvent | null> {
  try {
    return await getWebhookEventDetail(id);
  } catch (err) {
    console.warn(
      "%s",
      `[paypal-emulator] could not read webhook event ${id} for the ?event= deep link; the drawer says it could not be loaded.`,
      err,
    );
    return null;
  }
}

/**
 * What the list says it is while it holds the deliveries behind one count on
 * the Health page (#353). Written here, beside the query, because what the
 * window means differs by metric: a verdict was counted when its delivery
 * arrived, a handler answer when its attempt was made.
 */
function healthListDescription(
  filter: WebhookHealthFilter,
  total: number,
): string {
  const span = `between ${fmtIsoLondon(filter.range.from)} and ${fmtIsoLondon(filter.range.to)} (Europe/London)`;
  const deliveries = total === 1 ? "1 delivery" : `${total} deliveries`;
  return filter.metric === "handler"
    ? `${deliveries} with at least one such attempt ${span}, newest first. The Health page counts attempts, so a delivery retried in the window counts once per attempt there.`
    : `${deliveries} received ${span}, newest first.`;
}

export default async function WebhooksPage({
  searchParams,
}: {
  searchParams: Promise<{
    event?: string | string[];
    page?: string;
    health?: string;
    from?: string;
    to?: string;
  }>;
}) {
  // `?event=<id>` (the open drawer) is the client's to read: WebhooksClient
  // takes it from useSearchParams so opening, closing and Back keep it in
  // step (#1261). Reading searchParams here keeps this page dynamic, and on
  // a dynamic route useSearchParams answers during the server render
  // (node_modules/next/dist/docs, use-search-params.md, "Dynamic Rendering"),
  // so a deep link paints with its drawer open. No Suspense boundary around
  // the client: a "Loading" fallback was seen streaming in place of that
  // first paint, and nothing here is prerendered for a boundary to protect.
  // The page reads `?event=` too, for one thing only: the deep-linked
  // event's content, so that open drawer paints it rather than a loading
  // state (#923).
  const {
    event: rawEvent,
    page: pageParam,
    health: healthParam,
    from,
    to,
  } = await searchParams;
  // A repeated ?event= arrives as an array, which a SQL bind rejects:
  // firstParam keeps one bounded value, as the Subscriptions page does.
  const event = firstParam(rawEvent);
  const override = getUnverifiedForwardOverride();
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);
  // A count on the Health page links here with its outcome and window. An
  // API outcome is the Requests page's to answer, and is ignored here.
  const parsed = parseHealthFilter({ health: healthParam, from, to });
  const healthFilter = parsed && parsed.metric !== "api" ? parsed : null;

  const [
    stored,
    filtered,
    recentEvents,
    endpoints,
    tunnelState,
    coverage,
    deepLinkedEvent,
  ] = await Promise.all([
    // The Total Events tile counts every stored event whatever the feed is
    // narrowed to, so a filtered page asks for that count with a page of no
    // rows rather than reading twenty it would not show.
    listWebhookEventsPage(
      healthFilter ? 1 : page,
      healthFilter ? 0 : PAGE_SIZE,
    ),
    healthFilter
      ? listWebhookEventsForHealth(healthFilter, page, PAGE_SIZE)
      : null,
    // Recent (≤200) events for the delivery stats — payloads stay on the
    // server; only the numbers below reach the client.
    listWebhookEvents(),
    listWebhookEndpoints(),
    getTunnelStatus(),
    getCoverageReport(),
    // The deep-linked event in full, so the drawer opens on its content in
    // this render rather than on "Loading event…" until a Server Action
    // round trip after hydration answers (#923). Only that one payload is
    // sent; a row opened from the feed still fetches its own.
    event ? readDeepLinkedEvent(event) : undefined,
  ]);

  // Four independent states, counted separately — a delivery PayPal Emulator refused
  // to forward is not a handler failure, and must never be reported as one.
  // These describe the feed as listed, seeded samples included, and the
  // Delivered tile says how many of its count are samples.
  const deliveredEvents = recentEvents.filter((e) => e.status === "DELIVERED");
  const delivered = deliveredEvents.length;
  const deliveredSamples = deliveredEvents.filter(isMockEvent).length;
  const failed = recentEvents.filter((e) => e.status === "FAILED").length;
  // Held deliveries are counted apart from rejected ones: PayPal Emulator has not
  // judged them, it just has no answer yet.
  const heldForVerification = recentEvents.filter(
    (e) => e.verification === "verification-pending",
  ).length;
  const blocked = recentEvents.filter(
    (e) => e.status === "BLOCKED" && e.verification !== "verification-pending",
  ).length;
  // The one shared definition of handler acceptance (lib/webhook-health):
  // real deliveries only, 2xx only, null when there is nothing to measure.
  const health = webhookHealth(
    recentEvents.map(outcomeOfWebhookEvent),
    WEBHOOK_HEALTH_WINDOW,
  );

  return (
    <WebhooksClient
      coverage={
        <HandlerCoverage report={coverage} hasForwardTarget={hasForwardUrl()} />
      }
      events={(filtered ?? stored).events}
      total={stored.total}
      page={page}
      pageSize={PAGE_SIZE}
      endpoints={endpoints}
      trackedEventTypes={TRACKED_EVENT_TYPES}
      stats={{
        delivered,
        deliveredSamples,
        failed,
        blocked,
        heldForVerification,
        acceptanceRate: health.rate,
        acceptanceOf: health.answered,
        acceptanceNoAnswer: health.noAnswer,
        seededSamples: health.skippedSeeded,
      }}
      overrideActive={override}
      activeTunnelWebhookId={tunnelState.webhookId}
      onDeleteEndpoint={deleteWebhookEndpoint}
      initialEventId={event ?? null}
      initialEvent={deepLinkedEvent}
      healthFilter={
        healthFilter && filtered
          ? {
              title: healthFilterLabel(healthFilter),
              description: healthListDescription(healthFilter, filtered.total),
              total: filtered.total,
              params: healthFilterParams(healthFilter),
            }
          : null
      }
    />
  );
}
