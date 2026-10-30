/**
 * Links to one stored delivery on the Webhooks page.
 *
 * `?event=<id>` is the drawer's open state (components/dashboard/webhooks):
 * the page reads it on load and writes it when a row is opened, so a link to
 * a delivery and the address bar of an open drawer are the same URL (#1261).
 *
 * Pure and dependency-free: the Overview, the command palette, the journey
 * inspector, the payment and customer timelines, the activity feed and the
 * drawer's own "Copy link" all build the same link.
 */

/** The query parameter that holds the open delivery's id. */
export const WEBHOOK_EVENT_PARAM = "event";

/** The Webhooks page with the delivery `id` open in its drawer. */
export function webhookEventHref(id: string): string {
  return `/dashboard/webhooks?${WEBHOOK_EVENT_PARAM}=${encodeURIComponent(id)}`;
}
