import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { cookies, headers } from "next/headers";
import { Sidebar, type CredentialState } from "@/components/layout/sidebar";
import {
  NAV_GROUPS_COOKIE,
  parseOpenNavGroups,
} from "@/components/layout/nav-items";
import { Header } from "@/components/layout/header";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import {
  NavigationProgress,
  NavigationProgressProvider,
} from "@/components/layout/navigation-progress";
import { KeyboardShortcuts } from "@/components/layout/keyboard-shortcuts";
import { NOT_A_PAYPAL_PROJECT } from "@/lib/project-status-copy";
import { PreservedStateNotice } from "@/components/layout/preserved-state-notice";
import { LeaveSnapshotButton } from "@/components/layout/leave-snapshot-button";
import { ToastProvider } from "@/components/ui/toast";
import { profileVerification } from "@/components/dashboard/credential-profile-identity";
import { isOffline } from "@/lib/env";
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import {
  activeProfileIdSync,
  type DbEnv,
  firstRunUnanswered,
  hasStoredCredentials,
  sandboxSnapshotActive,
} from "@/lib/state-store";
import { listProfileSummaries } from "@/lib/credential-profiles";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import {
  describeSyncCoverage,
  LEAVE_SNAPSHOT_ACTION,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
  SNAPSHOT_LABEL,
  SWITCH_AND_SYNC_ACTION,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";
import { fmtDateTimeFull } from "@/lib/format";
import type { SyncDataType } from "@/lib/sync-data-types";
import { hasSynced } from "@/lib/sync-store";
import { buildSyncStatus } from "@/lib/sync-status";
import { forwardTargetConfig } from "@/lib/forward-target";
import { getTunnelState, getTunnelTarget } from "@/lib/tunnel";
import { getPollerState } from "@/lib/poller";
import { isMcpEnabled, mcpPinnedByEnv } from "@/lib/mcp/enabled";
import { envDbExists, withDbEnv } from "@/lib/db";
import { ensureOfflineSeed } from "@/lib/emulator/seed";
import { LIVE_VERSION_HEADER } from "@/lib/event-bus";
import { getActivityItems, getUnseenActivityCount } from "@/lib/activity";
import { getUnseenRequestCount } from "@/lib/api-log-store";
import { getChaosSettings } from "@/lib/emulator/chaos";
import { getRecordingJourneyForRender } from "@/lib/journey-store";
import { PageTransition } from "@/components/layout/page-transition";

// ─── Data source alert ────────────────────────────────────────────────────────

type DataSourceState =
  "offline" | "no-profiles" | "pinned" | "snapshot" | "never-synced" | "synced";

/** Accessible name of the strip's landmark, whatever state it is in. */
const STRIP_LANDMARK = "Data source";

/**
 * Thin alert strip shown on every dashboard page while the rows on screen are
 * not this environment's own synced data.
 *
 * States:
 *   offline      — the local emulator is answering, with a stored sandbox app
 *                  to switch to
 *   no-profiles  — the local emulator and nowhere else to go: nudge at the
 *                  header "+"
 *   pinned       — PAYPAL_EMULATOR_OFFLINE=1: no route out from the UI. Its own state
 *                  because every other emulator strip closes by naming a
 *                  switch control, and under the pin all of them refuse
 *   never-synced — PayPal Emulator is ALREADY on PayPal's sandbox, and nothing has
 *                  been pulled into that profile's database yet
 *   snapshot     — the sandbox snapshot (#292): this profile's last-synced
 *                  rows with no network. Its own strip, and never dismissed
 *                  by being "synced", because a stale snapshot that reads
 *                  as live data is the one thing the state may not do
 *   synced       — real data loaded, nothing shown
 *
 * `no-profiles` is only reachable AFTER a data source has been chosen: with
 * nothing stored and nothing chosen the layout sends the developer to the
 * first-run wizard instead. So this strip covers "I chose offline" and "I
 * deleted my last sandbox" — neither of which should throw a first-run wizard
 * at someone already working.
 *
 * Each state's strip is a named landmark (#134). It sits between the header
 * and `<main>` — deliberately, so it stays pinned above the scrolling
 * content — which left it as the one piece of every dashboard page outside
 * every landmark: the `region` finding axe reported on all fourteen routes.
 * `role="region"` rather than an `<aside>`, because the e2e suite addresses
 * the rail as `page.locator("aside")`.
 */
function DataSourceAlert({
  state,
  hasProfiles,
  coverage,
  snapshot,
}: {
  state: DataSourceState;
  /** Pinned with nothing stored still needs the "add one" half of the story. */
  hasProfiles: boolean;
  /**
   * Which data types this app's database holds and which it does not, for the
   * `never-synced` strip. Both halves, because a partial sync is an ordinary
   * outcome: naming only the gap claims a clean database that has rows in it.
   */
  coverage: { synced: SyncDataType[]; missing: SyncDataType[] };
  /**
   * For the `snapshot` strip: which sandbox app the rows belong to, and when
   * the newest of them was synced (null only if the file was emptied after
   * the snapshot opened, which the strip then says).
   */
  snapshot: { profileLabel: string; lastSynced: string | null };
}) {
  if (state === "synced") return null;

  if (state === "snapshot") {
    return (
      <div
        role="region"
        aria-label={STRIP_LANDMARK}
        data-testid="snapshot-strip"
        className="flex items-center gap-3 border-b border-amber-900/40 bg-amber-950/20 px-5 py-2.5"
      >
        {/* Camera icon: a picture taken at one moment. */}
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          className="flex-shrink-0 text-amber-400"
        >
          <path
            d="M2 5.5h2.5L6 3.5h4l1.5 2H14v7H2v-7Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="9" r="2" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        <p className="min-w-0 flex-1 text-xs text-amber-200/90">
          <span className="font-semibold">
            {SNAPSHOT_LABEL} of {snapshot.profileLabel}.
          </span>{" "}
          {snapshot.lastSynced ? (
            <>
              Last synced{" "}
              <time dateTime={snapshot.lastSynced}>
                {fmtDateTimeFull(snapshot.lastSynced)}
              </time>
              .
            </>
          ) : (
            "Nothing synced is stored for this sandbox app."
          )}{" "}
          PayPal Emulator is showing this sandbox app&apos;s last-synced data
          and makes no PayPal calls. Actions that call PayPal or change data are
          off until you click{" "}
          <span className="font-mono text-amber-100">
            {LEAVE_SNAPSHOT_ACTION}
          </span>
          , which syncs nothing.
        </p>
        <LeaveSnapshotButton />
      </div>
    );
  }

  // The three emulator states share one strip: with no stored sandbox app
  // there is nothing for PayPal Emulator to authenticate as, so the mode resolver
  // parks it on the emulator regardless of what the data source says, and
  // the pin parks it there regardless of everything. Only the closing
  // sentence differs — where to go next, or why there is nowhere.
  if (state === "offline" || state === "no-profiles" || state === "pinned") {
    return (
      <div
        role="region"
        aria-label={STRIP_LANDMARK}
        className="flex items-center gap-3 border-b border-violet-900/30 bg-violet-950/20 px-5 py-2.5"
      >
        {/* Plug icon */}
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          className="flex-shrink-0 text-violet-400"
        >
          <path
            d="M5 1v4M11 1v4M3.5 5h9v3a4.5 4.5 0 0 1-9 0V5ZM8 12.5V15"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <p className="text-xs text-violet-300/90">
          <span className="font-semibold">{MODE_LABEL.offline}.</span> PayPal
          Emulator is answering every PayPal call from its built-in emulator,
          and the dashboard is showing that emulator&apos;s sample data. Point
          your app at it from{" "}
          <Link
            href="/dashboard/connect"
            className="underline underline-offset-2 transition-colors hover:text-violet-200"
          >
            Connect
          </Link>
          {state === "pinned" ? (
            /* No route out from the UI, so the strip names the variable and
               the restart rather than a control that would refuse the click.
               With nothing stored it still says to add one — that is a real
               next step under the pin — but only after the requirement that
               has to be met either way. */
            <>
              . {OFFLINE_PIN_HINT}
              {!hasProfiles && (
                <>
                  {" "}
                  You can add a sandbox app {ADD_SANDBOX_HINT.split("+")[0]}
                  <span className="font-mono text-violet-200">+</span>
                  {ADD_SANDBOX_HINT.split("+")[1]} first; it will be waiting
                  when the pin is gone.
                </>
              )}
            </>
          ) : state === "no-profiles" ? (
            /* The glyph wears the mono treatment the rest of the app uses
               for a control name, and is split out of ADD_SANDBOX_HINT rather
               than retyped so the words keep one definition. "then switch",
               because adding stores and selects an app and leaves the API
               target exactly where it was. */
            <>
              . Add a sandbox app {ADD_SANDBOX_HINT.split("+")[0]}
              <span className="font-mono text-violet-200">+</span>
              {ADD_SANDBOX_HINT.split("+")[1]}, then switch with{" "}
              <span className="font-mono text-violet-200">
                {MODE_CONTROL_LABEL}
              </span>{" "}
              in the sidebar.
            </>
          ) : (
            <>
              . A sandbox app is stored: switch with{" "}
              <span className="font-mono text-violet-200">
                {MODE_CONTROL_LABEL}
              </span>{" "}
              in the sidebar, or open the sync menu (top-right) and click{" "}
              <span className="font-mono text-violet-200">
                {SWITCH_AND_SYNC_ACTION}
              </span>{" "}
              to switch and pull its data in one step.
            </>
          )}
        </p>
      </div>
    );
  }

  // state === 'never-synced'
  return (
    <div
      role="region"
      aria-label={STRIP_LANDMARK}
      className="flex items-center gap-3 border-b border-blue-900/30 bg-blue-950/20 px-5 py-2.5"
    >
      {/* Sync icon */}
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden
        className="flex-shrink-0 text-blue-400"
      >
        <path
          d="M14 8A6 6 0 1 1 8 2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <path
          d="M8 2l2.5 2.5L8 7"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {/* NOT "viewing sample data": PayPal Emulator is already on PayPal's sandbox, and
          samples are the emulator's dataset. They used to render here, which
          is what this strip apologised for; lib/paypal.ts now serves the
          store on this target whether or not it has rows.

          And NOT "nothing synced yet" whenever transactions are missing,
          which is what it said before and what was reported as wrong: a run
          that loses transactions to a Transaction Search 403 and lands the
          other three leaves plans and webhook endpoints synced and on screen.
          The headline names the types that are missing and the sentence names
          the ones that landed, so the strip and the sync menu cannot
          contradict each other. */}
      <p className="text-xs text-blue-300/90">
        <span className="font-semibold">
          {MODE_LABEL.sandbox}:{" "}
          {coverage.synced.length === 0
            ? "nothing synced yet."
            : `${coverage.missing.join(" and ")} not synced.`}
        </span>{" "}
        {describeSyncCoverage(coverage.synced, coverage.missing)} Open the sync
        menu (top-right) and click{" "}
        <span className="font-mono text-blue-300">{SYNC_SANDBOX_ACTION}</span>
        {coverage.synced.length === 0
          ? " to pull its transactions, plans and webhook endpoints."
          : ", or Sync on that row alone. Sync History records why a run stopped short."}
      </p>
    </div>
  );
}

// ─── Layout ───────────────────────────────────────────────────────────────────

// Every dashboard page reads live local state (SQLite, env, tunnel) — none of
// it can be baked at build time. Without this, `next build && next start`
// would serve whatever the database held at build until a revalidate fired.
// Applies to all child pages of /dashboard.
export const dynamic = "force-dynamic";

/**
 * The document title every dashboard page composes into (#7). Each page sets
 * `title` to its own `navLabel(...)` from components/layout/nav-items.ts, so a
 * page's name is defined in exactly one place — the same list the rail, the
 * drawer and the palette render from.
 */
export const metadata: Metadata = {
  title: {
    default: "Dashboard · PayPal Emulator",
    template: "%s · PayPal Emulator",
  },
};

/**
 * Whether flipping to Sandbox would land on a sandbox that has NEVER synced
 * (empty dashboards) — the first-switch affordance, which runs that first
 * sync as part of the switch.
 *
 * Asked of the ACTIVE PROFILE, because that is the file the switch would
 * open: each profile has its own `sandbox.<id>.db`, so a developer who has
 * synced one sandbox and then adds a second must still be offered the first
 * sync for the second one.
 *
 * `offer` is false unless the toggle can actually offer that direction, and
 * the file-existence short-circuit avoids creating the file just to look.
 * A function rather than an inline await so it can join the layout's
 * Promise.all below.
 */
async function sandboxNeedsFirstSync(offer: boolean): Promise<boolean> {
  const profileId = activeProfileIdSync();
  if (!offer || !profileId) return false;
  const env: DbEnv = { sandbox: profileId };
  return !envDbExists(env) || !(await withDbEnv(env, () => hasSynced()));
}

export default async function DashboardLayout({
  children,
  modal,
}: {
  children: React.ReactNode;
  /** The @modal parallel slot — filled by intercepted routes (e.g. /approve). */
  modal: React.ReactNode;
}) {
  // ── First-run gate ────────────────────────────────────────────────────────
  //
  // Credentials are profiles now, so a fresh clone has nothing to
  // authenticate with AND nothing on record saying the developer is happy
  // looking at sample data. Until one of those two is true there is no
  // dashboard worth rendering, so the pair sends them to the wizard.
  //
  // Deliberately in the dashboard layout rather than middleware: /api/mock,
  // /api/paypal, the webhook receiver and the MCP endpoint have to keep
  // serving through onboarding. An app already pointed at the emulator does
  // not stop working because the dashboard has not been set up yet.
  //
  // Deleting the last profile does NOT land back here: a data source has been
  // chosen by then, so the layout falls back offline and nudges instead. A
  // first-run wizard thrown at someone mid-session would look like data loss.
  //
  // The condition itself is `firstRunUnanswered()` in lib/state-store.ts, not
  // spelled out here, because the offline seed has to ask the SAME question
  // before it records a data source — a redirect from this line used to spend
  // the gate it was firing (see that function).
  if (firstRunUnanswered()) {
    redirect("/setup");
  }

  const offline = await isOffline();
  // The sandbox snapshot (#292): read synchronously beside the mode, because
  // the strip, the sidebar badge and the API target lock all answer from it.
  const snapshot = sandboxSnapshotActive();

  // Offline: the SELF-HEAL for a store emptied while this process lives, not
  // the guarantee that a render finds one populated. This await orders
  // nothing for the page inside this layout — App Router renders the two
  // segments concurrently, so `page.tsx` reads while this line is still
  // writing — which is how a first render came to show the pre-sync
  // `mockStats` headline beside a "No payment data yet" chip (#274). The
  // guarantee lives where it can be one: instrumentation.ts seeds before the
  // server answers a request, and resetAllData reseeds before it revalidates.
  // Kept here anyway, and idempotent (it only seeds an empty store), because
  // a store emptied by something else still has to come back.
  if (offline) await ensureOfflineSeed();

  // The sidebar's API-target control may flip Local emulator ⇄ PayPal sandbox
  // only when there is a stored sandbox app to switch TO and nothing pinning
  // the emulator — the SAME pair the database-file resolver uses, so the
  // control can never disagree with where reads and writes actually go. Both
  // are sync reads, so this stays above the awaits and decides whether the
  // sandbox probe runs.
  const forcedOfflineEnv = pinnedOfflineByEnv();
  // Locked in the snapshot too: the toggle's sandbox half is a switch to the
  // live sandbox and its emulator half a reseed, and leaving the snapshot
  // has one control of its own, on the strip, that does neither.
  const envSwitchable =
    !forcedOfflineEnv && hasStoredCredentials() && !snapshot;
  // Rendered as VISIBLE text under the locked badge, so each has to be a
  // complete instruction: the pin names the variable AND the restart
  // (`pinnedOfflineByEnv()` reads process.env), the other names the control.
  const envLockReason = envSwitchable
    ? undefined
    : forcedOfflineEnv
      ? OFFLINE_PIN_HINT
      : snapshot
        ? `PayPal Emulator makes no PayPal calls in the ${SNAPSHOT_LABEL.toLowerCase()}. Click ${LEAVE_SNAPSHOT_ACTION} above the page to switch.`
        : `No sandbox app is stored, so there is nowhere to switch to. Add one ${ADD_SANDBOX_HINT}.`;

  // The header's sync chip renders the sync status, and the data-source alert
  // below reads the same meta — one DB read, not one per consumer. The
  // activity feed is built server-side so the sidebar shows current data on
  // first paint and after a revalidate; the client re-fetches the same
  // builder via /api/paypal-emulator/activity on every `paypal:synced` event.
  //
  // Eight INDEPENDENT reads, so they run together (#24): sequenced, the
  // layout paid the sum of them on every navigation and every refresh, and
  // nothing here reads what another one writes. Only the offline/seed pair
  // above has to come first — the seed is what the others then read.
  const [
    syncStatus,
    activityItems,
    activityUnseen,
    requestsUnseen,
    mcpEnabled,
    sandboxNeverSynced,
    chaos,
    profiles,
    recording,
  ] = await Promise.all([
    buildSyncStatus(),
    getActivityItems(),
    // The rail's two badges. Read here with everything else rather than
    // fetched by the sidebar on mount: a count that arrives after first
    // paint is a number that pops in (#94), and each costs one COUNT query.
    getUnseenActivityCount(),
    getUnseenRequestCount(),
    isMcpEnabled(),
    sandboxNeedsFirstSync(envSwitchable && offline),
    // The header's chaos chip. Read here with everything else it renders
    // (#94), so a setting that makes every emulated call fail is visible on
    // the very first paint rather than after a client fetch.
    getChaosSettings(),
    // Summaries only. This is the shape that crosses to the client — it
    // carries a masked client id and no secret at all, which is why the
    // switcher can be a Client Component.
    listProfileSummaries(),
    // The open journey recording, for the header's persistent chip (#523).
    // Read here with the rest of the toolbar's state: the chip must say
    // "recording" from the first paint, not after a mount fetch, and each
    // recorded call's SSE burst re-renders this layout anyway.
    getRecordingJourneyForRender(),
  ]);

  // What the rail's credential badge says. A fraction of two environment
  // variables used to answer this; with credentials in profiles the only
  // question worth a badge is whether the app PayPal Emulator authenticates as has
  // ever exchanged a token successfully — and, just as importantly, whether
  // it was asked and REFUSED.
  //
  // This line used to read `activeProfile?.lastTestOk ? "verified" :
  // "unverified"`, which collapsed "never asked" into "asked and refused".
  // An unproven profile and a profile whose secret had been rotated at
  // PayPal then wore the same amber `sandbox ?`, while the header chip two
  // hundred pixels away already said ✗ in red. `profileVerification` is the
  // one place that reads those two fields, so the rail and the chip now
  // answer from the same sentence. No stored profile and no ACTIVE stored
  // profile are the same badge, and `profileVerification(null)` is where that
  // is decided, so there is no length check here either.
  const activeProfile = profiles.find((p) => p.active) ?? null;
  const credentialState: CredentialState = profileVerification(activeProfile);
  // A health result belongs to one API target and one credential identity.
  // The sidebar fetches it after the shell paints, then uses this key to throw
  // that result away when a switch or credential test changes the context.
  const healthContextKey = JSON.stringify([
    // The snapshot answers the health checks without PayPal, so its verdict
    // is a different target's and must not outlive it.
    offline ? "offline" : snapshot ? "snapshot" : "sandbox",
    activeProfile?.id ?? null,
    activeProfile?.lastTestedAt ?? null,
    activeProfile?.lastTestOk ?? null,
  ]);

  // The rail's foldable sections the developer opened by hand (#1021). Read
  // here so the first paint already matches; reading a request header costs
  // nothing, so it does not need a slot in the Promise.all above.
  const initialOpenNavGroups = parseOpenNavGroups(
    (await cookies()).get(NAV_GROUPS_COOKIE)?.value,
  );

  // The live version the proxy stamped before this render began (#1067), for
  // the header's stream to compare on connect. Missing only if the proxy did
  // not run; an empty baseline never matches, so the stream then refreshes
  // once rather than trusting a render it cannot place.
  const liveVersion = (await headers()).get(LIVE_VERSION_HEADER) ?? "";

  // The strip's subject is the TRANSACTIONS type, not "no type has ever
  // synced": Payments, Customers and the Activity feed are all fed by that
  // one type (lib/paypal.ts keys each reader on its own type), so a
  // plans-only sync used to hide the strip while those three pages had
  // nothing real on them. What the strip SAYS needs both halves, because a
  // run that loses transactions and lands the other three is an ordinary
  // outcome now that a failing type no longer abandons its siblings.
  const syncCoverage = {
    synced: syncStatus.meta.filter((m) => m.lastSynced).map((m) => m.dataType),
    missing: syncStatus.meta
      .filter((m) => !m.lastSynced)
      .map((m) => m.dataType),
  };
  const neverSynced = syncCoverage.missing.includes("transactions");

  // The pin wins over everything, including zero profiles. Every other
  // emulator strip closes by naming a switch control, and under the pin all
  // of them refuse — so a pinned fresh instance told to "add an app, then
  // switch" was sent to a badge that cannot be clicked. The pinned strip
  // still says to add one when nothing is stored; it just states the
  // variable and the restart first.
  const dataSourceState: DataSourceState = forcedOfflineEnv
    ? "pinned"
    : profiles.length === 0
      ? "no-profiles"
      : offline
        ? "offline"
        : snapshot
          ? "snapshot"
          : neverSynced
            ? "never-synced"
            : "synced";

  // The newest sync across every type: the moment the snapshot's freshest
  // rows were fetched. Compared as instants, not as strings.
  const lastSynced = syncStatus.meta.reduce<string | null>(
    (newest, m) =>
      m.lastSynced !== null &&
      (newest === null || Date.parse(m.lastSynced) > Date.parse(newest))
        ? m.lastSynced
        : newest,
    null,
  );

  return (
    // One toast host for the whole dashboard: every row action below reports
    // through it, so there is a single live region rather than one per table
    // (and none of them announced).
    <ToastProvider>
      {/* The header's menu button and the drawer next to the desktop rail are
          in different subtrees but share one open state (#3). */}
      <NavDrawerProvider>
        {/* Under the drawer's provider, so the rail, the header's palette
            and the `g` shortcuts all report into the one progress bar
            (#1200). */}
        <NavigationProgressProvider>
          <div className="flex h-full">
            {/* First focusable element on every dashboard page: 27 tab stops
              (sidebar nav, activity links, header controls) used to stand
              between the top of the document and the first in-page control.
              Hidden until focused, then pinned over the header. */}
            <a
              href="#main"
              className="sr-only rounded-md focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-50 focus:border focus:border-zinc-600 focus:bg-zinc-900 focus:px-3 focus:py-2 focus:text-xs focus:font-medium focus:text-zinc-100"
            >
              Skip to main content
            </a>
            <Sidebar
              environment={offline ? "offline" : "sandbox"}
              credentialState={credentialState}
              activeProfileLabel={activeProfile?.label ?? null}
              healthContextKey={healthContextKey}
              activityItems={activityItems}
              activityUnseen={activityUnseen}
              requestsUnseen={requestsUnseen}
              envSwitchable={envSwitchable}
              envLockReason={envLockReason}
              envTargetNeverSynced={sandboxNeverSynced}
              envSnapshot={snapshot}
              initialOpenNavGroups={initialOpenNavGroups}
            />
            {/* min-w-0 so a wide table inside <main> scrolls in its own wrapper
              instead of stretching this column past the viewport. */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              {/* The whole toolbar's state, read here rather than fetched by
                each chip on mount: four requests per navigation, every one of
                them repainting a chip that had already guessed wrong (#94).
                Free to read: the tunnel and poller snapshots are in-process,
                and the sync status and the MCP flag are two of the parallel
                reads above — the sync status is the one the data-source alert
                needs anyway. The forward target is env only — its
                reachability probe stays client-side, because dialling a dead
                dev server here would hold this layout (and with it the whole
                shell) for up to 2s on every navigation. */}
              <Header
                initialMcpEnabled={mcpEnabled}
                mcpPinned={mcpPinnedByEnv()}
                initialTunnel={getTunnelState()}
                initialPolling={getPollerState()}
                tunnelTarget={getTunnelTarget()}
                initialSyncStatus={syncStatus}
                initialForwardTarget={forwardTargetConfig()}
                initialChaos={chaos}
                recording={
                  recording
                    ? { id: recording.id, startedAt: recording.startedAt }
                    : null
                }
                profiles={profiles}
                offline={offline}
                offlinePinned={forcedOfflineEnv}
                liveVersion={liveVersion}
              />
              {/* Above the data-source strip, and on the dashboard as well as
                the wizard: PAYPAL_EMULATOR_OFFLINE=1 stands the first-run gate down,
                and "Start offline instead" lands here, so a developer whose
                state.json was preserved aside can reach this shell without
                ever seeing the wizard that would have told them. */}
              <PreservedStateNotice />
              <DataSourceAlert
                state={dataSourceState}
                hasProfiles={profiles.length > 0}
                coverage={syncCoverage}
                snapshot={{
                  profileLabel:
                    activeProfile?.label ?? "the selected sandbox app",
                  lastSynced,
                }}
              />
              {/* A slow navigation's bar and status line, along the top
                edge of <main> and taking no space (#1200). Outside <main>,
                so it is not part of the page being replaced. */}
              <NavigationProgress />
              {/* tabIndex 0, not -1: -1 was enough for the skip link to MOVE
                focus here (without it Chrome only shifts the
                sequential-navigation start point and activeElement stays
                <body>), but this element also SCROLLS, and a scroll container
                holding nothing focusable cannot be scrolled from the keyboard
                at all (axe: scrollable-region-focusable, serious). Whether a
                page puts a focusable child in here depends on the page and
                its data: /dashboard/logs had none when this became 0
                (3db7ccdc) and has four stat-card info buttons on today's seed
                (#1093). 0 makes keyboard scrolling independent of that, on
                every page and in every empty or error state.
                A tab stop has to be seen (WCAG 2.4.7), so keyboard focus
                paints the ring the payload block and the docs' code blocks
                use (#1093). The offset is negative because the parent column
                is overflow-hidden and would clip an outset ring; a pointer
                click does not match :focus-visible, so it paints nothing. */}
              <main
                id="main"
                tabIndex={0}
                className="flex flex-1 flex-col overflow-auto focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
              >
                {/* Scoped page transition (#523): a route swap fades the page
                  inside here; a refresh, the rail and the toolbar do not. */}
                <PageTransition>{children}</PageTransition>
                {/* Every dashboard route says it is not PayPal's (#1361), here
                    rather than in the rail: a line in the rail's footer cost
                    the nav 24.5px at 1280x720 and pushed its folded headings
                    out of sight, and below `md` it would only show with the
                    drawer open. No top margin and no mt-auto: PageTransition's
                    flex-1 wrapper already takes the free height, so this sits
                    at the bottom of a short page and after a long one, below
                    that page's own bottom padding. Outside PageTransition, so
                    it holds still through a route change. */}
                <p className="px-4 pb-4 text-[11px] text-zinc-400 sm:px-6 sm:pb-6 lg:px-8 lg:pb-8">
                  {NOT_A_PAYPAL_PROJECT}
                </p>
              </main>
            </div>
            {modal}
            <KeyboardShortcuts />
          </div>
        </NavigationProgressProvider>
      </NavDrawerProvider>
    </ToastProvider>
  );
}
