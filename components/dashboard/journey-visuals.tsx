"use client";

import { useEffect, useRef, useState } from "react";
import type {
  ChipState,
  ExperienceState,
  JourneyEvent,
  JourneyResource,
  LaneId,
  Outcome,
  RecordedMoney,
  ResourceTouch,
  Tone,
} from "@/lib/journey-model";
import { formatMoney } from "@/lib/journey-model";
import { Button } from "@/components/ui/button";
import { RovingRow, RovingRowsProvider } from "@/components/ui/roving-rows";
import { cn } from "@/lib/cn";

/**
 * The visual vocabulary the journey surfaces share: lanes, tones, the state
 * chip, the customer's screen, and the swimlane trace itself.
 *
 * The shapes it draws are NOT defined here: lib/journey-model.ts owns the
 * trace vocabulary (LaneId, Outcome, Tone, ExperienceState, ResourceTouch,
 * JourneyEvent, JourneyResource), because the projection that mints an event
 * and the component that paints it must not hold two definitions of one.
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
 *   recorded trace inside a 412px rows area without scrolling.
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
/**
 * The word for each lane. One map, because the lane header paints it and the
 * table equivalent below has to print the same word for the same actor.
 */
const LANE_LABELS: Record<LaneId, string> = {
  customer: "Customer",
  app: "Your app",
  studio: "Studio",
  paypal: "PayPal",
};

const LANE_ORDER: readonly LaneId[] = ["customer", "app", "studio", "paypal"];

export const LANES: ReadonlyArray<{ id: LaneId; label: string }> =
  LANE_ORDER.map((id) => ({ id, label: LANE_LABELS[id] }));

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
 * The tone of the fact a row records. An absence carries its own tone from
 * the projection, because "Studio is still listening" (blue) and "nothing is
 * due" (zinc) are two different absences and the trace has to agree with the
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
 * What a call that shares a `PayPal-Request-Id` with another recorded call
 * says about itself.
 *
 * That header is an idempotency key, so the pair is ONE operation and its
 * retry rather than two operations, and a trace that draws two rows and says
 * nothing lets a developer read a retried capture as a second charge. #283
 * stored the header for exactly this pair (#356).
 *
 * One sentence, three surfaces: the lane row's own band, the table
 * equivalent's detail cell, and the evidence drawer's field. The count is
 * words rather than a tint, because a fact carried by colour alone is not
 * carried at all.
 */
export function retryNote(
  shares: NonNullable<JourneyEvent["sharesRequestId"]>,
): string {
  return `Attempt ${shares.attempt} of ${shares.of} of one idempotent request`;
}

/**
 * A row's accessible name: the recorded facts in the order the row draws
 * them. The pill paints a summary rather than the facts (a truncated path, a
 * "via Studio" suffix it drops when a status label needs the room), so the
 * name has always carried the whole of each one.
 *
 * One function rather than one per presentation: the lane row and the table
 * row below name the same recorded call, and two names for one call is two
 * things to keep in agreement (#356).
 */
function eventLabel(event: JourneyEvent): string {
  return [
    event.title,
    event.viaStudio ? "via Studio" : "",
    event.request
      ? `${event.request.method} ${event.request.path}`
      : event.detail,
    event.status ? `status ${event.status} ${event.statusLabel ?? ""}` : "",
    event.sharesRequestId
      ? `${retryNote(event.sharesRequestId)}, PayPal-Request-Id ${event.sharesRequestId.requestId}`
      : "",
    `at ${formatElapsed(event.at)}`,
  ]
    .filter(Boolean)
    .join(", ");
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

/** The last state a recorded call left a resource kind in. */
export function latestTouch(
  events: readonly JourneyEvent[],
  kind: string,
): ResourceTouch | undefined {
  let latest: ResourceTouch | undefined;
  events.forEach((event) => {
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
 * The customer's screen as a phone, capped to its content. It used to be a
 * browser frame stretched to the trace's height: 985px of column for 348px of
 * content at 1440x900, measured. It is cut from the live recording page and
 * kept on the saved page, where it is the only way to see the buyer's screen.
 *
 * Every figure it shows is a recorded one: the amount is the one this
 * journey's own create order named, and `formatMoney` prints "unknown" where
 * no recorded body did rather than a fabricated price. The address bar carries
 * the order id instead of an invented storefront, so the panel names its
 * record like every other surface on the page.
 */
export function Storefront({
  state,
  amount,
  orderId,
  stageLabel,
}: {
  state: ExperienceState;
  amount?: RecordedMoney;
  orderId?: string;
  /** Which selected guide step this projection belongs to. */
  stageLabel?: string;
}) {
  const isFailure = state === "error";
  const isSuccess = state === "success";
  const isApproval = state === "approval";
  const isBusy = state === "connecting" || state === "processing";
  const total = formatMoney(amount);

  return (
    <section
      aria-labelledby="experience-title"
      className="rounded-lg border border-zinc-800 bg-zinc-950 p-3"
    >
      <h2 id="experience-title" className="text-sm font-semibold text-zinc-100">
        Customer experience
      </h2>
      <p className="mt-0.5 text-xs text-zinc-400">
        {stageLabel ?? "What the buyer sees at this stage"}
      </p>
      <div className="mx-auto mt-3 w-full max-w-52 rounded-[1.6rem] border-2 border-zinc-800 bg-zinc-900 p-1.5 shadow-xl shadow-black/30">
        <div className="flex items-center justify-center rounded-t-[1.2rem] bg-zinc-950 px-3 pt-2">
          {/* The order id, not a storefront hostname: the panel shows the
              record it is about, and where no order id is known it names the
              surface plainly rather than inventing a domain. */}
          <span className="truncate rounded bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400">
            {orderId ?? "Checkout"}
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
                Approve {total}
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
                {total}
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
              {/* One line, the recorded order total: the product image, name
                  and price that used to sit here were invented, and this
                  surface's whole claim is that it names its record. */}
              <div className="flex items-baseline justify-between text-xs">
                <span className="font-medium text-zinc-400">Order total</span>
                <span className="font-semibold text-zinc-100">{total}</span>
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
 * Scroll the trace's own scroller so `row` sits inside it, and move nothing
 * else: `scrollIntoView` would also move whichever page container the trace
 * happens to sit in, which is a jump the developer did not ask for.
 *
 * Both presentations need it. Selecting a step on the recording page focuses
 * the row that settled it, and that row can be outside the scroller whether
 * the rows are drawn as lanes or as the table equivalent.
 */
function revealInStage(row: HTMLElement): void {
  const stage = row.closest<HTMLElement>("[data-trace-stage]");
  if (!stage) return;
  const rowBox = row.getBoundingClientRect();
  const stageBox = stage.getBoundingClientRect();
  if (rowBox.top < stageBox.top) {
    stage.scrollTop += rowBox.top - stageBox.top;
  } else if (rowBox.bottom > stageBox.bottom) {
    stage.scrollTop += rowBox.bottom - stageBox.bottom;
  }
}

/**
 * One 52px row per event: the label pill anchored at the source lane, the line
 * and arrowhead across the lanes it crossed, the status unboxed past the
 * arrowhead, and the states it left behind in the right-hand gutter.
 */
function EventRow({
  event,
  selected,
  onSelect,
  waitMs,
}: {
  event: JourneyEvent;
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
  /* Every row a journey holds was recorded, so every row is drawn in the
     tone of the fact it records. The prototype greyed rows a replay cursor
     had not reached yet; a recording has no cursor, and a row that exists is
     a thing that happened. */
  const tone = eventTone(event);
  const absent = event.outcome === "missing";
  const failed = event.outcome === "error";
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
  const rowRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    const row = rowRef.current;
    if (selected && row) revealInStage(row);
  }, [selected]);

  return (
    <li ref={rowRef}>
      {/* The wait belongs to the event that waited, so it lives inside this
          list item: an `<ol>` whose children are not all list items is an
          accessibility violation, and a separate row was one. */}
      {waitMs >= WAIT_ROW_THRESHOLD_MS ? (
        <div className={cn("grid", TRACE_COLUMNS)}>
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
      {/* The retry belongs to the attempt that retried, so it reads in that
          attempt's own list item, exactly as the waiting band above belongs
          to the event that waited. A band rather than another line inside
          the pill or the status area: the row is a fixed 52px, the status
          area already stacks a code and a status label in its 40px, and a
          third line there overlaps the row below it (measured). The text is
          left aligned with the dashes trailing it, so it reads as a caption
          on the row beneath rather than as a symmetric gap marker. */}
      {event.sharesRequestId ? (
        <div className={cn("grid", TRACE_COLUMNS)}>
          <div />
          <div className="flex h-5 items-center gap-2 px-3">
            <span className="whitespace-nowrap text-xs leading-4 text-zinc-400">
              {retryNote(event.sharesRequestId)}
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
          selected
            ? "bg-zinc-900"
            : failed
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
              /* aria-current, not aria-pressed: the pills are a single-
                 selection group, and aria-pressed announced every unselected
                 row as an independent toggle that is "not pressed". Named only
                 on the selected pill, like the resource chips and the table
                 row's ", selected". */
              {...(selected ? { "aria-current": "true" } : {})}
              aria-label={eventLabel(event)}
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
                    tone === "blue" ? (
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
 * The id the disclosure's `aria-controls` names, fixed like the "trace-title"
 * beside it: one trace to a page.
 */
const TRACE_TABLE_ID = "trace-table";

/** The columns, in the order a lane row carries the same facts. */
const TRACE_TABLE_COLUMNS = [
  "Event",
  "From",
  "To",
  "Time",
  "Detail",
  "Status",
  "State after",
] as const;

/**
 * What a cell says where the row recorded nothing. The lane row leaves that
 * space empty, which a table cannot: an empty cell is announced as "blank",
 * and a dash is worse than blank because it reads as nothing at all.
 */
const NOTHING_RECORDED = "None recorded";

const TRACE_CELL =
  "border-b border-zinc-900 px-2 py-1.5 align-top text-xs text-zinc-300";

/**
 * One row of the table equivalent, carrying the same recorded facts the lane
 * row paints: the time gutter, the lanes the line crosses, the pill's second
 * line, the status past the arrowhead and the state gutter.
 *
 * The path is the WHOLE path here. That is not a fact the table invents: the
 * pill shortens it to "/.../capture" because 330px of mono does not fit a
 * 290px two-lane span, and its accessible name has always said all of it.
 */
function TraceTableRow({
  event,
  index,
  selected,
  onSelect,
  waitMs,
}: {
  event: JourneyEvent;
  index: number;
  selected: boolean;
  onSelect: (index: number) => void;
  waitMs: number;
}) {
  const detail = event.request
    ? `${event.request.method} ${event.request.path}`
    : (event.detail ?? event.note ?? NOTHING_RECORDED);
  const status = event.status
    ? [
        event.status,
        event.statusLabel ?? "",
        event.durationMs ? formatElapsed(event.durationMs) : "",
      ]
        .filter(Boolean)
        .join(" ")
    : NOTHING_RECORDED;
  /* The waiting band belongs to the event that waited, so it reads in that
     event's own time cell rather than as a row of its own. */
  const time =
    waitMs >= WAIT_ROW_THRESHOLD_MS
      ? `${formatElapsed(event.at)}, after waiting ${formatElapsed(waitMs)}`
      : formatElapsed(event.at);

  return (
    <RovingRow
      index={index}
      onOpen={() => onSelect(index)}
      /* The name the lane row already has, plus the state the lane row keeps
         in aria-pressed: a <tr> has nowhere to put that, and a word in the
         name is what the footer's resource chips do for the same reason. */
      label={selected ? `${eventLabel(event)}, selected` : eventLabel(event)}
      className={selected ? "bg-zinc-900" : "hover:bg-zinc-900/60"}
    >
      <th
        scope="row"
        className={cn(
          TRACE_CELL,
          "relative text-left font-semibold text-zinc-100",
        )}
      >
        {/* The same marker the lane row draws in its time gutter. */}
        {selected ? (
          <span
            aria-hidden
            className="absolute inset-y-0 left-0 w-0.5 bg-blue-500"
          />
        ) : null}
        {event.title}
      </th>
      <td className={TRACE_CELL}>{LANE_LABELS[event.from]}</td>
      <td className={TRACE_CELL}>
        {event.viaStudio
          ? `${LANE_LABELS[event.to]}, via Studio`
          : LANE_LABELS[event.to]}
      </td>
      <td className={cn(TRACE_CELL, "whitespace-nowrap tabular-nums")}>
        {time}
      </td>
      <td
        className={cn(TRACE_CELL, event.request ? "break-all font-mono" : "")}
      >
        {detail}
        {/* The idempotency key's pair, in the cell that carries the request
            the key was sent with. Not a column of its own: a column would be
            empty on every row of every journey that never retried. */}
        {event.sharesRequestId ? (
          <span className="mt-0.5 block font-sans text-zinc-400">
            {retryNote(event.sharesRequestId)}
          </span>
        ) : null}
      </td>
      <td className={cn(TRACE_CELL, event.status ? "font-mono" : "")}>
        {status}
      </td>
      <td className={TRACE_CELL}>
        {event.touches?.length
          ? event.touches.map((touch) => (
              <ResourceStateLine
                key={`${touch.kind}:${touch.to}`}
                touch={touch}
                className="justify-start"
              />
            ))
          : NOTHING_RECORDED}
      </td>
    </RovingRow>
  );
}

/**
 * The trace's rows as a real table: the "semantic list or table equivalent
 * for assistive technology" #356 asks for, and #448 measured the gap in.
 *
 * The lanes carry the actor, the elapsed time and the state a call left
 * behind as POSITION - a pill anchored at its source lane, a gutter left of
 * it, a gutter right of it. A screen reader hears a row's name and none of
 * those relationships, so the same recorded facts are laid out here as cells
 * under real `<th scope>` headers. Real table semantics rather than `role=`
 * on divs, because the lane grid cannot BE the table: its rows are
 * percentage-spanned flex boxes inside a CSS grid, and a `display` that laid
 * them out as a table would drop the role in every browser that maps the
 * role from `display`.
 *
 * No second source of truth: every cell is read from the same `JourneyEvent`
 * the lane row is drawn from, and nothing is tabulated that the trace does
 * not show.
 *
 * Keyboard: the rows use the house's roving cursor
 * (components/ui/roving-rows.tsx), the same one the Payments, Requests and
 * webhook-event tables use - one tab stop for the table, arrows or j/k to
 * move, Enter or Space to select, and the focus ring that component owns.
 * Selecting a row calls the same `onSelect(index)` the pill's click calls.
 */
function TraceTable({
  events,
  selectedIndex,
  onSelect,
  eventsLabel,
}: {
  events: readonly JourneyEvent[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  eventsLabel: string;
}) {
  /* Parity with the lane rows: a selection made anywhere else on the page
     (a checklist step, a resource chip) reveals its row inside the scroller.
     Read off the rendered rows rather than a ref per row, because a
     RovingRow owns the only ref its <tr> can carry. */
  const body = useRef<HTMLTableSectionElement | null>(null);
  useEffect(() => {
    const row = body.current?.rows[selectedIndex];
    if (row) revealInStage(row);
  }, [selectedIndex]);

  return (
    <table id={TRACE_TABLE_ID} className="w-full">
      <caption className="px-2 py-1.5 text-left text-xs text-zinc-400">
        {eventsLabel}. Select a row to inspect its evidence.
      </caption>
      <thead>
        <tr>
          {TRACE_TABLE_COLUMNS.map((column) => (
            <th
              key={column}
              scope="col"
              className="border-b border-zinc-800 bg-zinc-900/30 px-2 py-1.5 text-left text-xs font-medium text-zinc-400"
            >
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody ref={body}>
        <RovingRowsProvider count={events.length}>
          {events.map((event, index) => {
            const previous = events[index - 1];
            return (
              <TraceTableRow
                key={event.id}
                event={event}
                index={index}
                selected={selectedIndex === index}
                onSelect={onSelect}
                waitMs={
                  previous
                    ? event.at - (previous.at + (previous.durationMs ?? 0))
                    : 0
                }
              />
            );
          })}
        </RovingRowsProvider>
      </tbody>
    </table>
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
  selectedIndex,
  selectedKinds,
  onSelect,
  resources,
  caption = "Matched on explicit request, response, resource, webhook and handler values only.",
  onSelectResource,
  stageClassName = "h-[618px]",
  eventsLabel = "Recorded journey events",
  emptyLabel,
}: {
  events: readonly JourneyEvent[];
  selectedIndex: number;
  /** Resource kinds the selected event changed: they get the blue underline. */
  selectedKinds: ReadonlySet<string>;
  onSelect: (index: number) => void;
  resources: readonly JourneyResource[];
  onSelectResource: (focusEvent: number) => void;
  caption?: string;
  /** Accessible name and table caption for this collection of events. */
  eventsLabel?: string;
  /** What a trace with no events yet is waiting for. */
  emptyLabel?: string;
  /** Height of the rows scroller. 618px is exactly 50% taller than the former
      412px stage, exposing roughly four more 52px trace rows before scrolling. */
  stageClassName?: string;
}) {
  /* The equivalent is a disclosure, not a second always-present copy of the
     rows, and the reasons are in that order of weight. A visually hidden
     table would put a SECOND control with the same accessible name and the
     same aria-pressed beside every row: one extra tab stop per event for a
     sighted keyboard user, and an ambiguous "Capture order" for anything
     matching by role and name, e2e/journey-recording.spec.ts included. And a
     control a keyboard user can reach but never see has no visible focus
     style to offer, which is half of what this equivalent exists to satisfy.
     So the two presentations swap: whichever is on screen is the only one in
     the tab order, and the one in the tab order is the one that can show
     focus. */
  const [showTable, setShowTable] = useState(false);
  /* Nothing to tabulate before the first call is recorded, and an empty
     trace keeps its own empty label. */
  const tableOpen = showTable && events.length > 0;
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
        {/* Hidden until focused, like a skip link: the header band is a
            measured 816px grid (see TRACE_COLUMNS) and this control is not
            part of it. Tab reaches it first inside the panel, which is where
            a control that changes how the rows are presented belongs. The
            wrapper carries sr-only rather than the button, so the button
            keeps its own padding and border once it is revealed. */}
        {events.length > 0 ? (
          <span
            className={cn(
              "shrink-0",
              tableOpen ? "" : "sr-only focus-within:not-sr-only",
            )}
          >
            <Button
              size="sm"
              onClick={() => setShowTable((open) => !open)}
              aria-expanded={tableOpen}
              /* Named only while the region exists: aria-controls pointing at
                 an id that is not in the DOM is an axe aria-valid-attr-value
                 failure. */
              {...(tableOpen ? { "aria-controls": TRACE_TABLE_ID } : {})}
            >
              Show the trace as a table
            </Button>
          </span>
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
        {tableOpen ? (
          <TraceTable
            events={events}
            selectedIndex={selectedIndex}
            onSelect={onSelect}
            eventsLabel={eventsLabel}
          />
        ) : (
          /* min-h-full, so the lane hairlines run the full height of the
             stage whether the rows are shorter than it or scrolled inside
             it. Per-row borders left the lanes as 52px dashes of ink. */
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
            <ol aria-label={eventsLabel} className="relative">
              {events.map((event, index) => {
                const previous = events[index - 1];
                return (
                  <EventRow
                    key={event.id}
                    event={event}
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
        )}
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
        {/* One row at 36px whenever the chips fit, which is every journey
            Studio has drawn so far. Three unobserved chips ("No id recorded
            · Not observed yet" three times) and three 17-character resource
            ids need 796px of the 725px this footer has at 1440, so they wrap
            onto a second line rather than clip: `justify-end`
            overflows to the LEFT, and the chips painted over "State now",
            measured. `overflow-hidden` and the truncating id are the last
            resort under that, for a window narrower than the layout supports. */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 overflow-hidden">
          {resources.map((resource) => {
            const touch = latestTouch(events, resource.kind);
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
                {/* The gaps are flex `gap-1.5`, which the accessible name
                    cannot see: the chip announced itself as
                    "SubscriptionI-BW452GLLEP1G". A whitespace-only flex item
                    is not rendered (CSS Flexbox 4.1), so these spaces move
                    no pixel and make the name read as words. */}
                <span className="shrink-0 text-zinc-400">{resource.kind}</span>{" "}
                {/* The id and the state are two facts, and this chip used to
                    conflate them. The id says whether recorded evidence
                    NAMED this resource; the state says whether a recorded
                    call left it somewhere. An inspected subscription,
                    invoice, payout or dispute is identified by
                    api_log_resources and may carry no parsed state at all,
                    so gating the id on the touch printed "No id recorded"
                    across the very id the journey is about (#356). A capture
                    known before any state transition was recorded had the
                    same defect. "Not observed yet" beside the id is the
                    honest pair. The id is still the part that gives way when
                    the footer is tight, because the kind and the state are
                    words the developer reads and the whole id is in the
                    evidence panel. */}
                {resource.id ? (
                  <span className="min-w-0 truncate font-mono text-zinc-300">
                    {resource.id}
                  </span>
                ) : (
                  <span className="shrink-0 text-zinc-400">No id recorded</span>
                )}{" "}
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
