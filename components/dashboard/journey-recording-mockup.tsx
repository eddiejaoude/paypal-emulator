"use client";

import { useCallback, useEffect, useState } from "react";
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
  type Source,
  type SourceId,
  type StepEvidence,
  type StepHelp,
  type StepState,
} from "@/components/dashboard/journey-fixtures";
import {
  appendSaved,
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
 *   the guide offers "Stop and save" rather than inventing a verdict.
 *
 *   SOURCE AND COVERAGE TRAVEL TOGETHER. The example store and Test Lab are
 *   labelled on the session strip, on the trace, and on the saved journey,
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

export function StateBadge({ state }: { state: StepState }) {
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
      {copy.label}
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

function EvidenceBlock({ evidence }: { evidence: StepEvidence }) {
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
      {evidence.record ? (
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

function HelpBlock({ help, tone }: { help: StepHelp; tone: Tone }) {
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
    </div>
  );
}

/** The checklist: one row per step, its state, and the evidence in one line. */
export function Checklist({
  recording,
  cursor,
  selectedStepId,
  onSelect,
}: {
  recording: Recording;
  cursor: number;
  selectedStepId: string;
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
      {/* The stage is capped so the trace under it stays reachable without a
          long page scroll: nine steps are 670px unbounded, measured. */}
      <ol className="max-h-[23rem] divide-y divide-zinc-800/70 overflow-y-auto">
        {recording.steps.map((step, index) => {
          const state = stepState(step, recording, cursor);
          const selected = step.id === selectedStepId;
          const evidence =
            state === "failed" ? step.failure?.evidence : step.evidence;
          const settled = state === "completed" || state === "failed";
          const detail = settled
            ? evidence?.fields[0]
              ? `${evidence.fields[0].name}: ${evidence.fields[0].value}`
              : evidence?.label
            : step.pending.summary;
          return (
            <li key={step.id}>
              <Button
                variant="ghost"
                size="none"
                onClick={() => onSelect(step.id)}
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
                  <StateBadge state={state} />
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
        })}
      </ol>
    </section>
  );
}

/** Summary first, then the evidence or the way out of a waiting step. */
export function StepPanel({
  step,
  state,
  position,
  total,
}: {
  step: GuideStep;
  state: StepState;
  position: number;
  total: number;
}) {
  const evidence =
    state === "failed" ? step.failure?.evidence : (step.evidence ?? undefined);
  const settled = state === "completed" || state === "failed";
  const help = state === "failed" ? step.failure : step.pending;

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
        <div className="rounded-lg border border-blue-900/50 bg-blue-950/20 p-3">
          <p className="text-xs font-semibold text-blue-300">
            Why this step matters
          </p>
          <p className="mt-1 text-xs leading-5 text-blue-200/80">{step.why}</p>
        </div>
        {settled && evidence ? <EvidenceBlock evidence={evidence} /> : null}
        {state === "failed" && step.failure ? (
          <HelpBlock help={step.failure} tone="red" />
        ) : null}
        {!settled && help ? (
          <HelpBlock help={help} tone={STATE_COPY[state].tone} />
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
}: {
  sourceId: SourceId;
  onSource: (id: SourceId) => void;
  recordingId: string;
  onStart: () => void;
}) {
  const recording =
    RECORDINGS.find((candidate) => candidate.id === recordingId) ??
    DEFAULT_RECORDING;

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <fieldset>
        <legend className="text-sm font-semibold text-zinc-100">
          What should Studio watch?
        </legend>
        <p className="mt-1 text-xs text-zinc-400">
          Only the first option proves your own checkout UI. The other two are
          labelled for what they are wherever they appear.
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
 * How the recording is labelled once it is saved. A capture that PayPal
 * rejected is a finished journey with a failure in it, not an unfinished one:
 * conflating the two is how a developer reads "incomplete" and goes looking
 * for evidence that was never due.
 */
export type SavedOutcome = "complete" | "failed" | "incomplete";

function SavedJourney({
  recording,
  source,
  outcome,
  completedCount,
  failedStep,
  onRecordAnother,
}: {
  recording: Recording;
  source: Source;
  outcome: SavedOutcome;
  completedCount: number;
  failedStep?: { title: string; position: number };
  onRecordAnother: () => void;
}) {
  const total = recording.steps.length;
  const tone: Tone =
    outcome === "complete" ? "green" : outcome === "failed" ? "red" : "amber";
  const heading =
    outcome === "complete"
      ? "Journey saved"
      : outcome === "failed"
        ? "Journey saved with a failure"
        : "Incomplete journey saved";
  const summary =
    outcome === "complete"
      ? `All ${total} steps were checked from recorded evidence. The journey is now immutable history.`
      : outcome === "failed"
        ? `Every step is settled and step ${failedStep?.position} failed: ${failedStep?.title}. The failure and its evidence are kept rather than hidden.`
        : `Stopped with ${completedCount} of ${total} steps checked. It is stored and labelled incomplete, so it never reads as a finished checkout.`;
  const chip =
    outcome === "complete"
      ? "Complete"
      : outcome === "failed"
        ? `Failed at step ${failedStep?.position} of ${total}`
        : `Incomplete: ${completedCount} of ${total}`;

  return (
    <section
      aria-labelledby="saved-title"
      className={cn(
        "rounded-xl border-y border-r border-l-2 border-zinc-800 bg-zinc-900 p-4",
        tone === "green"
          ? "border-l-green-700"
          : tone === "red"
            ? "border-l-red-700"
            : "border-l-amber-600",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="saved-title" className="text-base font-semibold text-zinc-50">
            {heading}
          </h2>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-zinc-400">
            {summary}
          </p>
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full border px-3 py-1 text-xs font-semibold",
            TONE_CLASSES[tone],
          )}
        >
          {chip}
        </span>
      </div>
      <dl className="mt-4 grid gap-3 border-t border-zinc-800 pt-4 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-zinc-400">Recording</dt>
          <dd className="mt-0.5 font-mono text-zinc-200">
            {recording.sessionId}
          </dd>
        </div>
        <div>
          <dt className="text-zinc-400">Source</dt>
          <dd className="mt-0.5 text-zinc-200">{source.badge}</dd>
        </div>
        <div>
          <dt className="text-zinc-400">Coverage</dt>
          <dd className="mt-0.5 text-zinc-200">{source.coverage}</dd>
        </div>
      </dl>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <ButtonLink
          href={`/dashboard/journeys/${recording.sessionId}`}
          variant="primary"
          size="md"
        >
          Open journey
        </ButtonLink>
        <Button variant="ghost" size="md" onClick={onRecordAnother}>
          Record another
        </Button>
        <ButtonLink href="/dashboard/journeys" variant="ghost" size="md">
          Back to journeys
        </ButtonLink>
      </div>
    </section>
  );
}

export function JourneyRecordingMockup() {
  const [stored, setStored] = useState<StoredSession | null>(null);
  const restoring = stored === null;
  const session = stored ?? SESSION_DEFAULT;

  useEffect(() => {
    /* Queued, so the state change lands after the commit rather than inside
       it: a synchronous setState here is a cascading render. */
    queueMicrotask(() => setStored(readSession()));
  }, []);
  const { stage, sourceId, recordingId, cursor, secondRoot } = session;
  /* Selection and the simulate timer are this tab's business, so they stay in
     component state: a reload should resume the recording, not the cursor the
     developer happened to be reading. */
  const [selectedStepId, setSelectedStepId] = useState(
    DEFAULT_RECORDING.steps[0]!.id,
  );
  const [simulating, setSimulating] = useState(false);
  /* A recording this tab started is not a resumed one, which is how the
     resume notice stays honest without persisting a flag. */
  const [startedHere, setStartedHere] = useState(false);

  const recording =
    RECORDINGS.find((candidate) => candidate.id === recordingId) ??
    DEFAULT_RECORDING;
  const source =
    SOURCES.find((candidate) => candidate.id === sourceId) ?? DEFAULT_SOURCE;
  const lastIndex = recording.events.length - 1;
  const resumed = stage === "recording" && !startedHere;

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

  const selectedStep =
    recording.steps.find((step) => step.id === selectedStepId) ??
    recording.steps[0]!;
  const selectedState = stepState(selectedStep, recording, cursor);
  const selectedPosition =
    recording.steps.findIndex((step) => step.id === selectedStep.id) + 1;
  /* The trace row the selected step points at, or -1 when its evidence has
     not arrived: a waiting step highlights nothing rather than a guess. */
  const focusIndex =
    selectedStep.settledBy.by === "event" &&
    selectedStep.settledBy.index <= cursor
      ? selectedStep.settledBy.index
      : -1;
  const reachedEvents = recording.events.slice(0, cursor + 1);
  const latestEvent = recording.events[cursor];
  const elapsedMs = latestEvent
    ? latestEvent.at + (latestEvent.durationMs ?? 0)
    : 0;
  const selectedKinds = new Set(
    (recording.events[focusIndex]?.touches ?? []).map((touch) => touch.kind),
  );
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
  /* Derived rather than stored, so the saved view stays consistent with the
     evidence the recording actually holds. */
  const outcome: SavedOutcome = !settledAll
    ? "incomplete"
    : failedIndex === -1
      ? "complete"
      : "failed";
  const experience: ExperienceState =
    recording.events[cursor]?.experience ?? "checkout";

  function startRecording(nextSource?: SourceId) {
    update({
      stage: "recording",
      cursor: -1,
      secondRoot: "none",
      ...(nextSource ? { sourceId: nextSource } : {}),
    });
    setSelectedStepId(recording.steps[0]!.id);
    setStartedHere(true);
    setSimulating(true);
  }

  function chooseRecording(nextId: string) {
    const next =
      RECORDINGS.find((candidate) => candidate.id === nextId) ??
      DEFAULT_RECORDING;
    update({ recordingId: next.id, cursor: -1, secondRoot: "none" });
    setSelectedStepId(next.steps[0]!.id);
    setSimulating(false);
  }

  function stopRecording() {
    setSimulating(false);
    /* The recording's own id is the journey's id: each fixture is one
       journey, so stopping the same one twice replaces it rather than
       listing it twice. */
    appendSaved({
      id: recording.sessionId,
      recordingId: recording.id,
      sourceId: source.id,
      cursor,
      savedAt: new Date().toISOString(),
    });
    update({ stage: "saved" });
  }

  /* The way out that is not a save. Without it an open session is a trap: the
     stage is persisted, so a developer who started a recording never saw the
     entry actions again, in this tab or any other. In the product this
     discards recorded evidence, so it needs a confirm step there; here it
     only drops the fixture's cursor. */
  function discardRecording() {
    setSimulating(false);
    setStartedHere(false);
    update({ stage: "choose", cursor: -1, secondRoot: "none" });
  }

  function selectTraceRow(index: number) {
    const step = recording.steps.find(
      (candidate) =>
        candidate.settledBy.by === "event" &&
        candidate.settledBy.index === index,
    );
    if (step) setSelectedStepId(step.id);
  }

  const status = resumed
    ? "Session resumed"
    : stage === "recording"
      ? simulating
        ? "Recording"
        : "Recording, idle"
      : "Saved";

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
              disabled={stage !== "recording" || cursor >= lastIndex}
            >
              Step
            </Button>
            <Button
              size="md"
              variant="default"
              onClick={() => setSimulating((current) => !current)}
              disabled={stage !== "recording" || cursor >= lastIndex}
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
              disabled={stage !== "recording"}
            >
              Second checkout
            </Button>
          </div>
        </div>
      </section>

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
            onStart={() => startRecording()}
          />
        ) : null}

        {!restoring && stage === "saved" ? (
          <SavedJourney
            recording={recording}
            source={source}
            outcome={outcome}
            completedCount={completedCount}
            {...(failedStep ? { failedStep } : {})}
            onRecordAnother={() => update({ stage: "choose" })}
          />
        ) : null}

        {!restoring && stage === "recording" ? (
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold",
                    TONE_CLASSES[simulating ? "red" : "blue"],
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "h-2 w-2 rounded-full",
                      simulating
                        ? "animate-pulse bg-red-400 motion-reduce:animate-none"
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
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs tabular-nums text-zinc-400">
                  {completedCount} of {recording.steps.length} steps checked
                  {failedCount > 0 ? `, ${failedCount} failed` : ""} ·{" "}
                  {formatElapsed(elapsedMs)}
                </p>
                <Button
                  variant="ghost"
                  size="md"
                  onClick={discardRecording}
                  className="border border-zinc-700"
                >
                  Discard recording
                </Button>
                <Button variant="primary" size="md" onClick={stopRecording}>
                  Stop and save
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

            {waitingStep ? (
              <p className="text-xs leading-5 text-zinc-400">
                Waiting for:{" "}
                <span className="text-zinc-200">{waitingStep.title}</span>.{" "}
                {waitingStep.pending.summary}
              </p>
            ) : settledAll ? (
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3",
                  TONE_CLASSES[outcome === "failed" ? "red" : "green"],
                )}
              >
                <p className="min-w-0 text-xs leading-5">
                  {outcome === "failed"
                    ? `Every step is settled and step ${failedStep?.position} failed. Save the journey to keep the failure and its evidence.`
                    : "Every step is checked from recorded evidence. Save the journey to keep it as history."}
                </p>
                <Button variant="primary" size="md" onClick={stopRecording}>
                  Open saved journey
                </Button>
              </div>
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
                    Keep it as a separate journey
                  </Button>
                </div>
              </div>
            ) : null}

            {secondRoot === "kept" || secondRoot === "switched" ? (
              <p className="rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-2.5 text-xs leading-5 text-zinc-300">
                {secondRoot === "kept"
                  ? "The second checkout is recording as its own journey. Neither recording borrows evidence from the other."
                  : "Focus moved to the new checkout. The first one was preserved as its own journey, with the steps it had already checked."}
              </p>
            ) : null}

            <p aria-live="polite" role="status" className="sr-only">
              {`${completedCount} of ${recording.steps.length} steps checked. ${
                waitingStep
                  ? `Waiting for ${waitingStep.title}.`
                  : "No step is waiting."
              }`}
            </p>

            <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[13rem_minmax(0,1fr)_20rem]">
              <div className="flex min-w-0 flex-col gap-4">
                <Storefront state={experience} />
                <ResourceMap
                  resources={recording.resources}
                  events={reachedEvents}
                  cursor={cursor}
                  selectedKinds={selectedKinds}
                  onSelect={selectTraceRow}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-4">
                <Checklist
                  recording={recording}
                  cursor={cursor}
                  selectedStepId={selectedStep.id}
                  onSelect={setSelectedStepId}
                />
                <JourneyTrace
                  events={reachedEvents}
                  cursor={cursor}
                  playing={simulating}
                  selectedIndex={focusIndex}
                  selectedKinds={selectedKinds}
                  onSelect={selectTraceRow}
                  caption={source.traceCaption}
                  emptyLabel="Nothing recorded yet. The first request your application sends through Studio's proxy starts this trace."
                  listClassName="max-h-[19rem]"
                />
              </div>
              <aside
                aria-label="Selected step"
                className="lg:col-span-2 xl:sticky xl:top-4 xl:col-span-1"
              >
                <StepPanel
                  key={selectedStep.id}
                  step={selectedStep}
                  state={selectedState}
                  position={selectedPosition}
                  total={recording.steps.length}
                />
              </aside>
            </div>
          </div>
        ) : null}
      </div>

      <p className="text-center text-[11px] text-zinc-400">
        Prototype data only. This branch defines the interaction for issue #444
        and does not read Studio&apos;s activity stream, proxy records, or
        webhook store yet.
      </p>
    </div>
  );
}
