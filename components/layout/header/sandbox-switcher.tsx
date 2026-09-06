"use client";

/**
 * Which sandbox app Studio is authenticated as, and the one control that
 * changes it (#274).
 *
 * A split control, the same shape the relay chip uses: the face opens the list
 * of stored apps, the "+" beside it adds one. The "+" is a segment of its own
 * rather than only a row inside the menu because six other surfaces send
 * developers here by name — "Add a sandbox with + in the header" is what the
 * layout strip, the Test Lab, the accounts page, the tunnel popover, the MCP
 * docs and NO_SANDBOX_CREDENTIALS_MESSAGE all say — and a "+" that only exists
 * once a menu is open is not a "+" in the header. The menu carries the same
 * entry so the zero-profile state has somewhere obvious to go.
 *
 * The profiles arrive from the server render (app/dashboard/layout.tsx already
 * reads them for the sidebar badge), so the header names the right app in the
 * first paint instead of popping in after a fetch (#94). Summaries only: a
 * masked client id crosses this boundary, never a secret.
 *
 * Switching is `switchCredentialProfile`, which drops the cached token — it
 * belongs to the app Studio just stopped being — and revalidates the dashboard
 * itself. Nothing here calls `router.refresh()`: that would be a second RSC
 * render of the whole shell for one action (see use-server-action).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { switchCredentialProfile } from "@/app/actions/credentials";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import {
  profileVerification,
  VERIFICATION_GLYPH,
  VERIFICATION_TONE,
  VERIFICATION_WORDS,
} from "@/components/dashboard/credential-profile-identity";
import { useOutsideClick } from "@/lib/use-outside-click";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";
import { SandboxMenu } from "@/components/layout/header/sandbox-menu";
import { SandboxSheet } from "@/components/layout/header/sandbox-sheet";

/** A key: the credentials this control picks between. */
function IconKey() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="5.5" cy="5.5" r="3" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M7.7 7.7L13 13M10.5 10.5l1.5-1.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function SandboxSwitcher({
  profiles,
}: {
  profiles: CredentialProfileSummary[];
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [openAt, setOpenAt] = useState(0);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const { run, isPending, error, setError } = useServerAction({
    fallbackError: "Switching sandbox failed.",
  });

  const active = profiles.find((profile) => profile.active) ?? null;

  const closeMenu = useCallback(
    (returnFocus: boolean) => {
      setMenuOpen(false);
      setError(null);
      if (returnFocus) triggerRef.current?.focus();
    },
    [setError],
  );

  useOutsideClick(wrapRef, () => setMenuOpen(false));

  // Escape closes the menu and hands focus back to the face — the contract the
  // sync chip, the tunnel chip and the payload drawer already keep. Bound on
  // the window as well as on the menu so it works from the trigger itself.
  useEffect(() => {
    if (!menuOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeMenu(true);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen, closeMenu]);

  function openMenuAt(index: number) {
    setOpenAt(index);
    setError(null);
    setMenuOpen(true);
  }

  function onTriggerKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      openMenuAt(0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      // -1 asks the menu for its last row, whatever the list length is.
      openMenuAt(-1);
    }
  }

  function select(id: string) {
    // Choosing the app already in use is a close, not a switch: re-running the
    // action would drop a perfectly good token for nothing.
    if (id === active?.id) {
      closeMenu(true);
      return;
    }
    if (isPending) return;
    setPendingId(id);
    run(() => switchCredentialProfile(id), {
      onSuccess: () => {
        setPendingId(null);
        closeMenu(true);
      },
    });
  }

  /**
   * `fromMenu` says the control that asked is inside the menu, and so is about
   * to unmount. The sheet captures document.activeElement on mount and focuses
   * it again on close (lib/focus-trap, as every other Studio dialog does), and
   * the menu's "+" row is removed by this very state change — so the sheet was
   * handed a detached node and Escape dropped a keyboard user on <body>, at
   * the top of the document, with the menu they came from gone. Moving focus
   * to the face first gives it a live element. The "+" segment beside the face
   * stays mounted, so a click there is still its own return target.
   */
  function openSheet(fromMenu: boolean) {
    setMenuOpen(false);
    setError(null);
    if (fromMenu) triggerRef.current?.focus();
    setSheetOpen(true);
  }

  const verification = active ? profileVerification(active) : null;

  return (
    <div className="relative" ref={wrapRef} data-testid="sandbox-switcher">
      <div className="flex items-stretch">
        <Button
          ref={triggerRef}
          variant="ghost"
          size="none"
          onClick={() => (menuOpen ? closeMenu(false) : openMenuAt(0))}
          onKeyDown={onTriggerKeyDown}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={
            active && verification
              ? `Sandbox: ${active.label}, ${VERIFICATION_WORDS[verification]}. Choose a sandbox.`
              : "No sandbox stored. Choose a sandbox."
          }
          className="h-11 gap-2 rounded-l-md border border-zinc-800 bg-zinc-900 pl-3 pr-2 text-xs font-medium hover:border-zinc-700 md:h-auto md:py-1.5"
        >
          <span className="text-zinc-500">
            <IconKey />
          </span>
          <span className="max-w-[9rem] truncate text-zinc-200">
            {active ? active.label : "No sandbox"}
          </span>
          {verification && (
            <span
              aria-hidden
              className={`font-mono ${VERIFICATION_TONE[verification]}`}
            >
              {VERIFICATION_GLYPH[verification]}
            </span>
          )}
          <svg
            width="10"
            height="10"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden
            className="text-zinc-500"
          >
            <path
              d="M4 6l4 4 4-4"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </Button>
        <Button
          variant="ghost"
          size="none"
          onClick={() => openSheet(false)}
          aria-label="Add a sandbox"
          className="h-11 w-11 rounded-r-md border border-l-0 border-zinc-800 bg-zinc-900 font-mono text-sm text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 md:h-auto md:w-auto md:px-2.5"
        >
          <span aria-hidden>+</span>
        </Button>
      </div>

      {menuOpen && (
        <SandboxMenu
          profiles={profiles}
          pendingId={isPending ? pendingId : null}
          error={error}
          openAt={openAt}
          onSelect={select}
          onAdd={() => openSheet(true)}
          onClose={closeMenu}
        />
      )}

      {sheetOpen && (
        <SandboxSheet
          onClose={() => setSheetOpen(false)}
          onSaved={() => setSheetOpen(false)}
        />
      )}
    </div>
  );
}
