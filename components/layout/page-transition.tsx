"use client";

/**
 * The scoped page transition (#523).
 *
 * Scoped, deliberately: a React <ViewTransition> around only <main>'s
 * contents, so a route change fades the page being swapped while the rail,
 * toolbar and strip hold still — those did not change, so they do not
 * move. The key is the page the children slot shows, which makes a
 * navigation an exit/enter pair (the old page leaves, the new one arrives)
 * rather than an update.
 *
 * The inverse matters just as much: `default="none"` means a router.refresh
 * — which is most of what touches this subtree, one per SSE burst — mutates
 * the SAME keyed instance and animates nothing. Fresh rows and changed
 * metrics get their own arrival treatments on the pages that own them; a
 * whole-pane flash on every push would be the unrelated pulse this work
 * exists to remove.
 *
 * The reduced-motion rule is CSS-side (::view-transition-* in globals.css),
 * matching the bundled Next.js guide: the snapshots run at zero duration,
 * so the navigation still happens — it just does not travel.
 *
 * React's ViewTransition is the installed Next 16 App Router primitive. Next
 * aliases the app's React runtime to the canary build that exports it; the
 * bundled guide explicitly documents importing it from "react".
 */
import { ViewTransition, type ReactNode } from "react";
import { useSelectedLayoutSegments } from "next/navigation";

export function PageTransition({ children }: { children: ReactNode }) {
  // The children slot's segments, not usePathname(). The two agree on every
  // ordinary navigation, but an intercepted route (the @modal approval
  // overlay, app/dashboard/@modal/(...)approve) moves the URL to /approve
  // while the children slot keeps the page it covers: a soft navigation
  // "maintains the other slot's active subpages, even if they don't match
  // the current URL" (next/dist/docs/.../parallel-routes.md). Keyed on the
  // pathname, that page remounted under the overlay and lost its client
  // state: the Test Lab's created order id, and the control focus returns
  // to (#1022). The segments exclude the query, as the pathname did, so a
  // ?tab= or ?page= change still updates in place.
  const key = useSelectedLayoutSegments().join("/");
  return (
    // flex-1 + flex-col keeps the wrapper invisible to layout: children
    // were direct flex items of <main>'s column before and land in the
    // same context now.
    <ViewTransition
      key={key}
      default="none"
      enter="vt-page-in"
      exit="vt-page-out"
    >
      <div className="flex flex-1 flex-col">{children}</div>
    </ViewTransition>
  );
}
