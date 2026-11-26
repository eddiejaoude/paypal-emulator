/**
 * Links to one subscription's own page (#1218).
 *
 * Every link to a subscriber used to open the Subscriptions LIST at the page
 * that held its row (#586), which still left the developer matching ids by
 * eye across Subscriptions, Webhooks and API Requests. The object page puts
 * that story in one place, so every link goes there: the search route, the
 * customer profile and its timeline, the activity feed, the list's own rows
 * and the Test Lab's client-side response console all build the same link.
 *
 * Pure and dependency-free, so the Test Lab's client component can import it.
 */

/** The subscription's own page. */
export function subscriberHref(id: string): string {
  return `/dashboard/subscriptions/${encodeURIComponent(id)}`;
}
