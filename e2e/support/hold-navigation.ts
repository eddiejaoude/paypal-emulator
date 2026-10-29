import type { Page, Request } from "@playwright/test";

/**
 * Hold a dashboard navigation to `path` at the server, so the state the
 * click leaves on screen stays there until the test calls `release` (#380,
 * #864, #855, #1200): the route's own loading fallback where it has one,
 * and the delayed navigation progress (components/layout/navigation-
 * progress.tsx) everywhere. Prefetches pass: a loader can only paint if a
 * prefetch already brought it to the client. Only the navigation itself,
 * the request with no `next-router-prefetch` header, waits.
 *
 * Install it before the `page.goto` whose rail prefetches `path`, not beside
 * the click it reads as belonging to: installed afterwards, interception is
 * switched on in the middle of the prefetch burst it has to observe, and the
 * old Payments skeleton test's prefetch wait hung in 15 of 30 loaded runs.
 *
 * Release it in a `finally`, or once the assertions on the held state are
 * done, so a failing assertion does not leave the request parked until
 * teardown.
 *
 * `loadingShellLanded` reports whether the prefetch carrying the loading
 * shell of a route with its OWN `loading.tsx` has finished, or has failed
 * because Next cancelled it after draining it (Playwright's `finished()`
 * never resolves for those, so both events are watched). For such a route
 * (Accounts, Sandboxes) that is the prefetch with no
 * `next-router-segment-prefetch` header, which follows the `/_tree` one:
 * waiting on `/_tree` alone committed an empty main in a traced Accounts run
 * (#864). A route with no `loading.tsx` has no loading shell to wait for,
 * and its pending state needs no prefetch at all.
 */
export async function holdNavigation(
  page: Page,
  path: string,
): Promise<{ release: () => void; loadingShellLanded: () => boolean }> {
  const navigation = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (route.request().headers()["next-router-prefetch"]) {
        await route.continue();
        return;
      }
      await navigation.promise;
      await route.continue();
    },
  );

  let shellLanded = false;
  const landed = (request: Request) => {
    const headers = request.headers();
    if (
      new URL(request.url()).pathname === path &&
      headers["next-router-prefetch"] === "1" &&
      !headers["next-router-segment-prefetch"]
    )
      shellLanded = true;
  };
  page.on("requestfinished", landed);
  page.on("requestfailed", landed);

  return {
    release: () => navigation.resolve(),
    loadingShellLanded: () => shellLanded,
  };
}
