"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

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
  // it, and restore focus to the previously-focused element on close — the
  // same contract as the payload drawer.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        router.back();
        return;
      }
      if (e.key === "Tab" && panelRef.current) {
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(
          'button, a[href], input, [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previouslyFocused?.focus();
    };
  }, [router]);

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
        {children}
      </div>
    </div>
  );
}
