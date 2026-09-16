"use client";

import { Suspense, useEffect, useState, type ReactNode } from "react";
import { useParams, useSearchParams } from "next/navigation";
import {
  JourneyTrace,
  StatusChip,
  Storefront,
  type ChipState,
  type Tone,
} from "@/components/dashboard/journey-visuals";
import {
  EXAMPLE_JOURNEYS,
  RECORDINGS,
  SOURCES,
  stepState,
  type ExampleJourney,
  type GuideStep,
  type PendingState,
  type Recording,
  type Source,
  type SourceId,
  type StepHelp,
  type StepState,
} from "@/components/dashboard/journey-fixtures";
import {
  readSaved,
  type SavedJourney,
} from "@/components/dashboard/journey-prototype-store";
import {
  EvidenceBlock,
  HelpBlock,
  JourneyBanner,
  JourneyPageHeader,
  JourneySessionLine,
  JourneyStepper,
  STATE_COPY,
  stepChipState,
  type SavedOutcome,
  type StepperCell,
} from "@/components/dashboard/journey-recording-mockup";
import {
  JourneyInspectorMockup,
  PLAYBACK_STEP_MS,
  TraceControls,
} from "@/components/dashboard/journey-inspector-mockup";
import { ButtonLink } from "@/components/ui/button";
import { fmtIsoLondon } from "@/lib/format";

/**
 * One saved journey, interaction prototype for issues #444 and #356. Nothing
 * here reads Studio records: the recordings, the example journeys and every
 * piece of evidence are the fixed example data in
 * components/dashboard/journey-fixtures.ts.
 *
 * The route id is resolved in the browser rather than on the server, because
 * a saved journey lives in this browser's localStorage (see
 * components/dashboard/journey-prototype-store.ts) and the server cannot know
 * whether one exists. That is also why an unknown id renders an honest
 * not-found panel instead of calling notFound(): a 404 rendered on the server
 * would be a guess about the developer's own history.
 *
 * Three answers for one id, in this order:
 *
 *   A SAVED RECORDING is the developer's own history, drawn read-only at the
 *   cursor it was saved at: the evidence it held and nothing more. A journey
 *   that stopped while a step was still waiting says so, and a journey whose
 *   capture PayPal rejected is a finished journey with a failure in it.
 *
 *   AN EXAMPLE JOURNEY is Studio's own sample data. It is labeled as such on
 *   the page, never as something the developer recorded.
 *
 *   NEITHER is said plainly, with the id that was looked for and the two ways
 *   on: back to the list, or record a journey.
 *
 * Both journeys wear the recording page's shape, because a recorded journey
 * and an example journey are one concept: the header row, the unboxed session
 * line, the outcome card, the stepper and the 504px stage all come from
 * components/dashboard/journey-recording-mockup.tsx rather than from a second
 * copy here. What history is allowed to differ in is small and deliberate:
 *
 *   IT IS WHERE SAVING LANDS. The record page saves and navigates here with
 *   ?saved=1 rather than showing a confirmation screen of its own, so the
 *   outcome card below is the only "journey saved" surface there is.
 *
 *   IT READS AS HISTORY. The trace comes first with the step that failed, or
 *   the one that stopped waiting, already selected, and its header carries
 *   Previous, Replay and Next: a finished journey is replayed, not recorded.
 *   The step panel is past tense throughout, because this page has no control
 *   that could settle a step and so never tells a developer to press one.
 *
 *   IT KEEPS THE BUYER'S SCREEN. The live page cuts the customer experience
 *   to get the repair above the fold; here it is the only place the buyer's
 *   view of the journey can be seen, so it sits under the step panel.
 */

/** What a source leaves untested, said once on the journey it recorded. */
const SOURCE_NOTE: Record<SourceId, string | null> = {
  app: null,
  example:
    "Recorded from the bundled example store, so it is kept as an example rather than as a recording of your own checkout.",
  testlab:
    "Test Lab drove these calls, so nothing in this journey exercises your own application UI.",
};

/** The panel tone for a step that holds no evidence: one look per state. */
const PENDING_TONE: Record<PendingState, Tone> = {
  waiting: "blue",
  "not-configured": "amber",
  "not-expected": "zinc",
};

/** The outcome in the shared state language, so the word carries an icon. */
const OUTCOME_CHIP: Record<SavedOutcome, ChipState> = {
  complete: "completed",
  failed: "failed",
  incomplete: "waiting",
};

const OUTCOME_TONE: Record<SavedOutcome, Tone> = {
  complete: "green",
  failed: "red",
  incomplete: "amber",
};

/**
 * The page frame both journeys share: the 32px header row with the h1, the
 * prototype pill and the controls, then the regions on a 16px rhythm.
 */
function JourneyPage({
  title,
  badge,
  controls,
  children,
}: {
  title: string;
  /** Whose data this is, where a reader looks first: the title. */
  badge?: ReactNode;
  controls: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-6">
      <JourneyPageHeader
        title={title}
        prototypePill
        badge={badge}
        controls={controls}
      />
      {children}
    </div>
  );
}

/** Back to the list: a navigation, so it keeps a link's weight. */
function BackToJourneys() {
  return (
    <ButtonLink
      href="/dashboard/journeys"
      variant="link"
      className="text-xs text-zinc-300 hover:text-zinc-100"
    >
      Back to journeys
    </ButtonLink>
  );
}

/** What is being read, while the route and the store are being resolved. */
function LoadingJourney({ label }: { label: string }) {
  return (
    <div className="p-4 sm:p-6">
      <p
        role="status"
        className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-6 text-center text-[13px] text-zinc-300"
      >
        {label}
      </p>
    </div>
  );
}

/**
 * The step a saved journey opens on: the one that failed, else the one it
 * stopped waiting on, else the first. A developer opens a journey to find out
 * what went wrong, and the first step is "Studio is listening".
 */
function openingStep(recording: Recording, cursor: number): number {
  const states = recording.steps.map((step) =>
    stepState(step, recording, cursor),
  );
  const failed = states.indexOf("failed");
  const waiting = states.indexOf("waiting");
  return failed !== -1 ? failed : waiting !== -1 ? waiting : 0;
}

/** The recorded row a step points at, or -1 when it never held one. */
function eventForStep(step: GuideStep, cursor: number): number {
  return step.settledBy.by === "event" && step.settledBy.index <= cursor
    ? step.settledBy.index
    : -1;
}

/** The step a recorded row settled, if any row settled one. */
function stepForEvent(
  recording: Recording,
  index: number,
): GuideStep | undefined {
  return recording.steps.find(
    (step) => step.settledBy.by === "event" && step.settledBy.index === index,
  );
}

/**
 * A step that never settled, explained in the past tense.
 *
 * The fixture's pending help is written for the live recording page, where
 * the developer can still act: "Approve as your sandbox buyer", "Saving now
 * keeps this recording". None of those controls exist here, so the bullets
 * are replaced by what this recording itself says, and the honest reason the
 * wait was never turned into a failure.
 *
 * What survives verbatim is the repair help: the summary, the link to the
 * Studio surface where the gap is fixed, and the line to configure. Those are
 * what a developer came for, and they lead away from this page rather than
 * pointing at a button it does not have.
 */
function savedPendingHelp(
  step: GuideStep,
  recording: Recording,
  cursor: number,
): StepHelp {
  const settles = step.settledBy;
  const settlingEvent =
    settles.by === "event" ? recording.events[settles.index] : undefined;
  const reached =
    settles.by === "event" && settlingEvent && settles.index <= cursor;
  const steps: string[] =
    step.pending.state === "waiting"
      ? [
          reached && settlingEvent
            ? `What would have settled it: a recorded match for this step. When the journey was saved, ${settlingEvent.evidenceLabel}.`
            : "What would have settled it: a recorded match for this step. The recording was stopped before one arrived.",
          "Waiting never became a failure: no timer decided against this step, so the journey kept the wait rather than inventing a verdict.",
        ]
      : step.pending.state === "not-configured"
        ? [
            "Nothing was configured to settle this step, so no evidence for it could arrive in this recording.",
            "Studio stored and showed every event either way, so nothing was lost while this was unset.",
          ]
        : [
            "Nothing in this journey made this step due, so it was never waiting and never failed.",
            "A journey that gets past the failure above is the one that exercises this step.",
          ];
  return {
    summary: step.pending.summary,
    action: step.pending.action,
    snippet: step.pending.snippet,
    steps,
  };
}

/**
 * The selected step of a saved journey: the same evidence and repair help the
 * live panel shows, in read-only copy.
 *
 * A step that never settled reads "Waiting when saved" rather than "Waiting",
 * because the record is immutable: nothing is still waiting on a page that
 * cannot record. The four states stay four states; the matching claim they
 * all rest on is printed once, in the trace's footer, rather than in every
 * panel.
 */
function SavedStepPanel({
  step,
  state,
  chip,
  position,
  total,
  recording,
  cursor,
}: {
  step: GuideStep;
  state: StepState;
  chip: ChipState;
  position: number;
  total: number;
  recording: Recording;
  cursor: number;
}) {
  const settled = state === "completed" || state === "failed";

  return (
    <section
      aria-labelledby="step-title"
      className="flex h-[504px] min-w-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950"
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
          <StatusChip
            state={chip}
            label={
              state === "waiting"
                ? "Waiting when saved"
                : STATE_COPY[state].label
            }
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {state === "failed" && step.failure ? (
          <>
            <HelpBlock help={step.failure} tone="red" />
            <EvidenceBlock evidence={step.failure.evidence} />
          </>
        ) : null}
        {state === "completed" && step.evidence ? (
          <EvidenceBlock evidence={step.evidence} />
        ) : null}
        {!settled ? (
          <HelpBlock
            help={savedPendingHelp(step, recording, cursor)}
            tone={PENDING_TONE[step.pending.state]}
          />
        ) : null}
      </div>
    </section>
  );
}

/** A journey the developer recorded and saved: read-only, immutable history. */
function SavedJourneyView({
  saved,
  recording,
  source,
  arrived,
}: {
  saved: SavedJourney;
  recording: Recording;
  source: Source;
  /** True when the record page has just saved this journey and come here. */
  arrived: boolean;
}) {
  const cursor = saved.cursor;
  const total = recording.steps.length;
  const states = recording.steps.map((step) =>
    stepState(step, recording, cursor),
  );
  const completedCount = states.filter((state) => state === "completed").length;
  const failedIndex = states.indexOf("failed");
  const waitingIndex = states.indexOf("waiting");
  /* Derived from the evidence the journey holds, never stored: a capture
     PayPal rejected is a finished journey WITH a failure, and only a step
     still waiting makes a journey incomplete. */
  const outcome: SavedOutcome =
    waitingIndex !== -1
      ? "incomplete"
      : failedIndex === -1
        ? "complete"
        : "failed";
  const chip =
    outcome === "complete"
      ? "Complete"
      : outcome === "failed"
        ? `Failed at step ${failedIndex + 1} of ${total}`
        : `Incomplete: ${completedCount} of ${total}`;

  const reachedEvents = recording.events.slice(0, cursor + 1);
  const lastEvent = reachedEvents.length - 1;
  /* One selection, two views of it: the recorded row and the guide step it
     settled. Holding them in one object is what keeps the trace and the
     stepper pointing at the same moment, including when a step holds no row
     at all (a step that was still waiting highlights nothing rather than a
     guess). */
  const [selection, setSelection] = useState<{ step: string; event: number }>(
    () => {
      const index = openingStep(recording, cursor);
      const step = recording.steps[index];
      return {
        step: step?.id ?? "",
        event: step ? eventForStep(step, cursor) : -1,
      };
    },
  );
  /* Replay is the one thing this page animates: it re-plays the rows it
     already holds. `cursor` stays at what was saved, so nothing is ever
     revealed that the recording did not contain. */
  const [replay, setReplay] = useState({ cursor, playing: false });
  const finished = replay.cursor >= cursor;

  useEffect(() => {
    if (!replay.playing || replay.cursor >= cursor) return;
    const next = replay.cursor + 1;
    const timer = window.setTimeout(() => {
      setReplay({ cursor: next, playing: next < cursor });
      setSelection((previous) => ({
        event: next,
        step: stepForEvent(recording, next)?.id ?? previous.step,
      }));
    }, PLAYBACK_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [replay, cursor, recording]);

  function selectRow(index: number) {
    setReplay({ cursor, playing: false });
    setSelection((previous) => ({
      event: index,
      step: stepForEvent(recording, index)?.id ?? previous.step,
    }));
  }

  function selectStep(id: string) {
    const step = recording.steps.find((candidate) => candidate.id === id);
    if (!step) return;
    setReplay({ cursor, playing: false });
    setSelection({ step: id, event: eventForStep(step, cursor) });
  }

  function toggleReplay() {
    if (replay.playing) {
      setReplay({ cursor: replay.cursor, playing: false });
      return;
    }
    if (lastEvent <= 0) {
      selectRow(lastEvent);
      return;
    }
    if (finished) {
      setReplay({ cursor: 0, playing: true });
      setSelection((previous) => ({
        event: 0,
        step: stepForEvent(recording, 0)?.id ?? previous.step,
      }));
      return;
    }
    setReplay({ cursor: replay.cursor, playing: true });
  }

  const selectedStep =
    recording.steps.find((step) => step.id === selection.step) ??
    recording.steps[0];
  const selectedState = selectedStep
    ? stepState(selectedStep, recording, cursor)
    : "waiting";
  const selectedPosition = selectedStep
    ? recording.steps.findIndex((step) => step.id === selectedStep.id) + 1
    : 0;
  const selectedKinds = new Set(
    (reachedEvents[selection.event]?.touches ?? []).map((touch) => touch.kind),
  );
  const cells: StepperCell[] = recording.steps.map((step, index) => {
    const state = stepState(step, recording, cursor);
    return {
      id: step.id,
      title: step.title,
      chip: {
        /* Only the step the recording stopped on is blue; the ones after it
           keep the same icon and word in zinc, so the four honesty states
           stay four and the eye still finds the one that mattered. */
        state: stepChipState(state, index === waitingIndex),
        label:
          state === "waiting" ? "Waiting when saved" : STATE_COPY[state].label,
      },
    };
  });
  const waitingStep =
    waitingIndex === -1 ? undefined : recording.steps[waitingIndex];
  const failedStep =
    failedIndex === -1 ? undefined : recording.steps[failedIndex];
  const note = SOURCE_NOTE[source.id];
  /* Why the journey carries the label it carries, said once. The chip says
     how much was checked; this says what the count means. */
  const labeling =
    outcome === "incomplete" && waitingStep
      ? `It is labeled incomplete because step ${waitingIndex + 1} of ${total} was still waiting when it was saved: ${waitingStep.title}.`
      : outcome === "failed" && failedStep
        ? `Every step settled and step ${failedIndex + 1} of ${total} failed: ${failedStep.title}. The failure and its evidence are kept rather than hidden.`
        : `All ${total} steps were checked from recorded evidence.`;

  return (
    <JourneyPage
      title={recording.title}
      controls={
        <div className="flex items-center gap-3">
          <ButtonLink
            href="/dashboard/journeys/record"
            variant="primary"
            size="md"
          >
            Record another
          </ButtonLink>
          <BackToJourneys />
        </div>
      }
    >
      <JourneySessionLine
        facts={[
          <span key="id" className="font-mono">
            {saved.id}
          </span>,
          source.recordedFrom,
          recording.mode,
          <span key="saved">
            Saved{" "}
            <time dateTime={saved.savedAt}>{fmtIsoLondon(saved.savedAt)}</time>{" "}
            Europe/London
          </span>,
        ]}
        right={<StatusChip state={OUTCOME_CHIP[outcome]} label={chip} />}
      />

      {/* The banner slot: the outcome card, which is also the whole of the old
          save confirmation screen. */}
      <JourneyBanner
        tone={OUTCOME_TONE[outcome]}
        role={arrived ? "status" : undefined}
      >
        {arrived ? "Saved. " : ""}
        {chip}. {labeling}
      </JourneyBanner>

      <p className="text-xs leading-5 text-zinc-400">
        Immutable history: nothing on this page records, re-runs, or edits it.
        {note ? ` ${note}` : ""}
      </p>

      <JourneyStepper
        cells={cells}
        selectedId={selection.step}
        onSelect={selectStep}
        label="Checkout guide"
        description="Each step was checked from recorded evidence. Nothing here was marked done by hand, and nothing on this page can change it."
      />

      <p aria-live="polite" role="status" className="sr-only">
        {selectedStep
          ? `Showing step ${selectedPosition} of ${total}: ${selectedStep.title}.`
          : ""}
      </p>

      {/* The stage: the trace at full width with the step panel beside it, the
          same two columns the recording page uses. The buyer's screen is the
          one region the live page does not have, and it sits under the panel
          so the trace keeps the fold. */}
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <JourneyTrace
          events={reachedEvents}
          cursor={replay.cursor}
          playing={replay.playing}
          selectedIndex={selection.event}
          selectedKinds={selectedKinds}
          onSelect={selectRow}
          caption={source.traceCaption}
          emptyLabel="This journey was saved before any request reached Studio's proxy, so it holds no trace."
          resources={recording.resources}
          onSelectResource={selectRow}
          controls={
            <TraceControls
              playing={replay.playing}
              finished={finished}
              canGoBack={selection.event > 0}
              canGoForward={selection.event < lastEvent}
              onPrevious={() => selectRow(Math.max(0, selection.event - 1))}
              onToggle={toggleReplay}
              onNext={() => selectRow(Math.min(lastEvent, selection.event + 1))}
            />
          }
        />
        <div className="flex min-w-0 flex-col gap-4">
          {selectedStep ? (
            <SavedStepPanel
              key={selectedStep.id}
              step={selectedStep}
              state={selectedState}
              chip={stepChipState(
                selectedState,
                selectedPosition - 1 === waitingIndex,
              )}
              position={selectedPosition}
              total={total}
              recording={recording}
              cursor={cursor}
            />
          ) : null}
          {source.hasBuyerScreen ? (
            <Storefront
              state={recording.events[replay.cursor]?.experience ?? "checkout"}
            />
          ) : (
            <p className="rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs leading-5 text-zinc-400">
              No buyer screen: Test Lab made these calls itself.
            </p>
          )}
        </div>
      </div>
    </JourneyPage>
  );
}

/** Studio's own sample data, inspected through the #356 inspector. */
function ExampleJourneyView({ journey }: { journey: ExampleJourney }) {
  return (
    <JourneyPage
      title={journey.title}
      /* Zinc, not amber: an example journey is a label, not a state, and
         amber on this page means "you have something to do about it". */
      badge={
        <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-xs text-zinc-300">
          Example journey
        </span>
      }
      controls={
        <div className="flex items-center gap-3">
          <ButtonLink
            href="/dashboard/journeys/record"
            variant="primary"
            size="md"
          >
            Record a journey
          </ButtonLink>
          <BackToJourneys />
        </div>
      }
    >
      <JourneyInspectorMockup journey={journey} />
    </JourneyPage>
  );
}

/** No journey with that id, said plainly, with the two ways on. */
function NoSuchJourney({ id }: { id: string }) {
  return (
    <JourneyPage title="Journey not found" controls={<BackToJourneys />}>
      <section
        aria-labelledby="not-found-title"
        className="rounded-lg border border-zinc-800 bg-zinc-900 p-4"
      >
        <h2
          id="not-found-title"
          className="text-sm font-semibold text-zinc-100"
        >
          No journey with this id
        </h2>
        <p className="mt-2 max-w-2xl text-[13px] leading-5 text-zinc-300">
          Looked for <span className="font-mono text-zinc-200">{id}</span>. It
          is not one of your saved journeys and not one of Studio&apos;s example
          journeys. Saved journeys live in this browser, so a journey recorded
          in another browser or profile will not be found here.
        </p>
        <div className="mt-4">
          <ButtonLink
            href="/dashboard/journeys/record"
            variant="primary"
            size="md"
          >
            Record a journey
          </ButtonLink>
        </div>
      </section>
    </JourneyPage>
  );
}

function ResolvedJourney() {
  const params = useParams();
  const routeId = typeof params.id === "string" ? params.id : "";
  /* ?saved=1 is written by the record page's Save journey, which navigates
     here instead of showing a confirmation screen of its own. */
  const arrived = useSearchParams().get("saved") === "1";
  /* null until the store has been read: localStorage does not exist on the
     server, so reading it during render would break hydration. */
  const [saved, setSaved] = useState<SavedJourney[] | null>(null);

  useEffect(() => {
    /* Queued, so the state change lands after the commit rather than inside
       it: a synchronous setState here is a cascading render. */
    queueMicrotask(() => setSaved(readSaved()));
  }, []);

  const example = EXAMPLE_JOURNEYS.find(
    (candidate) => candidate.id === routeId,
  );
  if (example) return <ExampleJourneyView journey={example} />;

  if (saved === null) {
    return (
      <LoadingJourney label="Loading this journey from the ones saved in this browser." />
    );
  }

  const entry = saved.find((candidate) => candidate.id === routeId);
  const recording = entry
    ? (RECORDINGS.find((candidate) => candidate.id === entry.recordingId) ??
      RECORDINGS.find((candidate) => candidate.sessionId === entry.id))
    : undefined;
  const source = entry
    ? SOURCES.find((candidate) => candidate.id === entry.sourceId)
    : undefined;

  if (entry && recording && source) {
    return (
      <SavedJourneyView
        saved={entry}
        recording={recording}
        source={source}
        arrived={arrived}
      />
    );
  }

  return <NoSuchJourney id={routeId} />;
}

export function JourneyDetailMockup() {
  /* useSearchParams suspends while the query string is unknown, which is
     every prerender of this route, so the boundary lives here rather than in
     the route file: the fallback is the same "what is loading" line the
     localStorage read shows a moment later. */
  return (
    <Suspense fallback={<LoadingJourney label="Loading this journey." />}>
      <ResolvedJourney />
    </Suspense>
  );
}
