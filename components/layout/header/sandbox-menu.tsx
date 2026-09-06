"use client";

/**
 * The list of sandbox apps Studio can authenticate as, and the "+" that adds
 * another. Everything a developer needs to answer "am I about to switch to the
 * right app" is on the row: the label they chose, the masked client id and
 * `app_id` PayPal reported, whether the pair has ever earned a token and when,
 * the sandbox account, and their own note.
 *
 * A real menu, not a list of links: `menuitemradio` + `aria-checked` is the
 * primitive for "one of these is the current one", so the active profile is
 * announced as chosen rather than merely painted green. Roving `tabIndex` and
 * the arrow keys follow the pattern the Simulate menu already sets
 * (components/dashboard/subscriber-actions.tsx) — one tab stop for the whole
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
  VERIFICATION_GLYPH,
  VERIFICATION_TONE,
  VERIFICATION_WORDS,
} from "@/components/dashboard/credential-profile-identity";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";

export function SandboxMenu({
  profiles,
  pendingId,
  error,
  openAt,
  onSelect,
  onAdd,
  onClose,
}: {
  profiles: CredentialProfileSummary[];
  /** The profile a switch is in flight for, so its row can say so. */
  pendingId: string | null;
  /** A refused switch, shown where the choice was made. */
  error: string | null;
  /**
   * Which row owns focus when the menu opens: 0 for a click or ArrowDown, the
   * last row for ArrowUp — the two directions a keyboard user means.
   */
  openAt: number;
  onSelect: (id: string) => void;
  onAdd: () => void;
  /** Escape or Tab: the switcher closes and takes focus back. */
  onClose: (returnFocus: boolean) => void;
}) {
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const detailsId = useId();
  // The "+" is the last item, so the arrow keys walk into it rather than
  // stopping at the bottom profile.
  const last = profiles.length;
  const [activeIndex, setActiveIndex] = useState(
    openAt < 0 ? last : Math.min(openAt, last),
  );

  // An open menu owns the focus: that is what gives the arrows something to
  // move and Escape somewhere to come back from.
  useEffect(() => {
    items.current[activeIndex]?.focus();
  }, [activeIndex]);

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
        break;
      case "ArrowDown":
        e.preventDefault();
        setActiveIndex((i) => (i === last ? 0 : i + 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActiveIndex((i) => (i === 0 ? last : i - 1));
        break;
      case "Home":
        e.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        e.preventDefault();
        setActiveIndex(last);
        break;
      case "Tab":
        // Tabbing out closes the menu, but the focus move is the browser's —
        // pulling focus back to the trigger would fight it.
        onClose(false);
        break;
    }
  }

  return (
    // The panel is the box; the menu inside it is the WIDGET. A `menu` may own
    // nothing but menu items, so the section heading, the empty-state sentence
    // and a failed switch's message live out here — and each profile's row,
    // which is a menu item PLUS the identity table describing it, sits in a
    // `group`, which has no required children. Measured, not guessed: with the
    // rows as direct children axe reports aria-required-children (critical) on
    // the menu.
    <div
      data-testid="sandbox-menu"
      // Capped against the viewport rather than sized for a desktop: at 412px
      // a fixed 20rem panel anchored right still fits, but the padding either
      // side of it does not.
      className="absolute right-0 top-full z-50 mt-2 w-80 max-w-[calc(100vw-1.5rem)] rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 shadow-xl"
    >
      <p className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
        Sandbox profiles
      </p>

      {profiles.length === 0 && (
        <p className="px-2 pb-2 text-xs text-amber-300">
          No sandbox stored, so every call is answered by the built-in emulator.
          Add one to reach PayPal&apos;s sandbox.
        </p>
      )}

      <div role="menu" aria-label="Sandbox profiles" onKeyDown={onKeyDown}>
        {profiles.length > 0 && (
          <div role="group" aria-label="Stored sandboxes">
            {profiles.map((profile, index) => {
              const verification = profileVerification(profile);
              const switching = pendingId === profile.id;
              return (
                <div
                  key={profile.id}
                  role="none"
                  // Addressable by the profile it shows: which one is active is
                  // the whole state of this menu, and a label is the
                  // developer's own free text, so a test needs the row rather
                  // than the words.
                  data-profile-id={profile.id}
                  className={`mb-0.5 rounded-md ${
                    profile.active ? "bg-zinc-800/40" : ""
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
                    aria-label={`Use sandbox ${profile.label}, ${VERIFICATION_WORDS[verification]}`}
                    aria-describedby={`${detailsId}-${profile.id}`}
                    tabIndex={index === activeIndex ? 0 : -1}
                    // Deliberately not `disabled` while the switch is in
                    // flight: a control that disables itself under the
                    // keyboard's focus drops that focus to <body>, and the row
                    // is where Escape and the arrows have to keep working. The
                    // switcher ignores a second press instead.
                    onClick={() => onSelect(profile.id)}
                    className="w-full justify-start gap-2 rounded-md px-3 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    <span className="truncate">{profile.label}</span>
                    {profile.active && (
                      <span className="flex-shrink-0 rounded border border-green-800 bg-green-950/60 px-1.5 py-0.5 text-[10px] font-medium text-green-400">
                        active
                      </span>
                    )}
                    <span
                      aria-hidden
                      className={`ml-auto flex-shrink-0 font-mono ${VERIFICATION_TONE[verification]}`}
                    >
                      {switching ? "…" : VERIFICATION_GLYPH[verification]}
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
                    className="min-w-0 px-3 pb-2.5"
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
          className="w-full justify-start gap-2 rounded-md border-t border-zinc-800 px-3 py-2.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
        >
          <span aria-hidden className="font-mono text-sm text-zinc-400">
            +
          </span>
          Add sandbox
        </Button>
      </div>

      {error && (
        <div className="px-3 pt-1.5">
          <InlineError role="alert">{error}</InlineError>
        </div>
      )}
    </div>
  );
}
