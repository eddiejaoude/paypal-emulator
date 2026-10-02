/**
 * Links to one subscriber on the Subscriptions page.
 *
 * The list pages (#530), so a bare `/dashboard/subscriptions#<id>` only
 * landed on rows that happened to be on page 1. Every link to a subscriber
 * goes through `subscriberHref` instead, and the page resolves which page
 * holds the row (findSubscriberPage in lib/paypal.ts) and redirects to
 * `subscriberRowHref` for it (#586).
 *
 * Pure and dependency-free: the search route, the customer profile and its
 * timeline, the activity feed and the Test Lab's client-side response
 * console all build the same link.
 */

/** The Subscriptions page, asked to open whichever page holds `id`. */
export function subscriberHref(id: string): string {
  return `/dashboard/subscriptions?subscription=${encodeURIComponent(id)}`;
}

/** One page of the Subscriptions list, scrolled to `id`'s row on it. */
export function subscriberRowHref(id: string, page: number): string {
  return `/dashboard/subscriptions?page=${page}#${encodeURIComponent(id)}`;
}
