"use client";

/**
 * The list of sandbox apps PayPal Emulator can authenticate as, and the "+" that adds
 * another. Everything a developer needs to answer "am I about to switch to the
 * right app" is on the row: the label they chose, the masked client id and
 * `app_id` PayPal reported, whether the pair has ever earned a token and when,
 * the sandbox account, and their own note.
 *
 * A real menu, not a list of links: `menuitemradio` + `aria-checked` is the
 * primitive for "one of these is the current one", so the active profile is
 * announced as chosen rather than merely painted green. Roving `tabIndex` and
 * the arrow keys follow the pattern the Simulate menu already sets
 * (components/dashboard/simulate-menu.tsx) — one tab stop for the whole
 * menu, arrows inside it.
 *
 * Each row's name is short on purpose ("Use sandbox Marketplace"). The identity
 * table underneath is the row's DESCRIPTION, referenced by `aria-describedby`:
 * inside the button it would be swept into the accessible name, so choosing an
 * app would be announced as a paragraph.
 */

import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import {
  CredentialProfileIdentity,
  profileVerification,
  VERIFICATION_PRESENTATION,
  VERIFICATION_TONE,
} from "@/components/dashboard/credential-profile-identity";
import { MODE_CONTROL_LOCATION, MODE_LABEL } from "@/lib/mode-copy";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";

export function SandboxMenu({
  profiles,
  pending,
  switching,
  error,
  openAt,
  note,
  onSelect,
  onAdd,
  onClose,
}: {
  profiles: CredentialProfileSummary[];
  /**
   * The profile the last switch was attempted on, id AND label. It outlives
   * the attempt: the row says the switch is in flight, and a refusal names
   * the app it was refused for.
   *
   * The label travels with the id rather than being looked up here, because
   * the commonest refusal of all is a profile another tab has just deleted —
   * by the time the switch comes back refused the SSE refresh has taken that
   * row out of `profiles`, and a message that named the app by looking it up
   * would name nothing.
   */
  pending: { id: string; label: string } | null;
  /** That attempt is still in flight, so its row says so. */
  switching: boolean;
  /** A refused switch, announced with the name of the profile it refused. */
  error: string | null;
  /**
   * Which row owns focus when the menu opens: 0 for a click or ArrowDown, the
   * last row for ArrowUp — the two directions a keyboard user means.
   */
  openAt: number;
  /**
   * What choosing an app does right now, when that is not what the panel
   * implies. Offline the selection changes which app a LATER sync
   * authenticates as and nothing on screen, so the panel says so BEFORE the
   * click; the switcher raises the matching receipt after it
   * (sandbox-switcher.tsx owns the strings and decides when they apply).
   * Null in sandbox mode, where the revalidated dashboard is the answer, and
   * null with nothing stored, where there is no app to choose.
   */
  note: string | null;
  onSelect: (id: string) => void;
  onAdd: () => void;
  /** Escape or Tab: the switcher closes and takes focus back. */
  onClose: (returnFocus: boolean) => void;
}) {
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const detailsId = useId();
  // The panel's own sentences: what the rows will DO, as opposed to what they
  // are called. Both are referenced by the `role="menu"` below, so they reach
  // a screen reader arrowing the list — see the `aria-describedby` there.
  const emptyStateId = `${detailsId}-empty`;
  const noteId = `${detailsId}-note`;
  // The "+" is the last item, so the arrow keys walk into it rather than
  // stopping at the bottom profile.
  const last = profiles.length;
  const [focusedIndex, setFocusedIndex] = useState(
    openAt < 0 ? last : Math.min(openAt, last),
  );
  // Clamped on every render, not only when it is set: the list shrinks under
  // an open menu whenever another tab deletes a profile and the SSE refresh
  // arrives. Unclamped, focus sat on an index no item had — nothing carried
  // `tabIndex 0`, and ArrowDown walked the number past the end while the
  // focus never moved, so only Home and End could recover.
  const activeIndex = Math.min(focusedIndex, last);

  // An open menu owns the focus: that is what gives the arrows something to
  // move and Escape somewhere to come back from. A capped panel scrolls the
  // focused row into view as part of this, which is what makes the arrow walk
  // move the list rather than the document.
  //
  // `last` is a dependency as well as `activeIndex` because the list changes
  // under an open menu whenever another tab deletes a profile and the SSE
  // refresh arrives. Delete the FOCUSED row and the clamped index usually does
  // not move at all — row 1 of 3 deleted leaves index 1 pointing at what used
  // to be row 2 — so keyed on `activeIndex` alone the effect never re-ran, the
  // unmounted button's focus fell to <body>, and the arrows were dead until a
  // click, Tab or Escape. It is also what keeps the focus and the `tabIndex 0`
  // tab stop on the SAME row when a row ABOVE the focused one is the one that
  // goes.
  useEffect(() => {
    const item = items.current[activeIndex];
    if (!item) return;
    // preventScroll, then scroll the ROW: `focus()` scrolls the minimum that
    // reveals the BUTTON, which is the 32px strip at the top of a row, so the
    // identity block the row's own `aria-describedby` is reading out stayed
    // below the fold — measured at 1440×720 with five profiles, 31px of the
    // third row's identity and 69px of the fifth's. Same pair the table cursor
    // uses (components/ui/roving-rows.tsx).
    item.focus({ preventScroll: true });
    (item.closest("[data-profile-id]") ?? item).scrollIntoView({
      block: "nearest",
    });
  }, [activeIndex, last]);

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
        break;
      case "ArrowDown":
        e.preventDefault();
        // From the CLAMPED index, so a walk that starts on a row the list no
        // longer has still moves.
        setFocusedIndex(activeIndex === last ? 0 : activeIndex + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        setFocusedIndex(activeIndex === 0 ? last : activeIndex - 1);
        break;
      case "Home":
        e.preventDefault();
        setFocusedIndex(0);
        break;
      case "End":
        e.preventDefault();
        setFocusedIndex(last);
        break;
      case "Tab":
        // Tabbing out closes the menu, but the focus move is the browser's —
        // pulling focus back to the trigger would fight it.
        onClose(false);
        break;
    }
  }

  // A refusal NAMES the profile it belongs to instead of sitting inside its
  // row, and it is pinned below — above the scrolling list, so a long list
  // cannot carry it off screen, and outside the `role="menu"`, which may own
  // nothing but menu items. A row that carried its own `role="alert"` put a
  // forbidden child in that tree (axe: aria-required-children, critical —
  // measured, and the same violation the identity `dl` is kept out of the menu
  // for). Naming the app is what a refusal 260px from its row could not do,
  // and it is the only attribution left in the case that raises most refusals:
  // a profile another tab deleted, whose row is already gone.

  // Both sentences can be absent, and either can stand alone, so the list is
  // built in the order they are painted: the empty state first, then the
  // note. Empty means no attribute at all rather than an id pointing at
  // nothing, which a screen reader reports as a broken reference.
  const descriptions: string[] = [];
  if (profiles.length === 0) descriptions.push(emptyStateId);
  if (note) descriptions.push(noteId);
  const describedBy = descriptions.length ? descriptions.join(" ") : undefined;

  return (
    // The panel is the box; the menu inside it is the WIDGET. A `menu` may own
    // nothing but menu items, so the section heading, the empty-state sentence
    // and every refusal live out here — and each profile's row, which is a
    // menu item PLUS the identity table describing it, sits in a `group`,
    // which has no required children. Measured, not guessed: with the rows as
    // direct children axe reports aria-required-children (critical) on the
    // menu.
    <div
      data-testid="sandbox-menu"
      // Capped against the viewport rather than sized for a desktop: at 412px
      // a fixed 20rem panel anchored right still fits, but the padding either
      // side of it does not.
      className="overlay-enter absolute right-0 top-full z-50 mt-2 w-80 max-w-[calc(100vw-1.5rem)] rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 shadow-xl"
    >
      <p className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
        Sandbox apps
      </p>

      {profiles.length === 0 && (
        // Two steps, not one. "Add one to reach PayPal's sandbox" read as a
        // single act, and it is not: adding stores and selects an app, and
        // the API target is still the emulator afterwards (the first-run
        // wizard is the one add that also switches). A developer who saw the
        // dashboard stay exactly as it was had been told to expect otherwise.
        <p id={emptyStateId} className="px-2 pb-2 text-xs text-amber-300">
          No sandbox app stored, so every call is answered by the built-in
          emulator. Add one here, then switch with {MODE_CONTROL_LOCATION} to
          reach PayPal&apos;s sandbox.
        </p>
      )}

      {/* Above the list and outside the `role="menu"` — the same placement
          and the same reason as the refusal below: a menu may own nothing but
          menu items, and a note carried off screen by a long list of profiles
          is a note nobody reads. Violet, the colour the offline strip and the
          sidebar badge already use for "this is the emulator"
          (app/dashboard/layout.tsx), rather than amber: offline is a state a
          developer chose, not a problem with the panel. */}
      {note && (
        <p id={noteId} className="px-2 pb-2 text-xs text-violet-300/90">
          {note}
        </p>
      )}

      {error && (
        <div className="px-2 pb-1.5">
          <InlineError role="alert">
            {pending ? `${pending.label}: ${error}` : error}
          </InlineError>
        </div>
      )}

      <div
        role="menu"
        aria-label="Sandbox apps"
        // Painted order, so the description reads the way the panel does. The
        // menu opens by FOCUSING a row, and focus mode reads the widget and
        // its items: a sibling <p> outside the `role="menu"` is browse-mode
        // only, so a screen-reader user arrowing this list heard the app names
        // and never what a click would do. Out of the NAME on purpose —
        // `aria-label` stays "Sandbox profiles", or the whole paragraph would
        // be announced again on entering the widget.
        //
        // How much of a container's description is spoken varies by screen
        // reader, which is why the chip's own accessible name carries the mode
        // as well ("PayPal Emulator is offline", sandbox-switcher.tsx) rather than this
        // being the only place it is said.
        aria-describedby={describedBy}
        onKeyDown={onKeyDown}
        // The LIST scrolls, not the panel: the heading and the refusal above
        // it stay put. Rows run 101–204px depending on how much identity
        // a profile has, so four of them already reached 709px and five put
        // "+ Add sandbox" 102px below the fold of a 720px window — where the
        // shell's own `overflow-hidden` meant the wheel moved the document
        // 12px and stopped, and the last profile could not be clicked at all.
        // Same cap the command palette uses for the same reason
        // (components/layout/command-palette.tsx).
        className="max-h-[min(60vh,24rem)] overflow-y-auto"
      >
        {profiles.length > 0 && (
          <div role="group" aria-label="Stored sandbox apps">
            {profiles.map((profile, index) => {
              const verification = profileVerification(profile);
              const presentation = VERIFICATION_PRESENTATION[verification];
              const inFlight = switching && pending?.id === profile.id;
              return (
                <div
                  key={profile.id}
                  role="none"
                  // Addressable by the profile it shows: which one is active is
                  // the whole state of this menu, and a label is the
                  // developer's own free text, so a test needs the row rather
                  // than the words.
                  data-profile-id={profile.id}
                  // The ROW is the target, not the 32px button at the top of
                  // it. Measured on a Pixel 7 before this: a 204px row with a
                  // 32px hit area, so tapping the middle of a profile's
                  // identity did nothing while the face and the "+" beside it
                  // are both 44×44. The tint, the hover and the focus ring
                  // move out here with the hit area, so what lights up is what
                  // responds. `bg-zinc-800` for the active row is the sidebar's
                  // own "you are here" tint, one step up because this panel is
                  // already zinc-900 — the old zinc-800/40 measured 1.07:1
                  // against it.
                  //
                  // The ring is drawn INSIDE the box (`-outline-offset-2`, the
                  // way the table cursor draws it in
                  // components/ui/roving-rows.tsx). This wrapper is exactly as
                  // wide as the scroller around it and `overflow-y: auto`
                  // computes `overflow-x: auto` too, so an outline at offset 0
                  // had its left and right edges clipped away: pixel-sampled,
                  // the commonest keyboard state — opened with ArrowDown,
                  // focus on row 0 — was a single 2px line under the row.
                  className={`group rounded-md border-t border-zinc-800 first:border-t-0 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-blue-500 ${
                    profile.active ? "bg-zinc-800" : "hover:bg-zinc-800/60"
                  }`}
                >
                  <Button
                    ref={(el) => {
                      items.current[index] = el;
                    }}
                    variant="ghost"
                    size="none"
                    role="menuitemradio"
                    aria-checked={profile.active}
                    aria-label={`Use sandbox app ${profile.label}, ${presentation.word}`}
                    aria-describedby={`${detailsId}-${profile.id}`}
                    tabIndex={index === activeIndex ? 0 : -1}
                    // Deliberately not `disabled` while the switch is in
                    // flight: a control that disables itself under the
                    // keyboard's focus drops that focus to <body>, and the row
                    // is where Escape and the arrows have to keep working. The
                    // switcher ignores a second press instead.
                    onClick={() => onSelect(profile.id)}
                    // No ring and no tint of its own: both belong to the row
                    // above, so the outline surrounds the identity block the
                    // `aria-describedby` is reading out at that moment.
                    className="w-full cursor-pointer justify-start gap-2 rounded-md px-3 py-2 text-left text-xs font-medium text-zinc-200 focus-visible:outline-none"
                  >
                    <span
                      title={profile.label}
                      className="truncate group-hover:text-zinc-100"
                    >
                      {profile.label}
                    </span>
                    {profile.active && (
                      // Zinc, not green. Green on this row means "PayPal
                      // accepted these credentials"; "chosen" is a different
                      // claim, and in green it was the loudest object in the
                      // panel — louder than any profile name.
                      <span
                        // "selected", not "active": offline nothing is
                        // active at all — the emulator is answering and this
                        // app authenticates nothing until the API target
                        // moves. The word has to be true in both modes,
                        // because the menu renders identically in both.
                        title={`Selected. PayPal Emulator authenticates as this app in ${MODE_LABEL.sandbox} mode.`}
                        className="flex-shrink-0 rounded border border-zinc-600 bg-zinc-700 px-1.5 py-0.5 text-[10px] font-medium text-zinc-100"
                      >
                        selected
                      </span>
                    )}
                    <span
                      aria-hidden
                      className={`ml-auto flex-shrink-0 font-mono ${VERIFICATION_TONE[verification]}`}
                    >
                      {/* Annotated, not replaced: a switch in flight must not
                          take away the trust mark of the app being switched
                          to, which is the one thing worth reading twice. */}
                      {presentation.glyph}
                      {inFlight && "…"}
                    </span>
                  </Button>
                  <div
                    id={`${detailsId}-${profile.id}`}
                    // Visible, and read out as the row's DESCRIPTION — but
                    // not a member of the menu's own tree. A `dl` inside a
                    // `menu` is a `term`/`definition` the menu role has no
                    // rule for (axe: aria-required-children, critical —
                    // measured), and a screen reader that met it as a stray
                    // list would announce every field twice: once here, once
                    // in the description. `aria-describedby` reads a
                    // directly-referenced hidden element by design.
                    aria-hidden
                    // The rest of the hit area. The click is forwarded here
                    // rather than to the wrapper so the button's own click
                    // cannot bubble into a second `onSelect` — one press, one
                    // switch. Keyboard users never need it: the button is
                    // still the only focusable thing in the row.
                    onClick={() => onSelect(profile.id)}
                    className="min-w-0 cursor-pointer px-3 pb-2.5"
                  >
                    <CredentialProfileIdentity profile={profile} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <Button
          ref={(el) => {
            items.current[last] = el;
          }}
          variant="ghost"
          size="none"
          role="menuitem"
          tabIndex={activeIndex === last ? 0 : -1}
          onClick={onAdd}
          // Inside the box, for the same reason the rows draw it there: this
          // button spans the scroller, which clips an outline at offset 0 down
          // to the one horizontal edge that happens to be in view.
          className="w-full cursor-pointer justify-start gap-2 rounded-md border-t border-zinc-800 px-3 py-2.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 focus-visible:-outline-offset-2"
        >
          <span aria-hidden className="font-mono text-sm text-zinc-400">
            +
          </span>
          Add sandbox app
        </Button>
      </div>
    </div>
  );
}
