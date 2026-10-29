import "server-only";

import { findEvents } from "@/lib/webhook-store";
import type { WebhookObservation } from "@/lib/workflow-runner";

/**
 * The workflow runner's `findWebhook` port (RunnerPorts in
 * lib/workflow-runner.ts): the newest delivery of `eventType` naming
 * `resourceId` that PayPal Emulator stored at or after `since`.
 *
 * One row from the store's newest-first read, with the LIMIT in SQL. The
 * port used to read the OLDEST 50 deliveries for the resource and pick the
 * last match out of those, so on a resource with a long delivery history the
 * delivery a run had just caused was never read (#854). `since` is the
 * step's `sentAt`, so a delivery of the same type from an earlier run cannot
 * answer for this one either (#1263).
 *
 * Its own module rather than a closure in app/actions/workflow.ts so a unit
 * test can drive the runner against a real store through exactly this read.
 */
export async function findWebhookObservation(
  eventType: string,
  resourceId: string,
  since: string,
): Promise<WebhookObservation | null> {
  const { events } = await findEvents({
    type: eventType,
    resource: resourceId,
    since,
    limit: 1,
  });
  const hit = events[0];
  if (!hit) return null;
  return {
    id: hit.id,
    type: hit.type,
    forwarded: hit.forwarded,
    attempts: hit.attempts.length,
    lastStatus: hit.attempts.at(-1)?.status ?? null,
  };
}
