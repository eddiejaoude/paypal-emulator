"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

/**
 * The visual vocabulary the journey surfaces share: lanes, tones, the state
 * chip, the customer's screen, and the swimlane trace itself.
 *
 * It was extracted from components/dashboard/journey-inspector-mockup.tsx when
 * the guided recording prototype for issue #444 needed the same trace live.
 * Two surfaces drawing a recorded journey with two sets of tone classes would
 * disagree about what "not observed" looks like, and the whole point of the
 * chip is that absence has one look everywhere.
 *
 * The decisions worth knowing before reading the JSX:
 *
 *   ONE ROW PER CALL. A request and its response are the same event, so a row
 *   is `label pill at the source lane -> line -> arrowhead -> status at the
 *   destination lane`. Four lanes for the same reason: the hop through Studio
 *   is a suffix on the pill rather than two extra rows.
 *
 *   ONE HEIGHT PER ROW. Rows used to be 79 to 156px tall because their content
 *   set the height, so a 192px stage showed 1.6 rows of an 841px list. A row
 *   is now exactly 52px and a waiting band 20px, which puts the longest
 *   fixture (7 rows, 2 bands) inside a 412px rows area without scrolling.
 *
 *   FOUR COLUMNS, NOT SEVEN CARDS. Time gutter 44px, the four lanes as equal
 *   columns with hairlines that run the full height of the stage, and a 192px
 *   "State after" gutter, so the resource states read down a column instead of
 *   as chips inside every card.
 *
 *   CARDS STACK, SO THEY DO NOT USE THE BUTTON BASE'S ROW FLEX. `BASE` in
 *   components/ui/button.tsx is `inline-flex items-center`, which made a
 *   pill's second line a row flex item; `truncate` then let it shrink to 0px.
 *   Every pill override therefore starts `flex flex-col items-start`, and
 *   tailwind-merge drops the base's conflicting utilities (see lib/cn.ts).
 */
export type LaneId = "customer" | "app" | "studio" | "paypal";

export type Outcome = "success" | "error" | "missing";

export type Tone = "green" | "red" | "amber" | "blue" | "zinc";

export type ExperienceState =
  "checkout" | "connecting" | "approval" | "processing" | "success" | "error";

/**
 * A state a call left behind. `voice: "api"` is PayPal's own value and stays
 * verbatim in mono caps (`CREATED`); `voice: "studio"` is Studio's word and
 * follows the house sentence case (`Not created`). `absent` marks the states
 * that record something did NOT happen, which is the one visual the review
 * asked to keep, so the row gutter and the footer chip share it.
 */
export interface ResourceTouch {
  kind: string;
  from?: string;
  to: string;
  voice: "api" | "studio";
  tone: Tone;
  absent?: boolean;
}

export interface JourneyEvent {
  id: string;
  /** Milliseconds from the start of the journey. */
  at: number;
  /** Round trip for a call; omitted for a one-sided event. */
  durationMs?: number;
  from: LaneId;
  to: LaneId;
  /** Draws the "via Studio" suffix instead of a Studio lane hop. */
  viaStudio?: boolean;
  title: string;
  /** Request line of a call. */
  request?: { method: string; path: string };
  /** Second line when there is no request: an amount, an event type. */
  detail?: string;
  /** Response status code, past the arrowhead at the destination lane. */
  status?: string;
  /** PayPal's name for the status, shown under the status when it failed. */
  statusLabel?: string;
  /** Studio's own note about the hop: "Signature verified". */
  note?: string;
  outcome: Outcome;
  summary: string;
  evidenceLabel: string;
  requestEvidence: Record<string, unknown>;
  responseEvidence?: Record<string, unknown>;
  experience: ExperienceState;
  touches?: ResourceTouch[];
}

export interface JourneyResource {
  kind: string;
  /** Absent when the resource was never created. */
  id?: string;
  /** Event this chip selects, so the footer is a way into the trace. */
  focusEvent: number;
}

export const LANES: ReadonlyArray<{ id: LaneId; label: string }> = [
  { id: "customer", label: "Customer" },
  { id: "app", label: "Your app" },
  { id: "studio", label: "Studio" },
  { id: "paypal", label: "PayPal" },
];

const LANE_INDEX: Record<LaneId, number> = {
  customer: 0,
  app: 1,
  studio: 2,
  paypal: 3,
};

/** A gap this long between events earns its own "waiting" band (see item 6). */
export const WAIT_ROW_THRESHOLD_MS = 1500;

export const TONE_CLASSES: Record<Tone, string> = {
  green: "border-green-800/70 bg-green-950/30 text-green-300",
  red: "border-red-900 bg-red-950/60 text-red-200",
  amber: "border-amber-800/70 bg-amber-950/30 text-amber-300",
  blue: "border-blue-800/70 bg-blue-950/30 text-blue-300",
  zinc: "border-zinc-700 bg-zinc-900 text-zinc-400",
};

/** Text colour for a recorded value: a status, a resource state. */
const TONE_TEXT_CLASSES: Record<Tone, string> = {
  green: "text-green-300",
  red: "text-red-300",
  amber: "text-amber-300",
  blue: "text-blue-300",
  zinc: "text-zinc-400",
};

/** Pill border for a row whose fact was recorded. */
const PILL_BORDER_CLASSES: Record<Tone, string> = {
  green: "border-zinc-700",
  red: "border-red-700",
  amber: "border-amber-800/70",
  blue: "border-blue-800/70",
  zinc: "border-zinc-700",
};

/** Pill title. Success is quiet: only its icon is green. */
const PILL_TITLE_CLASSES: Record<Tone, string> = {
  green: "text-zinc-100",
  red: "text-red-200",
  amber: "text-amber-300",
  blue: "text-blue-300",
  zinc: "text-zinc-400",
};

const ICON_CLASSES: Record<Tone, string> = {
  green: "text-green-400",
  red: "text-red-400",
  amber: "text-amber-400",
  blue: "text-blue-300",
  zinc: "text-zinc-400",
};

const LINE_CLASSES: Record<Tone, string> = {
  green: "bg-green-800/80",
  red: "bg-red-800",
  amber: "bg-amber-800",
  blue: "bg-blue-800",
  zinc: "bg-zinc-800",
};

/** The same line where nothing was recorded: dashed, never filled. */
const DASHED_LINE_CLASSES: Record<Tone, string> = {
  green: "border-green-800/80",
  red: "border-red-800",
  amber: "border-amber-800",
  blue: "border-blue-800/70",
  zinc: "border-zinc-700",
};

const DOT_CLASSES: Record<Tone, string> = {
  green: "bg-green-400",
  red: "bg-red-400",
  amber: "bg-amber-400",
  blue: "bg-blue-400",
  zinc: "bg-zinc-600",
};

const ARROW_FORWARD_CLASSES: Record<Tone, string> = {
  green: "border-l-green-700",
  red: "border-l-red-700",
  amber: "border-l-amber-700",
  blue: "border-l-blue-700",
  zinc: "border-l-zinc-700",
};

const ARROW_BACK_CLASSES: Record<Tone, string> = {
  green: "border-r-green-700",
  red: "border-r-red-700",
  amber: "border-r-amber-700",
  blue: "border-r-blue-700",
  zinc: "border-r-zinc-700",
};

export function outcomeTone(outcome: Outcome): Tone {
  if (outcome === "error") return "red";
  if (outcome === "missing") return "amber";
  return "green";
}

/**
 * The tone of the fact a row records. An absence carries its own tone from the
 * fixture, because "Studio is still listening" (blue) and "nothing is due"
 * (zinc) are two different absences and the trace has to agree with the
 * checklist about which one it is looking at.
 */
function eventTone(event: JourneyEvent): Tone {
  if (event.outcome !== "missing") return outcomeTone(event.outcome);
  return event.touches?.find((touch) => touch.absent)?.tone ?? "amber";
}

/** Sub-second in ms, then one decimal second: "84 ms", "2.4 s". */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Lane width as a percentage of the lane area: a row spans from its source
 * lane's centre to its destination lane's centre, which is what makes one row
 * read as one call.
 */
const LANE_WIDTH_PCT = 100 / LANES.length;

/**
 * Time gutter, lane area, state gutter: 52 + 4x141 + 200 = 816 at 1440. Both
 * gutters are 8px wider than the spec's 44 and 192, because neither number
 * holds the spec's own 12px rule: "640 ms" is 43px of tabular mono and
 * wrapped onto two lines at 44px, and "Webhook Received to Forwarded" was 7px
 * over a 192px gutter and truncated the kind to "Webho...", both measured.
 * The 16px comes off the lanes, where it is 4px a lane and invisible.
 */
const TRACE_COLUMNS = "grid-cols-[3.25rem_minmax(0,1fr)_12.5rem]";

/** The last state a kind was left in at or before `cursor`. */
export function latestTouch(
  events: readonly JourneyEvent[],
  kind: string,
  cursor: number,
): ResourceTouch | undefined {
  let latest: ResourceTouch | undefined;
  events.slice(0, cursor + 1).forEach((event) => {
    event.touches?.forEach((touch) => {
      if (touch.kind === kind) latest = touch;
    });
  });
  return latest;
}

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

export function PlayIcon({ playing }: { playing: boolean }) {
  return playing ? (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="M3 2v8M9 2v8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  ) : (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path d="m3 2 7 4-7 4V2Z" fill="currentColor" />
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
 * identical chips and no cue for the one Studio is listening for. Later steps
 * keep the icon and the word and lose the colour, which keeps the four
 * honesty states four.
 *
 * Dashed means nothing was recorded. Amber means there is something to do
 * about it, blue means Studio is still listening, red means it finished badly,
 * green appears only as a small icon. The icon and the word always travel
 * together, so no meaning rides on colour alone.
 */
export type ChipState =
  | "completed"
  | "failed"
  | "waiting"
  | "waiting-later"
  | "not-configured"
  | "not-expected";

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
  "waiting-later": "border-transparent text-zinc-500",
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

/**
 * One state a call left behind, as a line rather than a box: "Webhook
 * Received to Forwarded". It reads down the trace's state gutter as a column,
 * and the same line renders wherever a touch is shown outside the trace, so a
 * resource state has one look. An absence keeps a dashed underline where a
 * recorded value has none.
 */
export function ResourceStateLine({
  touch,
  className,
}: {
  touch: ResourceTouch;
  className?: string;
}) {
  const valueClass = cn(
    "shrink-0 whitespace-nowrap",
    touch.voice === "api" ? "font-mono" : "",
    TONE_TEXT_CLASSES[touch.tone],
    touch.absent ? "underline decoration-dashed underline-offset-2" : "",
  );
  return (
    <span
      className={cn(
        "flex w-full min-w-0 items-center justify-end gap-1 text-xs leading-4",
        className,
      )}
    >
      {/* The kind is the part that truncates, because the title beside the row
          repeats it and the value is the fact. */}
      <span className="min-w-0 truncate text-zinc-400">{touch.kind}</span>
      {touch.from ? (
        <span className={valueClass}>
          {touch.from}
          {/* The arrow is the one glyph that is not a recorded value, so it is
              not mono: three mono cells for " -> " cost 22px of a 168px
              gutter, which is what truncated "Order" to "Or...". */}
          <span aria-hidden className="mx-0.5 font-sans">
            &rarr;
          </span>
          <span className="sr-only"> to </span>
          {touch.to}
        </span>
      ) : (
        <span className={valueClass}>{touch.to}</span>
      )}
    </span>
  );
}

/**
 * A tablist that behaves like one: roving tabindex, arrow keys, Home and End,
 * and every tab pointing at the panel it controls. The first draft used
 * `role="tab"` with no `aria-controls` and no `role="tabpanel"` anywhere,
 * which announces tabs that control nothing.
 */
export function TabStrip<T extends string>({
  items,
  value,
  onChange,
  label,
  describedById,
  panelId,
  className,
  tabClassName,
  disabled = false,
}: {
  items: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  label: string;
  /** Element holding the sentence that explains the tabs, where showing it
      would add a line of visible chrome the layout cannot spare. */
  describedById?: string;
  panelId: string;
  className?: string;
  tabClassName: (selected: boolean) => string;
  /** True where the tabs would rewrite something that is no longer live: a
      saved recording session, for one. */
  disabled?: boolean;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const index = items.findIndex((item) => item.value === value);

  function move(next: number) {
    if (disabled) return;
    const target = items[(next + items.length) % items.length];
    if (!target) return;
    onChange(target.value);
    refs.current[(next + items.length) % items.length]?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      aria-describedby={describedById}
      className={className}
    >
      {items.map((item, itemIndex) => {
        const selected = item.value === value;
        return (
          <Button
            key={item.value}
            ref={(node) => {
              refs.current[itemIndex] = node;
            }}
            variant="ghost"
            size="none"
            role="tab"
            id={`${panelId}-tab-${item.value}`}
            aria-selected={selected}
            aria-controls={panelId}
            tabIndex={selected ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(item.value)}
            onKeyDown={(event) => {
              const next =
                event.key === "ArrowRight" || event.key === "ArrowDown"
                  ? index + 1
                  : event.key === "ArrowLeft" || event.key === "ArrowUp"
                    ? index - 1
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? items.length - 1
                        : null;
              if (next === null) return;
              event.preventDefault();
              move(next);
            }}
            className={tabClassName(selected)}
          >
            {item.label}
          </Button>
        );
      })}
    </div>
  );
}

/**
 * The customer's screen as a phone, capped to its content. It used to be a
 * browser frame stretched to the trace's height: 985px of column for 348px of
 * content at 1440x900, measured. It is cut from the live recording page and
 * kept on the saved page, where it is the only way to see the buyer's screen.
 */
export function Storefront({ state }: { state: ExperienceState }) {
  const isFailure = state === "error";
  const isSuccess = state === "success";
  const isApproval = state === "approval";
  const isBusy = state === "connecting" || state === "processing";

  return (
    <section
      aria-labelledby="experience-title"
      className="rounded-lg border border-zinc-800 bg-zinc-950 p-3"
    >
      <h2 id="experience-title" className="text-sm font-semibold text-zinc-100">
        Customer experience
      </h2>
      <p className="mt-0.5 text-xs text-zinc-400">
        The buyer&apos;s screen at this event
      </p>
      <div className="mx-auto mt-3 w-full max-w-52 rounded-[1.6rem] border-2 border-zinc-800 bg-zinc-900 p-1.5 shadow-xl shadow-black/30">
        <div className="flex items-center justify-center rounded-t-[1.2rem] bg-zinc-950 px-3 pt-2">
          <span className="truncate rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
            northstar.example
          </span>
        </div>
        <div
          key={state}
          className="animate-journey-shift rounded-b-[1.2rem] bg-zinc-950 px-3 pb-4 pt-3 motion-reduce:animate-none"
        >
          {isApproval ? (
            <div className="rounded-lg border border-blue-900/60 bg-blue-950/20 p-3 text-center">
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full border border-blue-800 bg-blue-950 text-xs font-bold text-blue-300">
                P
              </div>
              <p className="mt-2 text-xs font-semibold text-zinc-100">
                Approve $84.00 USD
              </p>
              <p className="mt-1 text-xs leading-4 text-zinc-400">
                PayPal is asking the buyer to approve this order.
              </p>
              {/* blue-600, not blue-500: white on blue-500 measures 3.7:1 and
                  axe reports it as a serious contrast failure even in a mock
                  storefront. */}
              <div className="mt-3 rounded-md bg-blue-600 px-3 py-2 text-xs font-semibold text-white">
                Approve and continue
              </div>
            </div>
          ) : isSuccess ? (
            <div className="py-4 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-green-700 bg-green-950/40 text-green-300">
                <CheckIcon />
              </div>
              <p className="mt-3 text-sm font-semibold text-zinc-50">
                Payment confirmed
              </p>
              <p className="mt-1 text-xs leading-4 text-zinc-400">
                The receipt is on its way.
              </p>
              <p className="mt-3 text-base font-semibold text-zinc-100">
                $84.00
              </p>
            </div>
          ) : isFailure ? (
            <div className="py-4 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-red-800 bg-red-950/40 text-red-300">
                <CrossIcon />
              </div>
              <p className="mt-3 text-sm font-semibold text-zinc-50">
                Payment could not complete
              </p>
              <p className="mt-1 text-xs leading-4 text-zinc-400">
                The order was already captured. No second charge was made.
              </p>
              <div className="mt-3 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200">
                Return to order
              </div>
            </div>
          ) : (
            <>
              <div className="flex gap-2.5">
                <div className="h-14 w-11 flex-shrink-0 rounded-lg border border-violet-800/40 bg-gradient-to-br from-violet-900/70 to-blue-950" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-zinc-100">
                    Trail shell jacket
                  </p>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    Midnight · Medium
                  </p>
                  <p className="mt-1 text-xs font-semibold text-zinc-200">
                    $84.00
                  </p>
                </div>
              </div>
              <div className="mt-3 flex justify-between border-t border-zinc-800 pt-3 text-xs">
                <span className="font-medium text-zinc-400">Total</span>
                <span className="font-semibold text-zinc-100">$84.00</span>
              </div>
              <div
                className={cn(
                  "mt-3 rounded-md px-3 py-2 text-center text-xs font-semibold",
                  isBusy
                    ? "border border-blue-800/60 bg-blue-950/30 text-blue-300"
                    : "bg-blue-600 text-white",
                )}
              >
                {isBusy ? "Connecting securely..." : "Pay with PayPal"}
              </div>
              {isBusy ? (
                <p className="mt-2 text-center text-xs text-zinc-400">
                  The customer is waiting while the trace runs.
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * One 52px row per event: the label pill anchored at the source lane, the line
 * and arrowhead across the lanes it crossed, the status unboxed past the
 * arrowhead, and the states it left behind in the right-hand gutter.
 */
function EventRow({
  event,
  index,
  cursor,
  playing,
  selected,
  onSelect,
  waitMs,
}: {
  event: JourneyEvent;
  index: number;
  cursor: number;
  playing: boolean;
  selected: boolean;
  onSelect: () => void;
  /** Idle time before this event, rendered as a band above it. */
  waitMs: number;
}) {
  const from = LANE_INDEX[event.from];
  const to = LANE_INDEX[event.to];
  const forward = to >= from;
  const self = to === from;
  const left = (Math.min(from, to) + 0.5) * LANE_WIDTH_PCT;
  const right = (Math.max(from, to) + 0.5) * LANE_WIDTH_PCT;
  const reached = index <= cursor;
  /* The fact's own tone drives the icon; the displayed tone greys out until
     the cursor reaches the row, so replay reads as "not yet" rather than
     "recorded". */
  const factTone = eventTone(event);
  const tone = reached ? factTone : "zinc";
  const absent = event.outcome === "missing";
  const failed = event.outcome === "error";
  const traveling = playing && index === cursor;
  /* The pill is a summary: a long path keeps its method and its last segment
     ("POST /.../capture") because the full one needs 330px at 12px mono and a
     two-lane span is 290px wide at 1440. The whole path is on the pill's
     accessible name and in the evidence panel. */
  const segments = event.request?.path.split("/").filter(Boolean) ?? [];
  const shortPath =
    segments.length > 3
      ? `/.../${segments.at(-1)}`
      : (event.request?.path ?? "");
  const secondLine = event.request
    ? `${event.request.method} ${shortPath}`
    : (event.detail ?? event.note);
  /* Anchored on the source lane and grown toward the destination, exactly as
     far as its own content needs: at least the span between the two lane
     centres, at most the lane area it has left, and `fit-content` in between.
     A fixed floor is what produced both defects here. At 19rem a two-lane hop
     clipped "POST /v2/checkout/orders" by 14px; at 22rem every row overhung
     its lane by another 47px whether it needed the room or not, and the
     arrowhead is the thing that says where the call landed. The cap is also
     what keeps the trace off a horizontal scrollbar: a self call in the
     PayPal lane starts at 87.5% and can only claim what is left of the row.
     A reverse row (a webhook arriving from PayPal) anchors its RIGHT edge on
     the source lane, which an auto left margin does and a percentage right
     margin does not once the width is content-sized. */
  const span = {
    minWidth: `${right - left}%`,
    maxWidth: forward ? `calc(100% - ${left}%)` : `${right}%`,
    width: "fit-content",
    marginLeft: forward ? `${left}%` : "auto",
    marginRight: forward ? undefined : `calc(100% - ${right}%)`,
  };
  /* Selecting a step on the recording page focuses the row that settled it,
     and that row can be outside the trace's own scroller. Scroll the scroller
     and nothing else: scrollIntoView would also move whichever page container
     the trace happens to sit in, which is a jump the developer did not ask
     for. */
  const rowRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    const row = rowRef.current;
    if (!selected || !row) return;
    const stage = row.closest<HTMLElement>("[data-trace-stage]");
    if (!stage) return;
    const rowBox = row.getBoundingClientRect();
    const stageBox = stage.getBoundingClientRect();
    if (rowBox.top < stageBox.top) {
      stage.scrollTop += rowBox.top - stageBox.top;
    } else if (rowBox.bottom > stageBox.bottom) {
      stage.scrollTop += rowBox.bottom - stageBox.bottom;
    }
  }, [selected]);

  return (
    <li ref={rowRef}>
      {/* The wait belongs to the event that waited, so it lives inside this
          list item: an `<ol>` whose children are not all list items is an
          accessibility violation, and a separate row was one. */}
      {waitMs >= WAIT_ROW_THRESHOLD_MS ? (
        <div className={cn("grid", TRACE_COLUMNS, reached ? "" : "opacity-40")}>
          <div />
          <div className="flex h-5 items-center gap-2 px-3">
            <span
              aria-hidden
              className="h-0 flex-1 border-t border-dashed border-zinc-800"
            />
            <span className="whitespace-nowrap text-xs leading-4 tabular-nums text-zinc-400">
              waiting {formatElapsed(waitMs)}
            </span>
            <span
              aria-hidden
              className="h-0 flex-1 border-t border-dashed border-zinc-800"
            />
          </div>
          <div />
        </div>
      ) : null}
      <div
        className={cn(
          "grid h-[52px]",
          TRACE_COLUMNS,
          reached ? "" : "opacity-40",
          selected
            ? "bg-zinc-900"
            : failed && reached
              ? "bg-red-950/20 hover:bg-red-950/30"
              : "hover:bg-zinc-900/60",
        )}
      >
        <div className="relative flex items-center justify-end pr-1.5 font-mono text-xs tabular-nums text-zinc-400">
          {/* The same marker as the stepper's selected cell. */}
          {selected ? (
            <span
              aria-hidden
              className="absolute inset-y-0 left-0 w-0.5 bg-blue-500"
            />
          ) : null}
          {formatElapsed(event.at)}
        </div>
        <div className="relative py-1.5">
          <div
            className={cn(
              "relative flex h-10 items-center gap-1.5",
              forward ? "" : "flex-row-reverse",
            )}
            style={span}
          >
            <span
              aria-hidden
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                DOT_CLASSES[tone],
              )}
            />
            <Button
              variant="ghost"
              size="none"
              onClick={onSelect}
              aria-pressed={selected}
              aria-label={[
                event.title,
                event.viaStudio ? "via Studio" : "",
                event.request
                  ? `${event.request.method} ${event.request.path}`
                  : event.detail,
                event.status
                  ? `status ${event.status} ${event.statusLabel ?? ""}`
                  : "",
                `at ${formatElapsed(event.at)}`,
              ]
                .filter(Boolean)
                .join(", ")}
              className={cn(
                "flex h-10 min-w-0 max-w-72 flex-1 flex-col items-start justify-center gap-0 rounded-md border bg-zinc-950 px-2 py-1 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                absent ? "border-dashed" : "",
                selected
                  ? "border-blue-500"
                  : cn(PILL_BORDER_CLASSES[tone], "hover:border-zinc-600"),
              )}
            >
              <span className="flex w-full min-w-0 items-center gap-1.5 text-xs font-semibold leading-[15px]">
                <span className={cn("shrink-0", ICON_CLASSES[tone])}>
                  {failed ? (
                    <CrossIcon />
                  ) : absent ? (
                    factTone === "blue" ? (
                      <ClockIcon />
                    ) : (
                      <AbsentIcon />
                    )
                  ) : (
                    <CheckIcon />
                  )}
                </span>
                {/* The title never shrinks. */}
                <span
                  className={cn(
                    "max-w-full shrink-0 truncate",
                    PILL_TITLE_CLASSES[tone],
                  )}
                >
                  {event.title}
                </span>
                {/* A failed call spends its row on the status label: 144px of
                    "UNPROCESSABLE_ENTITY" out of the 351px the app lane has,
                    which leaves 20px of the pill for this suffix and renders
                    it as a bare ellipsis, measured. The Studio hop is still
                    in the row's accessible name, in the step panel and in the
                    lanes the row visibly crosses, and a clipped status label
                    is the defect this review item was about. */}
                {/* zinc-400, not zinc-500: the hop through Studio carries
                    meaning, and zinc-500 on this card measures about 4:1,
                    which axe reports as a serious contrast failure. */}
                {event.viaStudio && !(failed && event.statusLabel) ? (
                  <span className="min-w-0 truncate font-normal text-zinc-400">
                    via Studio
                  </span>
                ) : null}
              </span>
              {secondLine ? (
                <span className="w-full truncate font-mono text-xs leading-[15px] text-zinc-400">
                  {secondLine}
                </span>
              ) : null}
            </Button>
            <span
              className={cn(
                "relative flex shrink-0 items-center",
                self ? "w-6" : "w-8",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "h-px w-full",
                  absent
                    ? cn(
                        "border-t border-dashed bg-transparent",
                        DASHED_LINE_CLASSES[tone],
                      )
                    : LINE_CLASSES[tone],
                )}
              />
              {traveling ? (
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full motion-reduce:hidden",
                    DOT_CLASSES[factTone],
                    forward
                      ? "animate-journey-travel"
                      : "animate-journey-travel-back",
                  )}
                />
              ) : null}
              <span
                aria-hidden
                className={cn(
                  "absolute top-1/2 h-0 w-0 -translate-y-1/2 border-y-[3px] border-y-transparent",
                  forward
                    ? cn("right-0 border-l-4", ARROW_FORWARD_CLASSES[tone])
                    : cn("left-0 border-r-4", ARROW_BACK_CLASSES[tone]),
                )}
              />
            </span>
            {event.status ? (
              <span className="flex shrink-0 flex-col justify-center">
                <span
                  className={cn(
                    "whitespace-nowrap font-mono text-xs font-semibold leading-4 tabular-nums",
                    TONE_TEXT_CLASSES[tone],
                  )}
                >
                  {event.status}
                  {event.durationMs ? (
                    <span className="ml-1.5 font-normal text-zinc-400">
                      {formatElapsed(event.durationMs)}
                    </span>
                  ) : null}
                </span>
                {/* Never truncated: a clipped "422 UNPROCESSABLE_ENT..." is
                    the defect this review item was about. */}
                {failed && event.statusLabel ? (
                  <span className="whitespace-nowrap font-mono text-xs leading-4 text-red-300">
                    {event.statusLabel}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-col justify-center overflow-hidden pl-2 pr-3">
          {event.touches?.map((touch) => (
            <ResourceStateLine
              key={`${touch.kind}:${touch.to}`}
              touch={touch}
            />
          ))}
        </div>
      </div>
    </li>
  );
}

/**
 * The trace, and the only region on the page allowed to look lifted: 1px
 * zinc-700 where every other panel keeps zinc-800, and a zinc-900 header band.
 * Nine identically boxed regions were what made the page read as a grid of
 * equals with no primary (review item 3).
 */
export function JourneyTrace({
  events,
  cursor,
  playing,
  selectedIndex,
  selectedKinds,
  onSelect,
  resources,
  onSelectResource,
  caption = "Matched on explicit request, response, resource, webhook and handler values only.",
  emptyLabel,
  controls,
  stageClassName = "h-[412px]",
}: {
  events: readonly JourneyEvent[];
  cursor: number;
  playing: boolean;
  selectedIndex: number;
  /** Resource kinds the selected event changed: they get the blue underline. */
  selectedKinds: ReadonlySet<string>;
  onSelect: (index: number) => void;
  resources: readonly JourneyResource[];
  onSelectResource: (focusEvent: number) => void;
  caption?: string;
  /** What a trace with no events yet is waiting for. */
  emptyLabel?: string;
  /** Playback controls for a finished recording, at the header's right end. */
  controls?: ReactNode;
  /** Height of the rows scroller. 412px keeps the whole panel at 504px:
      32 header + 24 lane header + 412 rows + 36 footer. */
  stageClassName?: string;
}) {
  return (
    <section
      aria-labelledby="trace-title"
      className="@container flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950"
    >
      <div className="flex min-h-8 shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-3">
        <h2
          id="trace-title"
          className="shrink-0 text-sm font-semibold text-zinc-100"
        >
          Integration trace
        </h2>
        <p className="min-w-0 flex-1 truncate text-xs text-zinc-400">
          {caption}
        </p>
        {controls ? (
          <div className="flex shrink-0 items-center gap-1">{controls}</div>
        ) : null}
      </div>
      {/* The legend for where the dots and arrowheads land. */}
      <div
        className={cn(
          "grid shrink-0 border-b border-zinc-800 bg-zinc-900/30",
          TRACE_COLUMNS,
        )}
      >
        <div />
        <div className="grid grid-cols-4">
          {LANES.map((lane) => (
            <div
              key={lane.id}
              className="flex h-6 items-center justify-center border-l border-zinc-800 text-xs font-medium text-zinc-400 first:border-l-0"
            >
              {lane.label}
            </div>
          ))}
        </div>
        <div className="flex h-6 items-center justify-end border-l border-zinc-800 px-3 text-xs font-medium text-zinc-400">
          State after
        </div>
      </div>
      {/* The rows scroll here and only here. */}
      <div
        data-trace-stage
        className={cn("relative min-w-0 overflow-y-auto", stageClassName)}
      >
        {/* min-h-full, so the lane hairlines run the full height of the stage
            whether the rows are shorter than it or scrolled inside it. Per-row
            borders left the lanes as 52px dashes of ink. */}
        <div className="relative min-h-full">
          <div
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-0 grid",
              TRACE_COLUMNS,
            )}
          >
            <div />
            <div className="grid grid-cols-4">
              {LANES.map((lane) => (
                <div
                  key={lane.id}
                  className="border-l border-zinc-800/60 first:border-l-0"
                />
              ))}
            </div>
            <div className="border-l border-zinc-800/60" />
          </div>
          <ol aria-label="Recorded journey events" className="relative">
            {events.map((event, index) => {
              const previous = events[index - 1];
              return (
                <EventRow
                  key={event.id}
                  event={event}
                  index={index}
                  cursor={cursor}
                  playing={playing}
                  selected={selectedIndex === index}
                  onSelect={() => onSelect(index)}
                  waitMs={
                    previous
                      ? event.at - (previous.at + (previous.durationMs ?? 0))
                      : 0
                  }
                />
              );
            })}
          </ol>
          {events.length === 0 && emptyLabel ? (
            <p className="absolute inset-x-0 top-1/3 mx-auto max-w-md px-6 text-center text-[13px] leading-5 text-zinc-400">
              {emptyLabel}
            </p>
          ) : null}
        </div>
      </div>
      {/* "State now": the resource map as one line of chips. Three stacked
          cards said the same thing in 309px of column. */}
      <div className="flex min-h-9 shrink-0 items-center gap-2 border-t border-zinc-800 bg-zinc-900/50 px-3 py-1">
        <span className="flex shrink-0 items-baseline gap-2">
          <span className="text-xs font-medium text-zinc-400">State now</span>
          {/* The full claim is in the header caption; this restates it where
              the chips leave room for it, which is the 1600 layout. */}
          <span className="hidden text-xs text-zinc-500 @[58rem]:inline">
            linked by explicit id only
          </span>
        </span>
        {/* One row at 36px whenever the chips fit, which is every recorded
            journey in this prototype. Three unobserved chips ("No id recorded
            · Not observed yet" three times) and the 17-character ids of the
            example journeys need 796px of the 725px this footer has at 1440,
            so they wrap onto a second line rather than clip: `justify-end`
            overflows to the LEFT, and the chips painted over "State now",
            measured. `overflow-hidden` and the truncating id are the last
            resort under that, for a window narrower than the layout supports. */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 overflow-hidden">
          {resources.map((resource) => {
            const touch = latestTouch(events, resource.kind, cursor);
            const changed = selectedKinds.has(resource.kind);
            return (
              <Button
                key={resource.kind}
                variant="ghost"
                size="none"
                onClick={() => onSelectResource(resource.focusEvent)}
                className={cn(
                  "relative flex min-w-0 items-center gap-1.5 rounded border px-2 py-0.5 text-xs leading-4 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                  touch
                    ? "border-zinc-700 hover:border-zinc-600"
                    : "border-dashed border-zinc-700",
                )}
              >
                <span className="shrink-0 text-zinc-400">{resource.kind}</span>
                {/* An id shown for a resource nothing has touched yet
                    contradicts "linked by explicit id only": the id is only
                    known once recorded evidence names it. The id is the part
                    that gives way when the footer is tight, because the kind
                    and the state are words the developer reads and the whole
                    id is in the step panel's evidence table. */}
                {touch && resource.id ? (
                  <span className="min-w-0 truncate font-mono text-zinc-300">
                    {resource.id}
                  </span>
                ) : (
                  <span className="shrink-0 text-zinc-400">No id recorded</span>
                )}
                {/* The spec writes the unobserved chip as "No id recorded ·
                    Not observed yet", and only there does the dot earn its
                    14px: with it on every chip, "ORD-8F3K2P" lost 3px to an
                    ellipsis in the rejected recording, measured. An observed
                    chip already separates its id from its state with the
                    state's own icon. */}
                {touch ? null : (
                  <span aria-hidden className="shrink-0 text-zinc-600">
                    ·
                  </span>
                )}
                {touch ? (
                  <span
                    className={cn(
                      "flex shrink-0 items-center gap-1 whitespace-nowrap",
                      touch.voice === "api" ? "font-mono" : "",
                      TONE_TEXT_CLASSES[touch.tone],
                      touch.absent
                        ? "underline decoration-dashed underline-offset-2"
                        : "",
                    )}
                  >
                    <span className="shrink-0">
                      {touch.absent ? (
                        touch.tone === "blue" ? (
                          <ClockIcon />
                        ) : (
                          <AbsentIcon />
                        )
                      ) : touch.tone === "red" ? (
                        <CrossIcon />
                      ) : (
                        <CheckIcon />
                      )}
                    </span>
                    {touch.to}
                  </span>
                ) : (
                  <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-zinc-400">
                    <span className="shrink-0">
                      <AbsentIcon />
                    </span>
                    Not observed yet
                  </span>
                )}
                {changed ? (
                  <span
                    aria-hidden
                    className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-500"
                  />
                ) : null}
                <span className="sr-only">
                  {changed
                    ? ", changed by the selected event"
                    : ", select the event that changed it"}
                </span>
              </Button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
