"use client";

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
} from "react";
import { tokenizeJson } from "@/lib/highlight";
import { cn } from "@/lib/cn";
import {
  FOCUSABLE_SELECTOR,
  lockScroll,
  nextTrapFocus,
} from "@/lib/focus-trap";
import { Button } from "@/components/ui/button";
import { Highlighted } from "@/components/ui/code-block";

/**
 * The one way PayPal Emulator shows a developer a JSON body: highlighted, and with the
 * option of the whole screen.
 *
 * Every payload surface renders through `JsonBlock` — the Explorer's request
 * and response, the API Requests inspector and its replay, the Test Lab
 * console, a webhook event, the diagnostic bundle — so a key is the same
 * colour wherever it is read, and so the scrollable-region focus rules are
 * decided once rather than per pane (axe: scrollable-region-focusable).
 *
 * A body that is not JSON is not an error here: `tokenizeJson` decides that
 * question before it scans, and anything that does not open with `{` or `[`
 * comes back as one plain token, so a gateway's error page renders exactly
 * as it arrived rather than half-coloured.
 */

// tabIndex 0 and a focus ring on the block itself: these panes scroll in both
// axes, and a scroll container that cannot take focus cannot be scrolled from
// the keyboard at all.
const BLOCK =
  "font-mono leading-relaxed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500";

interface JsonBlockProps extends ComponentPropsWithoutRef<"pre"> {
  /** The body to show, already pretty-printed by whoever owns it. */
  text: string;
  /**
   * What the keyboard has landed on, for the `group` this renders. Required
   * rather than optional: the block is a tab stop on ten surfaces, two of
   * them consecutive in the Test Lab, and an unnamed region announces itself
   * as raw JSON. "Request body", "Response body", "Event payload JSON".
   */
  label: string;
}

/**
 * A JSON body as coloured spans in a named `<pre>`.
 *
 * Memoised on its props, which are the text and the classes. Highlighting
 * trades one text node for one span per token, and these bodies are big: a
 * 54 kB list response measured 16,402 tokens (0.98ms to scan). The Explorer
 * holds the request body in state, so without this every keystroke in the
 * form would rebuild the whole answer's worth of spans beside it.
 *
 * `role` and `aria-label` are written after the spread on purpose: the name
 * is part of the contract, not a default a caller may drop.
 */
export const JsonBlock = memo(function JsonBlock({
  text,
  label,
  className,
  ...rest
}: JsonBlockProps) {
  return (
    <pre
      tabIndex={0}
      className={cn(BLOCK, className)}
      {...rest}
      role="group"
      aria-label={label}
    >
      <Highlighted tokens={tokenizeJson(text)} />
    </pre>
  );
});

/**
 * "Expand" plus the fullscreen overlay it opens, for a body too big for the
 * pane it lives in. Nothing is rendered but the button until it is pressed.
 *
 * `title` names both the button and the dialog, so a page with two of these
 * does not offer a screen-reader user two controls called "Expand".
 */
export function ExpandJsonButton({
  text,
  title,
}: {
  text: string;
  title: string;
}) {
  const [open, setOpen] = useState(false);
  // Stable, because it is the overlay effect's only dependency: an inline
  // closure would tear the trap down and set it up again on every parent
  // render, handing focus back to this button and re-locking the scroll
  // while the reader was still in the body (components/layout/nav-drawer).
  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <Button
        size="sm"
        variant="default"
        aria-haspopup="dialog"
        aria-label={`Expand ${title}`}
        onClick={() => setOpen(true)}
        className="text-[11px]"
      >
        <GlyphExpand />
        Expand
      </Button>
      {open && <JsonOverlay text={text} title={title} onClose={close} />}
    </>
  );
}

/**
 * The body on the whole screen: Escape or Close to leave, Tab kept inside,
 * the page behind pinned, and focus handed back to the Expand button on the
 * way out (lib/focus-trap, the same primitives every other PayPal Emulator dialog
 * composes).
 *
 * No copy control of its own: the pane this opened from already carries one,
 * and one body with two copy buttons is two chances to hand out different
 * bytes — the pane copies what the target actually sent, which is not always
 * what a pretty-printer shows.
 */
function JsonOverlay({
  text,
  title,
  onClose,
}: {
  text: string;
  title: string;
  onClose: () => void;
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
    <>
      <div
        aria-hidden
        onClick={onClose}
        className="fixed inset-0 z-40 bg-zinc-950/80 backdrop-blur-[2px]"
      />
      <div className="fixed inset-0 z-50 flex p-3 sm:p-6">
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className="flex min-h-0 w-full flex-col rounded-xl border border-zinc-700 bg-zinc-950 shadow-2xl"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-5 py-3">
            <h2 id={titleId} className="text-sm font-semibold text-zinc-100">
              {title}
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
          <JsonBlock
            text={text}
            label={title}
            className="min-h-0 flex-1 overflow-auto px-5 py-4 text-xs"
          />
        </div>
      </div>
    </>
  );
}

/** Four corners pushed outwards: the fullscreen convention. */
function GlyphExpand() {
  return (
    <svg width="11" height="11" viewBox="0 0 14 14" aria-hidden>
      <path
        d="M5.5 1.5H1.5v4M8.5 12.5h4v-4M12.5 5.5v-4h-4M1.5 8.5v4h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
