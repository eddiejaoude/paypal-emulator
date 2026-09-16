"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

/**
 * The visual vocabulary the journey surfaces share: lanes, tones, state chips,
 * the customer's screen, and the swimlane trace itself.
 *
 * It was extracted from components/dashboard/journey-inspector-mockup.tsx when
 * the guided recording prototype for issue #444 needed the same trace live.
 * Two surfaces drawing a recorded journey with two sets of tone classes would
 * disagree about what "not observed" looks like, and the whole point of the
 * chip is that absence has one look everywhere.
 *
 * The two decisions worth knowing before reading the JSX, both from the visual
 * review on #356 (comment 5694435289):
 *
 *   ONE ROW PER CALL. A request and its response are the same event, so a row
 *   is `request card at the source lane -> line -> status code at the
 *   destination lane`. Four lanes for the same reason: the hop through Studio
 *   is a badge on the line rather than two extra rows.
 *
 *   CARDS STACK, SO THEY DO NOT USE THE BUTTON BASE'S ROW FLEX. `BASE` in
 *   components/ui/button.tsx is `inline-flex items-center`, which made a
 *   card's second line a row flex item; `truncate` then let it shrink to 0px.
 *   Every card override therefore starts `flex flex-col items-start
 *   justify-start`, and tailwind-merge drops the base's conflicting utilities
 *   (see lib/cn.ts).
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
 * asked to keep, so the row chip and the resource card share it.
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
  /** Draws the "through Studio" badge instead of a Studio lane hop. */
  viaStudio?: boolean;
  title: string;
  /** Request line of a call. */
  request?: { method: string; path: string };
  /** Second line when there is no request: an amount, an event type. */
  detail?: string;
  /** Response status code, large and at the destination lane. */
  status?: string;
  /** PayPal's name for the status, shown on the card when it failed. */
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
  /** Event this card selects, so the map is a way into the trace. */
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

/** A gap this long between events earns its own "waiting" row (see item 6). */
export const WAIT_ROW_THRESHOLD_MS = 1500;

export const TONE_CLASSES: Record<Tone, string> = {
  green: "border-green-800/70 bg-green-950/30 text-green-300",
  red: "border-red-900 bg-red-950/60 text-red-200",
  amber: "border-amber-800/70 bg-amber-950/30 text-amber-300",
  blue: "border-blue-800/70 bg-blue-950/30 text-blue-300",
  zinc: "border-zinc-700 bg-zinc-900 text-zinc-400",
};

const LINE_CLASSES: Record<Tone, string> = {
  green: "bg-green-800/80",
  red: "bg-red-800",
  amber: "bg-amber-800",
  blue: "bg-blue-800",
  zinc: "bg-zinc-800",
};

const DOT_CLASSES: Record<Tone, string> = {
  green: "bg-green-400",
  red: "bg-red-400",
  amber: "bg-amber-400",
  blue: "bg-blue-400",
  zinc: "bg-zinc-600",
};

export function outcomeTone(outcome: Outcome): Tone {
  if (outcome === "error") return "red";
  if (outcome === "missing") return "amber";
  return "green";
}

/** Sub-second in ms, then one decimal second: "84 ms", "2.4 s". */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Lane width as a percentage of the trace: a row spans from its source lane's
 * centre to its destination lane's centre, which is what makes one row read as
 * one call.
 */
const LANE_WIDTH_PCT = 100 / LANES.length;

/**
 * Floor under a row's width. A one-lane hop is 25% of the trace, which is
 * 150px at 1440 with the evidence panel beside it: not enough for a method,
 * a path and a status. Rows overhang their lane rather than crush the card.
 */
const ROW_MIN_WIDTH = "19rem";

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

export function OutcomeIcon({ outcome }: { outcome: Outcome }) {
  if (outcome === "error") return <CrossIcon />;
  if (outcome === "missing") return <AbsentIcon />;
  return <CheckIcon />;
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
  panelId,
  className,
  tabClassName,
  disabled = false,
}: {
  items: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  label: string;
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
    <div role="tablist" aria-label={label} className={className}>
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
 * content at 1440x900, measured.
 */
export function Storefront({ state }: { state: ExperienceState }) {
  const isFailure = state === "error";
  const isSuccess = state === "success";
  const isApproval = state === "approval";
  const isBusy = state === "connecting" || state === "processing";

  return (
    <section
      aria-labelledby="experience-title"
      className="rounded-xl border border-zinc-800 bg-zinc-950 p-3"
    >
      <h2 id="experience-title" className="text-xs font-semibold text-zinc-100">
        Customer experience
      </h2>
      <p className="mt-0.5 text-[11px] text-zinc-400">
        The buyer&apos;s screen at this event
      </p>
      <div className="mx-auto mt-3 w-full max-w-52 rounded-[1.6rem] border-2 border-zinc-800 bg-zinc-900 p-1.5 shadow-xl shadow-black/30">
        <div className="flex items-center justify-center rounded-t-[1.2rem] bg-zinc-950 px-3 pt-2">
          <span className="truncate rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
            northstar.example
          </span>
        </div>
        <div
          key={state}
          className="animate-journey-shift rounded-b-[1.2rem] bg-zinc-950 px-3 pb-4 pt-3 motion-reduce:animate-none"
        >
          {isApproval ? (
            <div className="rounded-xl border border-blue-900/60 bg-blue-950/20 p-3 text-center">
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full border border-blue-800 bg-blue-950 text-xs font-bold text-blue-300">
                P
              </div>
              <p className="mt-2 text-xs font-semibold text-zinc-100">
                Approve $84.00 USD
              </p>
              <p className="mt-1 text-[11px] leading-4 text-zinc-400">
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
              <p className="mt-1 text-[11px] leading-4 text-zinc-400">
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
              <p className="mt-1 text-[11px] leading-4 text-zinc-400">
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
                  <p className="mt-0.5 text-[11px] text-zinc-400">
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
                <p className="mt-2 text-center text-[11px] text-zinc-400">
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
 * The chip a row and a resource card share: one look per state.
 *
 * `hideKind` is for the resource card, which is already titled with the kind:
 * repeating it there cost 40px the 12rem column does not have, and the chip
 * overflowed the card by 26px, measured. It also wraps rather than pushing
 * past its container, because "Order CREATED to APPROVED" is the widest thing
 * in the trace and the same chip renders in three places.
 */
export function StateChip({
  touch,
  highlighted = false,
  hideKind = false,
}: {
  touch: ResourceTouch;
  highlighted?: boolean;
  hideKind?: boolean;
}) {
  const valueClass = touch.voice === "api" ? "font-mono" : "";
  return (
    <span
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-x-1 gap-y-0.5 rounded border px-1.5 py-0.5 text-[11px]",
        TONE_CLASSES[touch.tone],
        touch.absent ? "border-dashed" : "",
        highlighted ? "ring-1 ring-blue-500/70" : "",
      )}
    >
      {hideKind ? null : <span className="text-zinc-400">{touch.kind}</span>}
      {touch.from ? (
        <>
          <span className={cn("opacity-60", valueClass)}>{touch.from}</span>
          <span aria-hidden className="opacity-60">
            &rarr;
          </span>
          <span className={cn("font-semibold", valueClass)}>{touch.to}</span>
        </>
      ) : (
        <span className={cn("font-semibold", valueClass)}>{touch.to}</span>
      )}
    </span>
  );
}

/**
 * One row per event: the request card sits at the source lane, the response
 * status at the destination lane, and the arrowhead says which way it went.
 */
function EventRow({
  event,
  index,
  cursor,
  playing,
  selected,
  selectedKinds,
  onSelect,
  waitMs,
}: {
  event: JourneyEvent;
  index: number;
  cursor: number;
  playing: boolean;
  selected: boolean;
  selectedKinds: ReadonlySet<string>;
  onSelect: () => void;
  /** Idle time before this event, rendered as a band above it. */
  waitMs: number;
}) {
  const from = LANE_INDEX[event.from];
  const to = LANE_INDEX[event.to];
  const forward = to >= from;
  const left = (Math.min(from, to) + 0.5) * LANE_WIDTH_PCT;
  const right = (Math.max(from, to) + 0.5) * LANE_WIDTH_PCT;
  const reached = index <= cursor;
  const tone = reached ? outcomeTone(event.outcome) : "zinc";
  const traveling = playing && index === cursor;
  /* The card is a summary: a long path keeps its method and its last segment
     ("POST /.../capture") because the full one needs 330px at 12px mono and a
     two-lane span is 328px wide at 1440. The whole path is on the card's
     accessible name and in the evidence panel. */
  const segments = event.request?.path.split("/").filter(Boolean) ?? [];
  const shortPath =
    segments.length > 3
      ? `/.../${segments.at(-1)}`
      : (event.request?.path ?? "");
  const secondLine = event.request
    ? `${event.request.method} ${shortPath}`
    : event.detail;
  /* Anchored on the source lane, grown toward the destination, with a floor
     under the width: a one-lane hop crushed the card to 22px, measured. A
     reverse row (a webhook arriving from PayPal) has to be placed from its
     left edge too, because a block box ignores a percentage margin-right once
     its width is fixed: the row ended up 235px short of its lane. */
  const width = `max(${right - left}%, ${ROW_MIN_WIDTH})`;
  const span = {
    width,
    marginLeft: forward ? `${left}%` : `max(0px, calc(${right}% - ${width}))`,
  };
  /* Selecting a step on the recording page focuses the row that settled it,
     and that row is often outside the trace's own scroller. Scroll the
     scroller and nothing else: scrollIntoView would also move whichever page
     container the trace happens to sit in, which is a jump the developer did
     not ask for. */
  const rowRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    const row = rowRef.current;
    const list = row?.parentElement;
    if (!selected || !row || !list) return;
    const top = row.offsetTop - list.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight;
  }, [selected]);

  return (
    <li
      ref={rowRef}
      className={cn(
        "border-t border-zinc-800/70 first:border-t-0",
        event.outcome === "error" && reached ? "bg-red-950/15" : "",
      )}
    >
      {/* The wait belongs to the event that waited, so it lives inside this
          list item: an `<ol>` whose children are not all list items is an
          accessibility violation, and a separate row was one. */}
      {waitMs >= WAIT_ROW_THRESHOLD_MS ? (
        <div
          className={cn(
            "flex items-center gap-2 border-b border-dashed border-zinc-800 py-1.5 pl-14 pr-3",
            reached ? "" : "opacity-40",
          )}
        >
          <span
            aria-hidden
            className="h-px flex-1 border-t border-dashed border-zinc-700"
          />
          <span className="whitespace-nowrap text-[11px] tabular-nums text-zinc-400">
            waiting {formatElapsed(waitMs)}
          </span>
          <span
            aria-hidden
            className="h-px flex-1 border-t border-dashed border-zinc-700"
          />
        </div>
      ) : null}
      <div className="grid grid-cols-[3.5rem_minmax(0,1fr)]">
        <div className="py-3 pr-2 text-right text-[11px] tabular-nums text-zinc-400">
          {formatElapsed(event.at)}
        </div>
        <div className={cn("relative py-3", reached ? "" : "opacity-40")}>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 grid grid-cols-4"
          >
            {LANES.map((lane) => (
              <div
                key={lane.id}
                className="border-l border-zinc-800/40 first:border-l-0"
              />
            ))}
          </div>
          <div
            className={cn(
              "relative flex items-center gap-1",
              forward ? "" : "flex-row-reverse",
            )}
            style={span}
          >
            <span
              aria-hidden
              className={cn("h-2 w-2 shrink-0 rounded-full", DOT_CLASSES[tone])}
            />
            <Button
              variant="ghost"
              size="none"
              onClick={onSelect}
              aria-pressed={selected}
              aria-label={[
                event.title,
                event.request
                  ? `${event.request.method} ${event.request.path}`
                  : event.detail,
                event.status
                  ? `status ${event.status} ${event.statusLabel}`
                  : "",
                `at ${formatElapsed(event.at)}`,
              ]
                .filter(Boolean)
                .join(", ")}
              className={cn(
                "flex min-w-0 max-w-72 flex-1 flex-col items-start justify-start gap-1 rounded-lg border px-2 py-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                TONE_CLASSES[tone],
                event.outcome === "missing" ? "border-dashed" : "",
                selected
                  ? "ring-2 ring-blue-500/70 ring-offset-2 ring-offset-zinc-950"
                  : "hover:border-zinc-600",
              )}
            >
              <span className="flex w-full min-w-0 items-center gap-1.5 text-xs font-semibold">
                <OutcomeIcon outcome={event.outcome} />
                <span className="truncate">{event.title}</span>
              </span>
              {/* The two lines a developer scans wrap rather than truncate: a
                clipped "422 UNPROCESSABLE_ENT..." is the defect this review
                item was about. */}
              {secondLine ? (
                <span className="w-full min-w-0 break-words font-mono text-xs text-zinc-300">
                  {secondLine}
                </span>
              ) : null}
              {event.outcome === "error" && event.statusLabel ? (
                <span className="w-full min-w-0 break-words font-mono text-xs font-semibold">
                  {event.statusLabel}
                </span>
              ) : null}
              {event.note ? (
                <span className="text-[11px] text-zinc-400">{event.note}</span>
              ) : null}
              {event.touches?.length ? (
                <span className="flex flex-wrap gap-1">
                  {event.touches.map((touch) => (
                    <StateChip
                      key={`${touch.kind}:${touch.to}`}
                      touch={touch}
                      highlighted={selected && selectedKinds.has(touch.kind)}
                    />
                  ))}
                </span>
              ) : null}
            </Button>
            <span
              className={cn(
                "relative flex shrink-0 items-center",
                event.viaStudio ? "w-14" : "w-8",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "h-px w-full",
                  LINE_CLASSES[tone],
                  event.outcome === "missing"
                    ? "border-t border-dashed border-amber-800 bg-transparent"
                    : "",
                )}
              />
              {/* Above the line, not on it: centred on the line the badge covered
                the arrowhead, which is what says which way the call went. */}
              {event.viaStudio ? (
                <span className="absolute -top-1 left-1/2 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-full border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[11px] text-zinc-400">
                  via Studio
                </span>
              ) : null}
              {traveling ? (
                <span
                  aria-hidden
                  className={cn(
                    "absolute top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full motion-reduce:hidden",
                    DOT_CLASSES[outcomeTone(event.outcome)],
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
                  forward ? "right-0 border-l-4" : "left-0 border-r-4",
                  tone === "red"
                    ? forward
                      ? "border-l-red-700"
                      : "border-r-red-700"
                    : tone === "amber"
                      ? forward
                        ? "border-l-amber-700"
                        : "border-r-amber-700"
                      : tone === "zinc"
                        ? forward
                          ? "border-l-zinc-700"
                          : "border-r-zinc-700"
                        : forward
                          ? "border-l-green-700"
                          : "border-r-green-700",
                )}
              />
            </span>
            {event.status ? (
              <span
                className={cn(
                  "flex shrink-0 flex-col items-center rounded-lg border px-1.5 py-1",
                  TONE_CLASSES[tone],
                )}
              >
                <span className="font-mono text-sm font-semibold leading-none">
                  {event.status}
                </span>
                {event.durationMs ? (
                  <span className="mt-1 text-[11px] leading-none tabular-nums opacity-70">
                    {formatElapsed(event.durationMs)}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}

export function JourneyTrace({
  events,
  cursor,
  playing,
  selectedIndex,
  selectedKinds,
  onSelect,
  caption = "One row per call: request at the caller, status at the responder. Select a row to inspect its evidence.",
  emptyLabel,
  listClassName = "max-h-[32rem]",
}: {
  events: readonly JourneyEvent[];
  cursor: number;
  playing: boolean;
  selectedIndex: number;
  selectedKinds: ReadonlySet<string>;
  onSelect: (index: number) => void;
  caption?: string;
  /** What a trace with no events yet is waiting for. */
  emptyLabel?: string;
  /** Height of the scrolling stage: shorter where the trace shares a column. */
  listClassName?: string;
}) {
  return (
    <section
      aria-labelledby="trace-title"
      className="flex min-w-0 flex-col rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 bg-zinc-900/70 px-4 py-3">
        <h2 id="trace-title" className="text-sm font-semibold text-zinc-100">
          Integration trace
        </h2>
        <p className="mt-0.5 text-[11px] text-zinc-400">{caption}</p>
      </div>
      <div className="min-w-0 overflow-x-auto">
        <div className="min-w-[38rem]">
          <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] border-b border-zinc-800 bg-zinc-900/30">
            <div />
            <div className="grid grid-cols-4">
              {LANES.map((lane) => (
                <div
                  key={lane.id}
                  className="border-l border-zinc-800/60 px-2 py-2 text-center text-[11px] font-medium text-zinc-400 first:border-l-0"
                >
                  {lane.label}
                </div>
              ))}
            </div>
          </div>
          {/* A fixed stage: the trace scrolls inside it so the evidence panel
              beside it stays put (item 3). */}
          <ol
            aria-label="Recorded journey events"
            className={cn("overflow-y-auto", listClassName)}
          >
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
                  selectedKinds={selectedKinds}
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
            <p className="border-t border-dashed border-zinc-800 px-4 py-6 text-center text-xs text-zinc-400">
              {emptyLabel}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export function ResourceMap({
  resources,
  events,
  cursor,
  selectedKinds,
  onSelect,
}: {
  resources: readonly JourneyResource[];
  events: readonly JourneyEvent[];
  cursor: number;
  selectedKinds: ReadonlySet<string>;
  onSelect: (index: number) => void;
}) {
  return (
    <section
      aria-labelledby="resources-title"
      className="rounded-xl border border-zinc-800 bg-zinc-950 p-4"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2
          id="resources-title"
          className="text-sm font-semibold text-zinc-100"
        >
          Resource map
        </h2>
        <p className="text-[11px] text-zinc-400">Linked by explicit id only</p>
      </div>
      <div className="mt-3 space-y-2">
        {resources.map((resource) => {
          const touch = latestTouch(events, resource.kind, cursor);
          const linked = selectedKinds.has(resource.kind);
          return (
            <Button
              key={resource.kind}
              variant="ghost"
              size="none"
              onClick={() => onSelect(resource.focusEvent)}
              className={cn(
                "flex w-full flex-col items-start justify-start gap-1.5 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                touch
                  ? touch.absent
                    ? "border-dashed border-amber-800/70 bg-amber-950/10 hover:border-amber-700"
                    : "border-zinc-700 bg-zinc-900 hover:border-zinc-600"
                  : "border-dashed border-zinc-800 bg-zinc-950 opacity-50",
                linked ? "ring-2 ring-blue-500/60" : "",
              )}
            >
              <span className="flex w-full items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-zinc-300">
                  {resource.kind}
                </span>
                {/* An id shown for a resource nothing has touched yet
                    contradicts "Linked by explicit id only": the id is only
                    known once recorded evidence names it. */}
                <span className="min-w-0 truncate font-mono text-[11px] text-zinc-400">
                  {touch && resource.id ? resource.id : "No id recorded"}
                </span>
              </span>
              {touch ? (
                <StateChip touch={touch} hideKind />
              ) : (
                <span className="rounded border border-dashed border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-400">
                  Not observed yet
                </span>
              )}
              {linked ? (
                <span className="text-[11px] text-blue-300">
                  Changed by the selected event
                </span>
              ) : null}
            </Button>
          );
        })}
      </div>
    </section>
  );
}
