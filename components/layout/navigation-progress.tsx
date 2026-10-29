"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useState,
  useTransition,
} from "react";
import { useLinkStatus } from "next/link";
import { useRouter } from "next/navigation";
import { loadingLabelFor } from "./loading-label";

/**
 * Delayed feedback for a slow dashboard navigation (#1200, keeping #99 and
 * #855).
 *
 * There is deliberately no dashboard-wide `loading.tsx`. Next's docs
 * recommend one for a dynamic route, and this dashboard had one, but once
 * React commits a fallback it holds it for up to 300ms before revealing the
 * page (`FALLBACK_THROTTLE_MS` in react-dom), so on `next start` every
 * navigation whose payload was back in 4 to 24ms showed the generic skeleton
 * for ~300ms. Without the boundary the router keeps the page being left on
 * screen until the new one commits, and this file answers the click instead:
 * a 2px bar above `<main>` and a status line, both only once the navigation
 * has taken longer than `SHOW_AFTER_MS`. On `npm run dev`, where a page can
 * take 112 to 596ms, that is the feedback #99 asked for; on a production
 * server most navigations finish first and nothing appears.
 *
 * Two sources report a navigation in flight:
 *
 *   - a `<Link>`, through `NavPendingReporter` rendered inside it, which
 *     reads `useLinkStatus()` (pending until history updates);
 *   - a `router.push`, through `useProgressNavigation().navigate`, which
 *     runs the push inside this provider's own `useTransition`. The provider
 *     owns the transition, not the caller, because the callers unmount: the
 *     command palette closes before it navigates, and the drawer closes on
 *     the tap that navigates.
 *
 * Each report carries an owner, and only the latest report is shown: a
 * second click while the first is pending replaces the label, and the first
 * link settling afterwards cannot clear the second one's.
 */

/**
 * How long a navigation may take before it is answered. Above the 4 to 24ms
 * a `next start` navigation's RSC payload measured, below the 112ms dev
 * Payments render #99 counted as an ignored click.
 */
export const SHOW_AFTER_MS = 100;

type Owner = object;

interface ProgressState {
  /** The latest navigation reported in flight, or `null` when none is. */
  pending: { owner: Owner; label: string } | null;
  /**
   * Whether the bar is up: set once a navigation outlives `SHOW_AFTER_MS`,
   * and kept through a settle until the provider's effect sees nothing in
   * flight, so a navigation started in the same commit inherits it.
   */
  revealed: boolean;
}

type ProgressAction =
  | { type: "start"; owner: Owner; label: string }
  | { type: "settle"; owner: Owner }
  | { type: "reveal" }
  | { type: "hide" };

function progressReducer(
  state: ProgressState,
  action: ProgressAction,
): ProgressState {
  switch (action.type) {
    case "start":
      // A replacement keeps the bar if it is already up: the developer is
      // still waiting, and a bar that blinks out for 100ms says otherwise.
      // That covers the usual order too, where the first link's `settle`
      // runs first in the same commit (React runs effect cleanups before
      // effects), because `settle` leaves `revealed` for `hide`.
      return {
        pending: { owner: action.owner, label: action.label },
        revealed: state.revealed,
      };
    case "settle":
      return state.pending?.owner === action.owner
        ? { ...state, pending: null }
        : state;
    case "reveal":
      return state.pending ? { ...state, revealed: true } : state;
    case "hide":
      return state.pending || !state.revealed
        ? state
        : { pending: null, revealed: false };
  }
}

interface NavigationProgressApi {
  /** The label being announced, or `null` while nothing is shown. */
  shown: string | null;
  start: (owner: Owner, label: string) => void;
  settle: (owner: Owner) => void;
  navigate: (href: string) => void;
}

const NavigationProgressContext = createContext<NavigationProgressApi | null>(
  null,
);

function useNavigationProgressApi(): NavigationProgressApi {
  const api = useContext(NavigationProgressContext);
  if (!api) {
    throw new Error(
      "Navigation progress parts must render inside <NavigationProgressProvider>",
    );
  }
  return api;
}

/**
 * Reports `label` as in flight for as long as `pending` is true, under one
 * owner that lives as long as the calling component.
 */
function useReportPending(pending: boolean, label: string): void {
  const { start, settle } = useNavigationProgressApi();
  const [owner] = useState<Owner>(() => ({}));
  useEffect(() => {
    if (!pending) return;
    start(owner, label);
    return () => settle(owner);
  }, [pending, label, owner, start, settle]);
}

export function NavigationProgressProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();
  const [state, dispatch] = useReducer(progressReducer, {
    pending: null,
    revealed: false,
  });
  const [pushPending, startPush] = useTransition();
  const [pushLabel, setPushLabel] = useState("");

  const active = state.pending !== null;
  useEffect(() => {
    // Nothing in flight after the commit's own reports: the bar goes for
    // good. Parent effects run after their children's, so a settle and a
    // start from the same commit have both landed by now.
    if (!active) {
      if (state.revealed) dispatch({ type: "hide" });
      return;
    }
    if (state.revealed) return;
    const timer = setTimeout(() => dispatch({ type: "reveal" }), SHOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, [active, state.revealed]);

  const start = useCallback(
    (owner: Owner, label: string) => dispatch({ type: "start", owner, label }),
    [],
  );
  const settle = useCallback(
    (owner: Owner) => dispatch({ type: "settle", owner }),
    [],
  );
  const navigate = useCallback(
    (href: string) => {
      setPushLabel(loadingLabelFor(href));
      startPush(() => router.push(href));
    },
    [router],
  );

  const shown = state.pending && state.revealed ? state.pending.label : null;
  const api = useMemo<NavigationProgressApi>(
    () => ({ shown, start, settle, navigate }),
    [shown, start, settle, navigate],
  );

  return (
    <NavigationProgressContext.Provider value={api}>
      <PushPendingReporter pending={pushPending} label={pushLabel} />
      {children}
    </NavigationProgressContext.Provider>
  );
}

/** The provider's own transition, reported like any link. */
function PushPendingReporter({
  pending,
  label,
}: {
  pending: boolean;
  label: string;
}) {
  useReportPending(pending, label);
  return null;
}

/**
 * Renders nothing. Placed inside a `<Link>` (useLinkStatus only reads the
 * link it is rendered in), it reports that link's navigation while it is
 * pending.
 */
export function NavPendingReporter({ href }: { href: string }) {
  const { pending } = useLinkStatus();
  useReportPending(pending, loadingLabelFor(href));
  return null;
}

/**
 * `navigate(href)`: `router.push(href)` with the same delayed feedback a
 * rail link gets. For the callers that navigate from code (the command
 * palette, the `g` shortcuts); `useLinkStatus` does not see a push.
 */
export function useProgressNavigation(): { navigate: (href: string) => void } {
  const { navigate } = useNavigationProgressApi();
  return { navigate };
}

/**
 * For a `<Link>` that unmounts on its own click: a rail row inside the
 * narrow-viewport drawer, which closes on the tap that navigates
 * (components/layout/nav-drawer.tsx). Its `NavPendingReporter` would unmount
 * with it and report nothing, so the link hands the navigation to the
 * provider's transition instead, which outlives the drawer. Returns
 * `undefined` when `enabled` is false, leaving the link to navigate itself.
 *
 * `onNavigate` only runs for a client-side navigation, so a modified click
 * (a new tab or window) is still the browser's.
 */
export function useHandOffNavigation(
  href: string,
  enabled: boolean,
): ((event: { preventDefault: () => void }) => void) | undefined {
  const { navigate } = useNavigationProgressApi();
  if (!enabled) return undefined;
  return (event) => {
    event.preventDefault();
    navigate(href);
  };
}

/**
 * The bar and its status line, above `<main>`. Takes no layout space: a
 * zero-height wrapper holds an absolutely positioned 2px bar.
 *
 * The status line is always mounted, so a screen reader is already
 * listening when it gains text, and it carries no `aria-busy`: Chromium
 * fires no live-region event for a change inside a busy live root (#855).
 * It is emptied when the navigation settles, so nothing is left behind to
 * be read out of context.
 */
export function NavigationProgress() {
  const { shown } = useNavigationProgressApi();
  return (
    <div className="relative h-0 shrink-0">
      {shown !== null && (
        <div
          aria-hidden
          data-testid="navigation-progress"
          className="navigation-progress pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5"
        />
      )}
      <p
        role="status"
        className="sr-only"
        data-testid="navigation-progress-label"
      >
        {shown ?? ""}
      </p>
    </div>
  );
}
