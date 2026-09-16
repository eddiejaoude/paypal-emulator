"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useParams } from "next/navigation";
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
  type Recording,
  type Source,
  type SourceId,
} from "@/components/dashboard/journey-fixtures";
import {
  readSaved,
  type SavedJourney,
} from "@/components/dashboard/journey-prototype-store";
import {
  Checklist,
  StepPanel,
  type SavedOutcome,
} from "@/components/dashboard/journey-recording-mockup";
import { JourneyInspectorMockup } from "@/components/dashboard/journey-inspector-mockup";
import { ButtonLink } from "@/components/ui/button";
import { fmtDateTimeMedium } from "@/lib/format";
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
 *   AN EXAMPLE JOURNEY is Studio's own sample data. It is labelled as such on
 *   the page, never as something the developer recorded.
 *
 *   NEITHER is said plainly, with the id that was looked for and the two ways
 *   on: back to the list, or record a journey.
 */

/** What a source leaves untested, said once on the journey it recorded. */
const SOURCE_NOTE: Record<SourceId, string | null> = {
  app: null,
  example:
    "Recorded from the bundled example store, so it is kept as an example rather than as a recording of your own checkout.",
  testlab:
    "Test Lab drove these calls, so nothing in this journey exercises your own application UI.",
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

/** A journey the developer recorded and saved: read-only, immutable history. */
function SavedJourneyView({
  saved,
  recording,
  source,
}: {
  saved: SavedJourney;
  recording: Recording;
  source: Source;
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
      actions={<BackToJourneys />}
    >
      <section
        aria-labelledby="saved-journey-title"
        className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <h2 id="saved-journey-title" className="sr-only">
          Journey summary
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-zinc-300">{saved.id}</span>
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
          <span className="text-[11px] text-zinc-400">
            Saved{" "}
            <time dateTime={saved.savedAt}>
              {fmtDateTimeMedium(saved.savedAt)}
            </time>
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
        re-runs, or edits it.{" "}
        {outcome === "incomplete" && waitingStep
          ? `It stopped while step ${waitingIndex + 1} of ${total} was still waiting: ${waitingStep.title}. ${waitingStep.pending.summary}`
          : outcome === "failed" && failedStep
            ? `Every step is settled and step ${failedIndex + 1} of ${total} failed: ${failedStep.title}. The failure and its evidence are kept rather than hidden.`
            : `All ${total} steps were checked from recorded evidence.`}
      </p>

      {note ? (
        <p className="rounded-xl border border-amber-800/70 bg-amber-950/20 px-4 py-2.5 text-xs leading-5 text-amber-100/90">
          {note}
        </p>
      ) : null}

      <p aria-live="polite" role="status" className="sr-only">
        {`Showing step ${selectedPosition} of ${total}: ${selectedStep.title}.`}
      </p>

      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[13rem_minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <Storefront
            state={recording.events[cursor]?.experience ?? "checkout"}
          />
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
            onSelect={setPicked}
          />
          <JourneyTrace
            events={reachedEvents}
            cursor={cursor}
            playing={false}
            selectedIndex={focusIndex}
            selectedKinds={selectedKinds}
            onSelect={selectTraceRow}
            caption={source.traceCaption}
            emptyLabel="This journey was saved before any request reached Studio's proxy, so it holds no trace."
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
            total={total}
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

export function JourneyDetailMockup() {
  const params = useParams();
  const routeId = typeof params.id === "string" ? params.id : "";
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
      <div className="p-4 sm:p-6">
        <p
          role="status"
          className="rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-6 text-center text-xs text-zinc-300"
        >
          Loading this journey from the ones saved in this browser.
        </p>
      </div>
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
      <SavedJourneyView saved={entry} recording={recording} source={source} />
    );
  }

  return <NoSuchJourney id={routeId} />;
}
