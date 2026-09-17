"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  CrossIcon,
  formatElapsed,
  JourneyTrace,
  retryNote,
  StatusChip,
  TONE_CLASSES,
  type ChipState,
} from "@/components/dashboard/journey-visuals";
import {
  attentionStep,
  completedCount,
  failedStep,
  DEFAULT_SOURCE,
  JOURNEY_MODE_LABEL,
  settledCount,
  sourceFor,
  type Journey,
  type JourneyEvent,
  type JourneyMode,
  type JourneySourceId,
  type JourneyStep,
  type JourneyStepId,
  type Snippet,
  type Source,
  type StepEvidence,
  type StepHelp,
  type StepState,
  type Tone,
} from "@/lib/journey-model";
import {
  discardRecordingAction,
  keepSeparateAction,
  saveRecordingAction,
  startRecordingAction,
  switchFocusAction,
} from "@/app/actions/journey-recording";
import { Button, ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { InlineError } from "@/components/ui/inline-error";
import { JsonBlock } from "@/components/ui/json-view";
import { useServerAction } from "@/components/ui/use-server-action";
import { cn } from "@/lib/cn";

/**
 * The guided recording session for issue #444: Studio watching its own proxy
 * and checking each step off from the evidence it recorded.
 *
 * Every fact on this page is a projection of recorded evidence.
 * `lib/journey-store.ts` reads the calls, deliveries and resource state that
 * carry the open session's recording id, `lib/journey-model.ts` projects them
 * into the `Journey` handed in as a prop, and this file paints it. There is no
 * client-side derivation of a step's state, because the list, the guide and
 * the saved journey would then hold three answers to one question.
 *
 * Three decisions the projection encodes, which this page only has to honor:
 *
 *   EVERY STEP IS SETTLED BY EVIDENCE OR NOT AT ALL. A step names the trace
 *   row that settled it (`focusEvent`), so selecting a step selects the
 *   recorded call behind it, and a step with nothing behind it highlights
 *   nothing rather than a guess.
 *
 *   WAITING NEVER DECAYS INTO FAILURE. A webhook that has not arrived stays
 *   "waiting" with delivery help, and the guide offers "Save journey" rather
 *   than inventing a verdict. No timer on this page can change a step.
 *
 *   SOURCE AND COVERAGE TRAVEL TOGETHER. The example store and Test Lab are
 *   labeled on the session line, on the trace, and on the saved journey, and
 *   both say what they do not prove.
 *
 * It needs no subscription of its own to stay live. The proxy emits REFRESH_UI
 * after each recorded call (app/api/paypal/[...path]/route.ts), the header's
 * single EventSource debounces that into `router.refresh()`, and the dashboard
 * layout is force-dynamic: a step flips because the server correlated recorded
 * evidence, which is the only thing that is allowed to flip it.
 *
 * The header row, session line, banner, stepper, evidence and help blocks are
 * exported because the saved journey (components/dashboard/journey-detail.tsx)
 * renders the same shapes. A recorded journey being read back must not look
 * like a different product from the one that recorded it.
 */

/** What a failed session control says, in the house error voice. */
const START_FAILED =
  "Studio could not start the recording. Nothing is being recorded yet, so " +
  "no evidence was lost. Check that Studio is still running, then start " +
  "recording again.";

const SAVE_FAILED =
  "Studio could not save this journey. The recording is still open and still " +
  "collecting evidence, so nothing was lost. Save it again.";

const DISCARD_FAILED =
  "Studio could not discard this recording. It is still open and still " +
  "collecting evidence. Try discarding it again, or save it instead.";

const FOCUS_FAILED =
  "Studio could not record that choice. This recording still follows the " +
  "checkout it started with, and the other checkout is untouched. Choose " +
  "again.";

/**
 * The one state this page must never paint quietly.
 *
 * `Journey.steps` is empty for any root that is not an order (#356), and a
 * recording's root is always its order: the create-order call the session
 * recorded is what opens the story. So the projection always hands this page
 * the six-step guide, and a session that arrives without one is a bug in the
 * store rather than a journey to draw. Drawn anyway, it is an empty stepper
 * band over a live region counting "0 of 0 steps checked", which reads as a
 * page that is working and has recorded nothing.
 */
const NO_GUIDE =
  "Studio cannot show the checkout guide for this recording, because the " +
  "recording has no checkout at its root. Nothing was lost: the session is " +
  "still open and every call is still being recorded. Open the journeys " +
  "list to read what it has recorded so far.";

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
 * Studio is listening for is drawn in blue, because at 2 of 6 every unreached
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
const TONE_NOTE: Record<Tone, string> = {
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
          ariaLabel={snippet.label}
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
 * Rendered through `JsonBlock`, which is the one way Studio shows a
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
                aria-pressed={selected}
                className={cn(
                  "flex h-full min-h-14 w-full flex-col items-stretch justify-start gap-1 border-b-2 border-transparent bg-zinc-950 px-3 py-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                  selected
                    ? "border-blue-500 bg-zinc-900"
                    : "hover:bg-zinc-900/60",
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="text-[11px] tabular-nums text-zinc-500">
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
 * A settled step reads what happened, the evidence that says so, and exactly
 * one link to the record behind it. "Why this step matters" stays on a step
 * that has not settled, where it says why the wait is worth having; on a
 * completed step it was 30 words between the developer and the evidence, and
 * on the failed one it pushed the repair below the fold (review finding 4).
 */
export function StepPanel({
  step,
  chipState,
  position,
  total,
  happened,
  shares,
}: {
  step: JourneyStep;
  /** "waiting-later" where the recording has not reached this step yet, so
      the panel and the stepper cell say the same thing. */
  chipState: ChipState;
  position: number;
  total: number;
  /** One sentence naming what the evidence behind a settled step shows. */
  happened?: string;
  /** The idempotency key the settling call shared with its retry, where it
      shared one. */
  shares?: JourneyEvent["sharesRequestId"];
}) {
  const failure = step.state === "failed" ? step.failure : undefined;
  const evidence = failure ? failure.evidence : step.evidence;
  const settled = step.state === "completed" || step.state === "failed";

  return (
    <section
      aria-labelledby="step-title"
      className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950"
    >
      <div className="shrink-0 border-b border-zinc-800 p-4">
        <p className="text-xs text-zinc-400">
          Step {position} of {total}
        </p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <h2
            id="step-title"
            className="min-w-0 text-sm font-semibold text-zinc-100"
          >
            {step.title}
          </h2>
          <StatusChip state={chipState} />
        </div>
      </div>
      {/* The only scroller in the panel, and focusable because a region that
          scrolls has to be reachable from the keyboard. */}
      <div
        tabIndex={0}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
      >
        {failure ? (
          <HelpBlock help={failure} tone="red" actionAfterSteps />
        ) : null}
        {settled && !failure && happened ? (
          <p className="text-[13px] leading-5 text-zinc-300">{happened}</p>
        ) : null}
        {!settled && step.pending ? (
          <HelpBlock help={step.pending} tone={STATE_COPY[step.state].tone} />
        ) : null}
        {settled && evidence ? (
          <EvidenceBlock
            evidence={evidence}
            hideRecord={Boolean(failure?.action)}
            {...(shares ? { shares } : {})}
          />
        ) : null}
        {!settled ? (
          <div
            className={cn(
              "rounded-lg border-l-[3px] px-3 py-2",
              TONE_NOTE.blue,
            )}
          >
            <p className="text-[13px] font-semibold">Why this step matters</p>
            <p className="mt-1 text-[13px] leading-5">{step.why}</p>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function SourceChooser({
  sources,
  sourceId,
  mode,
  onSource,
  onStart,
  pending,
  error,
  focusOnMount,
}: {
  sources: readonly Source[];
  sourceId: JourneySourceId;
  /** The API target a session opened now would record against. */
  mode: JourneyMode;
  onSource: (id: JourneySourceId) => void;
  onStart: () => void;
  /** True while the start action is in flight, so it cannot be sent twice. */
  pending: boolean;
  /** What went wrong starting the last recording, in the flow of the panel. */
  error: string | null;
  /** True when the chooser is back because a recording was discarded, so
      focus lands on the chosen source rather than on the document body
      (review finding 3). */
  focusOnMount: boolean;
}) {
  const selectedRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (focusOnMount) selectedRef.current?.focus();
  }, [focusOnMount]);

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <fieldset>
        <legend className="text-sm font-semibold text-zinc-100">
          What should Studio watch?
        </legend>
        <p className="mt-1 text-xs text-zinc-400">
          Only the first option proves your own checkout UI. The other two are
          labeled for what they are wherever they appear.
        </p>
        <div className="mt-4 grid gap-3 lg:grid-cols-3">
          {sources.map((source) => {
            const selected = source.id === sourceId;
            return (
              <label
                key={source.id}
                className={cn(
                  "flex cursor-pointer flex-col gap-2 rounded-xl border p-3 transition-colors",
                  selected
                    ? "border-blue-700 bg-blue-950/20"
                    : "border-zinc-800 bg-zinc-950 hover:border-zinc-700",
                )}
              >
                <span className="flex items-start gap-2">
                  <input
                    ref={selected ? selectedRef : null}
                    type="radio"
                    name="journey-source"
                    value={source.id}
                    checked={selected}
                    onChange={() => onSource(source.id)}
                    className="mt-0.5 accent-blue-500"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-zinc-100">
                      {source.label}
                    </span>
                    <span className="mt-0.5 block text-xs text-zinc-400">
                      {source.recommendation}
                    </span>
                  </span>
                </span>
                <span
                  className={cn(
                    "inline-flex w-fit rounded border px-1.5 py-0.5 text-xs",
                    TONE_CLASSES[source.coverageTone],
                  )}
                >
                  {source.coverage}
                </span>
                <span className="text-xs leading-5 text-zinc-400">
                  {source.description}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
        {/* The target is read on the server as the page renders, so the
            sentence names what a session opened now would actually record
            against rather than describing the setting in the abstract. */}
        <p className="text-xs text-zinc-400">
          {mode === "offline"
            ? "Studio will record against the local emulator, which can complete every step including approval and its generated webhook."
            : "Studio will record against the PayPal sandbox, where delivery is asynchronous: the guide keeps a missing step visible instead of inventing it."}
        </p>
        <div className="flex items-center gap-2">
          <ButtonLink href="/dashboard/journeys" variant="ghost" size="md">
            Back to journeys
          </ButtonLink>
          <Button
            variant="primary"
            size="md"
            onClick={onStart}
            disabled={pending}
          >
            Start recording
          </Button>
        </div>
      </div>
      {error ? <InlineError role="alert">{error}</InlineError> : null}
    </section>
  );
}

export function JourneyRecording({
  journey,
  sources,
  mode,
}: {
  /** The open session, or null when there is none and a source is chosen. */
  journey: Journey | null;
  sources: readonly Source[];
  /** Studio's current API target, for the chooser: a journey carries its own. */
  mode: JourneyMode;
}) {
  const router = useRouter();
  /* The Journeys empty state links here with ?source=example, so a developer
     who asked for the example store does not arrive with "My application"
     preselected. The dashboard layout is force-dynamic, so this is read on
     the server for the first paint rather than after a client commit. */
  const asked = useSearchParams().get("source");
  const [sourceId, setSourceId] = useState<JourneySourceId>(
    () =>
      sources.find((candidate) => candidate.id === asked)?.id ??
      (sources[0] ?? DEFAULT_SOURCE).id,
  );
  /* The developer's own step choice. It holds until the next piece of
     evidence lands, and then selection goes back to following the work
     (review finding 1). */
  const [pick, setPick] = useState<JourneyStepId | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  /* Set the moment a journey is saved: the page is on its way to the saved
     journey, and the control must not send a second save behind it. */
  const [leaving, setLeaving] = useState(false);
  /* What the live region says after an action that replaces the page around
     the developer. Empty means the count line speaks instead. */
  const [notice, setNotice] = useState("");
  const discardRef = useRef<HTMLButtonElement | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const confirmOpened = useRef(false);

  const start = useServerAction({ fallbackError: START_FAILED });
  const save = useServerAction({ fallbackError: SAVE_FAILED });
  const discard = useServerAction({ fallbackError: DISCARD_FAILED });
  const focus = useServerAction({ fallbackError: FOCUS_FAILED });

  const steps = journey?.steps ?? [];
  /* Selection follows the evidence, so the pick is dropped when a step
     settles or when a different session is open. Done during render, which is
     React's own way to reset state from changed props: the same pattern as
     components/layout/activity-feed.tsx. */
  const serverKey = journey ? `${journey.id}:${settledCount(steps)}` : "none";
  const [pickKey, setPickKey] = useState(serverKey);
  if (pickKey !== serverKey) {
    setPickKey(serverKey);
    setPick(null);
  }

  /* Closing the confirm returns focus to the control that opened it, and
     opening it moves focus to the safe answer: a two-step confirm that drops
     focus on the body is the bug it was added to fix (review finding 3). */
  useEffect(() => {
    if (confirmingDiscard) {
      confirmOpened.current = true;
      keepRef.current?.focus();
      return;
    }
    if (!confirmOpened.current) return;
    confirmOpened.current = false;
    discardRef.current?.focus();
  }, [confirmingDiscard]);

  function startRecording() {
    setNotice("");
    start.run(() => startRecordingAction(sourceId), {
      onSuccess: () => {
        setConfirmingDiscard(false);
        /* Without the query the next reload opens the session rather than the
           chooser it came from. */
        router.push("/dashboard/journeys/record");
      },
    });
  }

  function saveJourney(id: string) {
    save.run(() => saveRecordingAction(id), {
      onSuccess: () => {
        setLeaving(true);
        /* The journey is the record now, so the developer lands on it rather
           than on a confirmation screen that repeats what the journey already
           says (review finding 2). */
        router.push(`/dashboard/journeys/${id}?saved=1`);
      },
    });
  }

  /* The way out that is not a save. Without it an open session is a trap: the
     session is server state, so a developer who started a recording would
     never see the entry actions again, in this tab or any other. It discards
     recorded evidence, so it asks first. */
  function discardRecording(id: string, recordedCount: number) {
    const lost =
      recordedCount === 0
        ? "Nothing had been recorded."
        : recordedCount === 1
          ? "Its 1 recorded event was not kept."
          : `Its ${recordedCount} recorded events were not kept.`;
    discard.run(() => discardRecordingAction(id), {
      onSuccess: () => {
        setConfirmingDiscard(false);
        setNotice(
          `Recording discarded. ${lost} Choose a source to record another journey.`,
        );
      },
    });
  }

  if (!journey) {
    return (
      <div className="flex flex-col p-4 sm:p-6">
        <JourneyPageHeader title="Record a journey" />
        <p aria-live="polite" role="status" className="sr-only">
          {notice}
        </p>
        <p className="mt-3 max-w-3xl text-[13px] leading-5 text-zinc-400">
          A live recording session: Studio watches its own activity and checks
          each step off from the evidence it recorded, so the guide never asks
          you to confirm what it cannot see.
        </p>
        <div className="mt-4">
          <SourceChooser
            sources={sources}
            sourceId={sourceId}
            mode={mode}
            onSource={setSourceId}
            onStart={startRecording}
            pending={start.isPending}
            error={start.error}
            focusOnMount={notice !== ""}
          />
        </div>
      </div>
    );
  }

  if (steps.length === 0) {
    return (
      <div className="flex flex-col p-4 sm:p-6">
        <JourneyPageHeader title="Record a journey" />
        <InlineError role="alert">{NO_GUIDE}</InlineError>
        <div className="mt-3">
          <ButtonLink href="/dashboard/journeys" variant="primary" size="md">
            Go to journeys
          </ButtonLink>
        </div>
      </div>
    );
  }

  const source = sourceFor(journey.source);
  const total = steps.length;
  const checked = completedCount(steps);
  const failedCount = steps.filter((step) => step.state === "failed").length;
  const failed = failedStep(steps);
  const waitingIndex = steps.findIndex((step) => step.state === "waiting");
  const waitingStep = waitingIndex === -1 ? undefined : steps[waitingIndex];
  const settledAll = waitingIndex === -1;
  const pickedIndex = pick ? steps.findIndex((step) => step.id === pick) : -1;
  const selectedIndex = pickedIndex !== -1 ? pickedIndex : attentionStep(steps);
  const selectedStep = steps[selectedIndex];
  /* The trace row the selected step points at, or -1 when its evidence has
     not arrived: a waiting step highlights nothing rather than a guess. */
  const focusIndex = selectedStep?.focusEvent ?? -1;
  /* What happened, in the words of the event that settled the step. */
  const settlingEvent =
    focusIndex === -1 ? undefined : journey.events[focusIndex];
  const selectedKinds = new Set(
    (settlingEvent?.touches ?? []).map((touch) => touch.kind),
  );
  const lastEvent = journey.events.at(-1);
  const elapsedMs = lastEvent ? lastEvent.at + (lastEvent.durationMs ?? 0) : 0;
  const recordedCount = journey.events.length;
  const discardPrompt =
    recordedCount === 0
      ? "Discard this recording? Nothing has been recorded yet."
      : recordedCount === 1
        ? "Discard this recording? Its 1 recorded event will not be kept."
        : `Discard this recording? Its ${recordedCount} recorded events will not be kept.`;
  /* The word says what the session is doing and the count says how far it
     got: "Recording, idle" read as a contradiction once every step had
     settled (review finding 18). A settled recording with a failure in it
     says so here, because "Settled" in green 60px above a red failure was
     the loudest disagreement on the page (review finding 6). */
  const settledFailure = settledAll && failed !== undefined;
  const status = settledFailure
    ? "Settled with a failure"
    : settledAll
      ? "Settled"
      : "Waiting for activity";
  const statusTone: Tone = settledFailure
    ? "red"
    : settledAll
      ? "green"
      : "blue";
  const stepperCells: StepperCell[] = steps.map((step, index) => ({
    id: step.id,
    title: step.title,
    chip: {
      state: stepChipState(step.state, index === waitingIndex),
      label: STATE_COPY[step.state].label,
    },
  }));
  /* One of the two checkouts the session recorded a create-order call for.
     Never merged into this story: the developer says which one this journey
     follows, and the other keeps its own evidence. */
  const otherRoot = journey.otherRoots[0];
  /* One region for every failure a session control can report, so a refused
     save or discard is announced rather than left to the button's own look. */
  const sessionError = save.error ?? discard.error ?? focus.error;

  function selectTraceRow(index: number) {
    const step = steps.find((candidate) => candidate.focusEvent === index);
    if (step) setPick(step.id);
  }

  /* The stepper hands back a cell id as a string, so the pick is the step
     that OWNS that id rather than an assertion about it. */
  function selectStep(id: string) {
    const step = steps.find((candidate) => candidate.id === id);
    if (step) setPick(step.id);
  }

  const headerControls = confirmingDiscard ? (
    <div
      role="alert"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        setConfirmingDiscard(false);
      }}
      className="flex flex-wrap items-center justify-end gap-2 rounded-lg border border-amber-800/70 bg-amber-950/20 px-2 py-1"
    >
      <p className="text-xs leading-4 text-amber-100">{discardPrompt}</p>
      <Button
        variant="danger"
        size="md"
        className="h-7"
        onClick={() => discardRecording(journey.id, recordedCount)}
        disabled={discard.isPending}
      >
        Discard recording
      </Button>
      <Button
        ref={keepRef}
        variant="ghost"
        size="md"
        className="h-7 border border-amber-800/70"
        onClick={() => setConfirmingDiscard(false)}
      >
        Keep recording
      </Button>
    </div>
  ) : (
    <>
      <Button
        ref={discardRef}
        variant="ghost"
        size="md"
        className="h-8 border border-zinc-700"
        onClick={() => setConfirmingDiscard(true)}
      >
        Discard recording
      </Button>
      <Button
        variant="primary"
        size="md"
        className="h-8"
        onClick={() => saveJourney(journey.id)}
        disabled={save.isPending || leaving}
      >
        Save journey
      </Button>
    </>
  );

  /* One banner slot, one banner. In order: the question that has controls and
     no answer yet, then the verdict once nothing is waiting. Three stacked
     cards used to push the stage down by 150px, and a green "Settled" pill
     sat 60px above a red failure (review findings 4 and 6). */
  const banner = otherRoot ? (
    <JourneyBanner tone="amber" role="alert">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="min-w-0">
          A second create order request arrived and does not name this
          recording&apos;s order, so Studio keeps following this checkout.
          Neither checkout borrows evidence from the other.
        </p>
        <span className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            variant="default"
            size="md"
            disabled={focus.isPending}
            onClick={() =>
              focus.run(() => switchFocusAction(journey.id, otherRoot.orderId))
            }
          >
            Switch focus to the new checkout
          </Button>
          <Button
            variant="ghost"
            size="md"
            className="border border-amber-800/70"
            disabled={focus.isPending}
            onClick={() =>
              focus.run(() => keepSeparateAction(journey.id, otherRoot.orderId))
            }
          >
            Keep it as a separate journey
          </Button>
        </span>
      </div>
    </JourneyBanner>
  ) : settledAll ? (
    <JourneyBanner tone={failed ? "red" : "green"}>
      {/* "Every step is checked" may not be true of a settled recording: a
          step nothing was configured to observe, and one nothing made due,
          are settled without being checked. Claiming otherwise here is the
          exact claim #444 exists to stop. */}
      {failed
        ? `Every step is settled and step ${failed.position} of ${total} failed: ${failed.title}. Save the journey to keep the failure and its evidence.`
        : checked === total
          ? "Every step is checked from recorded evidence. Save the journey to keep it as history."
          : `Nothing is waiting: ${checked} of ${total} steps are checked from recorded evidence, and the rest could not be observed in this recording. Save the journey to keep it as history.`}
    </JourneyBanner>
  ) : null;

  /* Plain facts, in the order a developer asks them: which session, recorded
     from where, against what, and what that proves. */
  const sessionFacts: ReactNode[] = [
    <span key="session" className="font-mono">
      {journey.recordingId}
    </span>,
    source.badge,
    JOURNEY_MODE_LABEL[journey.mode],
    <span key="coverage" className="text-zinc-300">
      {source.coverage}
    </span>,
  ];

  return (
    <div className="flex flex-col p-4 sm:p-6">
      <JourneyPageHeader title="Record a journey" controls={headerControls} />

      {/* One region for both stages, so discarding a recording announces its
          result even though the line that held the count has gone. */}
      <p aria-live="polite" role="status" className="sr-only">
        {notice ||
          `${checked} of ${total} steps checked. ${
            waitingStep
              ? `Waiting for ${waitingStep.title}.`
              : "No step is waiting."
          }`}
      </p>

      {sessionError ? (
        <InlineError role="alert">{sessionError}</InlineError>
      ) : null}

      <div className="mt-3">
        <JourneySessionLine
          status={{
            label: status,
            tone: statusTone,
            pulsing: waitingIndex !== -1,
            failed: settledFailure,
          }}
          facts={sessionFacts}
          right={
            <>
              <span className="text-[13px] font-semibold tabular-nums text-zinc-100">
                {checked} of {total} steps checked
                {failedCount > 0 ? `, ${failedCount} failed` : ""}
              </span>
              <span aria-hidden className="text-zinc-600">
                ·
              </span>
              <span className="text-xs tabular-nums text-zinc-400">
                {formatElapsed(elapsedMs)}
              </span>
            </>
          }
        />
      </div>

      <div className="mt-4">
        <JourneyStepper
          cells={stepperCells}
          selectedId={selectedStep?.id ?? ""}
          onSelect={selectStep}
          label="Checkout guide"
          description="Each step is checked from recorded evidence. Nothing here can be marked done by hand."
        />
      </div>

      {banner ? <div className="mt-4">{banner}</div> : null}

      {/* The stage: the trace, then the step it selected. Both exactly as tall
          as the viewport allows, so the repair for a rejected capture is read
          without scrolling a box inside a scrolling page (review findings 1
          and 4). The buyer's screen stays on the saved journey, where it is
          the only way to see it, and the resource map is the trace's own
          footer now. */}
      <div className="mt-4 grid min-w-0 gap-4 lg:h-[clamp(504px,calc(100vh_-_396px),760px)] lg:grid-cols-[minmax(0,1fr)_21rem] lg:grid-rows-[minmax(0,1fr)] 2xl:grid-cols-[minmax(0,1fr)_23rem]">
        <JourneyTrace
          events={journey.events}
          selectedIndex={focusIndex}
          selectedKinds={selectedKinds}
          onSelect={selectTraceRow}
          caption={`${source.recordedFrom} through Studio's proxy. Matched on explicit recorded values only.`}
          emptyLabel="Nothing recorded yet. The first request your application sends through Studio's proxy starts this trace."
          resources={journey.resources}
          onSelectResource={selectTraceRow}
          stageClassName="flex-1 min-h-0"
        />
        <aside
          aria-label="Selected step"
          className="flex min-h-0 min-w-0 flex-col"
        >
          {selectedStep ? (
            <StepPanel
              key={selectedStep.id}
              step={selectedStep}
              chipState={stepChipState(
                selectedStep.state,
                selectedIndex === waitingIndex,
              )}
              position={selectedIndex + 1}
              total={total}
              {...(settlingEvent ? { happened: settlingEvent.summary } : {})}
              {...(settlingEvent?.sharesRequestId
                ? { shares: settlingEvent.sharesRequestId }
                : {})}
            />
          ) : null}
        </aside>
      </div>
    </div>
  );
}
