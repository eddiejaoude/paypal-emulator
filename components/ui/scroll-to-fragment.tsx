"use client";

import { useEffect } from "react";

/**
 * Scrolls the element the URL's fragment names into view, once, when the
 * page's content mounts.
 *
 * For the load a streamed `redirect()` ends on (#716). A page that streams
 * sends its `redirect()` as a `__next-page-redirect` meta tag rather than a
 * 307, and Next's router turns it into a hard `location.replace(<target>)`
 * (next/dist/client/components/router-reducer/reducers/navigate-reducer.js,
 * app-router.js). Measured in chromium on
 * /dashboard/subscriptions?subscription=<id>, while every /dashboard page
 * streamed under a dashboard-wide loading.tsx: that load ended on
 * `?page=2#<id>` with the window at the top, while a direct load of the
 * same URL lands on the row. That boundary is gone (#1200) and such a
 * redirect is a real 307 again; this stays for the page that streams
 * anyway (one with a loader of its own), and costs nothing on a load that
 * already landed. A client navigation never needed this either: Next's
 * router scrolls to the fragment itself after it commits the new page.
 * Rendered inside the page, not the layout, so its effect runs only after the
 * content holding the target has been revealed and hydrated. On the loads
 * that already landed it scrolls to where the window already is.
 */
export function ScrollToFragment() {
  useEffect(() => {
    const fragment = window.location.hash.slice(1);
    if (!fragment) return;
    fragmentTarget(fragment)?.scrollIntoView();
  }, []);

  return null;
}

/**
 * The HTML spec's lookup order for the indicated part: the raw fragment, then
 * its percent-decoded form.
 */
function fragmentTarget(fragment: string): Element | null {
  const raw = document.getElementById(fragment);
  if (raw) return raw;
  try {
    return document.getElementById(decodeURIComponent(fragment));
  } catch {
    // URIError on a stray `%`. A throw in an effect reaches
    // app/dashboard/error.tsx, so a mistyped fragment would replace the whole
    // page (the same bug settings-tabs.tsx records).
    return null;
  }
}
