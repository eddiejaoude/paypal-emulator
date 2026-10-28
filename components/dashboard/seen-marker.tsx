"use client";

import { useEffect } from "react";

/**
 * The feeds a nav-row badge counts, and how each one reports that it has been
 * read: the endpoint that moves its watermark, and the window event the rail
 * refetches on.
 *
 * One table, because the page that DISPATCHES and the rail that LISTENS are
 * different files. While Activity was the only badged feed the two strings
 * were written out at both ends; a second feed makes that a typo away from a
 * badge that never clears, silently and for the rest of the session, so
 * `useActivity` now reads the event names from here too.
 */
export const SEEN_SURFACES = {
  activity: {
    endpoint: "/api/paypal-emulator/activity/seen",
    // Unchanged on purpose: the rail, the Activity page and
    // e2e/activity.spec.ts have all keyed on this exact name since #146.
    event: "paypal:activity-seen",
  },
  requests: {
    endpoint: "/api/paypal-emulator/requests/seen",
    event: "paypal:requests-seen",
  },
} as const;

/** Which feed a marker marks. */
export type SeenSurface = keyof typeof SEEN_SURFACES;

/**
 * Marks one feed as seen while its page is open: Activity (#146), and the API
 * Requests log, which badges the same way because recorded exchanges also
 * ARRIVE rather than being rows the developer created.
 *
 * Renders nothing. It exists because "seen" is a write triggered by a visit,
 * which a Server Component render is not allowed to be — and because the
 * badge has to clear the moment the page opens, not on the next navigation.
 *
 * Two moments mark:
 *   • mount — the visit itself.
 *   • every `paypal:synced` while this page is VISIBLE — an order fired in
 *     another tab (or from the Test Lab before coming here) must not badge
 *     rows that are on screen. A background tab deliberately does not mark:
 *     those items are genuinely unseen until it is looked at again.
 *
 * After each mark it dispatches the surface's own seen event, which the rail
 * listens for beside the `paypal:synced` it already had — so the badge clears
 * with no new polling and no page refresh.
 *
 * Parameterised rather than copied for the second surface: the two markers
 * would have differed only in two strings, and the copy that drifts is the
 * one whose page nobody opens for a month.
 */
export function SeenMarker({ surface }: { surface: SeenSurface }) {
  const { endpoint, event } = SEEN_SURFACES[surface];

  useEffect(() => {
    const mark = async () => {
      try {
        await fetch(endpoint, { method: "POST" });
        window.dispatchEvent(new Event(event));
      } catch {
        // A missed mark leaves a stale count, which the next visit fixes.
      }
    };

    void mark();

    const onSynced = () => {
      if (document.visibilityState === "visible") void mark();
    };
    // Coming back to a tab that was open here counts as looking at it.
    window.addEventListener("paypal:synced", onSynced);
    document.addEventListener("visibilitychange", onSynced);
    return () => {
      window.removeEventListener("paypal:synced", onSynced);
      document.removeEventListener("visibilitychange", onSynced);
    };
  }, [endpoint, event]);

  return null;
}
