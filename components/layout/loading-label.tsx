"use client";

import { usePathname } from "next/navigation";
import { navItems } from "./nav-items";

/**
 * The screen-reader text of the dashboard-wide loading skeleton
 * (app/dashboard/loading.tsx): which page is loading, not a bare "Loading"
 * (#855). A client component because `loading.tsx` is a Server Component
 * and gets no route information; by the time the fallback commits, the
 * router has already moved the URL to the page being loaded.
 *
 * Named only on an exact match with a nav item's `href`. A detail page below
 * one (`/dashboard/invoices/INV2-…`) is not the page the rail names, so it
 * reads "Loading this page" rather than borrowing its list's name, and so
 * does any page the rail does not list (/dashboard/settings).
 */
export function LoadingLabel() {
  const pathname = usePathname();
  const item = navItems.find((entry) => entry.href === pathname);
  return (
    <span className="sr-only">
      {item ? `Loading ${item.label}` : "Loading this page"}
    </span>
  );
}
