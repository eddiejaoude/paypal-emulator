"use client";

import { useId, type ReactNode } from "react";
import {
  CrossIcon,
  StatusChip,
} from "@/components/dashboard/journey-status-chip";
import {
  retryNote,
  type ChipState,
  type JourneyEvent,
  type Snippet,
  type StepEvidence,
  type StepHelp,
  type StepState,
  type Tone,
} from "@/lib/journey-model";
import { Button, ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { JsonBlock } from "@/components/ui/json-view";
import { cn } from "@/lib/cn";

/**
 * The shape both journey routes share (issues #444 and #356).
 *
 * The recording page (components/dashboard/journey-recording.tsx) and the
 * saved page (components/dashboard/journey-detail.tsx) draw the same header
 * row, session line, outcome banner, stepper, evidence and help blocks and
 * panel frame, because a recorded journey being read back must not look like a
 * different product from the one that recorded it. Those pieces live here so
 * neither route imports the other, and so a third copy of the panel frame
 * cannot drift out of step with the two that already existed (review finding
 * on the keyboard-unreachable scroll region).
 */

export const STATE_COPY: Record<StepState, { label: string; tone: Tone }> = {
  completed: { label: "Completed", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  waiting: { label: "Waiting", tone: "blue" },
  "not-configured": { label: "Not configured", tone: "amber" },
  "not-expected": { label: "Not expected", tone: "zinc" },
};

/**
 * Which chip a step wears. The word never changes, so "waiting", "failed",
 * "not configured" and "not expected" stay four answers; only the one step
 * PayPal Emulator is listening for is drawn in blue, because at 2 of 6 every unreached
 * step used to carry the same blue clock and the eye had no cue which one the
 * recording was actually waiting on (review finding 9).
 */
export function stepChipState(state: StepState, listening: boolean): ChipState {
  if (state !== "waiting") return state;
  return listening ? "waiting" : "waiting-later";
}

/** The tone as a word's colour, without the chip's border and fill. */
const TONE_TEXT: Record<Tone, string> = {
  green: "text-green-300",
  red: "text-red-300",
  amber: "text-amber-300",
  blue: "text-blue-300",
  zinc: "text-zinc-300",
};

const TONE_DOT: Record<Tone, string> = {
  green: "bg-green-400",
  red: "bg-red-400",
  amber: "bg-amber-400",
  blue: "bg-blue-400",
  zinc: "bg-zinc-500",
};

/** The 3px bar that is the only tinted edge left on the page. */
const TONE_BAR: Record<Tone, string> = {
  green: "bg-green-500",
  red: "bg-red-500",
  amber: "bg-amber-500",
  blue: "bg-blue-500",
  zinc: "bg-zinc-500",
};

/** A sentence that carries a tone: the banner's device, inside a panel. */
export const TONE_NOTE: Record<Tone, string> = {
  green: "border-l-green-500 bg-green-950/20 text-green-100",
  red: "border-l-red-500 bg-red-950/20 text-red-100",
  amber: "border-l-amber-500 bg-amber-950/20 text-amber-100",
  blue: "border-l-blue-500 bg-blue-950/20 text-blue-100",
  zinc: "border-l-zinc-500 bg-zinc-900 text-zinc-200",
};

function SnippetLine({ snippet }: { snippet: Snippet }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-black/30 p-2">
      <p className="text-xs text-zinc-400">{snippet.label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all font-mono text-xs text-zinc-200">
          {snippet.text}
        </code>
        <CopyButton
          text={snippet.text}
          label="Copy"
          ariaLabel={`Copy: ${snippet.label}`}
        />
      </div>
    </div>
  );
}

/**
 * One part of the record behind a claim, in a region of its own.
 *
 * #356 asks the drawer to read summary, important fields and status,
 * request, response, raw payload. Three regions rather than the one
 * "Recorded payload" block that was here, because an absent response is a
 * FACT - PayPal never answered - and a merged block cannot say it. A part
 * the evidence does not carry renders nothing, rather than an empty box
 * claiming there is something to open.
 *
 * Rendered through `JsonBlock`, which is the one way PayPal Emulator shows a
 * developer a JSON body (components/ui/json-view.tsx): the same colours as
 * the API Requests inspector, and the same focusable scroller, so a payload
 * read here and the same payload read there are one surface rather than two.
 * The copy control is the house `CopyButton` for the same reason. Both
 * bodies are redacted at ingest by the proxy, which is what the tag above
 * the fields says.
 */
function PayloadPart({
  label,
  value,
}: {
  label: string;
  value: Record<string, unknown>;
}) {
  const text = JSON.stringify(value, null, 2);
  return (
    <details className="rounded-lg border border-zinc-800 bg-zinc-900/60">
      <summary className="cursor-pointer px-3 py-2 text-xs text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
        {label}
      </summary>
      <div className="flex items-center justify-end border-t border-zinc-800 px-3 py-1.5">
        {/* Three of these can be open at once, so each is named for the part
            it copies. The name contains the visible word (WCAG 2.5.3). */}
        <CopyButton
          text={text}
          label="Copy"
          ariaLabel={`Copy ${label.toLowerCase()}`}
        />
      </div>
      <JsonBlock
        text={text}
        label={label}
        className="max-h-48 overflow-auto border-t border-zinc-800 bg-black/30 p-3 text-xs leading-5"
      />
    </details>
  );
}

export function EvidenceBlock({
  evidence,
  hideRecord = false,
  shares,
}: {
  evidence: StepEvidence;
  /** A failed step carries the record link above the table instead, so the
      table does not repeat it (review finding 4). */
  hideRecord?: boolean;
  /** Set when the call behind this evidence shared its `PayPal-Request-Id`
      with another recorded call, which makes the pair one operation and its
      retry. It is a field rather than a line of prose because that is where
      a developer reads an id, and it carries the link to the pair because
      `EvidenceField` holds text and nothing else. */
  shares?: JourneyEvent["sharesRequestId"];
}) {
  const payload = evidence.payload;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-zinc-100">{evidence.label}</p>
        <span className="shrink-0 rounded border border-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
          Redacted
        </span>
      </div>
      <dl className="space-y-1.5 text-xs">
        {evidence.fields.map((field) => (
          <div key={field.name} className="flex justify-between gap-3">
            <dt className="shrink-0 text-zinc-400">{field.name}</dt>
            <dd
              className={cn(
                "min-w-0 break-all text-right text-zinc-200",
                field.mono ? "font-mono" : "",
              )}
            >
              {field.value}
            </dd>
          </div>
        ))}
        {shares ? (
          <div className="flex justify-between gap-3">
            <dt className="shrink-0 text-zinc-400">PayPal-Request-Id</dt>
            <dd className="flex min-w-0 flex-col items-end gap-1 text-right">
              {/* Mono and whole, so it can be pasted into a support ticket
                  or a PayPal dashboard search. */}
              <span className="break-all font-mono text-zinc-200">
                {shares.requestId}
              </span>
              <span className="text-zinc-400">
                {retryNote(shares)}, so the retry is not a second operation.
              </span>
              {/* The surface that already lists exactly this pair, under the
                  label it uses there (components/dashboard/requests-client). */}
              <ButtonLink
                href={`/dashboard/requests?requestId=${encodeURIComponent(shares.requestId)}`}
                variant="link"
                className="text-blue-400 hover:text-blue-300"
              >
                Show this attempt and its retries
              </ButtonLink>
            </dd>
          </div>
        ) : null}
      </dl>
      {evidence.record && !hideRecord ? (
        <ButtonLink
          href={evidence.record.href}
          variant="ghost"
          size="sm"
          className="border border-zinc-700 text-xs"
        >
          {evidence.record.label}
        </ButtonLink>
      ) : null}
      {payload?.request ? (
        <PayloadPart label="Request" value={payload.request} />
      ) : null}
      {payload?.response ? (
        <PayloadPart label="Response" value={payload.response} />
      ) : null}
      {payload?.raw ? (
        <PayloadPart label="Raw payload" value={payload.raw} />
      ) : null}
    </div>
  );
}

export function HelpBlock({
  help,
  tone,
  actionAfterSteps = false,
}: {
  help: StepHelp;
  tone: Tone;
  /** A failed step reads what happened, then the repair, then the one link to
      the record. A waiting step leads with its control instead, because there
      the control is the way out. */
  actionAfterSteps?: boolean;
}) {
  const controls = (
    <>
      {help.action ? (
        help.action.external ? (
          <a
            href={help.action.href}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition-colors hover:border-zinc-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
          >
            {help.action.label}
          </a>
        ) : (
          <ButtonLink href={help.action.href} variant="primary" size="sm">
            {help.action.label}
          </ButtonLink>
        )
      ) : null}
      {help.snippet ? <SnippetLine snippet={help.snippet} /> : null}
    </>
  );

  return (
    <div className="space-y-3">
      <p
        className={cn(
          "rounded-lg border-l-[3px] px-3 py-2 text-[13px] leading-5",
          TONE_NOTE[tone],
        )}
      >
        {help.summary}
      </p>
      {actionAfterSteps ? null : controls}
      <ul className="space-y-2 text-[13px] leading-5 text-zinc-300">
        {help.steps.map((line) => (
          <li key={line} className="flex gap-2">
            <span
              aria-hidden
              className="mt-2 h-1 w-1 shrink-0 rounded-full bg-zinc-500"
            />
            <span className="min-w-0">{line}</span>
          </li>
        ))}
      </ul>
      {actionAfterSteps ? controls : null}
    </div>
  );
}

/**
 * The page title row. The saved journey page renders the same row with its own
 * controls, so a recorded journey and a saved one open with one shape rather
 * than two (review finding 11).
 */
export function JourneyPageHeader({
  title,
  controls,
}: {
  title: string;
  /** The controls that act on the whole session, right aligned. */
  controls?: ReactNode;
}) {
  return (
    <header className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h1
          id="journey-page-title"
          className="text-xl font-semibold text-zinc-50"
        >
          {title}
        </h1>
      </div>
      {controls ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {controls}
        </div>
      ) : null}
    </header>
  );
}

/**
 * The session in one unboxed line, closed by a hairline: what it is doing,
 * then the facts that qualify it, then how far it got. It used to be a filled
 * panel of eight objects at one weight, where five bordered pills made the
 * source, the mode and the coverage claim read as states rather than labels
 * (review finding 5).
 */
export function JourneySessionLine({
  status,
  facts,
  right,
}: {
  /** Absent on a saved journey: history is not doing anything. */
  status?: { label: string; tone: Tone; pulsing?: boolean; failed?: boolean };
  /** Plain labels rather than chips; a node, so an id can stay in mono. */
  facts: readonly ReactNode[];
  right?: ReactNode;
}) {
  return (
    <div className="border-b border-zinc-800 pb-3">
      <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
        {status ? (
          <span
            className={cn(
              "flex shrink-0 items-center gap-1.5 text-[13px] font-semibold",
              TONE_TEXT[status.tone],
            )}
          >
            {status.failed ? (
              <CrossIcon />
            ) : (
              <span
                aria-hidden
                className={cn(
                  "h-2 w-2 rounded-full",
                  TONE_DOT[status.tone],
                  status.pulsing
                    ? "animate-pulse motion-reduce:animate-none"
                    : "",
                )}
              />
            )}
            {status.label}
          </span>
        ) : null}
        {facts.map((fact, index) => (
          /* The list is fixed and ordered, so its position is its identity. */
          <span
            key={index}
            className="flex min-w-0 items-center gap-3 text-xs text-zinc-400"
          >
            {index === 0 && !status ? null : (
              <span aria-hidden className="text-zinc-600">
                ·
              </span>
            )}
            {fact}
          </span>
        ))}
        {right ? (
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {right}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * One sentence about the whole recording, in the outcome card the saved
 * journey page also uses: a 3px bar in the tone against the same zinc panel
 * as everything else. Success was painted as loudly as failure, so a red card
 * had to compete with a green wall (review finding 6).
 */
export function JourneyBanner({
  tone,
  role,
  children,
}: {
  tone: Tone;
  /** "alert" only where the banner asks a question that has controls. */
  role?: "alert" | "status";
  children: ReactNode;
}) {
  return (
    <div
      role={role}
      className="flex min-h-10 items-stretch overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900"
    >
      <span aria-hidden className={cn("w-[3px] shrink-0", TONE_BAR[tone])} />
      <div className="min-w-0 flex-1 px-3 py-2 text-[13px] leading-5 text-zinc-200">
        {children}
      </div>
    </div>
  );
}

export interface StepperCell {
  id: string;
  title: string;
  /** The word is the state; a saved journey says "Waiting when saved". */
  chip: { state: ChipState; label: string };
}

/**
 * The guide as one band of cells instead of a scrolling list of rows. The
 * list was capped at 240px for 458px of rows and top-aligned the selected
 * one, so selecting step 4 scrolled steps 1 to 3 out of sight inside the
 * third nested scroller on the page (review finding 10). Every cell is always
 * visible, so nothing here scrolls and nothing scrolls itself.
 */
export function JourneyStepper({
  cells,
  selectedId,
  onSelect,
  label,
  description,
}: {
  cells: readonly StepperCell[];
  selectedId: string;
  onSelect: (id: string) => void;
  /** The band has no visible heading: 56px holds the cells and nothing else. */
  label: string;
  description?: string;
}) {
  const noteId = useId();
  return (
    <>
      {description ? (
        <p id={noteId} className="sr-only">
          {description}
        </p>
      ) : null}
      <ol
        aria-label={label}
        aria-describedby={description ? noteId : undefined}
        className="grid grid-cols-3 gap-px border-y border-zinc-800 bg-zinc-800 lg:grid-cols-6"
      >
        {cells.map((cell, index) => {
          const selected = cell.id === selectedId;
          return (
            <li key={cell.id} className="min-w-0">
              <Button
                variant="ghost"
                size="none"
                onClick={() => onSelect(cell.id)}
                /* One cell is the current step, not six independent toggles:
                   aria-pressed announced each as "not pressed" five times
                   over, where aria-current says the one thing meant (review
                   finding on the stepper's ARIA). */
                aria-current={selected ? "step" : undefined}
                className={cn(
                  "flex h-full min-h-14 w-full flex-col items-stretch justify-start gap-1 border-b-2 border-transparent bg-zinc-950 px-3 py-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                  selected
                    ? "border-blue-500 bg-zinc-900"
                    : "hover:bg-zinc-900/60",
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  {/* zinc-400, not zinc-500: zinc-500 is 3.67:1 on the
                      selected zinc-900 cell and 4.12:1 on the rest, and axe
                      never fails it: a one-character text that falls short
                      is filed as incomplete, not as a violation (#864). */}
                  <span className="text-[11px] tabular-nums text-zinc-400">
                    {index + 1}
                  </span>
                  <StatusChip state={cell.chip.state} label={cell.chip.label} />
                </span>
                <span className="line-clamp-2 text-xs font-semibold leading-4 text-zinc-100">
                  {cell.title}
                </span>
              </Button>
            </li>
          );
        })}
      </ol>
    </>
  );
}

/**
 * The frame every selected-item panel shares: a fixed header carrying the
 * "Step 3 of 6" eyebrow, the title and an optional right-aligned aside (a
 * chip), over one scroll body. The body is the only scroller in the panel and
 * is focusable, because a region that scrolls has to be reachable from the
 * keyboard: the saved page's step panel was the one copy that had drifted
 * without that, so this frame exists once rather than three times.
 */
export function JourneyPanel({
  eyebrow,
  title,
  aside,
  children,
  className,
}: {
  eyebrow: ReactNode;
  title: string;
  /** A chip or other control, right aligned beside the title. */
  aside?: ReactNode;
  children: ReactNode;
  /** The panel's height, which the stage that holds it decides. */
  className?: string;
}) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950",
        className,
      )}
    >
      <div className="shrink-0 border-b border-zinc-800 p-4">
        <p className="text-xs text-zinc-400">{eyebrow}</p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <h2
            id={titleId}
            className="min-w-0 text-sm font-semibold text-zinc-100"
          >
            {title}
          </h2>
          {aside ?? null}
        </div>
      </div>
      <div
        tabIndex={0}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
      >
        {children}
      </div>
    </section>
  );
}
