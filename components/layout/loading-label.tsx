import { navItems } from "./nav-items";

/**
 * What the dashboard's navigation progress announces while a navigation is
 * slow (components/layout/navigation-progress.tsx): which page is loading,
 * not a bare "Loading" (#855).
 *
 * Read from the link being followed, never from `usePathname()`. With no
 * dashboard-wide `loading.tsx` (#1200) the router does not move the URL
 * until the new page commits, so the current path still names the page
 * being LEFT for as long as there is anything to announce.
 *
 * Named only on an exact match with a nav item's `href`, once the query and
 * the hash are stripped (`/dashboard/payments?page=2` is still Payments). A
 * detail page below one (`/dashboard/invoices/INV2-…`) is not the page the
 * rail names, so it reads "Loading this page" rather than borrowing its
 * list's name, and so does any page the rail does not list
 * (/dashboard/settings).
 */
export function loadingLabelFor(href: string): string {
  const path = href.split(/[?#]/, 1)[0];
  const item = navItems.find((entry) => entry.href === path);
  return item ? `Loading ${item.label}` : "Loading this page";
}
