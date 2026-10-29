"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useProgressNavigation } from "@/components/layout/navigation-progress";
import {
  GLOBAL_SHORTCUTS,
  isTypingTarget,
  PAGE_SEARCH_ATTR,
  resolveKey,
  ROW_SHORTCUTS,
  type PendingChord,
  type TypingTargetLike,
} from "@/lib/use-key-sequence";
import { Button } from "@/components/ui/button";
import { SectionLabel } from "@/components/ui/section-label";
import {
  navGroups,
  navItemForShortcut,
  navItems,
} from "@/components/layout/nav-items";
import { lockScroll, trapTabTarget } from "@/lib/focus-trap";

/**
 * The dashboard's global keyboard layer: `g` + letter to jump to a page, `?`
 * for the cheat sheet, `/` for the page's search box.
 *
 * Mounted once from `app/dashboard/layout.tsx` — one listener for the whole
 * shell rather than one per page — and rendering nothing until `?` is pressed.
 * What each key MEANS lives in `lib/use-key-sequence.ts`; this component only
 * says what PayPal Emulator does about it.
 */

interface KeySequenceHandlers {
  /** `g` + `letter` completed. */
  onGoTo: (letter: string) => void;
  /** `?` pressed. */
  onHelp: () => void;
  /** `/` pressed. Return false to let the key through (no search box here). */
  onSearch: () => boolean;
}

/**
 * Every PayPal Emulator dialog carries both attributes; matching either means a
 * surface PayPal Emulator did not write (a native `<dialog>`, say) still blocks the
 * shortcuts rather than letting them type through it.
 */
const DIALOG_SELECTOR = '[role="dialog"], [aria-modal="true"]';

/**
 * Bind the global shortcuts for as long as the component is mounted — the thin
 * `window` listener over `resolveKey`. Handlers are read through a ref so a
 * re-render (the overlay opening) never detaches the listener mid-chord.
 */
function useKeySequence(handlers: KeySequenceHandlers): void {
  const latest = useRef(handlers);
  // Kept current in an effect, not in render: writing a ref during render
  // trips `react-hooks/refs`, and the listener only reads it at event time.
  useEffect(() => {
    latest.current = handlers;
  });

  useEffect(() => {
    let pending: PendingChord | null = null;

    function onKeyDown(event: KeyboardEvent) {
      const resolved = resolveKey({
        event,
        pending,
        now: Date.now(),
        typing: isTypingTarget(event.target as TypingTargetLike | null),
        dialogOpen: document.querySelector(DIALOG_SELECTOR) !== null,
      });
      pending = resolved.pending;
      const action = resolved.action;
      if (!action) return;

      if (action.kind === "goto") {
        latest.current.onGoTo(action.letter);
        // Always swallowed: `g w` must not also scroll or type.
        event.preventDefault();
        return;
      }
      if (action.kind === "help") {
        latest.current.onHelp();
        event.preventDefault();
        return;
      }
      // `/` only counts as consumed when a search box actually took focus.
      if (latest.current.onSearch()) event.preventDefault();
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

export function KeyboardShortcuts() {
  const { navigate } = useProgressNavigation();
  const [helpOpen, setHelpOpen] = useState(false);

  useKeySequence({
    onGoTo: useCallback(
      (letter: string) => {
        const item = navItemForShortcut(letter);
        // With the rail's delayed feedback: a push is not a link, so
        // useLinkStatus never sees it (#1200).
        if (item) navigate(item.href);
      },
      [navigate],
    ),
    onHelp: useCallback(() => setHelpOpen(true), []),
    onSearch: useCallback(() => {
      const input = document.querySelector<HTMLElement>(
        `[${PAGE_SEARCH_ATTR}]`,
      );
      if (!input) return false;
      input.focus();
      return true;
    }, []),
  });

  if (!helpOpen) return null;
  return <ShortcutHelpDialog onClose={() => setHelpOpen(false)} />;
}

const TITLE_ID = "keyboard-shortcuts-title";

/**
 * The `?` overlay.
 *
 * Every row comes from the same tables the handlers do — `GLOBAL_SHORTCUTS`,
 * `navItems` and `ROW_SHORTCUTS` — so a binding cannot be added, removed or
 * re-lettered without the cheat sheet following it.
 */
function ShortcutHelpDialog({ onClose }: { onClose: () => void }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();
    const unlockScroll = lockScroll(document.body);

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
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
      previouslyFocused?.focus();
    };
  }, [onClose]);

  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        className="overlay-fade fixed inset-0 z-40 bg-zinc-950/70 backdrop-blur-[2px]"
      />
      <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 pt-[10vh]">
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={TITLE_ID}
          className="modal-enter w-full max-w-2xl rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
            <h2 id={TITLE_ID} className="text-sm font-semibold text-zinc-100">
              Keyboard shortcuts
            </h2>
            <Button
              ref={closeButtonRef}
              variant="ghost"
              size="sm"
              onClick={onClose}
              className="text-xs hover:bg-zinc-800"
            >
              Close (Esc)
            </Button>
          </div>

          <div className="grid gap-6 px-5 py-4 sm:grid-cols-2">
            <section>
              <SectionLabel as="p" className="mb-2 text-[11px]">
                Global
              </SectionLabel>
              <dl className="space-y-1.5">
                {GLOBAL_SHORTCUTS.map((s) => (
                  <ShortcutRow
                    key={s.keys.join("+")}
                    keys={s.keys}
                    description={s.description}
                  />
                ))}
              </dl>

              <SectionLabel as="p" className="mb-2 text-[11px] mt-5">
                In a table
              </SectionLabel>
              <dl className="space-y-1.5">
                {ROW_SHORTCUTS.map((s) => (
                  <ShortcutRow
                    key={s.keys.join("+") + s.description}
                    keys={s.keys}
                    description={s.description}
                  />
                ))}
              </dl>
            </section>

            <section>
              <SectionLabel as="p" className="mb-2 text-[11px]">
                Go to
              </SectionLabel>
              {[null, ...navGroups].map((group) => (
                <dl key={group ?? "top"} className="mb-1.5 space-y-1.5">
                  {navItems
                    .filter((item) => item.group === group)
                    .map((item) => (
                      <ShortcutRow
                        key={item.key}
                        keys={["g", item.shortcut]}
                        description={item.label}
                      />
                    ))}
                </dl>
              ))}
            </section>
          </div>

          <p className="border-t border-zinc-800 px-5 py-3 text-xs text-zinc-400">
            Shortcuts are off while you are typing in a field or a dialog is
            open. The full list is also in the{" "}
            <a
              href="/docs/keyboard"
              className="text-zinc-300 underline underline-offset-2 hover:text-blue-400"
            >
              keyboard docs
            </a>
            .
          </p>
        </div>
      </div>
    </>
  );
}

/** One `keys — description` line, keys rendered as real <kbd>s. */
function ShortcutRow({
  keys,
  description,
}: {
  keys: readonly string[];
  description: string;
}) {
  return (
    <div className="flex items-baseline gap-3">
      <dt className="flex flex-shrink-0 items-center gap-1">
        {keys.map((k) => (
          <kbd
            key={k}
            className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200"
          >
            {k}
          </kbd>
        ))}
      </dt>
      <dd className="text-xs text-zinc-400">{description}</dd>
    </div>
  );
}
