import { expect, type Page } from "@playwright/test";

/** What a call site matches the URL against, as both Playwright waits take it. */
type UrlMatch = string | RegExp | ((url: URL) => boolean);

/**
 * Waits for a soft navigation to land: the URL, then the page behind it.
 *
 * A click, tap or keypress on a `next/link`, or a `router.push`, does not
 * move the URL until the router commits the new route, and the App Router
 * pushes it from `HistoryUpdater`'s insertion effect
 * (node_modules/next/dist/client/components/app-router.js). Unless the
 * link's prefetch finished first, that commit waits for the target's RSC
 * payload, a round trip to a `next start` server that shares the machine
 * with every other suite server during the full gate. The URL changing is
 * the soft navigation finishing, the equivalent of the `load` `page.goto`
 * waits for, so it gets the navigation budget `goto` gets: `waitForURL`
 * holds the navigation timeout (unset, so the test's own), where
 * `expect(page).toHaveURL` gave it the 5s meant for DOM state. That 5s is
 * what a loaded full gate did not answer inside (#816, #930).
 *
 * There is no dashboard-wide loading fallback any more (#1200), so under
 * /dashboard the URL now commits with the page itself on most routes. The
 * exceptions are the routes that keep a loader of their own: a
 * `loading.tsx` beside the page (Accounts, Sandboxes), which lets the
 * router commit the URL with that loader before the server has rendered
 * the page, and a page that streams part of itself behind a `Suspense`
 * boundary (Health's checks). There the URL resolves on "Loading" and the
 * next content assertion would be paying for that render out of its 5s
 * (#508). The loader leaving is the second half of the navigation, and
 * `waitFor` holds no budget of its own (the action timeout, unset, as the
 * navigation timeout is), so the assertions after this call measure the
 * page, not the machine. Everywhere else no loader exists and that wait
 * returns at once.
 *
 * `timeout` bounds the URL wait only, for the call sites that already named
 * one. A hard navigation (a plain `<a>`) lands here as well: `waitForURL`
 * also waits for its `load`, by which point any skeleton has been replaced.
 */
export async function waitForSoftNavigation(
  page: Page,
  url: UrlMatch,
  options?: { timeout?: number },
): Promise<void> {
  await page.waitForURL(url, options);
  await waitForDashboardSkeleton(page);
}

/**
 * Waits for every dashboard loader to leave the page. Each `loading.tsx`
 * under app/dashboard, and each route `Suspense` fallback that stands in for
 * part of a page (Health's checks), marks its root `dashboard-loading`, so
 * this holds whichever one the router showed. For the `loading.tsx` files
 * that is a contract, not a habit:
 * tests/component/dashboard-loading-testid.test.tsx renders every one of
 * them and fails on a root without the id.
 * For a retry loop that waits on the URL itself (a keypress that only counts
 * once React has hydrated): the loop keeps `waitForURL` and its short
 * timeout, and this follows it, so a slow render is not mistaken for an
 * ignored key and pressed again.
 */
export async function waitForDashboardSkeleton(page: Page): Promise<void> {
  await page
    .getByTestId("dashboard-loading")
    .first()
    .waitFor({ state: "detached" });
}

/**
 * Asserts a URL that never leaves the document: a hash-only link, or a
 * control that rewrites the query through `window.history.pushState`
 * (the Test Lab's tabs, the API Explorer's `?op=`). Nothing reaches the
 * server, so the 5s `expect` budget is DOM-state budget and is right.
 *
 * A URL that does not move at all is a same-document URL too: after a
 * click, tap or press that must leave the page where it is (a key the
 * route ignores, a control that only opens something in place), assert the
 * unchanged URL with this. No navigation is in flight, so the same 5s is
 * right for the same reason.
 *
 * It exists so eslint.config.mjs can refuse `expect(page).toHaveURL` straight
 * after a click, tap or press: a call site that is not a soft navigation says
 * so by name, and a reviewer can check the claim against the component.
 */
export async function expectSameDocumentURL(
  page: Page,
  url: UrlMatch,
): Promise<void> {
  await expect(page).toHaveURL(url);
}
