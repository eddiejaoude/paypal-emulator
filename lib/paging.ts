/**
 * The page a `?page=` list serves, clamped to 1 through the last page.
 *
 * A page past the end (a stale link, or rows removed since) serves the last
 * page rather than an empty table under a non-zero total, the rule the
 * Subscriptions, Invoices and Payouts lists share (#530, #531, #532), and
 * `Pagination` draws its footer from the same pair so the two cannot
 * disagree. `lastPage` is at least 1, so an empty list still has a page 1.
 */
export function clampPage(
  page: number,
  total: number,
  pageSize: number,
): { page: number; lastPage: number } {
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  return { page: Math.min(Math.max(1, page), lastPage), lastPage };
}
