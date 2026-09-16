"use client";

import { Suspense, useEffect, useState, type ReactNode } from "react";
import { useParams, useSearchParams } from "next/navigation";
import {
  JourneyTrace,
  ResourceMap,
  Storefront,
  TONE_CLASSES,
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
  Checklist,
  EvidenceBlock,
  HelpBlock,
  StateBadge,
  type SavedOutcome,
} from "@/components/dashboard/journey-recording-mockup";
import { JourneyInspectorMockup } from "@/components/dashboard/journey-inspector-mockup";
import { ButtonLink } from "@/components/ui/button";
import { fmtIsoLondon } from "@/lib/format";
import { cn } from "@/lib/cn";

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
 * Two things this page owes the workflow it is the end of:
 *
 *   IT IS WHERE SAVING LANDS. The record page saves and navigates here with
 *   ?saved=1 rather than showing a confirmation screen of its own, so the
 *   arrival banner below is the only "journey saved" surface there is.
 *
 *   IT READS AS HISTORY. The trace comes first with the step that failed, or
 *   the one that stopped waiting, already selected, which is the order the
 *   #356 inspector uses for a finished journey. The checklist, the per-step
 *   evidence and the four step states sit below and beside it, in read-only
 *   copy: this page has no control that could settle a step, so it never
 *   tells a developer to press one.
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

function JourneyShell({
  heading,
  label,
  lead,
  actions,
  children,
}: {
  heading: string;
  /** A second badge beside "UI prototype": what kind of journey this is. */
  label?: { text: string; tone: Tone };
  lead: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-zinc-50">{heading}</h1>
            <span className="rounded-full border border-violet-800/60 bg-violet-950/30 px-2 py-0.5 text-[11px] font-medium text-violet-300">
              UI prototype
            </span>
            {label ? (
              <span
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                  TONE_CLASSES[label.tone],
                )}
              >
                {label.text}
              </span>
            ) : null}
          </div>
          <p className="mt-1 max-w-3xl text-sm text-zinc-400">{lead}</p>
        </div>
        {actions}
      </header>

      {children}

      <p className="text-center text-[11px] text-zinc-400">
        Prototype data only. This branch defines the interaction for issues #444
        and #356 and does not read Studio&apos;s records yet.
      </p>
    </div>
  );
}

function BackToJourneys() {
  return (
    <ButtonLink href="/dashboard/journeys" variant="ghost" size="md">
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
        className="rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-6 text-center text-xs text-zinc-300"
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
function openingStep(recording: Recording, cursor: number): string {
  const states = recording.steps.map((step) =>
    stepState(step, recording, cursor),
  );
  const failed = states.indexOf("failed");
  const waiting = states.indexOf("waiting");
  const index = failed !== -1 ? failed : waiting !== -1 ? waiting : 0;
  return recording.steps[index]!.id;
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
 * cannot record. The four states stay four states, and the matching rule is
 * printed whatever the state, because it is the claim the whole page rests on.
 */
function SavedStepPanel({
  step,
  state,
  position,
  total,
  recording,
  cursor,
}: {
  step: GuideStep;
  state: StepState;
  position: number;
  total: number;
  recording: Recording;
  cursor: number;
}) {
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
          <StateBadge
            state={state}
            label={state === "waiting" ? "Waiting when saved" : undefined}
          />
        </div>
      </div>
      <div className="space-y-4 p-4">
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
        <p className="border-t border-zinc-800 pt-3 text-[11px] leading-5 text-zinc-400">
          Matched on explicit request, response, resource, webhook, and handler
          values only. No amount, timestamp, or id-shape matching.
        </p>
      </div>
    </section>
  );
}

/**
 * What the record page's Save journey led to. It is the whole of the old save
 * confirmation screen: the outcome in one line, and the two things a
 * developer does next.
 */
function ArrivalBanner({ line }: { line: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-col gap-3 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="min-w-0 text-xs leading-5 text-zinc-100">{line}</p>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <ButtonLink
          href="/dashboard/journeys/record"
          variant="primary"
          size="md"
        >
          Record another
        </ButtonLink>
        <BackToJourneys />
      </div>
    </div>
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
  const tone: Tone =
    outcome === "complete" ? "green" : outcome === "failed" ? "red" : "amber";
  const chip =
    outcome === "complete"
      ? "Complete"
      : outcome === "failed"
        ? `Failed at step ${failedIndex + 1} of ${total}`
        : `Incomplete: ${completedCount} of ${total}`;

  const [picked, setPicked] = useState(() => openingStep(recording, cursor));
  const selectedStep =
    recording.steps.find((step) => step.id === picked) ?? recording.steps[0]!;
  const selectedState = stepState(selectedStep, recording, cursor);
  const selectedPosition =
    recording.steps.findIndex((step) => step.id === selectedStep.id) + 1;
  /* The trace row the selected step points at, or -1 when the journey never
     held that evidence: a waiting step highlights nothing rather than a
     guess. */
  const focusIndex =
    selectedStep.settledBy.by === "event" &&
    selectedStep.settledBy.index <= cursor
      ? selectedStep.settledBy.index
      : -1;
  const reachedEvents = recording.events.slice(0, cursor + 1);
  const selectedKinds = new Set(
    (recording.events[focusIndex]?.touches ?? []).map((touch) => touch.kind),
  );
  const waitingStep =
    waitingIndex === -1 ? undefined : recording.steps[waitingIndex]!;
  const failedStep =
    failedIndex === -1 ? undefined : recording.steps[failedIndex]!;
  const note = SOURCE_NOTE[source.id];
  /* Why the journey carries the label it carries, said once. The count in the
     chip says how much was checked; this says what the count means. */
  const labeling =
    outcome === "incomplete" && waitingStep
      ? `It is labeled incomplete because step ${waitingIndex + 1} of ${total} was still waiting when it was saved: ${waitingStep.title}.`
      : outcome === "failed" && failedStep
        ? `Every step settled and step ${failedIndex + 1} of ${total} failed: ${failedStep.title}. The failure and its evidence are kept rather than hidden.`
        : `All ${total} steps were checked from recorded evidence.`;
  const arrival = !arrived
    ? null
    : outcome === "incomplete" && waitingStep
      ? `Saved. ${chip}. It stopped while step ${waitingIndex + 1} of ${total} was waiting: ${waitingStep.title}.`
      : outcome === "failed" && failedStep
        ? `Saved. ${chip}. Every step settled, and the failure is kept: ${failedStep.title}.`
        : `Saved. ${chip}. All ${total} steps were checked from recorded evidence.`;

  function selectTraceRow(index: number) {
    const step = recording.steps.find(
      (candidate) =>
        candidate.settledBy.by === "event" &&
        candidate.settledBy.index === index,
    );
    if (step) setPicked(step.id);
  }

  return (
    <JourneyShell
      heading={recording.title}
      lead="A journey you recorded and saved. It shows the evidence the recording held when you stopped it, and it cannot be changed from here."
      /* The banner carries both ways on, so the header does not repeat one. */
      actions={arrival ? undefined : <BackToJourneys />}
    >
      {arrival ? <ArrivalBanner line={arrival} /> : null}

      <section
        aria-labelledby="saved-journey-title"
        className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <h2 id="saved-journey-title" className="sr-only">
          Journey summary
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-zinc-300">{saved.id}</span>
          {/* Where it came from, not what its source proves: the coverage
              claim belongs to the source, and the count beside it already
              says how much this journey checked. */}
          <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300">
            {source.recordedFrom}
          </span>
          <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300">
            {recording.mode}
          </span>
          <span className="text-[11px] text-zinc-400">
            Saved{" "}
            <time dateTime={saved.savedAt}>{fmtIsoLondon(saved.savedAt)}</time>{" "}
            Europe/London
          </span>
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full border px-3 py-1 text-xs font-semibold tabular-nums",
            TONE_CLASSES[tone],
          )}
        >
          {chip}
        </span>
      </section>

      <p className="text-xs leading-5 text-zinc-400">
        A saved journey is immutable history: nothing on this page records,
        re-runs, or edits it. {labeling}
      </p>

      {note ? (
        <p className="rounded-xl border border-amber-800/70 bg-amber-950/20 px-4 py-2.5 text-xs leading-5 text-amber-100/90">
          {note}
        </p>
      ) : null}

      <p aria-live="polite" role="status" className="sr-only">
        {`Showing step ${selectedPosition} of ${total}: ${selectedStep.title}.`}
      </p>

      {/* The #356 reading order for a finished journey: the trace first with
          the step that failed, or the one that stopped waiting, already
          selected, the checklist under it, and that step's evidence beside
          it. The left column is state at the selected moment. */}
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[12rem_minmax(0,1fr)] xl:grid-cols-[12rem_minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-4">
          {source.hasBuyerScreen ? (
            <Storefront
              state={recording.events[cursor]?.experience ?? "checkout"}
            />
          ) : (
            <p className="rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-[11px] leading-5 text-zinc-400">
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
        <div className="flex min-w-0 flex-col gap-4">
          <JourneyTrace
            events={reachedEvents}
            cursor={cursor}
            playing={false}
            selectedIndex={focusIndex}
            selectedKinds={selectedKinds}
            onSelect={selectTraceRow}
            caption={source.traceCaption}
            emptyLabel="This journey was saved before any request reached Studio's proxy, so it holds no trace."
          />
          <Checklist
            recording={recording}
            cursor={cursor}
            selectedStepId={selectedStep.id}
            onSelect={setPicked}
            waitingLabel="Waiting when saved"
          />
        </div>
        <aside
          aria-label="Selected step"
          className="lg:col-span-2 xl:sticky xl:top-4 xl:col-span-1"
        >
          <SavedStepPanel
            key={selectedStep.id}
            step={selectedStep}
            state={selectedState}
            position={selectedPosition}
            total={total}
            recording={recording}
            cursor={cursor}
          />
        </aside>
      </div>
    </JourneyShell>
  );
}

/** Studio's own sample data, inspected through the #356 inspector. */
function ExampleJourneyView({ journey }: { journey: ExampleJourney }) {
  return (
    <JourneyShell
      /* The short name, because the inspector's own status strip carries the
         full title and the description right below it. */
      heading={journey.label}
      label={{ text: "Example journey", tone: "amber" }}
      lead="This is Studio's own sample data, not a recording of your application. It is here so the inspector can be read before you have recorded anything of your own."
      actions={<BackToJourneys />}
    >
      <JourneyInspectorMockup journey={journey} />
    </JourneyShell>
  );
}

/** No journey with that id, said plainly, with the two ways on. */
function NoSuchJourney({ id }: { id: string }) {
  return (
    <JourneyShell
      heading="Journey not found"
      lead="Nothing was opened, because nothing with this id is stored."
    >
      <section
        aria-labelledby="not-found-title"
        className="rounded-xl border border-zinc-800 bg-zinc-900 p-4"
      >
        <h2
          id="not-found-title"
          className="text-base font-semibold text-zinc-50"
        >
          No journey with this id
        </h2>
        <p className="mt-1 max-w-2xl text-xs leading-5 text-zinc-400">
          Looked for <span className="font-mono text-zinc-200">{id}</span>. It
          is not one of your saved journeys and not one of Studio&apos;s example
          journeys. Saved journeys live in this browser, so a journey recorded
          in another browser or profile will not be found here.
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <ButtonLink
            href="/dashboard/journeys/record"
            variant="primary"
            size="md"
          >
            Record a journey
          </ButtonLink>
          <BackToJourneys />
        </div>
      </section>
    </JourneyShell>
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
