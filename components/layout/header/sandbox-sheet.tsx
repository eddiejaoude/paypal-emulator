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
 * Focus is handled the way every other Studio dialog handles it, through the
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
  /** PayPal accepted a pair and Studio stored it. */
  onSaved: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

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
        onClose();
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
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 sm:items-center sm:p-6">
      <div
        aria-hidden
        onClick={onClose}
        className="fixed inset-0 bg-zinc-950/70 backdrop-blur-[2px]"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="sandbox-sheet"
        className="relative w-full max-w-md rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4">
          <div>
            <h2 id={titleId} className="text-sm font-semibold text-zinc-100">
              Add a sandbox
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              PayPal has to accept the pair before Studio keeps it, and the app
              you add becomes the one Studio authenticates as. Nothing restarts.
            </p>
          </div>
          <Button
            ref={closeButtonRef}
            variant="ghost"
            size="none"
            onClick={onClose}
            aria-label="Close add sandbox"
            className="h-11 w-11 flex-shrink-0 rounded-md hover:bg-zinc-800 sm:h-auto sm:w-auto sm:p-1.5"
          >
            <IconX />
          </Button>
        </div>
        <div className="px-5 py-4">
          <CredentialProfileForm
            dense
            onSaved={onSaved}
            footer={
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
