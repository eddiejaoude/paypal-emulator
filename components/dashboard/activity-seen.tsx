"use client";

import { useEffect } from "react";

/**
 * Marks the activity feed as seen while the Activity page is open (#146).
 *
 * Renders nothing. It exists because "seen" is a write triggered by a visit,
 * which a Server Component render is not allowed to be — and because the
 * badge has to clear the moment the page opens, not on the next navigation.
 *
 * Two moments mark:
 *   • mount — the visit itself.
 *   • every `paypal:synced` while this page is VISIBLE — the feed counts
 *     activity the developer initiated, so an order fired in another tab (or
 *     from the Test Lab before coming here) must not badge rows that are on
 *     screen. A background tab deliberately does not mark: those items are
 *     genuinely unseen until it is looked at again.
 *
 * After each mark it dispatches `paypal:activity-seen`, which the rail
 * listens for beside the `paypal:synced` it already had — so the badge clears
 * with no new polling and no page refresh.
 */
export function ActivitySeen() {
  useEffect(() => {
    const mark = async () => {
      try {
        await fetch("/api/studio/activity/seen", { method: "POST" });
        window.dispatchEvent(new Event("paypal:activity-seen"));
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
  }, []);

  return null;
}
