"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AbsentIcon,
  CheckIcon,
  CrossIcon,
  formatElapsed,
  JourneyTrace,
  PlayIcon,
  ResourceMap,
  Storefront,
  TabStrip,
  TONE_CLASSES,
  type ExperienceState,
  type Tone,
} from "@/components/dashboard/journey-visuals";
import {
  DEFAULT_RECORDING,
  DEFAULT_SOURCE,
  RECORDINGS,
  SOURCES,
  stepState,
  type GuideStep,
  type Recording,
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
 *   labeled on the session strip, on the trace, and on the saved journey,
 *   and both say what they do not prove.
 *
 * The session and the saved journeys live in
 * components/dashboard/journey-prototype-store.ts, shared with the Journeys
 * list and one saved journey, so the whole workflow is walkable.
 */

/** How fast the prototype pretends activity is arriving. */
const SIMULATION_STEP_MS = 1100;

const STATE_COPY: Record<StepState, { label: string; tone: Tone }> = {
  completed: { label: "Completed", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  waiting: { label: "Waiting", tone: "blue" },
  "not-configured": { label: "Not configured", tone: "amber" },
  "not-expected": { label: "Not expected", tone: "zinc" },
};

function StepIcon({ state }: { state: StepState }) {
  if (state === "completed") return <CheckIcon />;
  if (state === "failed") return <CrossIcon />;
  if (state === "waiting")
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
        <circle
          cx="6"
          cy="6"
          r="4.25"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M6 3.5V6l1.75 1"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  return <AbsentIcon />;
}

export function StateBadge({
  state,
  label,
}: {
  state: StepState;
  /** Overrides the live word: a saved journey says "Waiting when saved". */
  label?: string;
}) {
  const copy = STATE_COPY[state];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
        TONE_CLASSES[copy.tone],
        state === "not-expected" || state === "not-configured"
          ? "border-dashed"
          : "",
      )}
    >
      <StepIcon state={state} />
      {label ?? copy.label}
    </span>
  );
}

function SnippetLine({ snippet }: { snippet: Snippet }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-black/30 p-2">
      <p className="text-[11px] text-zinc-400">{snippet.label}</p>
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
          className="border border-zinc-700"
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
          "rounded-lg border px-3 py-2 text-xs leading-5",
          TONE_CLASSES[tone],
        )}
      >
        {help.summary}
      </p>
      {actionAfterSteps ? null : controls}
      <ul className="space-y-2 text-xs leading-5 text-zinc-300">
        {help.steps.map((line) => (
          <li key={line} className="flex gap-2">
            <span
              aria-hidden
              className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-zinc-500"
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
 * One checklist row. When it becomes the selected step it scrolls itself into
 * the checklist's own scroller and moves nothing else: selection follows the
 * recording rather than the developer, so the row that needs attention would
 * otherwise sit below the list's fold (review finding 1). scrollIntoView
 * would also move whichever page container the checklist sits in.
 */
function ChecklistRow({
  step,
  state,
  index,
  cursor,
  selected,
  waitingLabel,
  onSelect,
}: {
  step: GuideStep;
  state: StepState;
  index: number;
  /** Only a dependency: every row's height changes with the evidence the
      recording has reached, so the scroll is recomputed when it moves. */
  cursor: number;
  selected: boolean;
  waitingLabel?: string;
  onSelect: () => void;
}) {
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
  }, [cursor, selected]);

  const evidence = state === "failed" ? step.failure?.evidence : step.evidence;
  const settled = state === "completed" || state === "failed";
  const detail = settled
    ? evidence?.fields[0]
      ? `${evidence.fields[0].name}: ${evidence.fields[0].value}`
      : evidence?.label
    : step.pending.summary;

  return (
    <li ref={rowRef}>
      <Button
        variant="ghost"
        size="none"
        onClick={onSelect}
        aria-pressed={selected}
        className={cn(
          "flex w-full flex-col items-start justify-start gap-1 px-4 py-3 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
          selected
            ? "bg-zinc-900 ring-2 ring-inset ring-blue-500/70"
            : "hover:bg-zinc-900/60",
        )}
      >
        <span className="flex w-full items-start justify-between gap-2">
          <span className="flex min-w-0 gap-2">
            <span className="mt-0.5 text-[11px] tabular-nums text-zinc-500">
              {index + 1}
            </span>
            <span className="min-w-0 text-xs font-semibold text-zinc-100">
              {step.title}
            </span>
          </span>
          <StateBadge
            state={state}
            label={state === "waiting" ? waitingLabel : undefined}
          />
        </span>
        {detail ? (
          <span
            className={cn(
              "w-full min-w-0 break-words pl-5 text-[11px] leading-4",
              settled ? "text-zinc-400" : "text-zinc-300",
            )}
          >
            {detail}
          </span>
        ) : null}
      </Button>
    </li>
  );
}

/** The checklist: one row per step, its state, and the evidence in one line. */
export function Checklist({
  recording,
  cursor,
  selectedStepId,
  waitingLabel,
  onSelect,
}: {
  recording: Recording;
  cursor: number;
  selectedStepId: string;
  /** A saved journey says "Waiting when saved": the row is history there,
      not a step that might still arrive. */
  waitingLabel?: string;
  onSelect: (id: string) => void;
}) {
  return (
    <section
      aria-labelledby="checklist-title"
      className="flex min-w-0 flex-col rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 bg-zinc-900/70 px-4 py-3">
        <h2
          id="checklist-title"
          className="text-sm font-semibold text-zinc-100"
        >
          Checkout guide
        </h2>
        <p className="mt-0.5 text-[11px] text-zinc-400">
          Each step is checked from recorded evidence. Nothing here can be
          marked done by hand.
        </p>
      </div>
      {/* Capped at 384px, so even with the resume and settled lines on the
          strip the selected row stays inside the 900px viewport: six steps
          are 458px unbounded, and a wrapped waiting line adds to that. The
          selected row scrolls itself into this box. */}
      <ol className="max-h-[24rem] divide-y divide-zinc-800/70 overflow-y-auto">
        {recording.steps.map((step, index) => (
          <ChecklistRow
            key={step.id}
            step={step}
            state={stepState(step, recording, cursor)}
            index={index}
            cursor={cursor}
            selected={step.id === selectedStepId}
            waitingLabel={waitingLabel}
            onSelect={() => onSelect(step.id)}
          />
        ))}
      </ol>
    </section>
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
  position,
  total,
  happened,
}: {
  step: GuideStep;
  state: StepState;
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
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 p-4">
        <p className="text-[11px] font-medium text-zinc-400">
          Step {position} of {total}
        </p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <h2
            id="step-title"
            className="min-w-0 text-sm font-semibold text-zinc-100"
          >
            {step.title}
          </h2>
          <StateBadge state={state} />
        </div>
      </div>
      <div className="space-y-4 p-4">
        {failure ? (
          <HelpBlock help={failure} tone="red" actionAfterSteps />
        ) : null}
        {settled && !failure && happened ? (
          <p className="text-xs leading-5 text-zinc-300">{happened}</p>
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
          <div className="rounded-lg border border-blue-900/50 bg-blue-950/20 p-3">
            <p className="text-xs font-semibold text-blue-300">
              Why this step matters
            </p>
            <p className="mt-1 text-xs leading-5 text-blue-200/80">
              {step.why}
            </p>
          </div>
        ) : null}
        {settled && evidence ? (
          <p className="border-t border-zinc-800 pt-3 text-[11px] leading-5 text-zinc-400">
            Matched on explicit request, response, resource, webhook, and
            handler values only. No amount, timestamp, or id-shape matching.
          </p>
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
                    <span className="mt-0.5 block text-[11px] text-zinc-400">
                      {source.recommendation}
                    </span>
                  </span>
                </span>
                <span
                  className={cn(
                    "inline-flex w-fit rounded border px-1.5 py-0.5 text-[11px]",
                    TONE_CLASSES[source.coverageTone],
                  )}
                >
                  {source.coverage}
                </span>
                <span className="text-[11px] leading-5 text-zinc-400">
                  {source.description}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
        <p className="text-[11px] text-zinc-400">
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
  const states = recording.steps.map((step) =>
    stepState(step, recording, cursor),
  );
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
  const experience: ExperienceState =
    recording.events[cursor]?.experience ?? "checkout";
  const recordedCount = cursor + 1;
  const discardPrompt =
    recordedCount === 0
      ? "Discard this recording? Nothing has been recorded yet."
      : recordedCount === 1
        ? "Discard this recording? Its 1 recorded event will not be kept."
        : `Discard this recording? Its ${recordedCount} recorded events will not be kept.`;
  /* The label says what the session is doing and the count says how far it
     got: "Recording, idle" read as a contradiction once every step had
     settled (review finding 18). */
  const status = settledAll
    ? "Settled"
    : simulating
      ? "Recording"
      : "Waiting for activity";
  const statusTone: Tone = simulating ? "red" : settledAll ? "green" : "blue";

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

  return (
    <div className="flex flex-col gap-4 p-4 sm:p-6">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold text-zinc-50">
            Record a journey
          </h1>
          <span className="rounded-full border border-violet-800/60 bg-violet-950/30 px-2 py-0.5 text-[11px] font-medium text-violet-300">
            UI prototype
          </span>
        </div>
        <p className="mt-1 max-w-3xl text-sm text-zinc-400">
          A live recording session: Studio watches its own activity and checks
          each step off from the evidence it recorded, so the guide never asks
          you to confirm what it cannot see.
        </p>
      </header>

      {/* One region for both stages, so discarding a recording announces its
          result even though the strip that held the count has gone. */}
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
        className="flex min-w-0 flex-col gap-4"
      >
        {restoring ? (
          <p
            role="status"
            className="rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-6 text-center text-xs text-zinc-300"
          >
            Restoring your recording session.
          </p>
        ) : null}

        {!restoring && stage === "choose" ? (
          <SourceChooser
            sourceId={sourceId}
            onSource={(next) => update({ sourceId: next })}
            recordingId={recording.id}
            onStart={startRecording}
            focusOnMount={notice !== ""}
          />
        ) : null}

        {!restoring && stage === "recording" ? (
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold",
                    TONE_CLASSES[statusTone],
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "h-2 w-2 rounded-full",
                      simulating
                        ? "animate-pulse bg-red-400 motion-reduce:animate-none"
                        : settledAll
                          ? "bg-green-400"
                          : "bg-blue-400",
                    )}
                  />
                  {status}
                </span>
                <span className="font-mono text-xs text-zinc-400">
                  {recording.sessionId}
                </span>
                <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {source.badge}
                </span>
                <span
                  className={cn(
                    "rounded border px-1.5 py-0.5 text-[11px]",
                    TONE_CLASSES[source.coverageTone],
                  )}
                >
                  {source.coverage}
                </span>
                <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {recording.mode}
                </span>
              </div>
              {/* Discard sits at the left of the action group, with the count
                  between it and the primary: it used to be 7px from "Stop and
                  save" and took a finished recording with one click. */}
              <div className="flex flex-wrap items-center gap-3">
                {confirmingDiscard ? (
                  <div
                    role="alert"
                    onKeyDown={(event) => {
                      if (event.key !== "Escape") return;
                      event.stopPropagation();
                      setConfirmingDiscard(false);
                    }}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-800/70 bg-amber-950/20 px-2.5 py-1.5"
                  >
                    <p className="text-[11px] leading-4 text-amber-100">
                      {discardPrompt}
                    </p>
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={discardRecording}
                    >
                      Discard recording
                    </Button>
                    <Button
                      ref={keepRef}
                      variant="ghost"
                      size="sm"
                      className="border border-amber-800/70"
                      onClick={() => setConfirmingDiscard(false)}
                    >
                      Keep recording
                    </Button>
                  </div>
                ) : (
                  <Button
                    ref={discardRef}
                    variant="ghost"
                    size="md"
                    onClick={() => setConfirmingDiscard(true)}
                    className="border border-zinc-700"
                  >
                    Discard recording
                  </Button>
                )}
                <p className="text-xs tabular-nums text-zinc-400">
                  {completedCount} of {total} steps checked
                  {failedCount > 0 ? `, ${failedCount} failed` : ""} ·{" "}
                  {formatElapsed(elapsedMs)}
                </p>
                <Button
                  variant="primary"
                  size="md"
                  onClick={saveJourney}
                  disabled={saved}
                >
                  Save journey
                </Button>
              </div>
            </div>

            {resumed ? (
              <p className="rounded-xl border border-blue-900/60 bg-blue-950/20 px-4 py-2.5 text-xs leading-5 text-blue-200">
                This session was restored after a reload. Every step already
                checked stays checked, because the evidence behind it is stored
                with the recording rather than in this page.
              </p>
            ) : null}

            {settledAll ? (
              <p
                className={cn(
                  "rounded-xl border px-4 py-3 text-xs leading-5",
                  TONE_CLASSES[failedStep ? "red" : "green"],
                )}
              >
                {failedStep
                  ? `Every step is settled and step ${failedStep.position} failed. Save the journey to keep the failure and its evidence.`
                  : "Every step is checked from recorded evidence. Save the journey to keep it as history."}
              </p>
            ) : null}

            {secondRoot === "offered" ? (
              <div
                role="alert"
                className="rounded-xl border border-amber-800/70 bg-amber-950/20 p-4"
              >
                <p className="text-xs font-semibold text-amber-200">
                  Another checkout started while this one was recording
                </p>
                <p className="mt-1 max-w-3xl text-xs leading-5 text-amber-100/80">
                  A second create order request arrived from 127.0.0.1 and does
                  not name this recording&apos;s order. Studio will not merge
                  two checkouts, so this one keeps its focus until you say
                  otherwise.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => update({ secondRoot: "switched" })}
                  >
                    Switch focus to the new checkout
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="border border-amber-800/70"
                    onClick={() => update({ secondRoot: "kept" })}
                  >
                    Keep following this checkout
                  </Button>
                </div>
              </div>
            ) : null}

            {secondRoot === "kept" || secondRoot === "switched" ? (
              <p className="rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-2.5 text-xs leading-5 text-zinc-300">
                {secondRoot === "kept"
                  ? "This recording keeps following the first checkout, and neither checkout borrows evidence from the other. The prototype does not record the second checkout, so there is no second journey to open."
                  : "Focus moved to the new checkout. The first one was preserved as its own journey, with the steps it had already checked."}
              </p>
            ) : null}

            {/* Checklist, then the step it selected, then the customer's
                screen with the resources under it: the developer reads left
                to right in the order the work arrives. */}
            <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2 xl:grid-cols-[minmax(0,19rem)_minmax(0,1fr)_minmax(0,18rem)]">
              <Checklist
                recording={recording}
                cursor={cursor}
                selectedStepId={selectedStep.id}
                onSelect={selectStep}
              />
              <aside aria-label="Selected step" className="min-w-0">
                <StepPanel
                  key={selectedStep.id}
                  step={selectedStep}
                  state={selectedState}
                  position={selectedPosition}
                  total={total}
                  happened={settlingEvent?.summary}
                />
              </aside>
              <div className="flex min-w-0 flex-col gap-4">
                {source.hasBuyerScreen ? (
                  <Storefront state={experience} />
                ) : (
                  <p className="rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-xs leading-5 text-zinc-300">
                    No buyer screen: Test Lab made these calls itself.
                  </p>
                )}
                <ResourceMap
                  resources={recording.resources}
                  events={reachedEvents}
                  cursor={cursor}
                  selectedKinds={selectedKinds}
                  onSelect={selectTraceRow}
                />
              </div>
            </div>

            {/* The trace is the same evidence in a second grammar, so it is
                one disclosure away rather than a fourth panel. Under the
                checklist its heading measured y=836 mid-recording and y=956
                once the resume and settled lines are on the strip, in a 900px
                viewport, and a 270px column cannot hold four lanes: opened
                here it gets the stage's full width. #444 asks that selecting
                a checklist step focuses the matching trace node, which now
                needs this open. */}
            <details className="min-w-0 rounded-xl border border-zinc-800 bg-zinc-900/40">
              <summary className="cursor-pointer rounded-xl px-4 py-3 text-xs font-medium text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
                Integration trace: every recorded call, its latency and its
                waits, with the selected step&apos;s row highlighted
              </summary>
              <div className="border-t border-zinc-800 p-3">
                <JourneyTrace
                  events={reachedEvents}
                  cursor={cursor}
                  playing={simulating}
                  selectedIndex={focusIndex}
                  selectedKinds={selectedKinds}
                  onSelect={selectTraceRow}
                  caption={source.traceCaption}
                  emptyLabel="Nothing recorded yet. The first request your application sends through Studio's proxy starts this trace."
                  listClassName="max-h-[22rem]"
                />
              </div>
            </details>
          </div>
        ) : null}
      </div>

      {/* Below the stage: the product surface reads first, and the dashed
          strip is scaffolding rather than the first thing on the page. */}
      <section
        aria-label="Prototype controls"
        className="flex flex-col gap-3 rounded-xl border border-dashed border-violet-900/60 bg-violet-950/10 p-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <div className="min-w-0">
          <p className="text-[11px] font-semibold text-violet-300">
            Prototype: which recording to replay
          </p>
          <p className="mt-0.5 text-[11px] leading-5 text-zinc-400">
            The product has no play control. These buttons stand in for activity
            arriving from your application, which is what flips a step in the
            real page.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <TabStrip
            items={RECORDINGS.map((candidate) => ({
              value: candidate.id,
              label: candidate.label,
            }))}
            value={recording.id}
            onChange={chooseRecording}
            label="Prototype recordings"
            panelId="recording-stage"
            disabled={saved}
            className="flex min-w-0 gap-1 overflow-x-auto"
            tabClassName={(selected) =>
              cn(
                "whitespace-nowrap rounded-lg px-3 py-2 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
                selected
                  ? "bg-zinc-700 text-zinc-50"
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200",
              )
            }
          />
          <div className="flex items-center gap-1.5">
            <Button
              size="md"
              variant="ghost"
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
              variant="default"
              onClick={() => setSimulating((current) => !current)}
              disabled={!stripLive || cursor >= lastIndex}
            >
              <PlayIcon playing={simulating} />
              {simulating ? "Pause" : "Simulate"}
            </Button>
            <Button
              size="md"
              variant="ghost"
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
        </div>
      </section>

      <p className="text-center text-[11px] text-zinc-400">
        Prototype data only. This branch defines the interaction for issue #444
        and does not read Studio&apos;s activity stream, proxy records, or
        webhook store yet.
      </p>
    </div>
  );
}
