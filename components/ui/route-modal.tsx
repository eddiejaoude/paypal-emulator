"use client";

import { createContext, useEffect, useLayoutEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { lockScroll, trapTabTarget } from "@/lib/focus-trap";

/**
 * True inside a RouteModal: the content is an intercepted route drawn over
 * the page the reader came from, not a page of its own. A control that
 * would hard-navigate to the URL the overlay already shows (the approval
 * card following a return_url that is PayPal Emulator's own /approve) reads it and
 * stays put instead, since leaving would take the page beneath with it
 * (#1022).
 */
export const InRouteModal = createContext(false);

/**
 * Overlay chrome for intercepted routes — the Next.js parallel-route modal
 * pattern. Render a route's content inside this from a `@modal` slot
 * interceptor and it appears as a dialog OVER the current page instead of
 * replacing it; the same route reached by hard navigation (a pasted URL, an
 * app's redirect) still renders its full standalone page.
 *
 * Closing (✕, Escape, backdrop click) is router.back() — the URL returns to
 * the page beneath. On unmount the router refreshes so whatever the modal
 * mutated (an approval, a consent) shows up in the page it was covering.
 *
 * Reusable: this component owns only positioning, backdrop, focus and
 * dismissal. Panel styling belongs to the children.
 */
export function RouteModal({
  label,
  children,
}: {
  /** Accessible name for the dialog. */
  label: string;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // Focus management: move focus into the dialog on open, trap Tab inside
  // it, pin the page behind it, and restore focus to the previously-focused
  // element on close — the same contract as the payload drawer, split the
  // same way (#1367).
  //
  // Set up in layout effects, so all of it is in place in the commit that
  // shows the dialog (#1404). A navigation mounts this overlay, the App
  // Router commits a navigation in a transition, and React may yield to the
  // browser, which may paint, before it runs a transition's passive effects:
  // as a useEffect, the overlay could be on screen with focus still on the
  // control that opened it and no Escape listener, and an Escape pressed in
  // that frame closed nothing.
  //
  // Recording the opener and focusing Close happen once, at mount, in their
  // own effect: the listener's effect re-runs whenever `router` changes, and
  // by then focus is inside the dialog, so recording there would overwrite
  // the opener with a dialog control the close is about to remove.
  const returnFocusTo = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    returnFocusTo.current = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const unlockScroll = lockScroll(document.body);
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        router.back();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const next = trapTabTarget(
        panelRef.current,
        document.activeElement,
        e.shiftKey,
      );
      if (!next) return;
      e.preventDefault();
      next.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      unlockScroll();
    };
  }, [router]);

  // The way back waits for the close to commit, so it is a passive effect's
  // cleanup. A layout cleanup runs inside the closing commit, and React ends
  // that commit's DOM changes by focusing again whatever held focus when it
  // began: after a click on the backdrop that is the page's <main>, which
  // would take the focus straight back from the opener.
  useEffect(() => {
    const target = returnFocusTo.current;
    return () => target?.focus();
  }, []);

  // The page beneath kept its client-cached state the whole time the modal
  // was open; refresh once the modal leaves the tree so it re-renders with
  // whatever the modal changed.
  useEffect(() => () => router.refresh(), [router]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto p-4 sm:p-6">
      <div
        aria-hidden
        onClick={() => router.back()}
        className="fixed inset-0 bg-zinc-950/70 backdrop-blur-[2px]"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="relative w-full max-w-md"
      >
        <button
          ref={closeButtonRef}
          type="button"
          onClick={() => router.back()}
          aria-label="Close"
          className="absolute -top-2 -right-2 z-10 flex h-11 w-11 items-center justify-center rounded-full border border-zinc-700 bg-zinc-800 text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-zinc-200 sm:h-7 sm:w-7"
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            fill="none"
            aria-hidden
          >
            <path
              d="M1 1l8 8M9 1L1 9"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
        <InRouteModal value={true}>{children}</InRouteModal>
      </div>
    </div>
  );
}
