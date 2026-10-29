"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { EnvToggle } from "@/components/layout/env-toggle";
import { NavDrawer } from "@/components/layout/nav-drawer";
import {
  NavPendingReporter,
  useHandOffNavigation,
} from "@/components/layout/navigation-progress";
import {
  collapsibleNavGroupFor,
  isCollapsibleNavGroup,
  isNavItemActive,
  NAV_GROUPS_COOKIE,
  navGroups,
  navItems,
  serializeOpenNavGroups,
  type CollapsibleNavGroup,
  type NavGroup,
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
  useExampleStoreStatus,
  type ExampleStoreState,
} from "@/components/layout/example-store-status";
import {
  LEAVE_SNAPSHOT_ACTION,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
  SANDBOX_APP_LABEL,
  SNAPSHOT_LABEL,
  VERIFIED_MEANING,
  type PayPalEmulatorMode,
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
  IconChevron,
  IconExternal,
  IconPayments,
  IconPayPalEmulatorMark,
  IconSubscriptions,
  IconWebhooks,
} from "@/components/ui/icons";
import type { ActivityItem } from "@/types";
import { SECTION_LABEL, SectionLabel } from "@/components/ui/section-label";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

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
 * The count chip a feed row wears, and the one a folded section's heading
 * repeats for it. On the heading (`row` set) the chip names its row for a
 * screen reader and prints its word, "6 new", because a bare number beside
 * "OBSERVE" says nothing about what it counts.
 */
function FeedCountChip({ badge, row }: { badge: FeedNavBadge; row?: string }) {
  return (
    <span
      className="rounded border border-blue-900 bg-blue-950 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue-300"
      title={badge.title}
    >
      {row && <span className="sr-only">. {row} </span>}
      {/* Three digits would push the label out of a 14rem rail, and
          "how many exactly" past a hundred is not the question. */}
      {badge.count > 99 ? "99+" : badge.count}
      {/* The number alone is not a sentence to a screen reader; this
          makes the link's accessible name "Activity 3 unseen". */}
      <span className={row ? undefined : "sr-only"}> {badge.srText}</span>
    </span>
  );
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
  const onNavigate = useHandOffNavigation(item.href, touch);

  return (
    <li>
      <Link
        href={item.href}
        onNavigate={onNavigate}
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
          <span className="ml-auto flex">
            <FeedCountChip badge={feedBadge} />
          </span>
        )}
        {healthStatus !== undefined && <HealthNavBadge state={healthStatus} />}
        {/* A slow navigation to this row answers above <main> (#1200). */}
        <NavPendingReporter href={item.href} />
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
  mode: PayPalEmulatorMode,
  /** False when the API target is locked, so no remedy may name a switch. */
  switchable: boolean,
  /** The sandbox snapshot (#292): the sandbox's rows, and no calls at all. */
  snapshot: boolean,
): string {
  if (state === "none") {
    return `No ${SANDBOX_APP_LABEL.toLowerCase()} stored. PayPal Emulator answers every PayPal call from the built-in emulator; add one ${ADD_SANDBOX_HINT}.`;
  }
  const named = label ? `"${label}"` : "the selected sandbox app";
  // The snapshot shows this app's rows and authenticates as nobody, and the
  // credential test is one of the calls it refuses, so the remedy is leaving.
  if (snapshot) {
    return `The ${SNAPSHOT_LABEL.toLowerCase()} is showing ${named}, ${VERIFICATION_PRESENTATION[state].word}. PayPal Emulator makes no PayPal calls in the snapshot, so it is not authenticating as it right now. Click ${LEAVE_SNAPSHOT_ACTION}, then run Test credentials in Settings.`;
  }
  // The badge answers a different question in each mode: on the sandbox it is
  // who PayPal Emulator authenticates as, on the emulator it is only what is saved for
  // later — the emulator answers PayPal Emulator's own calls with a placeholder pair
  // and nothing leaves the machine.
  const subject =
    mode === "sandbox"
      ? `Authenticating as ${named}`
      : `${named} is selected for ${MODE_LABEL.sandbox} mode. PayPal Emulator is using the ${MODE_LABEL.offline.toLowerCase()}, so it is not authenticating as it right now`;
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
  environment?: PayPalEmulatorMode;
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
  /**
   * The foldable sections the developer opened by hand, read from the
   * `NAV_GROUPS_COOKIE` on the server so the first paint matches (#1021).
   * The section holding the current page opens regardless, without being
   * added to that set.
   */
  initialOpenNavGroups?: readonly CollapsibleNavGroup[];
}

/** The panel's share of the rail's fold state, owned by `Sidebar`. */
interface NavFold {
  openGroups: ReadonlySet<CollapsibleNavGroup>;
  onToggleGroup: (group: CollapsibleNavGroup) => void;
}

/**
 * Whether a folded Observe heading repeats the Health chip: for every
 * verdict that asks something of the developer. A warning, a failure, and
 * Unknown, whose sentence tells the developer the checks could not run.
 * Only Checking and a passing verdict stay on the row alone.
 */
function healthNeedsAttention(state: HealthNavState): boolean {
  if (state.phase === "loading") return false;
  return (
    state.phase === "unavailable" || state.summary.overallStatus !== "pass"
  );
}

/**
 * A section's heading. Build & test keeps a plain label; a foldable
 * section's heading is the disclosure button for its list (#1021). While
 * folded it carries `attention`, the chips its rows would have shown, so
 * folding a section never hides a count or a failing check.
 */
function NavGroupHeading({
  group,
  listId,
  open,
  onToggle,
  touch,
  attention,
}: {
  group: NavGroup;
  listId: string;
  open: boolean;
  onToggle: (group: CollapsibleNavGroup) => void;
  touch: boolean;
  attention: ReactNode;
}) {
  if (!isCollapsibleNavGroup(group)) {
    return (
      <SectionLabel as="p" className="mb-1 px-3 text-[11px] leading-4">
        {group}
      </SectionLabel>
    );
  }
  return (
    <Button
      variant="ghost"
      size="none"
      aria-expanded={open}
      aria-controls={listId}
      onClick={() => onToggle(group)}
      className={cn(
        SECTION_LABEL,
        // 24px tall on the desktop rail and 44px in the drawer, with or
        // without chips: the label is 16px, so the padding is the target.
        "flex w-full justify-start rounded-md px-3 text-left text-[11px] leading-4",
        touch ? "min-h-11 py-3.5" : "min-h-6 py-1",
        open && "mb-1",
      )}
    >
      {group}
      <IconChevron open={open} />
      {!open && attention}
    </Button>
  );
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
  exampleStore,
  openGroups,
  onToggleGroup,
  touch = false,
}: Omit<SidebarProps, "healthContextKey" | "initialOpenNavGroups"> &
  NavFold & {
    healthStatus: HealthNavState;
    exampleStore: ExampleStoreState;
    touch?: boolean;
  }) {
  const pathname = usePathname();
  const navRef = useRef<HTMLElement | null>(null);
  // aria-controls needs an id per list, and this panel renders twice (rail
  // and drawer), so the ids are scoped to the panel instance.
  const listIdBase = useId();
  const storeStatusId = `${listIdBase}-store-status`;
  // Where the active row sits inside the nav, for the marker that slides to
  // it. Measured rather than derived from the item index: the section
  // labels between groups take vertical room no index knows about.
  const [marker, setMarker] = useState<{
    top: number;
    height: number;
  } | null>(null);
  // The route the nav last scrolled its active row into view for, so the
  // developer's own scrolling is left alone until the route changes.
  const revealedFor = useRef<string | null>(null);
  // The drawer closes on the tap that navigates, so its footer links hand
  // the navigation to the progress provider as its rows do (NavRow).
  const onNavigateDocs = useHandOffNavigation("/docs", touch);
  const onNavigateSettings = useHandOffNavigation("/dashboard/settings", touch);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector<HTMLElement>('a[data-nav-active="true"]');
    // No active row, or one inside a section the developer folded: there is
    // no row on screen for the marker to sit beside.
    if (!active || active.closest("[hidden]")) {
      setMarker(null);
      return;
    }
    const rowRect = active.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    setMarker({
      // The nav scrolls on a short window (#1014) and the marker scrolls
      // with the rows, so it is placed in content coordinates.
      top: rowRect.top - navRect.top + nav.scrollTop + 4,
      height: Math.max(0, rowRect.height - 8),
    });
    // On arrival, bring the active row into the nav's visible part: Sync
    // History, last in an open Observe, sits below the fold of a scrolled
    // nav on a short window. Only the nav scrolls, never the page.
    if (revealedFor.current !== pathname) {
      revealedFor.current = pathname;
      const below = rowRect.bottom - navRect.bottom;
      const above = navRect.top - rowRect.top;
      if (below > 0) nav.scrollTop += below;
      else if (above > 0) nav.scrollTop -= above;
    }
    // touch re-measures because the drawer's rows are taller than the
    // rail's; pathname because it moves the active row; openGroups because
    // opening or folding a section above the row moves it too.
  }, [pathname, touch, openGroups]);

  // One subscription per panel, feeding both nav badges and the feed further
  // down — the three can never show different data, and one sync costs the
  // rail one request.
  const { items, unseen, unseenRequests, unavailable } = useActivity(
    activityItems,
    activityUnseen,
    requestsUnseen,
  );

  // The two unseen-feed rows and the words each number is owed. Activity is
  // a top-level row and API Requests sits in Observe; this stays keyed by
  // page so their meanings cannot drift when the navigation is regrouped.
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

  // What a folded section's heading repeats for its rows: each nonzero feed
  // count, named after its row, and a Health verdict that needs attention.
  function attentionFor(group: NavGroup): ReactNode {
    const chips = navItems
      .filter((item) => item.group === group)
      .flatMap((item) => {
        const badge = badges[item.key];
        if (badge && badge.count > 0) {
          return [
            <FeedCountChip key={item.key} badge={badge} row={item.label} />,
          ];
        }
        if (item.key === "health" && healthNeedsAttention(healthStatus)) {
          return [<HealthNavBadge key={item.key} state={healthStatus} />];
        }
        return [];
      });
    if (chips.length === 0) return null;
    // The heading's label paint is uppercase and widely tracked; the chips
    // keep the spelling and spacing they have on their rows. The negative
    // margin lets a 22px chip sit in the 24px heading without growing it,
    // so a count arriving does not shift every row below.
    return (
      <span className="-my-1 ml-auto flex items-center gap-1 normal-case tracking-normal">
        {chips}
      </span>
    );
  }

  return (
    <>
      {/* Logo */}
      {/* gap-2 and the pill's px-1.5 are what fit "PayPal Emulator" on one
          line in the 224px rail (measured: 5px to spare); at gap-2.5 and
          px-2 the name wrapped to two lines. */}
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-zinc-800 px-4">
        <div className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-800 text-zinc-200">
          <IconPayPalEmulatorMark />
        </div>
        <span className="whitespace-nowrap text-sm font-semibold tracking-tight text-zinc-50">
          PayPal Emulator
        </span>
        {/* blue-700, not blue-500: white on blue-500 measures 3.76:1, and at
            10px bold this pill is SMALL text, which WCAG AA holds to 4.5:1 —
            axe reports it as a serious color-contrast violation on every
            dashboard route, and e2e/a11y.spec.ts fails the whole suite on
            serious findings. blue-700 is 6.83:1, so the pill keeps its bright
            treatment with headroom rather than sitting on the threshold. */}
        <span className="shrink-0 rounded-full border border-blue-400 bg-blue-700 px-1.5 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wider text-white shadow-sm shadow-blue-700/30">
          Beta
        </span>
      </div>

      {/* Navigation: one <nav>, four lists for the always-shown Overview,
          Journeys and Activity rows plus the three labelled sections (#445).
          Resources and Observe fold behind their headings (#1021). Groups
          are announced by name through each list's aria-label.

          On the desktop rail the nav scrolls on its own when the window is
          too short for it, and the feed below keeps a minimum height, so
          neither pushes the footer off the screen nor squeezes the other to
          nothing (#1014). The phone drawer is one scrolling column already
          (nav-drawer.tsx), so there the layout stays as it was: a second
          scroller inside it would only trap a swipe. */}
      <nav
        ref={navRef}
        className={cn(
          "relative px-2 py-2",
          !touch && "min-h-0 overflow-y-auto",
        )}
      >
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
                // Activity is the one top-level row with an unseen count.
                feedBadge={badges[item.key]}
              />
            ))}
        </ul>
        {navGroups.map((group) => {
          const open = !isCollapsibleNavGroup(group) || openGroups.has(group);
          const listId = `${listIdBase}-${group.replace(/\W+/g, "-")}`;
          return (
            <div key={group} className="mt-2">
              <NavGroupHeading
                group={group}
                listId={listId}
                open={open}
                onToggle={onToggleGroup}
                touch={touch}
                attention={attentionFor(group)}
              />
              <ul
                id={listId}
                aria-label={group}
                hidden={!open}
                className="space-y-0.5"
              >
                {navItems
                  .filter((item) => item.group === group)
                  .map((item) => (
                    <NavRow
                      key={item.key}
                      item={item}
                      pathname={pathname}
                      touch={touch}
                      // API Requests receives its unseen-feed badge. Health
                      // receives the current status loaded by the wrapper.
                      feedBadge={badges[item.key]}
                      healthStatus={
                        item.key === "health" ? healthStatus : undefined
                      }
                    />
                  ))}
              </ul>
            </div>
          );
        })}
      </nav>

      {/* Activity feed: whatever height the nav leaves. On the desktop rail
          never less than its heading and one row (#1014). One, not more: on
          a 720px window the nav with both sections folded and the footer
          already need all but ~96px, and every pixel the floor takes beyond
          that pushes the folded headings, and the counts they repeat, out of
          sight. */}
      <div className={cn("flex-1 overflow-y-auto", !touch && "min-h-24")}>
        <ActivityFeed items={items} unavailable={unavailable} touch={touch} />
      </div>

      {/* Footer */}
      <div className="shrink-0 space-y-2 border-t border-zinc-800 px-3 py-3">
        {/* API target — flips Local emulator ⇄ PayPal sandbox, or a locked
            badge (plus the reason, on screen) when the target is pinned: no
            stored sandbox app, or PAYPAL_EMULATOR_OFFLINE=1. This is the MODE switch;
            the header chip beside the search box picks which sandbox app
            authenticates, which is a different question. */}
        <EnvToggle
          mode={environment}
          switchable={envSwitchable}
          lockReason={envLockReason}
          targetNeverSynced={envTargetNeverSynced}
          snapshot={envSnapshot}
        />

        {/* The link is offered on every install, and opened a dead tab
            whenever the store had not been started (#1030). The status is
            the link's description, so a screen reader hears it on the link
            itself. Not a live region on purpose: the probe is not something
            the developer asked for, and announcing it would interrupt every
            dashboard load with news about a demo they may never open. */}
        <div>
          <a
            href={EXAMPLE_STORE_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-describedby={
              exampleStore === "stopped" ? storeStatusId : undefined
            }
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
          {exampleStore === "stopped" && (
            <p
              id={storeStatusId}
              className="mt-1 px-2 text-[11px] leading-snug text-zinc-400"
            >
              Not running. Stop PayPal Emulator, then run{" "}
              <code className="font-mono text-zinc-300">npm run demo</code>.
            </p>
          )}
        </div>

        {/* Docs */}
        <Link
          href="/docs"
          onNavigate={onNavigateDocs}
          className={`flex items-center gap-2 rounded-md px-2 text-xs text-zinc-400 transition-colors hover:text-zinc-300 ${
            touch ? "py-3" : "py-1.5"
          }`}
        >
          <IconDocs />
          Docs
          <NavPendingReporter href="/docs" />
        </Link>

        {/* Settings link with credential status badge. The badge answers one
            question — could PayPal Emulator authenticate as the sandbox app it says it
            is — which is why "stored but never verified" is amber rather than
            green: a profile written into state.json outside the add flow has
            never been exchanged for a token by PayPal Emulator, and why a refused pair
            is red rather than amber: it was asked and it cannot serve a call.
            No sandbox app at all is a supported state, so it stays neutral.
            Label and colours come from the header chip's own table so the two
            cannot say different things about the same profile.

            COULD, not does: the badge reports a stored credential's recorded
            verification, never a live connection, and its tooltip says which
            of the two it is by naming the current API target. */}
        <Link
          href="/dashboard/settings"
          onNavigate={onNavigateSettings}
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
          <NavPendingReporter href="/dashboard/settings" />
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
export function Sidebar({ initialOpenNavGroups = [], ...props }: SidebarProps) {
  // The wrapper renders once while SidebarPanel renders for desktop and the
  // mobile drawer. Keeping the hook here prevents opening the drawer from
  // running the emulator or PayPal health probes a second time.
  const healthStatus = useHealthNavStatus(props.healthContextKey);
  // Same reason: one store poll feeds both panels.
  const exampleStore = useExampleStoreStatus();

  // Which foldable sections are open: one state for both panels, so the
  // drawer opens the way the rail was left. The section holding the current
  // page is open from the first render, which the server renders too, so
  // the active row is never folded away and hydration agrees.
  const pathname = usePathname();
  const [openGroups, setOpenGroups] = useState<
    ReadonlySet<CollapsibleNavGroup>
  >(() => {
    const active = collapsibleNavGroupFor(pathname);
    return new Set(
      active ? [...initialOpenNavGroups, active] : initialOpenNavGroups,
    );
  });
  // The sections the developer opened BY HAND, which is all the cookie
  // keeps. A section that only opened because a page inside it was visited
  // is not a choice, so a reload on Overview still shows the first view.
  const [chosenGroups, setChosenGroups] = useState<
    ReadonlySet<CollapsibleNavGroup>
  >(() => new Set(initialOpenNavGroups));
  // Arriving on a page in a folded section (a click in the palette, a `g`
  // shortcut, a link in the page) opens that section. Adjusted during
  // render, React's documented way to reset state from a changed input,
  // rather than an effect that would paint the folded rail first.
  const [shownPath, setShownPath] = useState(pathname);
  if (pathname !== shownPath) {
    setShownPath(pathname);
    const active = collapsibleNavGroupFor(pathname);
    if (active && !openGroups.has(active)) {
      setOpenGroups(new Set(openGroups).add(active));
    }
  }

  function toggleGroup(group: CollapsibleNavGroup) {
    const opening = !openGroups.has(group);
    const flip = (groups: ReadonlySet<CollapsibleNavGroup>) => {
      const next = new Set(groups);
      if (opening) next.add(group);
      else next.delete(group);
      return next;
    };
    setOpenGroups(flip(openGroups));
    setChosenGroups(flip(chosenGroups));
  }

  // Remember the choice for the next server render. One year, the whole
  // site, and Lax: it is a display preference with nothing to protect.
  useEffect(() => {
    document.cookie = `${NAV_GROUPS_COOKIE}=${serializeOpenNavGroups(chosenGroups)}; path=/; max-age=31536000; samesite=lax`;
  }, [chosenGroups]);

  return (
    <>
      <aside
        aria-label="Dashboard navigation"
        className="hidden h-full w-56 flex-col border-r border-zinc-800 bg-zinc-950 md:flex"
      >
        <SidebarPanel
          {...props}
          healthStatus={healthStatus}
          exampleStore={exampleStore}
          openGroups={openGroups}
          onToggleGroup={toggleGroup}
        />
      </aside>
      <NavDrawer>
        <SidebarPanel
          {...props}
          healthStatus={healthStatus}
          exampleStore={exampleStore}
          openGroups={openGroups}
          onToggleGroup={toggleGroup}
          touch
        />
      </NavDrawer>
    </>
  );
}
