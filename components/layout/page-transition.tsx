"use client";

/**
 * The scoped page transition (#523).
 *
 * Scoped, deliberately: a React <ViewTransition> around only <main>'s
 * contents, so a route change fades the page being swapped while the rail,
 * toolbar and strip hold still — those did not change, so they do not
 * move. The key is the pathname, which makes a navigation an exit/enter
 * pair (the old page leaves, the new one arrives) rather than an update.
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
import { useState, ViewTransition, type ReactNode } from "react";
import { usePathname, useSelectedLayoutSegment } from "next/navigation";

export function PageTransition({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  // The dashboard layout's @modal slot: null unless an intercepted route
  // (app/dashboard/@modal/(...)approve) fills it. Opening one moves the URL
  // to /approve while the page it covers stays in the children slot, so a
  // key read straight from the pathname remounted that page under the
  // overlay and threw its client state away: the Test Lab's created order
  // id, the control focus should return to (#1022). The key therefore holds
  // the last pathname seen with no overlay open, adjusted during render
  // rather than in an effect.
  const overlay = useSelectedLayoutSegment("modal");
  const [pagePath, setPagePath] = useState(pathname);
  if (overlay === null && pagePath !== pathname) setPagePath(pathname);
  return (
    // flex-1 + flex-col keeps the wrapper invisible to layout: children
    // were direct flex items of <main>'s column before and land in the
    // same context now.
    <ViewTransition
      key={overlay === null ? pathname : pagePath}
      default="none"
      enter="vt-page-in"
      exit="vt-page-out"
    >
      <div className="flex flex-1 flex-col">{children}</div>
    </ViewTransition>
  );
}
