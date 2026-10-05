"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { EnvToggle } from "@/components/layout/env-toggle";
import { NavDrawer } from "@/components/layout/nav-drawer";
import {
  isNavItemActive,
  navGroups,
  navItems,
  type NavItem,
  type NavKey,
} from "@/components/layout/nav-items";
import { ActivityFeed, useActivity } from "@/components/layout/activity-feed";
import {
  HealthNavBadge,
  useHealthNavStatus,
  type HealthNavState,
} from "@/components/layout/health-nav-status";
import {
  VERIFICATION_PRESENTATION,
  type ProfileVerification,
} from "@/components/dashboard/credential-profile-identity";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import { EXAMPLE_STORE_URL } from "@/lib/journey-model";
import {
  LEAVE_SNAPSHOT_ACTION,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
  SANDBOX_APP_LABEL,
  SNAPSHOT_LABEL,
  VERIFIED_MEANING,
  type StudioMode,
} from "@/lib/mode-copy";
import {
  IconAccounts,
  IconActivity,
  IconCatalog,
  IconConnect,
  IconCustomers,
  IconDisputes,
  IconDocs,
  IconExplorer,
  IconHealth,
  IconInvoices,
  IconJourneys,
  IconLogs,
  IconOverview,
  IconPayouts,
  IconRequests,
  IconSandbox,
  IconSettings,
  IconWorkflows,
} from "@/components/layout/nav-icons";
import {
  IconExternal,
  IconPayments,
  IconStudioMark,
  IconSubscriptions,
  IconWebhooks,
} from "@/components/ui/icons";
import type { ActivityItem } from "@/types";
import { SectionLabel } from "@/components/ui/section-label";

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
  journeys: <IconJourneys />,
  connect: <IconConnect />,
  sandbox: <IconSandbox />,
  explorer: <IconExplorer />,
  workflows: <IconWorkflows />,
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
  sandboxes: <IconSandbox />,
};

/**
 * An unseen count on a feed row, and the words that make it mean something:
 * the tooltip sentence, and the noun a screen reader appends to the link's
 * name. Health uses a separate persistent status chip below; it has no
 * watermark and never turns a zero-attention state into an absent badge.
 */
interface FeedNavBadge {
  /** 0 renders nothing at all, never an empty chip. */
  count: number;
  /** Hover text: a whole sentence naming what arrived and since when. */
  title: string;
  /** Appended to the accessible name, e.g. "API Requests 5 new". */
  srText: string;
}

/**
 * One navigation row. Rendered from both the top-level list and every group,
 * so the active styling and the drawer's larger touch target can only be
 * defined once.
 *
 * `feedBadge` is passed to exactly TWO rows, Activity and API Requests (see
 * SidebarPanel). Both are feeds of things that ARRIVE, so their number means
 * "how many since you last looked", with the per-environment watermarks #146
 * requires. Health is deliberately `healthStatus` instead: a current verdict,
 * not a third unseen count or another page watermark (#452).
 */
function NavRow({
  item,
  pathname,
  touch,
  feedBadge,
  healthStatus,
}: {
  item: NavItem;
  pathname: string;
  touch: boolean;
  /** Omitted on every row that is not an unseen feed. */
  feedBadge?: FeedNavBadge;
  /** Omitted on every row except Health. */
  healthStatus?: HealthNavState;
}) {
  const isActive = isNavItemActive(item.href, pathname);

  return (
    <li>
      <Link
        href={item.href}
        title={`Go to ${item.label}: press g then ${item.shortcut}`}
        // The marker below slides to whichever row carries this flag, so
        // the position the rail claims is the position it draws (#523).
        data-nav-active={isActive}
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
        {feedBadge !== undefined && feedBadge.count > 0 && (
          <span
            className="ml-auto rounded border border-blue-900 bg-blue-950 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue-300"
            title={feedBadge.title}
          >
            {/* Three digits would push the label out of a 14rem rail, and
                "how many exactly" past a hundred is not the question. */}
            {feedBadge.count > 99 ? "99+" : feedBadge.count}
            {/* The number alone is not a sentence to a screen reader; this
                makes the link's accessible name "Activity 3 unseen". */}
            <span className="sr-only"> {feedBadge.srText}</span>
          </span>
        )}
        {healthStatus !== undefined && <HealthNavBadge state={healthStatus} />}
      </Link>
    </li>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

/**
 * What the rail's credential badge reports: exactly the four states
 * `profileVerification()` yields, and nothing of its own.
 *
 * It used to be a three-state enum of its own making — `verified | unverified
 * | none` — fed from `activeProfile?.lastTestOk`. That has no room for
 * `failed`, so an active profile PayPal had REFUSED at a recorded timestamp
 * badged `sandbox ?` in amber and told the developer, in the tooltip, to go
 * and run the Test credentials that had already run and failed. The header
 * chip two hundred pixels away said ✗ in red at the same instant. The label,
 * the colour and the word now all come from VERIFICATION_PRESENTATION, so
 * there is no local copy left to drift.
 */
export type CredentialState = ProfileVerification | "none";

function credentialTitle(
  state: CredentialState,
  label: string | null,
  mode: StudioMode,
  /** False when the API target is locked, so no remedy may name a switch. */
  switchable: boolean,
  /** The sandbox snapshot (#292): the sandbox's rows, and no calls at all. */
  snapshot: boolean,
): string {
  if (state === "none") {
    return `No ${SANDBOX_APP_LABEL.toLowerCase()} stored. Studio answers every PayPal call from the built-in emulator; add one ${ADD_SANDBOX_HINT}.`;
  }
  const named = label ? `"${label}"` : "the selected sandbox app";
  // The snapshot shows this app's rows and authenticates as nobody, and the
  // credential test is one of the calls it refuses, so the remedy is leaving.
  if (snapshot) {
    return `The ${SNAPSHOT_LABEL.toLowerCase()} is showing ${named}, ${VERIFICATION_PRESENTATION[state].word}. Studio makes no PayPal calls in the snapshot, so it is not authenticating as it right now. Click ${LEAVE_SNAPSHOT_ACTION}, then run Test credentials in Settings.`;
  }
  // The badge answers a different question in each mode: on the sandbox it is
  // who Studio authenticates as, on the emulator it is only what is saved for
  // later — the emulator answers Studio's own calls with a placeholder pair
  // and nothing leaves the machine.
  const subject =
    mode === "sandbox"
      ? `Authenticating as ${named}`
      : `${named} is selected for ${MODE_LABEL.sandbox} mode. Studio is using the ${MODE_LABEL.offline.toLowerCase()}, so it is not authenticating as it right now`;
  // What to DO about it. "Run Test credentials" is only true on the sandbox:
  // offline `testCredentials()` exchanges the EMULATOR's placeholder pair
  // (app/actions/credentials.ts), so it can neither prove nor disprove the
  // saved app — it would come back green and change nothing. On the emulator
  // the honest next step is to reach the sandbox first, and under the pin
  // even that is not available, so nothing is offered but the requirement.
  const verify =
    mode === "sandbox"
      ? " Run Test credentials in Settings."
      : switchable
        ? ` Testing it needs the ${MODE_LABEL.sandbox}: switch with ${MODE_CONTROL_LABEL} below, then run Test credentials in Settings.`
        : ` ${OFFLINE_PIN_HINT}`;
  const remedy =
    state === "verified"
      ? ` ${VERIFIED_MEANING}`
      : state === "failed"
        ? ` That app cannot serve a single call until you paste its current secret in Settings.${mode === "sandbox" ? "" : verify}`
        : verify;
  return `${subject}, ${VERIFICATION_PRESENTATION[state].word}.${remedy}`;
}

interface SidebarProps {
  environment?: StudioMode;
  credentialState?: CredentialState;
  /** The active profile's name, for the badge's tooltip. */
  activeProfileLabel?: string | null;
  /**
   * Changes whenever the active API target or credential identity changes.
   * The health hook uses it to discard the prior target's verdict.
   */
  healthContextKey: string;
  activityItems?: ActivityItem[];
  /**
   * Items ingested since the developer last opened the Activity page. Drawn
   * on the Activity nav row (#146).
   */
  activityUnseen?: number;
  /**
   * Requests the proxy recorded since the developer last opened the API
   * Requests page. Drawn on that row, and read from the same answer as the
   * count above so the rail makes one request per sync.
   */
  requestsUnseen?: number;
  /**
   * True when the API target may be toggled Local emulator ⇄ PayPal sandbox
   * from the UI.
   */
  envSwitchable?: boolean;
  /** Why the control is locked, when it isn't switchable. Rendered visibly. */
  envLockReason?: string;
  /** True when switching would land on an environment that has never synced. */
  envTargetNeverSynced?: boolean;
  /**
   * True in the sandbox snapshot (#292). The API target control then reads
   * as the snapshot and stays locked: leaving is "Go back online" in the
   * strip above the page, the one control that leaves without syncing.
   */
  envSnapshot?: boolean;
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
  credentialState = "none",
  activeProfileLabel = null,
  activityItems = [],
  activityUnseen = 0,
  requestsUnseen = 0,
  envSwitchable = false,
  envLockReason,
  envTargetNeverSynced = false,
  envSnapshot = false,
  healthStatus,
  touch = false,
}: SidebarProps & { healthStatus: HealthNavState; touch?: boolean }) {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement | null>(null);
  // Where the active row sits inside the nav, for the marker that slides to
  // it. Measured rather than derived from the item index: the section
  // labels between groups take vertical room no index knows about.
  const [marker, setMarker] = useState<{
    top: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector<HTMLElement>('a[data-nav-active="true"]');
    if (!active) {
      setMarker(null);
      return;
    }
    const navRect = nav.getBoundingClientRect();
    const rowRect = active.getBoundingClientRect();
    setMarker({
      top: rowRect.top - navRect.top + 4,
      height: Math.max(0, rowRect.height - 8),
    });
    // touch re-measures because the drawer's rows are taller than the
    // rail's; pathname because it moves the active row.
  }, [pathname, touch]);

  // One subscription per panel, feeding both nav badges and the feed further
  // down — the three can never show different data, and one sync costs the
  // rail one request.
  const { items, unseen, unseenRequests, unavailable } = useActivity(
    activityItems,
    activityUnseen,
    requestsUnseen,
  );

  // The two unseen-feed rows and the words each number is owed. Both rows now
  // sit in Observe, but this remains keyed by page so their meanings cannot
  // drift when the navigation is regrouped again.
  const badges: Partial<Record<NavKey, FeedNavBadge>> = {
    activity: {
      count: unseen,
      title: `${unseen} item${unseen === 1 ? "" : "s"} since you last opened Activity`,
      srText: "unseen",
    },
    requests: {
      count: unseenRequests,
      title: `${unseenRequests} request${unseenRequests === 1 ? "" : "s"} recorded since you last opened API Requests`,
      srText: "new",
    },
  };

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
        {/* blue-700, not blue-500: white on blue-500 measures 3.76:1, and at
            10px bold this pill is SMALL text, which WCAG AA holds to 4.5:1 —
            axe reports it as a serious color-contrast violation on every
            dashboard route, and e2e/a11y.spec.ts fails the whole suite on
            serious findings. blue-700 is 6.83:1, so the pill keeps its bright
            treatment with headroom rather than sitting on the threshold. */}
        <span className="rounded-full border border-blue-400 bg-blue-700 px-2 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wider text-white shadow-sm shadow-blue-700/30">
          Beta
        </span>
      </div>

      {/* Navigation: one <nav>, four lists for the top-level Overview and
          Journeys rows plus the three labelled sections (#445). Groups are
          announced by name through each list's aria-label rather than an id
          the panel would duplicate when it renders again inside the drawer. */}
      <nav ref={navRef} className="relative px-2 py-2">
        {/* The sliding position marker (#523): a 2px bar at the active row's
            edge that travels with the route rather than appearing under it.
            transform-positioned, so the slide is one compositor move, and
            absent when nothing is active (a non-nav page like /docs). */}
        {marker && (
          <span
            aria-hidden
            className="nav-marker"
            style={{
              transform: `translateY(${marker.top}px)`,
              height: `${marker.height}px`,
            }}
          />
        )}
        <ul className="space-y-0.5">
          {navItems
            .filter((item) => item.group === null)
            .map((item) => (
              <NavRow
                key={item.key}
                item={item}
                pathname={pathname}
                touch={touch}
              />
            ))}
        </ul>
        {navGroups.map((group) => (
          <div key={group} className="mt-2">
            <SectionLabel as="p" className="mb-1 px-3 text-[11px] leading-4">
              {group}
            </SectionLabel>
            <ul aria-label={group} className="space-y-0.5">
              {navItems
                .filter((item) => item.group === group)
                .map((item) => (
                  <NavRow
                    key={item.key}
                    item={item}
                    pathname={pathname}
                    touch={touch}
                    // Activity and API Requests receive unseen-feed badges.
                    // Health receives the current status loaded by the wrapper.
                    feedBadge={badges[item.key]}
                    healthStatus={
                      item.key === "health" ? healthStatus : undefined
                    }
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
        {/* API target — flips Local emulator ⇄ PayPal sandbox, or a locked
            badge (plus the reason, on screen) when the target is pinned: no
            stored sandbox app, or STUDIO_OFFLINE=1. This is the MODE switch;
            the header chip beside the search box picks which sandbox app
            authenticates, which is a different question. */}
        <EnvToggle
          mode={environment}
          switchable={envSwitchable}
          lockReason={envLockReason}
          targetNeverSynced={envTargetNeverSynced}
          snapshot={envSnapshot}
        />

        <a
          href={EXAMPLE_STORE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={`flex items-center gap-2 rounded-md border border-zinc-700 bg-zinc-900 px-2 text-xs font-medium text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-950 ${
            touch ? "py-3" : "py-2"
          }`}
        >
          Open example store
          <span className="sr-only"> in a new tab</span>
          <span className="ml-auto text-zinc-500">
            <IconExternal size={12} />
          </span>
        </a>

        {/* Docs */}
        <Link
          href="/docs"
          className={`flex items-center gap-2 rounded-md px-2 text-xs text-zinc-400 transition-colors hover:text-zinc-300 ${
            touch ? "py-3" : "py-1.5"
          }`}
        >
          <IconDocs />
          Docs
        </Link>

        {/* Settings link with credential status badge. The badge answers one
            question — could Studio authenticate as the sandbox app it says it
            is — which is why "stored but never verified" is amber rather than
            green: a profile written into state.json outside the add flow has
            never been exchanged for a token by Studio, and why a refused pair
            is red rather than amber: it was asked and it cannot serve a call.
            No sandbox app at all is a supported state, so it stays neutral.
            Label and colours come from the header chip's own table so the two
            cannot say different things about the same profile.

            COULD, not does: the badge reports a stored credential's recorded
            verification, never a live connection, and its tooltip says which
            of the two it is by naming the current API target. */}
        <Link
          href="/dashboard/settings"
          title={credentialTitle(
            credentialState,
            activeProfileLabel,
            environment,
            envSwitchable,
            envSnapshot,
          )}
          className={`flex items-center gap-2 rounded-md px-2 text-xs text-zinc-400 transition-colors hover:text-zinc-300 ${
            touch ? "py-3" : "py-1.5"
          }`}
        >
          <IconSettings />
          Settings
          <span
            className={`ml-auto rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${VERIFICATION_PRESENTATION[credentialState].badgeClass}`}
          >
            {VERIFICATION_PRESENTATION[credentialState].badgeLabel}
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
  // The wrapper renders once while SidebarPanel renders for desktop and the
  // mobile drawer. Keeping the hook here prevents opening the drawer from
  // running the emulator or PayPal health probes a second time.
  const healthStatus = useHealthNavStatus(props.healthContextKey);

  return (
    <>
      <aside
        aria-label="Dashboard navigation"
        className="hidden h-full w-56 flex-col border-r border-zinc-800 bg-zinc-950 md:flex"
      >
        <SidebarPanel {...props} healthStatus={healthStatus} />
      </aside>
      <NavDrawer>
        <SidebarPanel {...props} healthStatus={healthStatus} touch />
      </NavDrawer>
    </>
  );
}
