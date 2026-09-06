"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { EnvToggle } from "@/components/layout/env-toggle";
import { NavDrawer } from "@/components/layout/nav-drawer";
import {
  isNavItemActive,
  navGroups,
  navItems,
  type NavItem,
  type NavKey,
} from "@/components/layout/nav-items";
import { ActivityIcon } from "@/components/layout/activity-icon";
import {
  IconPayments,
  IconStudioMark,
  IconSubscriptions,
  IconWebhooks,
} from "@/components/ui/icons";
import { fmtDateTimeShort } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import type { ActivityItem } from "@/types";

// ─── Icons ───────────────────────────────────────────────────────────────────

function IconOverview() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="1"
        y="1"
        width="6"
        height="6"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect
        x="9"
        y="1"
        width="6"
        height="6"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect
        x="1"
        y="9"
        width="6"
        height="6"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect
        x="9"
        y="9"
        width="6"
        height="6"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}

/**
 * Activity: a stack of feed rows. Deliberately not a bell — nothing here
 * notifies, and the page it opens is a list.
 */
function IconActivity() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M2.5 4h11M2.5 8h11M2.5 12h7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconCatalog() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="2"
        y="2"
        width="12"
        height="12"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M6 2v12" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M9 5.5h2.5M9 8h2.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconDisputes() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1.5L2 4v4c0 3.5 2.5 5.5 6 6 3.5-.5 6-2.5 6-6V4L8 1.5Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M8 5.5v3M8 11v.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconRequests() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M2 5h10M9 2l3 3-3 3M14 11H4M7 8l-3 3 3 3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconLogs() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="1"
        y="2"
        width="14"
        height="12"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M4 6h8M4 8.5h5M4 11h6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconHealth() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 14s-6-3.5-6-8a6 6 0 0 1 12 0c0 4.5-6 8-6 8Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M5.5 8h1.5l1-2 1.5 4 1-2H12"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconSandbox() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M6 1h4v5.5l2.5 7.5H3.5L6 6.5V1Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M4.5 10.5h7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconAccounts() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="5.5" r="2.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M2 13.5c0-2.485 2.686-4.5 6-4.5s6 2.015 6 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle
        cx="12"
        cy="5.5"
        r="1.5"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M14 11c1 .5 1.5 1.2 1.5 2"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconCustomers() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="6" cy="5" r="2.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M1 13c0-2.21 2.239-4 5-4s5 1.79 5 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M11.5 8.5a2.5 2.5 0 0 0 0-5M15 13c0-2 -1.5-3.5-3.5-3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconSettings() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3.05 3.05l1.06 1.06M11.89 11.89l1.06 1.06M3.05 12.95l1.06-1.06M11.89 4.11l1.06-1.06"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconInvoices() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3.5 1.5h9v13l-2-1.2-2 1.2-2-1.2-2 1.2V1.5Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M6 5h4M6 7.5h4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconPayouts() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M1.5 4.5h13v7h-13v-7Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="1.75" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M4 8h.01M12 8h.01"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconConnect() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M5 1v3.5M11 1v3.5M3.5 4.5h9V8a4.5 4.5 0 0 1-9 0V4.5ZM8 12.5V15"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── Nav config ──────────────────────────────────────────────────────────────

/**
 * The icon each nav item renders with. The pages, their labels and their
 * grouping live in `nav-items.ts` — the palette and the go-to shortcuts read
 * that; only the rail draws icons. Keying on `NavKey` makes a page added
 * without an icon a type error rather than a blank square.
 */
const NAV_ICONS: Record<NavKey, ReactNode> = {
  overview: <IconOverview />,
  activity: <IconActivity />,
  connect: <IconConnect />,
  sandbox: <IconSandbox />,
  catalog: <IconCatalog />,
  payments: <IconPayments />,
  subscriptions: <IconSubscriptions />,
  customers: <IconCustomers />,
  disputes: <IconDisputes />,
  invoices: <IconInvoices />,
  payouts: <IconPayouts />,
  webhooks: <IconWebhooks />,
  requests: <IconRequests />,
  health: <IconHealth />,
  logs: <IconLogs />,
  accounts: <IconAccounts />,
};

/**
 * One navigation row. Rendered from both the top-level list and every group,
 * so the active styling and the drawer's larger touch target can only be
 * defined once.
 *
 * `badge` is the unseen-activity count, and it is passed to exactly ONE row
 * (see SidebarPanel). Per-page badges were considered and rejected in #146:
 * thirteen of them would need thirteen watermarks and a write on every page
 * render, and most would be counting rows the developer had just created
 * themselves. One badge is one watermark and one meaning — "unread items in
 * a feed" — which needs no explaining.
 */
function NavRow({
  item,
  pathname,
  touch,
  badge = 0,
}: {
  item: NavItem;
  pathname: string;
  touch: boolean;
  /** Unseen count; 0 renders nothing at all, never an empty chip. */
  badge?: number;
}) {
  const isActive = isNavItemActive(item.href, pathname);

  return (
    <li>
      <Link
        href={item.href}
        title={`Go to ${item.label} — press g then ${item.shortcut}`}
        className={`flex items-center gap-2.5 rounded-md px-3 text-sm transition-colors ${
          touch ? "py-3" : "py-1"
        } ${
          isActive
            ? "bg-zinc-800 text-zinc-50"
            : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
        }`}
      >
        <span className={isActive ? "text-zinc-50" : "text-zinc-500"}>
          {NAV_ICONS[item.key]}
        </span>
        {item.label}
        {badge > 0 && (
          <span
            className="ml-auto rounded border border-blue-900 bg-blue-950 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue-300"
            title={`${badge} item${badge === 1 ? "" : "s"} since you last opened Activity`}
          >
            {/* Three digits would push the label out of a 14rem rail, and
                "how many exactly" past a hundred is not the question. */}
            {badge > 99 ? "99+" : badge}
            {/* The number alone is not a sentence to a screen reader; this
                makes the link's accessible name "Activity 3 unseen". */}
            <span className="sr-only"> unseen</span>
          </span>
        )}
      </Link>
    </li>
  );
}

// ─── Activity feed ────────────────────────────────────────────────────────────

/**
 * "3m ago" — how long ago, from the reader's clock.
 *
 * Only ever rendered AFTER hydration (see `ActivityFeed`): it closes over
 * `Date.now()`, so the server and the browser answer differently the moment a
 * minute ticks between the two renders, and that is a hydration mismatch on
 * every dashboard page (#24).
 */
function timeAgo(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHrs = Math.floor(diffMins / 60);
  if (diffHrs < 24) return `${diffHrs}h ago`;
  return `${Math.floor(diffHrs / 24)}d ago`;
}

/**
 * The live feed: the items to show and how many of them the developer has not
 * seen, seeded by the server render and kept current from the client.
 *
 * Both numbers come back from ONE endpoint, because they are one answer about
 * one feed: /api/studio/activity returns `{ items, unseen }`. Splitting them
 * would mean the rail could show six rows and a badge that disagreed with
 * them.
 *
 * Lifted out of the panel's feed component because the badge is drawn 100
 * lines away, on the Activity nav row.
 */
function useActivity(
  initialItems: ActivityItem[],
  initialUnseen: number,
): { items: ActivityItem[]; unseen: number; unavailable: boolean } {
  const [items, setItems] = useState<ActivityItem[]>(initialItems);
  const [unseen, setUnseen] = useState(initialUnseen);
  // The feed could not be read, as opposed to being empty — the route says so
  // with a 500 `{ name: "STUDIO_STORE_UNAVAILABLE" }` since #182, and until
  // then the rail drew "No recent activity." over a broken store.
  const [unavailable, setUnavailable] = useState(false);

  // Adopt fresh server-rendered data when the layout re-renders with new items
  // (a Server Action's revalidation, or an SSE refresh). Done during render —
  // React's recommended way to reset state from a changed prop, without a
  // setState-in-effect cascade.
  const [serverKey, setServerKey] = useState(() =>
    JSON.stringify([initialItems, initialUnseen]),
  );
  const nextKey = JSON.stringify([initialItems, initialUnseen]);
  if (nextKey !== serverKey) {
    setServerKey(nextKey);
    setItems(initialItems);
    setUnseen(initialUnseen);
  }

  // Live updates: re-fetch the feed whenever `paypal:synced` fires. The header's
  // SSE listener dispatches it for every sync + received webhook, and the
  // "Load sample data" action dispatches it directly — so this single listener
  // keeps the sidebar in step without a full page reload. Nothing is fetched
  // on MOUNT: the layout already rendered these items (#94), and this is the
  // same builder behind /api/studio/activity.
  //
  // `paypal:activity-seen` is the Activity page saying it has just moved the
  // watermark (components/dashboard/activity-seen.tsx), which is what clears
  // the badge without a navigation. No new polling either way.
  useEffect(() => {
    const refetch = async () => {
      try {
        const res = await fetch("/api/studio/activity", { cache: "no-store" });
        if (!res.ok) {
          setUnavailable(true);
          return;
        }
        const feed = (await res.json()) as {
          items: ActivityItem[];
          unseen: number;
        };
        setUnavailable(false);
        setItems(feed.items);
        setUnseen(feed.unseen);
      } catch {
        // A transient network blip is not a broken store: keep the current
        // items and say nothing rather than accuse the store of being down.
      }
    };
    window.addEventListener("paypal:synced", refetch);
    window.addEventListener("paypal:activity-seen", refetch);
    return () => {
      window.removeEventListener("paypal:synced", refetch);
      window.removeEventListener("paypal:activity-seen", refetch);
    };
  }, []);

  return { items, unseen, unavailable };
}

function ActivityFeed({
  items,
  unavailable = false,
  touch = false,
}: {
  items: ActivityItem[];
  /** The feed could not be read — say so instead of showing it as empty. */
  unavailable?: boolean;
  /** Larger rows for the drawer — see SidebarPanel. */
  touch?: boolean;
}) {
  // Relative time needs the reader's clock, which the server does not have —
  // so the server renders the instant itself and the swap to "3m ago" happens
  // in the render after hydration. `useHydrated` is what keeps the FIRST
  // client render identical to the server's HTML.
  const hydrated = useHydrated();

  return (
    <div className="border-t border-zinc-800 px-2 py-3">
      {/* The heading names the panel, and the list points at the page that
          holds all of it — the six rows here are a window on the same feed
          (#146). */}
      <p className="mb-1.5 px-2 text-xs font-semibold uppercase tracking-widest text-zinc-400">
        <Link
          href="/dashboard/activity"
          className="transition-colors hover:text-zinc-200"
        >
          Activity
        </Link>
      </p>
      {unavailable ? (
        <p className="px-2 text-xs text-amber-400">Activity unavailable.</p>
      ) : items.length === 0 ? (
        <p className="px-2 text-xs text-zinc-400">No recent activity.</p>
      ) : (
        <ul aria-label="Recent activity" className="space-y-0.5">
          {items.map((item) => (
            <li key={item.id}>
              <Link
                href={item.href}
                title={item.title}
                className={`group flex items-center gap-2.5 rounded-md px-2 transition-colors hover:bg-zinc-900 ${
                  touch ? "py-2.5" : "py-1.5"
                }`}
              >
                <ActivityIcon kind={item.kind} status={item.status} />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-xs text-zinc-300 group-hover:text-zinc-100">
                    {item.label}
                  </p>
                  <p className="truncate text-xs text-zinc-400">{item.sub}</p>
                </div>
                <time
                  dateTime={item.timestamp}
                  className="flex-shrink-0 text-xs text-zinc-400"
                >
                  {hydrated
                    ? timeAgo(item.timestamp)
                    : fmtDateTimeShort(item.timestamp)}
                </time>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

interface SidebarProps {
  environment?: "offline" | "sandbox" | "live";
  credSet?: number;
  credTotal?: number;
  activityItems?: ActivityItem[];
  /**
   * Items ingested since the developer last opened the Activity page. Drawn
   * on the Activity nav row and nowhere else (#146).
   */
  activityUnseen?: number;
  /** True when the environment may be toggled Offline ⇄ Sandbox from the UI. */
  envSwitchable?: boolean;
  /** Why the toggle is locked, when it isn't switchable. */
  envLockReason?: string;
  /** True when switching would land on an environment that has never synced. */
  envTargetNeverSynced?: boolean;
}

/**
 * Everything inside the rail: logo, nav, activity feed, footer. Rendered
 * twice — once in the permanent desktop rail, once inside the narrow-viewport
 * drawer — so the two can never drift apart.
 *
 * `touch` only grows the rows the drawer shows on a phone; the desktop rail
 * always renders at its original density.
 */
function SidebarPanel({
  environment = "sandbox",
  credSet = 0,
  credTotal = 2,
  activityItems = [],
  activityUnseen = 0,
  envSwitchable = false,
  envLockReason,
  envTargetNeverSynced = false,
  touch = false,
}: SidebarProps & { touch?: boolean }) {
  const pathname = usePathname();
  // One subscription per panel, feeding both the badge below and the feed
  // further down — the two can never show different data.
  const { items, unseen, unavailable } = useActivity(
    activityItems,
    activityUnseen,
  );

  return (
    <>
      {/* Logo */}
      <div className="flex h-14 items-center gap-2.5 border-b border-zinc-800 px-4">
        <div className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-800 text-zinc-200">
          <IconStudioMark />
        </div>
        <span className="text-sm font-semibold tracking-tight text-zinc-50">
          PayPal Studio
        </span>
      </div>

      {/* Navigation — one <nav>, four lists: the top-level Overview and
          Activity rows and the three labelled sections (#96). Groups are
          announced by name through each list's aria-label rather than an id
          the panel would duplicate when it renders again inside the drawer. */}
      <nav className="px-2 py-2">
        <ul className="space-y-0.5">
          {navItems
            .filter((item) => item.group === null)
            .map((item) => (
              <NavRow
                key={item.key}
                item={item}
                pathname={pathname}
                touch={touch}
                // The ONE badged row. Every other row gets nothing, here and
                // in the grouped lists below — a number on Payments would be
                // counting rows the developer had just created themselves.
                badge={item.key === "activity" ? unseen : 0}
              />
            ))}
        </ul>
        {navGroups.map((group) => (
          <div key={group} className="mt-2">
            <p className="mb-1 px-3 text-[11px] font-semibold uppercase leading-4 tracking-widest text-zinc-400">
              {group}
            </p>
            <ul aria-label={group} className="space-y-0.5">
              {navItems
                .filter((item) => item.group === group)
                .map((item) => (
                  <NavRow
                    key={item.key}
                    item={item}
                    pathname={pathname}
                    touch={touch}
                  />
                ))}
            </ul>
          </div>
        ))}
      </nav>

      {/* Activity feed */}
      <div className="flex-1 overflow-y-auto">
        <ActivityFeed items={items} unavailable={unavailable} touch={touch} />
      </div>

      {/* Footer */}
      <div className="border-t border-zinc-800 px-3 py-3 space-y-2">
        {/* Environment toggle — flips Offline ⇄ Sandbox, or a locked badge
            when the mode is pinned (no credentials / env-forced). */}
        <EnvToggle
          mode={environment}
          switchable={envSwitchable}
          lockReason={envLockReason}
          targetNeverSynced={envTargetNeverSynced}
        />

        {/* Docs */}
        <Link
          href="/docs"
          className={`flex items-center gap-2 rounded-md px-2 text-xs text-zinc-400 transition-colors hover:text-zinc-300 ${
            touch ? "py-3" : "py-1.5"
          }`}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden
          >
            <path
              d="M2 3.5A1.5 1.5 0 0 1 3.5 2H8v12H3.5A1.5 1.5 0 0 1 2 12.5v-9ZM8 2h4.5A1.5 1.5 0 0 1 14 3.5v9a1.5 1.5 0 0 1-1.5 1.5H8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
          Docs
        </Link>

        {/* Settings link with credential status badge.
            No credentials at all (offline mode) is a supported state → neutral
            chip; only a half-configured pair is a genuine warning. */}
        <Link
          href="/dashboard/settings"
          title={
            credSet === credTotal
              ? "PayPal credentials configured (Client ID + Secret)"
              : credSet > 0
                ? "Credentials incomplete — one of PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET is missing"
                : "No PayPal credentials — Studio runs offline against the built-in emulator. Add them in .env.local to go online."
          }
          className={`flex items-center gap-2 rounded-md px-2 text-xs text-zinc-400 transition-colors hover:text-zinc-300 ${
            touch ? "py-3" : "py-1.5"
          }`}
        >
          <IconSettings />
          Settings
          <span
            className={`ml-auto rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
              credSet === credTotal
                ? "border-green-900 bg-green-950 text-green-400"
                : credSet > 0
                  ? "border-amber-900 bg-amber-950 text-amber-400"
                  : "border-zinc-700 bg-zinc-800 text-zinc-400"
            }`}
          >
            {credSet === credTotal
              ? "keys ✓"
              : credSet > 0
                ? "keys ½"
                : "no keys"}
          </span>
        </Link>
      </div>
    </>
  );
}

/**
 * The dashboard's navigation. From `md` up it is the permanent 14rem rail it
 * has always been; below `md` that rail would eat more than half a 390px
 * screen, so it is hidden and the same panel is reachable from the header's
 * menu button as a drawer (#3).
 */
export function Sidebar(props: SidebarProps) {
  return (
    <>
      <aside className="hidden h-full w-56 flex-col border-r border-zinc-800 bg-zinc-950 md:flex">
        <SidebarPanel {...props} />
      </aside>
      <NavDrawer>
        <SidebarPanel {...props} touch />
      </NavDrawer>
    </>
  );
}
