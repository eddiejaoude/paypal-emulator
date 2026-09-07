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
 *
 * OFFLINE is the case this control has to explain rather than perform. The
 * mode resolver answers offline before it ever reads the active profile
 * (`envForDataSource` in lib/state-store.ts), and `getPayPalToken` sends the
 * emulator's own placeholder pair while offline (lib/paypal-api.ts), so
 * choosing an app offline changes which app a LATER sync authenticates as and
 * nothing that is on screen. Unexplained that is indistinguishable from a
 * broken control: the chip renamed itself, the dashboard did not move, and
 * #274 phase 5 was opened to merge this menu with the sidebar's API-target
 * control over it. Merging would have cost the state a developer with no
 * PayPal account starts in, so the two controls stay — and each now says
 * which question it answers. This one picks WHO authenticates; the sidebar's
 * "API target" picks WHERE the request goes. The chip carries that in three
 * places rather than only in the panel a click opens: the words "Sandbox app"
 * on its face, a violet "not in use" marker while the emulator is answering,
 * and an accessible name that says both.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { switchCredentialProfile } from "@/app/actions/credentials";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import {
  profileVerification,
  VERIFICATION_PRESENTATION,
  VERIFICATION_TONE,
} from "@/components/dashboard/credential-profile-identity";
import {
  MODE_CONTROL_LOCATION,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
  SANDBOX_APP_LABEL,
  SWITCH_AND_SYNC_ACTION,
} from "@/lib/mode-copy";
import { useOutsideClick } from "@/lib/use-outside-click";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";
import { useToast } from "@/components/ui/toast";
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

/**
 * The two sentences the offline switcher says, and the division of labour
 * between them: the panel note carries the INSTRUCTION — what choosing an app
 * does, and where the control that acts on it can be found — and the toast
 * carries the RECEIPT, which app Studio will authenticate as.
 *
 * That split is the toast host's contract rather than a preference: a success
 * is announced politely and dismisses itself after a window sized to read one
 * sentence, while instructions are what the error channel stays on screen for
 * (components/ui/toast.tsx). A receipt that also instructed was a second
 * sentence on a 4s timer.
 *
 * What the two have to agree about is narrower than "the same words": which
 * app, and whether offline is pinned. Pinned, both sides name
 * STUDIO_OFFLINE=1 instead of offering a route out of offline, because there
 * is none from the UI — `pinnedOfflineByEnv()` is read from the process
 * environment and `switchToSandbox` refuses with the same fact
 * (app/actions/sync.ts).
 */
function offlineNote(pinned: boolean): string {
  // Two facts, in this order, whichever branch answers: choosing (or adding)
  // an app does NOT leave the emulator, and here is the control that does.
  // The first half is the one the panel never said — a menu that silently
  // changed the mode is exactly what a developer demoing off sample data has
  // to be able to rule out before clicking.
  const stays = `Choosing or adding an app here does not leave the ${MODE_LABEL.offline.toLowerCase()}: the dashboard goes on showing the emulator's sample data, and your choice is saved for ${MODE_LABEL.sandbox} mode.`;
  return pinned
    ? `${stays} ${OFFLINE_PIN_HINT}`
    : // The control is named by where it can be FOUND as well as by its
      // label. The sync menu's face reads "Sample data" offline and its
      // action is only on screen once the chevron menu is open, so quoting a
      // label alone pointed at something the developer could not see. Both
      // routes out are named, because they are genuinely different clicks:
      // one switches, the other switches AND pulls the first batch.
      `${stays} To switch, use ${MODE_CONTROL_LOCATION}, or open the sync menu (top-right) and click ${SWITCH_AND_SYNC_ACTION}.`;
}

/**
 * The receipt: one sentence, carrying the only fact the dashboard cannot show
 * for itself — which app a later sync will authenticate as, and pinned, what
 * has to change before that happens at all.
 */
function offlineSwitchConfirmation(label: string, pinned: boolean): string {
  return pinned
    ? `Saved. Studio will authenticate as “${label}” once STUDIO_OFFLINE=1 is removed — it is still using the ${MODE_LABEL.offline.toLowerCase()}.`
    : `Saved for ${MODE_LABEL.sandbox} mode. Studio is still using the ${MODE_LABEL.offline.toLowerCase()}; it will authenticate as “${label}” the next time it reaches PayPal.`;
}

export function SandboxSwitcher({
  profiles,
  offline,
  offlinePinned,
}: {
  profiles: CredentialProfileSummary[];
  /** True when reads and writes are going to `offline.db`, whatever is stored. */
  offline: boolean;
  /** True when STUDIO_OFFLINE=1 pins that, so no click here can leave it. */
  offlinePinned: boolean;
}) {
  const [menuOpen, setMenuOpenState] = useState(false);
  const [openAt, setOpenAt] = useState(0);
  const [sheetOpen, setSheetOpen] = useState(false);
  // The switch in flight, or the last one refused: id AND label, so a refusal
  // can name the app after the row it belongs to has left the list.
  const [pending, setPending] = useState<{
    id: string;
    label: string;
  } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const toast = useToast();

  /**
   * The same answer as `menuOpen`, readable from a callback that runs after
   * an await. A switch is not instant — `switchCredentialProfile` does the
   * tunnel handover before it returns — and by the time it resolves the menu
   * may have been closed by the "+", an outside click or Tab. State read in
   * that callback is the value captured when the switch STARTED, so the two
   * are kept in lockstep here and the ref is what the resolve path asks.
   */
  const menuOpenRef = useRef(false);
  const setMenuOpen = useCallback((open: boolean) => {
    menuOpenRef.current = open;
    setMenuOpenState(open);
  }, []);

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
    [setError, setMenuOpen],
  );

  /**
   * Stable, both of them. The sheet's lifecycle effect no longer keys on its
   * exit handler — it runs on `[]` and reads the current one through a ref
   * (sandbox-sheet.tsx) — so this is the second belt rather than the only
   * one, and it is kept because this component re-renders on every SSE
   * `router.refresh()` the header takes: one per emulated delivery, per
   * tunnel or poll delivery, per cross-tab broadcast. A fresh arrow function
   * per render is exactly what re-ran that effect mid-typing: the cleanup
   * handed focus back to the chip behind the backdrop and the effect then
   * landed it on "Close add sandbox", so the next Enter threw away a
   * half-filled form (#274).
   */
  const closeSheet = useCallback(() => setSheetOpen(false), []);

  /**
   * A save is not just a close. A sandbox added from the header ACTIVATES
   * (sandbox-sheet.tsx), so offline it lands in the very state this control
   * exists to explain: the chip renames itself to an app the dashboard is not
   * reading as, and nothing else on screen moves. The receipt is the same
   * sentence a switch offline raises, from the same function — a second copy
   * of it is a second thing to keep in step with the panel note.
   */
  const saveSheet = useCallback(
    (label: string) => {
      setSheetOpen(false);
      if (offline) {
        toast.success(offlineSwitchConfirmation(label, offlinePinned));
      }
    },
    [offline, offlinePinned, toast],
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
    // An inline message belongs to the session it was raised in, and nothing
    // is thrown away by clearing it: a refusal that arrives while the menu is
    // closed never reaches `error` at all — `select`'s onError sends that one
    // to the toast host instead.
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
    // The LABEL is captured here, with the row still on screen, rather than
    // looked up when the answer arrives. A switch is refused most often
    // because the profile has just been deleted in another tab, and that
    // delete broadcasts a refresh — so by the time the refusal lands the row
    // is gone from `profiles` and a message that looked the name up would
    // name nothing. `?? id` is the id the error itself quotes, which is what
    // a list that changed mid-click leaves to say.
    const label = profiles.find((profile) => profile.id === id)?.label ?? id;
    setPending({ id, label });
    run(() => switchCredentialProfile(id), {
      onSuccess: () => {
        setPending(null);
        // Offline the dashboard cannot answer for this action: it goes on
        // rendering offline.db, so the only thing that moved is the chip's
        // own label. The receipt is what makes that a switch rather than a
        // dead control, and it is announced politely because it confirms
        // rather than instructs (components/ui/toast.tsx). In sandbox mode
        // the revalidated dashboard IS the confirmation, so there is nothing
        // to say.
        if (offline) {
          toast.success(offlineSwitchConfirmation(label, offlinePinned));
        }
        // Only take the focus back if the menu still owns it. The switch runs
        // the tunnel handover before it resolves, so the developer may have
        // moved on — to the sheet the "+" just opened, or to another field
        // entirely — and yanking focus to the chip out of an `aria-modal`
        // sheet is how a half-typed secret gets lost (#274).
        closeMenu(menuOpenRef.current);
      },
      onError: (message) => {
        // A refusal reaches the developer wherever they are when it lands:
        // pinned in the panel, named after the app it refused, while the menu
        // is open, and through the toast host once it is not. Left in `error`
        // alone it was discarded silently, and the chip went on naming the app
        // the switch failed to leave.
        if (menuOpenRef.current) setError(message);
        else toast.error(message);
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

  const verification = profileVerification(active);
  const presentation = VERIFICATION_PRESENTATION[verification];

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
            active
              ? // The mode belongs in the NAME, not only in the panel the
                // click opens: "Sandbox app: Marketplace, credentials
                // verified with PayPal" reads as the app Studio is calling
                // PayPal as, which offline it is not. A screen-reader user
                // was told the app and never the fact that nothing it does is
                // reaching PayPal — and the fix is a full sentence, not the
                // three words "Studio is offline" that the old name ended on.
                `${SANDBOX_APP_LABEL}: ${active.label}, ${presentation.word}.${
                  offline
                    ? ` Not in use: Studio is using the ${MODE_LABEL.offline.toLowerCase()}, and this choice is saved for ${MODE_LABEL.sandbox} mode.`
                    : ""
                } Choose a sandbox app.`
              : // Nothing to choose between: the menu this opens offers the
                // "+" and nothing else, so the name says what the control
                // does rather than what it usually does.
                `No ${SANDBOX_APP_LABEL.toLowerCase()} stored. Add one.`
          }
          // The face carries the house "this thing is broken" treatment for a
          // refused pair — the triple the forward-target chip uses for an
          // unreachable target — and stays neutral for the other three. A
          // header of green chips would say less than one red one does: the
          // glyph alone was a 12px difference between an app that can
          // authenticate and one that cannot.
          className={`h-11 gap-2 rounded-l-md border pl-3 pr-2 text-xs font-medium md:h-auto md:py-1.5 ${presentation.chipClass}`}
        >
          <span className="text-zinc-500">
            <IconKey />
          </span>
          {/* WHAT this chip is, on the chip. Without it the header showed a
              key glyph and a name the developer invented — "Marketplace" —
              beside a sidebar badge reading "Sandbox", and the two looked
              like one setting shown twice. `aria-hidden` because the button's
              own accessible name already opens with the same words; spoken
              twice it is noise. Hidden below `sm`, where a 390px header has
              to fit this chip, its "+" and four more beside them — the
              accessible name carries it at every width, and the "not in use"
              state below never hides. */}
          {/* zinc-400, not the zinc-500 the key glyph and the chevron beside
              it wear: those are `aria-hidden` decorations, and this is 12px
              TEXT, which WCAG AA holds to 4.5:1. zinc-500 on the chip's
              zinc-900 face measures ~3.7:1 — a serious axe color-contrast
              finding, and e2e/a11y.spec.ts fails the whole suite on one. */}
          <span aria-hidden className="hidden text-zinc-400 sm:inline">
            {SANDBOX_APP_LABEL}
          </span>
          {/* The label is the developer's own text and the chip caps it, so
              the full name has to be readable somewhere: measured at 243px of
              label in a 144px box before this. */}
          <span
            title={active?.label}
            className="max-w-[7rem] truncate text-zinc-200 sm:max-w-[9rem]"
          >
            {active ? active.label : `No ${SANDBOX_APP_LABEL.toLowerCase()}`}
          </span>
          {/* The one thing the chip could not say for itself: this app is
              SELECTED, not in use. Offline the mode resolver never reads the
              active profile at all (`envForDataSource`, lib/state-store.ts)
              and the emulator answers with its own placeholder pair, so a
              green ✓ beside an app name was the whole visible story and it
              read as "connected as this app". Violet, the hue the API-target
              badge and the data-source strip already use for the emulator, so
              the three agree at a glance. */}
          {active && offline && (
            <span
              data-testid="sandbox-idle"
              // Hidden from the accessible name, which already carries the
              // same fact as a full sentence; this is its visible half.
              aria-hidden
              className="flex-shrink-0 rounded border border-violet-800/60 bg-violet-950/40 px-1.5 py-0.5 text-[10px] font-medium leading-none text-violet-300"
            >
              not in use
            </span>
          )}
          {presentation.glyph && (
            <span
              aria-hidden
              className={`font-mono ${VERIFICATION_TONE[verification]}`}
            >
              {presentation.glyph}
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
          aria-label={`Add a ${SANDBOX_APP_LABEL.toLowerCase()}`}
          // A screen reader gets the label; a mouse hovering a bare 44px "+"
          // got nothing at all without this. It says what a save does NOT do,
          // because a header add activates the profile without changing the
          // API target — the exact pair of facts the offline note carries.
          title={
            offline
              ? `Add a ${SANDBOX_APP_LABEL.toLowerCase()}. It is selected for ${MODE_LABEL.sandbox} mode; Studio stays on the ${MODE_LABEL.offline.toLowerCase()}.`
              : `Add a ${SANDBOX_APP_LABEL.toLowerCase()}`
          }
          className="h-11 w-11 rounded-r-md border border-l-0 border-zinc-800 bg-zinc-900 font-mono text-sm text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 md:h-auto md:w-auto md:px-2.5"
        >
          <span aria-hidden>+</span>
        </Button>
      </div>

      {menuOpen && (
        <SandboxMenu
          profiles={profiles}
          pending={pending}
          switching={isPending}
          error={error}
          openAt={openAt}
          // ONE place decides whether that sentence applies, and `offline`
          // alone was never it. `envForDataSource` (lib/state-store.ts)
          // resolves offline before it reads the active profile, so a
          // developer with nothing stored is ALWAYS offline — and the empty
          // panel showed them "choosing an app decides who the next sync
          // authenticates as" next to its own "No sandbox stored", with no app
          // to choose and the sync menu offering "Reload samples" rather than
          // the control this names (header/sync-indicator.tsx). The note is
          // about a choice; it needs something to choose.
          note={
            offline && profiles.length > 0 ? offlineNote(offlinePinned) : null
          }
          onSelect={select}
          onAdd={() => openSheet(true)}
          onClose={closeMenu}
        />
      )}

      {sheetOpen && <SandboxSheet onClose={closeSheet} onSaved={saveSheet} />}
    </div>
  );
}
