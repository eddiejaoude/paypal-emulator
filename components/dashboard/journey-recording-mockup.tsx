"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import {
  CrossIcon,
  formatElapsed,
  JourneyTrace,
  PlayIcon,
  StatusChip,
  TabStrip,
  TONE_CLASSES,
  type ChipState,
  type Tone,
} from "@/components/dashboard/journey-visuals";
import {
  DEFAULT_RECORDING,
  DEFAULT_SOURCE,
  RECORDINGS,
  SOURCES,
  stepState,
  type GuideStep,
  type Snippet,
  type SourceId,
  type StepEvidence,
  type StepHelp,
  type StepState,
} from "@/components/dashboard/journey-fixtures";
import {
  appendSaved,
  clearSession,
  readSession,
  SESSION_DEFAULT,
  writeSession,
  type StoredSession,
} from "@/components/dashboard/journey-prototype-store";
import { Button, ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { cn } from "@/lib/cn";

/**
 * Guided recording session, interaction prototype for issue #444.
 *
 * Nothing here reads Studio records. The recordings in
 * components/dashboard/journey-fixtures.ts are the fixture, and the
 * "simulate" strip stands in for the activity stream the real page
 * subscribes to: in the product a step flips because the server correlated
 * recorded evidence, never because the developer pressed a button.
 *
 * Three decisions the fixture encodes, because they are the point of the
 * issue rather than decoration:
 *
 *   EVERY STEP IS SETTLED BY EVIDENCE OR NOT AT ALL. A step names the event
 *   that settles it (`settledBy`), so a step cannot be completed without a
 *   recorded request, response, resource state, webhook or handler attempt to
 *   point at. `{ by: "nothing" }` is the honest third answer: this recording
 *   can never settle that step.
 *
 *   WAITING NEVER DECAYS INTO FAILURE. The sandbox recording ends with a
 *   webhook that has not arrived. It stays "waiting" with delivery help, and
 *   the guide offers "Save journey" rather than inventing a verdict.
 *
 *   SOURCE AND COVERAGE TRAVEL TOGETHER. The example store and Test Lab are
 *   labeled on the session line, on the trace, and on the saved journey,
 *   and both say what they do not prove.
 *
 * The session and the saved journeys live in
 * components/dashboard/journey-prototype-store.ts, shared with the Journeys
 * list and one saved journey, so the whole workflow is walkable.
 */

/** How fast the prototype pretends activity is arriving. */
const SIMULATION_STEP_MS = 1100;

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

export function EvidenceBlock({
  evidence,
  hideRecord = false,
}: {
  evidence: StepEvidence;
  /** A failed step carries the record link above the table instead, so the
      table does not repeat it (review finding 4). */
  hideRecord?: boolean;
}) {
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
      {evidence.payload ? (
        <details className="rounded-lg border border-zinc-800 bg-zinc-900/60">
          <summary className="cursor-pointer px-3 py-2 text-xs text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
            Recorded payload
          </summary>
          <pre
            tabIndex={0}
            aria-label="Recorded payload"
            className="max-h-48 overflow-auto border-t border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
          >
            <code>{JSON.stringify(evidence.payload, null, 2)}</code>
          </pre>
        </details>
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
  prototypePill = false,
  badge,
  controls,
}: {
  title: string;
  /** Only the prototypes claim it: the pill says this is not shipped. */
  prototypePill?: boolean;
  /** An extra label beside the title, for Studio's own example journeys. */
  badge?: ReactNode;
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
        {prototypePill ? (
          <span className="rounded-full border border-violet-800/60 bg-violet-950/30 px-2 py-0.5 text-[11px] font-medium text-violet-300">
            UI prototype
          </span>
        ) : null}
        {badge}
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
 * One sentence about the whole recording, in the outcome card the example
 * journey page already used: a 3px bar in the tone against the same zinc
 * panel as everything else. Success was painted as loudly as failure, so a
 * red card had to compete with a green wall (review finding 6).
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
  state,
  chipState,
  position,
  total,
  happened,
}: {
  step: GuideStep;
  state: StepState;
  /** "waiting-later" where the recording has not reached this step yet, so
      the panel and the stepper cell say the same thing. */
  chipState: ChipState;
  position: number;
  total: number;
  /** One sentence naming what the evidence behind a settled step shows. */
  happened?: string;
}) {
  const failure = state === "failed" ? step.failure : undefined;
  const evidence = failure ? failure.evidence : (step.evidence ?? undefined);
  const settled = state === "completed" || state === "failed";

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
        {!settled ? (
          <HelpBlock help={step.pending} tone={STATE_COPY[state].tone} />
        ) : null}
        {settled && evidence ? (
          <EvidenceBlock
            evidence={evidence}
            hideRecord={Boolean(failure?.action)}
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
  sourceId,
  onSource,
  recordingId,
  onStart,
  focusOnMount,
}: {
  sourceId: SourceId;
  onSource: (id: SourceId) => void;
  recordingId: string;
  onStart: () => void;
  /** True when the chooser is back because a recording was discarded, so
      focus lands on the chosen source rather than on the document body
      (review finding 3). */
  focusOnMount: boolean;
}) {
  const recording =
    RECORDINGS.find((candidate) => candidate.id === recordingId) ??
    DEFAULT_RECORDING;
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
          {SOURCES.map((source) => {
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
        <p className="text-xs text-zinc-400">
          Studio will record against{" "}
          {recording.mode === "Emulator"
            ? "the local emulator"
            : "PayPal sandbox"}
          . Sandbox journeys can contain delayed or missing evidence, and the
          guide keeps those gaps visible.
        </p>
        <div className="flex items-center gap-2">
          <ButtonLink href="/dashboard/journeys" variant="ghost" size="md">
            Back to journeys
          </ButtonLink>
          <Button variant="primary" size="md" onClick={onStart}>
            Start recording
          </Button>
        </div>
      </div>
    </section>
  );
}

/**
 * How a saved journey is labeled: a capture that PayPal rejected is a
 * finished journey with a failure in it, not an unfinished one. Conflating
 * the two is how a developer reads "incomplete" and goes looking for evidence
 * that was never due. The Journeys list and the saved journey both read it.
 */
export type SavedOutcome = "complete" | "failed" | "incomplete";

export function JourneyRecordingMockup() {
  const router = useRouter();
  const [stored, setStored] = useState<StoredSession | null>(null);
  const restoring = stored === null;
  const session = stored ?? SESSION_DEFAULT;

  useEffect(() => {
    /* Queued, so the state change lands after the commit rather than inside
       it: a synchronous setState here is a cascading render.

       The Journeys list links here with ?source=example, so a developer who
       asked for the example store does not arrive with "My application"
       preselected. Read from the location rather than with useSearchParams:
       this component is the whole page, and a hook that suspends would
       suspend all of it. */
    queueMicrotask(() => {
      const restored = readSession();
      const asked = new URLSearchParams(window.location.search).get("source");
      const wanted = SOURCES.find((candidate) => candidate.id === asked);
      setStored(
        wanted && restored.stage === "choose"
          ? { ...restored, sourceId: wanted.id }
          : restored,
      );
    });
  }, []);
  const { stage, sourceId, recordingId, cursor, secondRoot } = session;
  /* The simulate timer is this tab's business, so it stays in component
     state: a reload should resume the recording, not the replay. */
  const [simulating, setSimulating] = useState(false);
  /* A recording this tab started is not a resumed one, which is how the
     resume notice stays honest without persisting a flag. */
  const [startedHere, setStartedHere] = useState(false);
  /* The developer's own step choice, and the settled count it was made at: it
     holds until the next piece of evidence lands, and then selection goes
     back to following the work (review finding 1). */
  const [pick, setPick] = useState<{
    stepId: string;
    atSettled: number;
  } | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  /* Set the moment a journey is saved. The page is on its way to the saved
     journey, and a prototype control pressed on the way out must not write a
     new session behind it (review finding 12). */
  const [saved, setSaved] = useState(false);
  /* What the live region says after an action that replaces the page around
     the developer. Empty means the count line speaks instead. */
  const [notice, setNotice] = useState("");
  const discardRef = useRef<HTMLButtonElement | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const confirmOpened = useRef(false);

  const recording =
    RECORDINGS.find((candidate) => candidate.id === recordingId) ??
    DEFAULT_RECORDING;
  const source =
    SOURCES.find((candidate) => candidate.id === sourceId) ?? DEFAULT_SOURCE;
  const lastIndex = recording.events.length - 1;
  const resumed = stage === "recording" && !startedHere;
  /* The replay controls may only drive a live session. */
  const stripLive = stage === "recording" && !saved;

  const update = useCallback(
    (patch: Partial<StoredSession>) => {
      const next = { ...session, ...patch };
      writeSession(next);
      setStored(next);
    },
    [session],
  );

  useEffect(() => {
    if (!simulating || stage !== "recording" || cursor >= lastIndex) return;
    const timer = window.setTimeout(() => {
      const next = Math.min(lastIndex, cursor + 1);
      update({ cursor: next });
      if (next >= lastIndex) setSimulating(false);
    }, SIMULATION_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [cursor, lastIndex, simulating, stage, update]);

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

  const total = recording.steps.length;
  const stepRows = recording.steps.map((step) => ({
    step,
    state: stepState(step, recording, cursor),
  }));
  const states = stepRows.map((row) => row.state);
  const completedCount = states.filter((state) => state === "completed").length;
  const failedCount = states.filter((state) => state === "failed").length;
  const failedIndex = states.findIndex((state) => state === "failed");
  const failedStep =
    failedIndex === -1
      ? undefined
      : {
          title: recording.steps[failedIndex]!.title,
          position: failedIndex + 1,
        };
  const waitingIndex = states.findIndex((state) => state === "waiting");
  const waitingStep =
    waitingIndex === -1 ? undefined : recording.steps[waitingIndex];
  const settledAll = waitingIndex === -1;
  /* Steps settled by evidence, which is the number that moves when the
     recording learns something. */
  const settledCount = states.filter(
    (state) => state === "completed" || state === "failed",
  ).length;
  /* The step that needs attention: the first one waiting or failed, and the
     last step once nothing is waiting. Selection follows it, so a developer
     never arrives at a settled recording reading step 1 with the failure
     below the fold (review finding 1). */
  const attentionIndex = states.findIndex(
    (state) => state === "waiting" || state === "failed",
  );
  const pickedIndex =
    pick && pick.atSettled === settledCount
      ? recording.steps.findIndex((step) => step.id === pick.stepId)
      : -1;
  const selectedIndex =
    pickedIndex !== -1
      ? pickedIndex
      : attentionIndex !== -1
        ? attentionIndex
        : total - 1;
  const selectedStep = recording.steps[selectedIndex] ?? recording.steps[0]!;
  const selectedState = stepState(selectedStep, recording, cursor);
  const selectedPosition = recording.steps.indexOf(selectedStep) + 1;
  /* Only the first waiting step is the one Studio is listening for. The
     stepper and the panel read that from one place, so they cannot disagree. */
  const selectedChipState = stepChipState(
    selectedState,
    selectedIndex === waitingIndex,
  );
  const stepperCells = stepRows.map(({ step, state }, index) => ({
    id: step.id,
    title: step.title,
    chip: {
      state: stepChipState(state, index === waitingIndex),
      label: STATE_COPY[state].label,
    },
  }));
  /* The trace row the selected step points at, or -1 when its evidence has
     not arrived: a waiting step highlights nothing rather than a guess. */
  const focusIndex =
    selectedStep.settledBy.by === "event" &&
    selectedStep.settledBy.index <= cursor
      ? selectedStep.settledBy.index
      : -1;
  /* What happened, in the words of the event that settled the step. */
  const settlingEvent =
    focusIndex === -1 ? undefined : recording.events[focusIndex];
  const reachedEvents = recording.events.slice(0, cursor + 1);
  const latestEvent = recording.events[cursor];
  const elapsedMs = latestEvent
    ? latestEvent.at + (latestEvent.durationMs ?? 0)
    : 0;
  const selectedKinds = new Set(
    (recording.events[focusIndex]?.touches ?? []).map((touch) => touch.kind),
  );
  const recordedCount = cursor + 1;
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
  const settledFailure = settledAll && failedStep !== undefined;
  const status = settledFailure
    ? "Settled with a failure"
    : settledAll
      ? "Settled"
      : simulating
        ? "Recording"
        : "Waiting for activity";
  const statusTone: Tone = settledFailure
    ? "red"
    : settledAll
      ? "green"
      : simulating
        ? "red"
        : "blue";

  function startRecording() {
    update({ stage: "recording", cursor: -1, secondRoot: "none" });
    setPick(null);
    setNotice("");
    setConfirmingDiscard(false);
    setStartedHere(true);
    setSimulating(true);
  }

  function chooseRecording(nextId: string) {
    if (saved) return;
    const next =
      RECORDINGS.find((candidate) => candidate.id === nextId) ??
      DEFAULT_RECORDING;
    update({ recordingId: next.id, cursor: -1, secondRoot: "none" });
    setPick(null);
    setSimulating(false);
  }

  function saveJourney() {
    setSimulating(false);
    setSaved(true);
    /* The recording's own id is the journey's id: each fixture is one
       journey, so saving the same one twice replaces it rather than listing
       it twice. */
    appendSaved({
      id: recording.sessionId,
      recordingId: recording.id,
      sourceId: source.id,
      cursor,
      savedAt: new Date().toISOString(),
    });
    /* The journey is the record now, so the session is over and the developer
       lands on the journey rather than on a confirmation screen that repeats
       what the journey already says (review finding 2). */
    clearSession();
    router.push(`/dashboard/journeys/${recording.sessionId}?saved=1`);
  }

  /* The way out that is not a save. Without it an open session is a trap: the
     stage is persisted, so a developer who started a recording never saw the
     entry actions again, in this tab or any other. It discards recorded
     evidence, so it asks first. */
  function discardRecording() {
    const lost =
      recordedCount === 0
        ? "Nothing had been recorded."
        : recordedCount === 1
          ? "Its 1 recorded event was not kept."
          : `Its ${recordedCount} recorded events were not kept.`;
    setSimulating(false);
    setStartedHere(false);
    setConfirmingDiscard(false);
    setPick(null);
    setNotice(
      `Recording discarded. ${lost} Choose a source to record another journey.`,
    );
    update({ stage: "choose", cursor: -1, secondRoot: "none" });
  }

  function selectStep(id: string) {
    setPick({ stepId: id, atSettled: settledCount });
  }

  function selectTraceRow(index: number) {
    const step = recording.steps.find(
      (candidate) =>
        candidate.settledBy.by === "event" &&
        candidate.settledBy.index === index,
    );
    if (step) selectStep(step.id);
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
        onClick={discardRecording}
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
        onClick={saveJourney}
        disabled={saved}
      >
        Save journey
      </Button>
    </>
  );

  /* One banner slot, one banner. In order: the question that has controls and
     no answer yet, then the verdict once nothing is waiting, then the note an
     answered question left behind. Three stacked cards used to push the stage
     down by 150px, and a green "Settled" pill sat 60px above a red failure
     (review findings 4 and 6). */
  const banner =
    secondRoot === "offered" ? (
      <JourneyBanner tone="amber" role="alert">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p className="min-w-0">
            A second create order request arrived and does not name this
            recording&apos;s order, so Studio keeps following this checkout.
          </p>
          <span className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant="default"
              size="md"
              onClick={() => update({ secondRoot: "switched" })}
            >
              Switch focus to the new checkout
            </Button>
            <Button
              variant="ghost"
              size="md"
              className="border border-amber-800/70"
              onClick={() => update({ secondRoot: "kept" })}
            >
              Keep following this checkout
            </Button>
          </span>
        </div>
      </JourneyBanner>
    ) : settledAll ? (
      <JourneyBanner tone={failedStep ? "red" : "green"}>
        {failedStep
          ? `Every step is settled and step ${failedStep.position} failed. Save the journey to keep the failure and its evidence.`
          : "Every step is checked from recorded evidence. Save the journey to keep it as history."}
      </JourneyBanner>
    ) : secondRoot === "kept" || secondRoot === "switched" ? (
      <JourneyBanner tone="zinc">
        {secondRoot === "kept"
          ? "This recording keeps following the first checkout, and neither checkout borrows evidence from the other. The prototype does not record the second one."
          : "Focus moved to the new checkout. The first one was preserved as its own journey, with the steps it had already checked."}
      </JourneyBanner>
    ) : null;

  /* Plain facts, in the order a developer asks them: which session, recorded
     from where, against what, and what that proves. */
  const sessionFacts: ReactNode[] = [
    <span key="session" className="font-mono">
      {recording.sessionId}
    </span>,
    source.badge,
    recording.mode,
    <span key="coverage" className="text-zinc-300">
      {source.coverage}
    </span>,
  ];
  if (resumed) sessionFacts.push("Restored after reload");

  return (
    <div className="flex flex-col p-4 sm:p-6">
      <JourneyPageHeader
        title="Record a journey"
        prototypePill
        controls={
          !restoring && stage === "recording" ? headerControls : undefined
        }
      />

      {/* One region for both stages, so discarding a recording announces its
          result even though the line that held the count has gone. */}
      <p aria-live="polite" role="status" className="sr-only">
        {notice ||
          (stage === "recording"
            ? `${completedCount} of ${total} steps checked. ${
                waitingStep
                  ? `Waiting for ${waitingStep.title}.`
                  : "No step is waiting."
              }`
            : "")}
      </p>

      {/* One panel for every stage, because the prototype tabs point at it:
          an aria-controls naming an element that only exists mid-recording is
          a dangling reference, which axe reports as critical. */}
      <div
        id="recording-stage"
        role="tabpanel"
        aria-labelledby={`recording-stage-tab-${recording.id}`}
        className="min-w-0"
      >
        {restoring ? (
          <p
            role="status"
            className="mt-4 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-6 text-center text-[13px] text-zinc-300"
          >
            Restoring your recording session.
          </p>
        ) : null}

        {!restoring && stage === "choose" ? (
          <>
            <p className="mt-3 max-w-3xl text-[13px] leading-5 text-zinc-400">
              A live recording session: Studio watches its own activity and
              checks each step off from the evidence it recorded, so the guide
              never asks you to confirm what it cannot see.
            </p>
            <div className="mt-4">
              <SourceChooser
                sourceId={sourceId}
                onSource={(next) => update({ sourceId: next })}
                recordingId={recording.id}
                onStart={startRecording}
                focusOnMount={notice !== ""}
              />
            </div>
          </>
        ) : null}

        {!restoring && stage === "recording" ? (
          <>
            <div className="mt-3">
              <JourneySessionLine
                status={{
                  label: status,
                  tone: statusTone,
                  pulsing: simulating,
                  failed: settledFailure,
                }}
                facts={sessionFacts}
                right={
                  <>
                    <span className="text-[13px] font-semibold tabular-nums text-zinc-100">
                      {completedCount} of {total} steps checked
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
                selectedId={selectedStep.id}
                onSelect={selectStep}
                label="Checkout guide"
                description="Each step is checked from recorded evidence. Nothing here can be marked done by hand."
              />
            </div>

            {banner ? <div className="mt-4">{banner}</div> : null}

            {/* The stage: the trace, then the step it selected. Both exactly
                as tall as the viewport allows, so the repair for a rejected
                capture is read without scrolling a box inside a scrolling
                page (review findings 1 and 4). The buyer's screen stays on
                the saved journey, where it is the only way to see it, and the
                resource map is the trace's own footer now. */}
            <div className="mt-4 grid min-w-0 gap-4 lg:h-[clamp(504px,calc(100vh_-_396px),760px)] lg:grid-cols-[minmax(0,1fr)_21rem] lg:grid-rows-[minmax(0,1fr)] 2xl:grid-cols-[minmax(0,1fr)_23rem]">
              <JourneyTrace
                events={reachedEvents}
                cursor={cursor}
                playing={simulating}
                selectedIndex={focusIndex}
                selectedKinds={selectedKinds}
                onSelect={selectTraceRow}
                caption={`${source.recordedFrom} through Studio's proxy. Matched on explicit recorded values only.`}
                emptyLabel="Nothing recorded yet. The first request your application sends through Studio's proxy starts this trace."
                resources={recording.resources}
                onSelectResource={selectTraceRow}
                stageClassName="flex-1 min-h-0"
              />
              <aside
                aria-label="Selected step"
                className="flex min-h-0 min-w-0 flex-col"
              >
                <StepPanel
                  key={selectedStep.id}
                  step={selectedStep}
                  state={selectedState}
                  chipState={selectedChipState}
                  position={selectedPosition}
                  total={total}
                  happened={settlingEvent?.summary}
                />
              </aside>
            </div>
          </>
        ) : null}
      </div>

      {/* Below the stage, and dashed: the product surface reads first and this
          strip is unmistakably scaffolding. */}
      <section
        aria-label="Prototype controls"
        className="mt-4 flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md border border-dashed border-violet-800/60 px-3 py-2"
      >
        <p className="text-[11px] font-semibold text-violet-300">
          Prototype controls
        </p>
        {/* The explanation is the tablist's description rather than a
            paragraph: it is said once, to whoever needs it, and costs the
            page no height. */}
        <p id="prototype-strip-note" className="sr-only">
          The product has no play control. These buttons stand in for activity
          arriving from your application, which is what flips a step in the real
          page.
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <TabStrip
            items={RECORDINGS.map((candidate) => ({
              value: candidate.id,
              label: candidate.label,
            }))}
            value={recording.id}
            onChange={chooseRecording}
            label="Prototype recordings"
            describedById="prototype-strip-note"
            panelId="recording-stage"
            disabled={saved}
            className="flex min-w-0 items-center gap-1 rounded border border-violet-900/50 p-0.5"
            tabClassName={(selected) =>
              cn(
                "whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                selected
                  ? "bg-violet-900/40 text-violet-200"
                  : "text-violet-400 hover:bg-violet-950/40 hover:text-violet-200",
              )
            }
          />
          <Button
            size="md"
            variant="ghost"
            className="h-8 border border-dashed border-violet-800/60 text-violet-200 hover:bg-violet-950/40 hover:text-violet-100"
            onClick={() => {
              setSimulating(false);
              update({ cursor: Math.min(lastIndex, cursor + 1) });
            }}
            disabled={!stripLive || cursor >= lastIndex}
          >
            Next event
          </Button>
          <Button
            size="md"
            variant="ghost"
            className="h-8 border border-dashed border-violet-800/60 text-violet-200 hover:bg-violet-950/40 hover:text-violet-100"
            onClick={() => setSimulating((current) => !current)}
            disabled={!stripLive || cursor >= lastIndex}
          >
            <PlayIcon playing={simulating} />
            {simulating ? "Pause" : "Simulate"}
          </Button>
          <Button
            size="md"
            variant="ghost"
            className="h-8 border border-dashed border-violet-800/60 text-violet-200 hover:bg-violet-950/40 hover:text-violet-100"
            onClick={() =>
              update({
                secondRoot: secondRoot === "none" ? "offered" : "none",
              })
            }
            disabled={!stripLive}
          >
            Second checkout
          </Button>
        </div>
      </section>
    </div>
  );
}
