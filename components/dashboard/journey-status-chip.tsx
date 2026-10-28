import type { ChipState } from "@/lib/journey-model";
import { cn } from "@/lib/cn";

/**
 * The journey state chip and the four icons it shares with the trace (#543).
 *
 * Its own module because the Journeys index, which draws nothing else from
 * the journey surfaces, the shell both journey routes share, and the two
 * route surfaces (journey-detail.tsx and journey-recording.tsx) all draw the
 * chip, while the trace in components/dashboard/journey-visuals.tsx draws
 * only its icons.
 * While it lived in that 1400-line client module, a route that only drew a
 * chip shipped the whole swimlane renderer to the browser.
 *
 * No "use client": nothing here holds state or handles an event, so a Server
 * Component (the index) renders it on the server and ships no JavaScript for
 * it, and a Client Component that imports it bundles it as usual.
 */

export function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="m2.5 6 2.2 2.2L9.5 3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CrossIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="M3 3l6 6M9 3 3 9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function ClockIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <circle cx="6" cy="6" r="4.25" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M6 3.6V6l1.8 1.2"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function AbsentIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="M2 6h8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray="2 2"
      />
    </svg>
  );
}

/**
 * One state language for the whole page. Every chip on every surface (stepper
 * cell, step panel header, footer) is this object, because the previous draft
 * dressed one fact four ways: a blue clock in the checklist, an amber dashed
 * card in the trace and an amber dashed chip in the resource map all said
 * "no webhook yet".
 *
 * `waiting-later` is the one distinction the review asked for: at 2 of 6,
 * steps 3 to 6 all carried the same blue clock, so the eye had four
 * identical chips and no cue for the one PayPal Emulator is listening for. Later steps
 * keep the icon and the word and lose the colour, which keeps the four
 * honesty states four.
 *
 * Dashed means nothing was recorded. Amber means there is something to do
 * about it, blue means PayPal Emulator is still listening, red means it finished badly,
 * green appears only as a small icon. The icon and the word always travel
 * together, so no meaning rides on colour alone.
 */
const CHIP_LABELS: Record<ChipState, string> = {
  completed: "Completed",
  failed: "Failed",
  waiting: "Waiting",
  "waiting-later": "Waiting",
  "not-configured": "Not configured",
  "not-expected": "Not expected",
};

const CHIP_CLASSES: Record<ChipState, string> = {
  completed: "border-zinc-700 text-zinc-300",
  failed: "border-red-800 bg-red-950/60 text-red-200",
  waiting: "border-blue-800/70 text-blue-300",
  /* Transparent rather than absent: the border still holds the chip on the
     same baseline as its neighbours, which is what lets a stepper row of six
     cells line up. */
  /* zinc-400, not the zinc-500 this started on: zinc-500 on the zinc-950
     panel measures 4.12:1 at 12px, which axe rates a serious contrast
     failure, and it is reachable on any journey saved with later steps still
     unsettled (#444). zinc-400 measures 7.59:1 there and 6.75:1 on the
     zinc-900 stepper band, and it is still quieter than the zinc-300 a
     settled chip gets. */
  "waiting-later": "border-transparent text-zinc-400",
  "not-configured": "border-dashed border-amber-800/70 text-amber-300",
  "not-expected": "border-dashed border-zinc-700 text-zinc-400",
};

function ChipIcon({ state }: { state: ChipState }) {
  if (state === "completed") return <CheckIcon />;
  if (state === "failed") return <CrossIcon />;
  if (state === "waiting" || state === "waiting-later") return <ClockIcon />;
  return <AbsentIcon />;
}

export function StatusChip({
  state,
  label,
  className,
}: {
  state: ChipState;
  /** Overrides the state's own word: "Waiting when saved", "Incomplete". */
  label?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-0.5 text-xs font-medium leading-4",
        CHIP_CLASSES[state],
        className,
      )}
    >
      <span
        className={cn(
          "shrink-0",
          state === "completed" ? "text-green-400" : "",
        )}
      >
        <ChipIcon state={state} />
      </span>
      <span className="whitespace-nowrap">{label ?? CHIP_LABELS[state]}</span>
    </span>
  );
}
