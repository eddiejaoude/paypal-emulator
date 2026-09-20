"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { useOutsideClick } from "@/lib/use-outside-click";
import { useTimeout } from "@/lib/use-timeout";

/**
 * How long a changed figure keeps its tint before it is released (#523). The
 * motion contract's arrival window is 500-800ms, and the figure's own
 * `duration-700` is the fade out — under `prefers-reduced-motion` the same
 * tint appears and clears with no transition (`motion-reduce:transition-none`),
 * which is the static colour change the contract preserves feedback through.
 */
const CHANGED_HIGHLIGHT_MS = 1200;

interface StatCardProps {
  label: string;
  value: string;
  sub?: string;
  icon?: React.ReactNode;
  href?: string;
  /**
   * What this figure counts and what it covers. Rendered behind the card's
   * info button as its accessible description, never as a `title`: a `title`
   * is announced inconsistently, never reaches a touch device, and cannot be
   * opened from the keyboard at all (#329). A headline number with no
   * definition is how "all time" ended up over a rolling sync window (#4), so
   * every metric card on the Overview passes one — see lib/dashboard-metrics.
   */
  definition?: string;
}

/**
 * An "i" in a circle: the card's definition is behind it.
 *
 * Local rather than in components/ui/icons, which takes a glyph once two
 * features draw it — see the note at the top of that file.
 */
function IconInfo() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 7.25v3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="8" cy="5.15" r="0.9" fill="currentColor" />
    </svg>
  );
}

/**
 * The card's definition, behind a focusable button.
 *
 * The definition is ALWAYS in the accessibility tree: closed it is `sr-only`,
 * open it is the panel. One node, so `aria-describedby` never points at a
 * reference that is only there while the panel is open, and the definition is
 * never in the DOM twice.
 *
 * Keyboard contract is the header popovers' (sync indicator, tunnel toggle):
 * Escape closes and hands focus back to the trigger, an outside mousedown
 * just closes. Nothing is trapped — the panel holds text, not controls.
 *
 * The hand-back is conditional, because return-to-trigger is a MODAL's
 * promise and this is a non-modal popover. Focus that has tabbed on to the
 * next card leaves the panel behind it, and an Escape pressed from there, for
 * any reason at all, must not yank the reader back across the grid. Hence
 * both halves below: focus leaving the wrap closes the panel, and Escape
 * hands focus back only while the wrap still holds it.
 */
function StatDefinition({
  label,
  definition,
}: {
  label: string;
  definition: string;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const wrapRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useOutsideClick(wrapRef, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      // Where focus is decides whether closing owes it a home. Still inside
      // the wrap means the reader is on this card and the trigger keeps it:
      // the header popovers' contract, and what this needs the day a
      // definition carries a control of its own. Anywhere else the reader
      // moved focus themselves, and a popover does not summon it back.
      const held = wrapRef.current?.contains(document.activeElement) ?? false;
      setOpen(false);
      if (held) triggerRef.current?.focus();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    // `z-10` lifts the button over the card's link overlay, which is
    // positioned and would otherwise take the click. `-my-1` keeps the 24px
    // target from growing the label row: the row is 20px on every card, and
    // app/dashboard/loading.tsx stands in for a card at that measured height.
    <span
      ref={wrapRef}
      // Tab out and the panel goes with you: an open panel nobody is inside
      // is what turned Escape into a document-wide trap. `relatedTarget` is
      // the test for "focus left", not merely "blurred" — a mousedown on the
      // definition's own text blurs the trigger with nowhere to go (null),
      // and a reader mid-selection is still reading.
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) {
          setOpen(false);
        }
      }}
      className="relative z-10 -my-1 flex"
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-describedby={panelId}
        onClick={() => setOpen((wasOpen) => !wasOpen)}
        className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 motion-reduce:transition-none"
      >
        <IconInfo />
        <span className="sr-only">What {label} counts</span>
      </button>
      <span
        id={panelId}
        // `whitespace-pre-line`: a definition can be several paragraphs —
        // revenueTooltip joins the arithmetic per currency with blank lines.
        className={
          open
            ? "absolute top-7 right-0 z-20 w-64 rounded-lg border border-zinc-700 bg-zinc-950 p-3 text-left text-xs leading-relaxed font-normal whitespace-pre-line text-zinc-300 shadow-lg"
            : "sr-only"
        }
      >
        {definition}
      </span>
    </span>
  );
}

export function StatCard({
  label,
  value,
  sub,
  icon,
  href,
  definition,
}: StatCardProps) {
  // Changed-value feedback (#523): a `router.refresh()` re-renders the page's
  // figures in place, so this mounted card sees the new `value` as a prop
  // change. The figure flashes a tint — it does NOT count up from zero,
  // because a number tween says the figure travelled from 0 when it moved
  // from one real figure to another. The opening render never flashes:
  // the ref holds the first value, so only a later difference registers.
  const [changed, setChanged] = useState(false);
  const previousValue = useRef(value);
  const schedule = useTimeout();

  useEffect(() => {
    if (previousValue.current === value) return;
    previousValue.current = value;
    setChanged(true);
    schedule(() => setChanged(false), CHANGED_HIGHLIGHT_MS);
  }, [value, schedule]);

  return (
    <div
      // The hooks a suite needs to read one card's figure without walking the
      // DOM by position: the card is found by its label, the figure by its
      // own id. e2e/visual.spec.ts used to reach the value through
      // `../following-sibling::p[1]` because there was nothing to select
      // (#329). `data-label` and not a slug in the testid: the label is the
      // string on screen, and one card's label carries a currency in
      // brackets.
      data-testid="stat-card"
      data-label={label}
      // `focus-within` mirrors `hover` so keyboard focus on the overlay link
      // (or the definition trigger) raises the same card treatment a pointer
      // does — one choreography, both inputs, at the contract's 120-200ms
      // direct-interaction duration.
      className={cn(
        "relative rounded-lg border border-zinc-800 bg-zinc-900 p-5",
        href &&
          "transition-colors duration-150 hover:border-zinc-700 hover:bg-zinc-800/60 focus-within:border-zinc-700 focus-within:bg-zinc-800/60 motion-reduce:transition-none",
      )}
    >
      {/* The link COVERS the card rather than wrapping its contents: the
          definition button is interactive, and an interactive element inside
          an anchor is invalid HTML and unreachable for some assistive tech
          (#329). It comes first so the card's own destination is the first
          stop on the way in, with the definition after it. */}
      {href && (
        <Link
          href={href}
          className="absolute inset-0 rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
        >
          <span className="sr-only">{label}</span>
        </Link>
      )}
      <div className="flex items-center justify-between">
        <p className="text-sm text-zinc-400">{label}</p>
        {(icon || definition) && (
          <span className="flex items-center gap-1">
            {icon && <span className="text-zinc-500">{icon}</span>}
            {definition && (
              <StatDefinition label={label} definition={definition} />
            )}
          </span>
        )}
      </div>
      <p
        data-testid="stat-card-value"
        data-changed={changed ? "" : undefined}
        // `aria-live`: a refresh can move this figure while the page sits
        // open, and the tint alone carries nothing to a screen reader.
        // A changed figure gets an unmistakable local highlight without
        // animating from zero or moving the card's geometry.
        aria-live="polite"
        className={cn(
          "mt-3 -mx-2 w-fit rounded-md border border-transparent px-2 font-mono text-2xl font-semibold tracking-tight text-zinc-50 transition-[background-color,border-color,box-shadow] duration-[1200ms] motion-reduce:transition-none",
          changed &&
            "border-sky-300/70 bg-sky-500/30 shadow-[0_0_0_3px_rgb(14_165_233_/_0.15),0_0_18px_rgb(14_165_233_/_0.2)]",
        )}
      >
        {value}
      </p>
      {sub && <p className="mt-1 text-xs text-zinc-400">{sub}</p>}
    </div>
  );
}
