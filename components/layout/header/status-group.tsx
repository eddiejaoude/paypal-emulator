"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useOutsideClick } from "@/lib/use-outside-click";

/**
 * The header's status chips (sync, forward target, relay, MCP) behind one
 * "Status" disclosure below 1280px, inline from there up (#1206).
 *
 * With a forward target set, the chips do not fit beside the search box and
 * the sandbox switcher below about 1230px, and the bar wrapped to a second
 * row (91px instead of 56px). Collapsing only these four keeps it one 56px
 * row; the warnings and the identity (sandbox, chaos, recording) stay
 * outside.
 *
 * Why 1280 and not the 1200 the issue proposed: measured offline with an
 * unreachable target ("127.0.0.1:3985 · unreachable") and no sandbox stored,
 * the inline row is 956px wide and first fits at a 1228px viewport, so at
 * 1200 it still wrapped. 1280 is Tailwind's `xl` and leaves about 50px for a
 * longer host.
 *
 * The chips render ONCE. The panel is `hidden` while closed rather than
 * unmounted, so every chip keeps its state and its polls, and from 1280px up
 * the wrapper and the panel are `display: contents`, so the chips sit in the
 * bar exactly as they did. A second copy for small widths would double the
 * status polls e2e/header-chrome.spec.ts counts.
 *
 * A disclosure, not an ARIA menu: the chips are links, buttons and plain
 * text, not menu items.
 */

/** Where the chips fit in one row; the `xl:` classes below say the same. */
const INLINE_QUERY = "(min-width: 80rem)";

const PANEL_ID = "header-status-panel";

/**
 * The trigger's accessible name. It starts with the visible "Status" and
 * carries the visible count in the same order, so a speech-input user can say
 * what they see (#991).
 */
function statusTriggerLabel(attention: number): string {
  if (attention === 0) return "Status";
  return `Status: ${attention} ${attention === 1 ? "needs" : "need"} attention`;
}

type ReportAttention = (key: string, active: boolean) => void;

const AttentionContext = createContext<ReportAttention | null>(null);

/**
 * A chip inside the group says whether it is in a state that needs the
 * developer (red), so the collapsed trigger can say so too: collapsing must
 * not hide a failure. The sync chip's "Never synced", the forward target's
 * unreachable and unverified verdicts, and the relay's two errors report
 * here. `key` names the chip; one key counts once. Outside a StatusGroup it
 * does nothing.
 */
export function useHeaderStatusAttention(key: string, active: boolean): void {
  const report = useContext(AttentionContext);
  useEffect(() => {
    if (!report) return;
    report(key, active);
    return () => report(key, false);
  }, [report, key, active]);
}

export function StatusGroup({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [attention, setAttention] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const report = useCallback<ReportAttention>((key, active) => {
    setAttention((prev) => {
      if (prev.has(key) === active) return prev;
      const next = new Set(prev);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  useOutsideClick(wrapRef, () => setOpen(false));

  // Widening to 1280px puts the chips back inline, so an open panel has
  // nothing left to be: close it rather than keep its Escape handler aimed at
  // a trigger that is no longer shown.
  useEffect(() => {
    if (!open) return;
    const inline = window.matchMedia(INLINE_QUERY);
    function onChange() {
      if (inline.matches) setOpen(false);
    }
    inline.addEventListener("change", onChange);
    return () => inline.removeEventListener("change", onChange);
  }, [open]);

  // Escape closes the panel and gives focus back to the trigger. A chip's own
  // popover comes first: while one is open (its control reads
  // aria-expanded="true"), this Escape is that chip's, which closes its
  // popover and refocuses itself, and the next one is the panel's. The chips
  // listen on `window` in the bubble phase; this listener is a capture one,
  // which runs before every bubble listener on `window` whatever order they
  // were added in, so it always sees a chip's popover still open.
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      // Incomplete by design for the MCP chip: its popover has neither
      // aria-expanded nor an Escape of its own, so this closes the whole
      // panel over it (#1301).
      if (panelRef.current?.querySelector('[aria-expanded="true"]')) return;
      setOpen(false);
      triggerRef.current?.focus();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  // Focus moving to something outside the trigger and the panel closes it.
  // A blur to nowhere (relatedTarget null) does not: that is a chip's own
  // button disabling itself mid-action, and closing then would hide the
  // popover whose result the developer is waiting for.
  function onBlur(e: FocusEvent<HTMLDivElement>) {
    const next = e.relatedTarget;
    if (next instanceof Node && !e.currentTarget.contains(next)) {
      setOpen(false);
    }
  }

  const count = attention.size;

  return (
    <AttentionContext.Provider value={report}>
      {/* Below sm the trigger takes a line of its own, right-aligned. The
          sandbox switcher's menu is a 20rem panel anchored to the switcher's
          right edge, and on a 412px phone it only fits when the switcher
          ends its line: with Status beside it, the menu started 34px off
          screen (e2e/mobile-shell.spec.ts). */}
      <div
        ref={wrapRef}
        onBlur={onBlur}
        className="relative max-sm:flex max-sm:basis-full max-sm:justify-end xl:contents"
      >
        <Button
          ref={triggerRef}
          pill
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls={PANEL_ID}
          aria-label={statusTriggerLabel(count)}
          // h-11 below md: the 44px touch height every control in this row
          // has on a phone (search, sandbox, chaos, recording).
          className="toolbar-chip h-11 font-medium md:h-auto md:py-1.5 xl:hidden"
        >
          Status
          {count > 0 && (
            <>
              <span
                aria-hidden
                className="h-1.5 w-1.5 rounded-full bg-red-400"
              />
              {/* The leading space keeps "Status 1" two words in the text,
                  so the visible label is a substring of the name ("Status:
                  1 needs attention"); axe's label-content-name-mismatch and
                  speech input both read it that way. The flex gap is what
                  spaces it on screen. */}
              <span> {count}</span>
            </>
          )}
          <svg
            width="10"
            height="10"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden
            className={cn(open && "rotate-180")}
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
        {/* No overflow-hidden: each chip's own popover is absolutely
            positioned and has to open in full. w-max because an absolute
            box shrinks to its containing block, the trigger's width, which
            wrapped every chip label onto two lines. zinc-950 and zinc-800,
            the bar's own colors, so the chips sit on the background their
            contrast was measured against (#1134). */}
        <div
          ref={panelRef}
          id={PANEL_ID}
          role="group"
          aria-label="Status"
          className={cn(
            open
              ? "overlay-enter absolute right-0 top-full z-50 mt-2 flex w-max flex-col items-end gap-2 rounded-lg border border-zinc-800 bg-zinc-950 p-2 shadow-xl"
              : "hidden",
            "xl:contents",
          )}
        >
          {children}
        </div>
      </div>
    </AttentionContext.Provider>
  );
}
