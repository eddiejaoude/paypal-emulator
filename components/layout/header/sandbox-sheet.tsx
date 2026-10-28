"use client";

/**
 * The header's "+" surface: the ONE add-a-sandbox form, over the dashboard
 * instead of on a page of its own.
 *
 * `activateAsDataSource` is deliberately not passed. A sandbox added from the
 * header activates — the developer just typed it, so it is the app they mean —
 * but the offline/sandbox choice stays an explicit act: someone demoing from
 * sample data must not be dropped onto live sandbox reads by adding a second
 * app to the list. The wizard's first save is the one place that flip is
 * earned (#274).
 *
 * Focus is handled the way every other PayPal Emulator dialog handles it, through the
 * two shared primitives in lib/focus-trap: move focus in on open, keep Tab
 * inside, pin the page behind, hand focus back on close. Hand-rolled copies of
 * that cycle are exactly what drifted before (#172), so this adds no third
 * version of it.
 */

import { useEffect, useId, useRef } from "react";
import {
  FOCUSABLE_SELECTOR,
  lockScroll,
  nextTrapFocus,
} from "@/lib/focus-trap";
import { CredentialProfileForm } from "@/components/dashboard/credential-profile-form";
import { Button } from "@/components/ui/button";
import { IconX } from "@/components/ui/icons";

export function SandboxSheet({
  onClose,
  onSaved,
}: {
  /** Escape, the backdrop, ✕ and Cancel all land here. */
  onClose: () => void;
  /**
   * PayPal accepted a pair and PayPal Emulator stored it, with the name the developer
   * typed. The LABEL travels out because a save from here also ACTIVATES the
   * profile, and offline that changes nothing the dashboard can show — the
   * switcher answers with the same receipt a switch offline gets, and it has
   * to name the app (sandbox-switcher.tsx).
   */
  onSaved: (label: string) => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  /**
   * The exit handler, read through a ref the way the global shortcut listener
   * reads its handlers (components/layout/keyboard-shortcuts.tsx).
   *
   * The effect below IS this dialog's lifecycle — capture what had focus, move
   * focus in, pin the page behind, hand focus back — so it has to run on mount
   * and unmount and at no other time. Keyed on `onClose` it re-ran whenever
   * the parent re-rendered, and the header re-renders on every SSE
   * `router.refresh()`: one per emulated delivery, per tunnel or poll
   * delivery, per cross-tab broadcast. Mid-typing that cleanup handed focus to
   * the chip behind the backdrop and the effect then took it to "Close add
   * sandbox", so the developer's next Enter closed the sheet and discarded a
   * half-filled form — with a secret already pasted into it (#274).
   */
  const latestClose = useRef(onClose);
  // Kept current in an effect, not in render: writing a ref during render
  // trips `react-hooks/refs`, and only event time reads it.
  useEffect(() => {
    latestClose.current = onClose;
  });

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();
    const unlockScroll = lockScroll(document.body);

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        // Stopped here: the switcher's own Escape handler is still bound
        // underneath, and letting this one through would close the menu behind
        // the sheet at the same time.
        e.stopPropagation();
        latestClose.current();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const next = nextTrapFocus(
        [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)],
        document.activeElement as HTMLElement | null,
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
      previouslyFocused?.focus();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 sm:items-center sm:p-6">
      <div
        aria-hidden
        onClick={onClose}
        className="overlay-fade fixed inset-0 bg-zinc-950/70 backdrop-blur-[2px]"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="sandbox-sheet"
        className="modal-enter relative w-full max-w-md rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4">
          <div>
            <h2 id={titleId} className="text-sm font-semibold text-zinc-100">
              Add a sandbox app
            </h2>
            {/* Both halves of what a save does, because only one of them was
                ever stated: PayPal is contacted (whichever API target is set),
                and the app is SELECTED — which is not the same as being
                switched to. A developer told the app "becomes the one PayPal Emulator
                authenticates as" had every reason to expect the dashboard to
                move, and offline it does not. */}
            <p className="mt-0.5 text-xs text-zinc-400">
              PayPal has to accept the pair before PayPal Emulator keeps it.
              That check runs even while the local emulator is the API target.
              The app you add is then selected, but PayPal Emulator stays on
              whatever API target it is on. Nothing restarts.
            </p>
          </div>
          <Button
            ref={closeButtonRef}
            variant="ghost"
            size="none"
            onClick={onClose}
            aria-label="Close add sandbox app"
            className="h-11 w-11 flex-shrink-0 rounded-md hover:bg-zinc-800 sm:h-auto sm:w-auto sm:p-1.5"
          >
            <IconX />
          </Button>
        </div>
        <div className="px-5 py-4">
          <CredentialProfileForm
            dense
            // The form reports what it saved; only the name is this surface's
            // business, and it comes from the field the developer filled in
            // rather than a re-read of the profile list, which has not been
            // revalidated yet at this point.
            onSaved={(result) => onSaved(result.label)}
            secondaryAction={
              <Button
                variant="ghost"
                onClick={onClose}
                className="border border-zinc-800"
              >
                Cancel
              </Button>
            }
          />
        </div>
      </div>
    </div>
  );
}
