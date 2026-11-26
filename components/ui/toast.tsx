"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { fmtDate } from "@/lib/format";
import { nextBillingTime } from "@/lib/subscription-status";

/**
 * The one action-feedback surface in the dashboard: `ToastProvider` is
 * mounted once by app/dashboard/layout.tsx and `useToast()` pushes into it
 * from any client component below.
 *
 * Why a host at all: a row action that quietly re-renders the table tells a
 * sighted developer almost nothing and a screen-reader user nothing at all.
 * The whole point of pressing "Renew now" is the webhook it fires, so the
 * message names it.
 *
 * Two live regions, not one:
 *   • successes go into a polite region — they are confirmations, they can
 *     wait for a gap in speech, and they clear themselves after
 *     SUCCESS_DISMISS_MS;
 *   • errors go into an assertive `role="alert"` region and stay until they
 *     are dismissed, because an error is an instruction (fix the amount,
 *     approve the buyer first) rather than a receipt.
 *
 * Both regions are rendered empty from first paint. A live region only
 * announces content added to a region that was already in the accessibility
 * tree — mounting the region together with its first message is silent in
 * most screen readers, which would defeat the entire host.
 *
 * A message may also carry a link to what it just did (the payment row, the
 * event it fired) and a one-shot follow-up such as Undo. Both live inside
 * the announced paragraph, and focus inside a card or the pointer over it
 * holds its dismiss window — a control that disappears while it is being
 * reached for is not a control.
 *
 * The pair sits inside one named landmark, so the stack is reachable by
 * landmark navigation instead of being content adrift at the end of the
 * document (#134).
 */

export type ToastTone = "success" | "error";

interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
  link?: ToastLink;
  action?: ToastAction;
}

/**
 * An in-app destination the toast names: the row an action just created, the
 * event it just fired. Rendered inside the live region, so it is announced
 * with the message it belongs to and reachable with the keyboard.
 */
export interface ToastLink {
  /** A route inside PayPal Emulator — followed as a soft navigation. */
  href: string;
  /** Link text. Defaults to {@link LINK_LABEL}. */
  label?: string;
}

/**
 * A one-shot follow-up offered beside the message — today, undoing an
 * environment switch. Reversing an action the developer can already see the
 * result of belongs next to that result, not behind a confirm gate in front
 * of it.
 */
export interface ToastAction {
  /** Button label, e.g. "Undo". */
  label: string;
  /**
   * Runs on click. The toast retires itself first, so a follow-up can never
   * be triggered twice from the same card.
   */
  run: () => void;
}

/** The optional extras either tone can carry. */
export interface ToastExtras {
  link?: ToastLink;
  action?: ToastAction;
}

/** What {@link useToast} hands back. */
export interface ToastApi {
  /** Confirm a completed action. Announced politely, clears itself. */
  success: (message: string, extras?: ToastExtras) => void;
  /** Report a failure. Announced assertively, stays until dismissed. */
  error: (message: string, extras?: ToastExtras) => void;
}

/** Long enough to read a sentence; short enough not to sit over the table. */
const SUCCESS_DISMISS_MS = 4_000;

/**
 * The two things that hold a success toast's window open, tracked apart so
 * one leaving cannot restart the timer while the other is still there.
 */
type DismissHold = "focus" | "pointer";

/**
 * At most three toasts on screen. A fourth pushes the oldest out: an
 * unbounded stack would cover the rows the developer is acting on, and the
 * newest feedback is the feedback they are waiting for.
 */
const MAX_STACKED = 3;

/**
 * Accessible name of the landmark holding both live regions. `role="region"`
 * on the positioning element rather than an `<aside>`: the e2e suite
 * addresses the dashboard rail as `page.locator("aside")`, so a second
 * `<aside>` in the shell would make those locators ambiguous.
 */
export const NOTIFICATIONS_LANDMARK = "Notifications";
/** Accessible name of the polite region successes are announced in. */
export const SUCCESS_REGION = "Action updates";
/** Accessible name of the assertive region failures are announced in. */
export const ERROR_REGION = "Action errors";

const ToastContext = createContext<ToastApi | null>(null);

/**
 * Push toasts from any client component under the dashboard layout.
 *
 * Throws outside the provider — feedback that silently goes nowhere is the
 * exact bug this module exists to fix, so it fails loudly instead.
 */
export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) {
    throw new Error(
      "useToast() requires <ToastProvider>. It is mounted in app/dashboard/layout.tsx",
    );
  }
  return api;
}

/** Default link text, when the action names a destination but not a label. */
const LINK_LABEL = "View";

/** Extras a Server Action can attach so the toast can name what it did. */
export interface ActionDetail {
  /** The webhook the action fired — the reason the button exists. */
  firedEvent?: string;
  /** New next-billing date: ISO, or empty when there is none. */
  nextBillingDate?: string;
  /**
   * Where what the action just did now lives: the payment row it captured,
   * the event it fired. Only ever built from an id the action itself owns —
   * the toast never guesses a route — and only set when the destination
   * really holds the resource (offline actions write PayPal Emulator's own tables; a
   * sandbox one has nothing local to link to).
   */
  href?: string;
  /** Link text for {@link ActionDetail.href}. Defaults to "View". */
  hrefLabel?: string;
}

/**
 * Compose success copy from an action's headline and whatever the Server
 * Action reported back: "Renewal fired — PAYMENT.SALE.COMPLETED sent, next
 * billing Aug 14, 2025". Shared by every action component so the three
 * tables read the same, and so a result that carries no detail degrades to
 * the bare headline instead of inventing one.
 */
export function actionMessage(
  headline: string,
  detail: ActionDetail = {},
): string {
  const parts: string[] = [];
  if (detail.firedEvent) parts.push(`${detail.firedEvent} sent`);
  // Absence must never reach fmtDate: it throws a RangeError on an invalid
  // date. nextBillingTime is the one reading of absence every consumer of
  // this field shares: the empty string producers write, and anything else
  // that is not a date, which covers rows written by builds before #337.
  const { nextBillingDate } = detail;
  if (
    nextBillingDate !== undefined &&
    nextBillingTime(nextBillingDate) !== null
  ) {
    parts.push(`next billing ${fmtDate(nextBillingDate)}`);
  }
  return parts.length > 0 ? `${headline}: ${parts.join(", ")}` : headline;
}

/**
 * The link half of the same result object {@link actionMessage} reads, so a
 * component hands the action's return value to both and neither one invents
 * a destination the action didn't report.
 */
export function actionLink(detail: ActionDetail = {}): ToastLink | undefined {
  return detail.href
    ? { href: detail.href, label: detail.hrefLabel }
    : undefined;
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // Auto-dismiss handles by toast id. A ref, not state: nothing renders from
  // them, and a timer that survived its toast must still be cancellable.
  const timers = useRef(new Map<number, number>());
  // What is holding each toast's window open: focus inside the card, the
  // pointer over it, or both (#856). A ref for the same reason as `timers`.
  const holds = useRef(new Map<number, Set<DismissHold>>());
  const lastId = useRef(0);

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id));
  }, []);

  /** Start (or restart) a success toast's dismiss window. */
  const arm = useCallback(
    (id: number) => {
      timers.current.set(
        id,
        window.setTimeout(() => dismiss(id), SUCCESS_DISMISS_MS),
      );
    },
    [dismiss],
  );

  const api = useMemo<ToastApi>(() => {
    function push(tone: ToastTone, message: string, extras?: ToastExtras) {
      const id = ++lastId.current;
      // slice() enforces the cap in the updater itself, so it holds however
      // many pushes React batches into one commit.
      setToasts((list) =>
        [...list, { id, tone, message, ...extras }].slice(-MAX_STACKED),
      );
      if (tone === "success") arm(id);
    }
    return {
      success: (message: string, extras?: ToastExtras) =>
        push("success", message, extras),
      error: (message: string, extras?: ToastExtras) =>
        push("error", message, extras),
    };
  }, [arm]);

  /**
   * Hold the dismiss window while focus is inside a card or the pointer is
   * over it. A link or an Undo button is only reachable if it is still there
   * when the developer's Tab or pointer arrives: four seconds is a reading
   * window, not a deadline for acting on it, and a pointer user, or one
   * zoomed in, needs the window extendable too (WCAG 2.2.1, #856). Plain
   * functions, not callbacks — `toasts` is read below, and at most three
   * cards re-render.
   */
  function holdDismiss(id: number, reason: DismissHold) {
    const held = holds.current.get(id) ?? new Set<DismissHold>();
    held.add(reason);
    holds.current.set(id, held);
    const handle = timers.current.get(id);
    if (handle === undefined) return;
    window.clearTimeout(handle);
    timers.current.delete(id);
  }

  /**
   * Focus or the pointer left the card: once NEITHER holds it, run the
   * window again from the top. Pointer leaving while focus is still inside
   * (or a blur while hovered) keeps the hold, so the timer cannot restart
   * under a reader who is still there.
   */
  function resumeDismiss(id: number, reason: DismissHold) {
    const held = holds.current.get(id);
    held?.delete(reason);
    if (held && held.size > 0) return;
    holds.current.delete(id);
    // Errors have no window at all, and a toast already dismissed while
    // held (Escape, ×) must not be re-armed from its own blur or leave.
    const item = toasts.find((t) => t.id === id);
    if (item?.tone === "success" && !timers.current.has(id)) arm(id);
  }

  // The single place auto-dismiss timers are cancelled: whatever removed a
  // toast — the × button, Escape, the stack cap — only has to drop it from
  // state, and a timer for a toast that is already gone cannot fire late.
  // Its holds go with it, so nothing about a removed id outlives it.
  useEffect(() => {
    const live = new Set(toasts.map((t) => t.id));
    for (const [id, handle] of timers.current) {
      if (!live.has(id)) {
        window.clearTimeout(handle);
        timers.current.delete(id);
      }
    }
    for (const id of holds.current.keys()) {
      if (!live.has(id)) holds.current.delete(id);
    }
  }, [toasts]);

  useEffect(() => {
    const handles = timers.current;
    return () => {
      for (const handle of handles.values()) window.clearTimeout(handle);
      handles.clear();
    };
  }, []);

  const reducedMotion = usePrefersReducedMotion();
  const errors = toasts.filter((t) => t.tone === "error");
  const successes = toasts.filter((t) => t.tone === "success");

  return (
    <ToastContext.Provider value={api}>
      {children}
      {/* pointer-events-none on the stack, auto on each card: an empty
          region never steals clicks from the table underneath it.

          The stack is also the landmark the two live regions live in
          (#134): the toasts are the last thing in the document, and content
          outside every landmark is content a screen-reader user has to
          reach by walking the page instead of jumping to it. */}
      <div
        role="region"
        aria-label={NOTIFICATIONS_LANDMARK}
        className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
      >
        {/* Both regions are named: Next.js ships its own unnamed
            role="alert" route announcer, so a name is the only thing that
            tells a screen-reader user — or a test — which is which. */}
        <div
          role="alert"
          aria-live="assertive"
          aria-label={ERROR_REGION}
          className="flex flex-col gap-2"
        >
          {errors.map((toast) => (
            <ToastCard
              key={toast.id}
              toast={toast}
              reducedMotion={reducedMotion}
              onDismiss={dismiss}
              onHoldDismiss={holdDismiss}
              onResumeDismiss={resumeDismiss}
            />
          ))}
        </div>
        <div
          role="status"
          aria-live="polite"
          aria-label={SUCCESS_REGION}
          className="flex flex-col gap-2"
        >
          {successes.map((toast) => (
            <ToastCard
              key={toast.id}
              toast={toast}
              reducedMotion={reducedMotion}
              onDismiss={dismiss}
              onHoldDismiss={holdDismiss}
              onResumeDismiss={resumeDismiss}
            />
          ))}
        </div>
      </div>
    </ToastContext.Provider>
  );
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

// One MediaQueryList for the page, created on first use: it cannot be built
// at module scope because this module is also evaluated on the server, and
// the snapshot below is read on every render.
let reducedMotionMedia: MediaQueryList | undefined;
function reducedMotionQuery(): MediaQueryList {
  reducedMotionMedia ??= window.matchMedia(REDUCED_MOTION);
  return reducedMotionMedia;
}

/**
 * The OS-level reduced-motion preference, kept current — a developer can
 * flip it while PayPal Emulator is open. Read as an external store rather than
 * mirrored into state: the browser owns this value, and `false` is the
 * server snapshot (the host renders empty there, so nothing animates).
 */
function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = reducedMotionQuery();
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => reducedMotionQuery().matches,
    () => false,
  );
}

const TONE: Record<ToastTone, string> = {
  success: "border-green-900/60 bg-green-950 text-green-300",
  error: "border-red-900/60 bg-red-950 text-red-300",
};

/** Shared by the link and the follow-up button: one control, one style. */
const CONTROL =
  "rounded font-medium underline underline-offset-2 hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500";

function ToastCard({
  toast,
  reducedMotion,
  onDismiss,
  onHoldDismiss,
  onResumeDismiss,
}: {
  toast: ToastItem;
  reducedMotion: boolean;
  onDismiss: (id: number) => void;
  /** Focus entered the card, or the pointer did: stop the window. */
  onHoldDismiss: (id: number, reason: DismissHold) => void;
  /** Focus left the card, or the pointer did: start it again once both have. */
  onResumeDismiss: (id: number, reason: DismissHold) => void;
}) {
  // Slide in from the right, once, on mount. `entered` only ever drives the
  // animated case: under reduced motion the card is simply there, which also
  // means a mid-slide preference change lands it in place instead of
  // stranding it at opacity 0.
  const [entered, setEntered] = useState(false);
  const visible = entered || reducedMotion;

  useEffect(() => {
    if (reducedMotion) return;
    // Two frames: the browser has to paint the offset start position before a
    // transition has anything to move from. One frame can land in the same
    // paint as the mount and skip the animation entirely.
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [reducedMotion]);

  const { link, action } = toast;

  return (
    <div
      // Escape dismisses the toast the focus is inside — the keyboard route to
      // the × button, which is the only way an error ever leaves the screen.
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onDismiss(toast.id);
        }
      }}
      // Capture, not bubble: focus and blur don't bubble in the DOM, and the
      // controls that need the window held are the ones INSIDE the card.
      onFocusCapture={() => onHoldDismiss(toast.id, "focus")}
      onBlurCapture={() => onResumeDismiss(toast.id, "focus")}
      // Pointer events rather than mouse events, so a pen or a touch that
      // rests on the card holds it the same way a mouse does (#856).
      onPointerEnter={() => onHoldDismiss(toast.id, "pointer")}
      onPointerLeave={() => onResumeDismiss(toast.id, "pointer")}
      className={`pointer-events-auto flex items-start gap-2 rounded-md border px-3 py-2.5 shadow-lg shadow-black/40 ${TONE[toast.tone]} ${
        reducedMotion ? "" : "transition duration-200 ease-out"
      } ${visible ? "translate-x-0 opacity-100" : "translate-x-3 opacity-0"}`}
    >
      {toast.tone === "success" ? <GlyphCheck /> : <GlyphWarn />}
      {/* Both controls sit INSIDE the announced paragraph: "Switched to
          Sandbox · Undo" is one sentence to a screen reader, and the offer is
          part of the confirmation rather than a widget beside it. */}
      <p className="min-w-0 flex-1 text-xs leading-relaxed">
        {toast.message}
        {link && (
          <>
            {" · "}
            <Link
              href={link.href}
              // The toast has said what it had to say; leaving it hanging over
              // the page it just navigated to is noise.
              onClick={() => onDismiss(toast.id)}
              className={CONTROL}
            >
              {link.label ?? LINK_LABEL}
            </Link>
          </>
        )}
        {action && (
          <>
            {" · "}
            <button
              type="button"
              // Retire the card first: the follow-up is one-shot, and a second
              // press would run it again against state it already reversed.
              onClick={() => {
                onDismiss(toast.id);
                action.run();
              }}
              className={CONTROL}
            >
              {action.label}
            </button>
          </>
        )}
      </p>
      <button
        type="button"
        onClick={() => onDismiss(toast.id)}
        aria-label="Dismiss notification"
        title="Dismiss (Escape)"
        className="-mt-0.5 -mr-1 rounded px-1 text-sm leading-none opacity-70 transition-opacity hover:opacity-100"
      >
        ×
      </button>
    </div>
  );
}

function GlyphCheck() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className="mt-0.5 flex-shrink-0"
    >
      <path
        d="M3 8l4 4 6-7"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GlyphWarn() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className="mt-0.5 flex-shrink-0"
    >
      <path
        d="M8 2L14.5 13H1.5L8 2Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M8 6v3M8 11v.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
