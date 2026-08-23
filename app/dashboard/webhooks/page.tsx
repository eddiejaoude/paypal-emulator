import {
  listWebhookEvents,
  listWebhookEventsPage,
  listWebhookEndpoints,
} from "@/lib/paypal";
import { getTunnelStatus } from "@/app/actions/tunnel";
import { getUnverifiedForwardOverride } from "@/lib/env";
import { deleteWebhookEndpoint } from "@/app/actions/webhook";
import { getCoverageReport } from "@/lib/coverage";
import { HandlerCoverage } from "@/components/dashboard/handler-coverage";
import { WebhooksClient } from "@/components/dashboard/webhooks-client";
import type { WebhookEventSummary } from "@/types";

const PAGE_SIZE = 20;

export default async function WebhooksPage({
  searchParams,
}: {
  searchParams: Promise<{ event?: string; page?: string }>;
}) {
  // ?event=<id> deep-links straight into the payload drawer (used by Cmd+K
  // search results). Reading searchParams also keeps this page dynamic.
  const { event, page: pageParam } = await searchParams;
  const override = getUnverifiedForwardOverride();
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  const [{ events, total }, recentEvents, endpoints, tunnelState, coverage] =
    await Promise.all([
      listWebhookEventsPage(page, PAGE_SIZE),
      // Recent (≤200) events for the delivery stats — payloads stay on the
      // server; only the numbers below reach the client.
      listWebhookEvents(),
      listWebhookEndpoints(),
      getTunnelStatus(),
      getCoverageReport(),
    ]);

  // Four independent states, counted separately — a delivery Studio refused
  // to forward is not a handler failure, and must never be reported as one.
  const delivered = recentEvents.filter((e) => e.status === "DELIVERED").length;
  const failed = recentEvents.filter((e) => e.status === "FAILED").length;
  // Held deliveries are counted apart from rejected ones: Studio has not
  // judged them, it just has no answer yet.
  const heldForVerification = recentEvents.filter(
    (e) => e.verification === "verification-pending",
  ).length;
  const blocked = recentEvents.filter(
    (e) => e.status === "BLOCKED" && e.verification !== "verification-pending",
  ).length;
  // Rate over the events Studio actually offered to the handler. Blocked and
  // never-forwarded events aren't evidence about the handler either way.
  const attempted = delivered + failed;
  const deliveryRate =
    attempted > 0 ? Math.round((delivered / attempted) * 100) : 0;

  // Strip payloads before crossing to the client — the drawer fetches the
  // full event on demand.
  const summaries: WebhookEventSummary[] = events.map((e) => {
    const { payload, ...rest } = e;
    void payload; // discarded here on purpose
    return rest;
  });

  return (
    <WebhooksClient
      coverage={<HandlerCoverage report={coverage} />}
      events={summaries}
      total={total}
      page={page}
      pageSize={PAGE_SIZE}
      endpoints={endpoints}
      stats={{ delivered, failed, blocked, heldForVerification, deliveryRate }}
      forwardPolicy={{
        overrideRequested: override.requested,
        overrideActive: override.active,
        overrideBlockedBy: override.blockedBy,
      }}
      activeTunnelWebhookId={tunnelState.webhookId}
      onDeleteEndpoint={deleteWebhookEndpoint}
      initialEventId={event ?? null}
    />
  );
}
