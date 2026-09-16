"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  AbsentIcon,
  CheckIcon,
  CrossIcon,
  OutcomeIcon,
  TONE_CLASSES,
  type Tone,
} from "@/components/dashboard/journey-visuals";
import {
  DEFAULT_RECORDING,
  DEFAULT_SOURCE,
  EXAMPLE_JOURNEYS,
  RECORDINGS,
  SOURCES,
  stepState,
  type ExampleJourney,
  type Recording,
  type Source,
} from "@/components/dashboard/journey-fixtures";
import {
  readSaved,
  readSession,
  removeSaved,
  type SavedJourney,
  type StoredSession,
} from "@/components/dashboard/journey-prototype-store";
import type { SavedOutcome } from "@/components/dashboard/journey-recording-mockup";
import { Button, ButtonLink } from "@/components/ui/button";
import { fmtRelativeTime } from "@/lib/format";
import { cn } from "@/lib/cn";

/**
 * The Journeys list, interaction prototype for issues #444 and #356: the page
 * the sidebar's Journeys item opens, and the way into a recording.
 *
 * Nothing here reads Studio records. The rows come from whatever the recording
 * prototype saved into this browser (journey-prototype-store.ts) described
 * against the fixed recordings in journey-fixtures.ts, and the example rows
 * are Studio's own sample data.
 *
 * Three things the list refuses to blur, because they are the point of #444:
 *
 *   A SOURCE TRAVELS WITH ITS COVERAGE. Every recorded row carries its
 *   source's badge AND the sentence saying what that source does not prove, so
 *   an example-store or Test Lab recording can never be read as a recording of
 *   the developer's own checkout UI.
 *
 *   INCOMPLETE AND FAILED ARE DIFFERENT WORDS. A journey stopped before its
 *   evidence arrived is incomplete; a journey whose capture PayPal rejected is
 *   a finished journey with a failure in it. See `describe`.
 *
 *   EXAMPLES ARE LABELED WHERE THEY ARE SHOWN. The example section says whose
 *   data it is in its heading, and every row in it repeats the label.
 *
 * And one thing it says exactly once: what a journey is, and how to record
 * one. Both used to appear twice, in the header and again in the empty state,
 * which is two answers to the same question on one screen.
 */

const OUTCOME_TONES: Record<SavedOutcome, Tone> = {
  complete: "green",
  failed: "red",
  incomplete: "amber",
};

/** One saved journey, as the list needs it: fixture plus derived outcome. */
interface DescribedJourney {
  saved: SavedJourney;
  recording: Recording;
  source: Source;
  outcome: SavedOutcome;
  /** "Complete", "Failed at step 4 of 6", "Incomplete: 5 of 6". */
  chip: string;
}

/**
 * What a saved journey is, from the evidence its recording held when it was
 * stopped (`saved.cursor`) and nothing else. `stepState` is the only judge.
 *
 * Waiting outranks failed deliberately: a step still waiting means the story
 * has not finished, so the journey is incomplete whatever else happened in it.
 * Once every step is settled, a failure among them is a finished journey WITH
 * a failure, which is the distinction the recording guide also makes.
 */
function describe(saved: SavedJourney): DescribedJourney {
  const recording =
    RECORDINGS.find((candidate) => candidate.id === saved.recordingId) ??
    DEFAULT_RECORDING;
  const source =
    SOURCES.find((candidate) => candidate.id === saved.sourceId) ??
    DEFAULT_SOURCE;
  const states = recording.steps.map((step) =>
    stepState(step, recording, saved.cursor),
  );
  const total = states.length;
  const completed = states.filter((state) => state === "completed").length;
  const failedIndex = states.findIndex((state) => state === "failed");
  const waiting = states.some((state) => state === "waiting");
  const outcome: SavedOutcome = waiting
    ? "incomplete"
    : failedIndex === -1
      ? "complete"
      : "failed";
  const chip =
    outcome === "complete"
      ? "Complete"
      : outcome === "failed"
        ? `Failed at step ${failedIndex + 1} of ${total}`
        : `Incomplete: ${completed} of ${total}`;
  return { saved, recording, source, outcome, chip };
}

/** The word and the icon, so the outcome is never carried by colour alone. */
function OutcomeChip({
  outcome,
  label,
}: {
  outcome: SavedOutcome;
  label: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
        TONE_CLASSES[OUTCOME_TONES[outcome]],
        outcome === "incomplete" ? "border-dashed" : "",
      )}
    >
      {outcome === "complete" ? (
        <CheckIcon />
      ) : outcome === "failed" ? (
        <CrossIcon />
      ) : (
        <AbsentIcon />
      )}
      {label}
    </span>
  );
}

/** A fact about a row: its source, its mode, what it is. */
function MetaChip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[11px] text-zinc-300">
      {children}
    </span>
  );
}

const ROW_LINK =
  "group block min-w-0 flex-1 rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500";

const ROW_TITLE =
  "text-sm font-semibold text-zinc-100 underline-offset-2 group-hover:underline";

function SavedRow({ described }: { described: DescribedJourney }) {
  const { saved, recording, source, outcome, chip } = described;
  return (
    <li className="rounded-xl border border-zinc-800 bg-zinc-950 p-3">
      <Link href={`/dashboard/journeys/${saved.id}`} className={ROW_LINK}>
        <span className="flex flex-wrap items-center gap-2">
          <span className={ROW_TITLE}>{recording.title}</span>
          <OutcomeChip outcome={outcome} label={chip} />
        </span>
        <span className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          <span className="font-mono text-zinc-300">{saved.id}</span>
          <MetaChip>{source.badge}</MetaChip>
          <MetaChip>{recording.mode}</MetaChip>
          <span>Saved</span>
          <time dateTime={saved.savedAt}>{fmtRelativeTime(saved.savedAt)}</time>
        </span>
        <span
          className={cn(
            "mt-2 inline-flex rounded border px-1.5 py-0.5 text-[11px]",
            TONE_CLASSES[source.coverageTone],
          )}
        >
          {source.coverage}
        </span>
      </Link>
    </li>
  );
}

function ExampleRow({ example }: { example: ExampleJourney }) {
  const failure = example.outcome === "Failed";
  return (
    <li className="rounded-xl border border-zinc-800 bg-zinc-950 p-3">
      <Link href={`/dashboard/journeys/${example.id}`} className={ROW_LINK}>
        <span className="flex flex-wrap items-center gap-2">
          <span className={ROW_TITLE}>{example.title}</span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
              TONE_CLASSES[failure ? "red" : "green"],
            )}
          >
            <OutcomeIcon outcome={failure ? "error" : "success"} />
            {example.outcome}
          </span>
          <MetaChip>Example journey</MetaChip>
        </span>
        <span className="mt-1.5 block max-w-3xl text-xs leading-5 text-zinc-400">
          {example.description}
        </span>
        <span className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          <span className="font-mono text-zinc-300">{example.id}</span>
          <span>{example.events.length} recorded events</span>
        </span>
      </Link>
    </li>
  );
}

/**
 * The empty Journeys page: what a fresh installation opens on.
 *
 * It does not repeat the header's sentence about what a journey is, and it
 * does not carry a second Record a journey button. The one control it does
 * carry is the one the header does not offer: recording the bundled example
 * store, which it asks for by source so the chooser opens on it rather than
 * on My application.
 */
function EmptyJourneys() {
  return (
    <section
      aria-labelledby="empty-title"
      className="rounded-xl border border-zinc-800 bg-zinc-900 px-6 py-10 text-center"
    >
      <h2 id="empty-title" className="text-base font-semibold text-zinc-50">
        No journeys recorded yet
      </h2>
      <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-zinc-400">
        Record a journey to see your own checkout end to end. If no application
        is pointed at Studio yet, record the bundled example store instead and
        read a journey through before you connect anything.
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
        <ButtonLink
          href="/dashboard/journeys/record?source=example"
          variant="default"
          size="md"
        >
          Try the example store
        </ButtonLink>
      </div>
      <p className="mx-auto mt-6 max-w-xl text-[11px] leading-5 text-zinc-400">
        The example store is a bundled application. Its recordings are labeled
        as examples and are never listed as your own history.
      </p>
    </section>
  );
}

export function JourneysIndexMockup() {
  /* null means "not read yet": localStorage does not exist on the server, so
     the first client render has to match the server's HTML and the read waits
     for the commit. */
  const [saved, setSaved] = useState<SavedJourney[] | null>(null);
  const [session, setSession] = useState<StoredSession | null>(null);
  /* The page has no count line any more, so the two changes a sighted reader
     sees happen silently: the rows arriving from localStorage after the
     commit, and the prototype reset emptying them. */
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    /* Queued, so the state change lands after the commit rather than inside
       it: a synchronous setState here is a cascading render. */
    queueMicrotask(() => {
      const entries = readSaved();
      setSaved(entries);
      setSession(readSession());
      setAnnouncement(
        entries.length === 0
          ? "No recorded journeys are saved in this browser."
          : `${entries.length} recorded ${entries.length === 1 ? "journey" : "journeys"} loaded.`,
      );
    });
  }, []);

  /* The prototype's reset. `removeSaved` is the store's only delete, so the
     rows go one at a time over a snapshot of the ids. */
  const clearSaved = useCallback(() => {
    const stored = readSaved();
    let remaining = stored;
    for (const entry of stored) remaining = removeSaved(entry.id);
    setSaved(remaining);
    setAnnouncement(
      "Saved journeys cleared from this browser. Only Studio's example journeys are listed now.",
    );
  }, []);

  const rows = saved?.map(describe) ?? null;
  const openRecording =
    session?.stage === "recording"
      ? (RECORDINGS.find((candidate) => candidate.id === session.recordingId) ??
        DEFAULT_RECORDING)
      : null;

  return (
    <div className="flex flex-col gap-4 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-zinc-50">Journeys</h1>
            <span className="rounded-full border border-violet-800/60 bg-violet-950/30 px-2 py-0.5 text-[11px] font-medium text-violet-300">
              UI prototype
            </span>
          </div>
          <p className="mt-1 max-w-3xl text-sm text-zinc-400">
            A journey is one recorded checkout, from the call your application
            made to the webhook your handler answered.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ButtonLink
            href="/dashboard/journeys/record"
            variant="primary"
            size="md"
          >
            Record a journey
          </ButtonLink>
          <ButtonLink href="/dashboard/connect" variant="default" size="md">
            Connect your app
          </ButtonLink>
        </div>
      </header>

      <p aria-live="polite" role="status" className="sr-only">
        {announcement}
      </p>

      {openRecording ? (
        <section
          aria-labelledby="open-session-title"
          className="rounded-xl border border-blue-900/50 bg-blue-950/20 p-3"
        >
          <h2
            id="open-session-title"
            className="text-xs font-semibold text-blue-300"
          >
            Recording in progress
          </h2>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-blue-200/80">
            A session is still open on {openRecording.title}. It keeps
            collecting evidence until you save it, and it is not listed below
            until you do.
          </p>
          <div className="mt-2">
            <ButtonLink
              href="/dashboard/journeys/record"
              variant="primary"
              size="md"
            >
              Continue recording
            </ButtonLink>
          </div>
        </section>
      ) : null}

      {rows === null ? (
        <p className="rounded-xl border border-zinc-800 bg-zinc-900 p-4 text-xs text-zinc-400">
          Loading your recorded journeys.
        </p>
      ) : rows.length === 0 ? (
        <EmptyJourneys />
      ) : (
        <>
          <section
            aria-labelledby="recordings-title"
            className="rounded-xl border border-zinc-800 bg-zinc-900 p-4"
          >
            <h2
              id="recordings-title"
              className="text-base font-semibold text-zinc-50"
            >
              Your recordings
            </h2>
            <p className="mt-1 max-w-3xl text-xs leading-5 text-zinc-400">
              Newest first. Each row keeps the source it was recorded from and
              what that source proves, because only a recording of your own
              application proves your own checkout UI.
            </p>
            <ul className="mt-4 space-y-2">
              {rows.map((described) => (
                <SavedRow key={described.saved.id} described={described} />
              ))}
            </ul>
          </section>

          {/* Scaffolding in the dashed vocabulary the record page uses for
              its replay strip, because that is what it is: the product has
              no control that deletes recorded history. */}
          <section
            aria-label="Prototype controls"
            className="flex flex-col gap-3 rounded-xl border border-dashed border-violet-900/60 bg-violet-950/10 p-3 lg:flex-row lg:items-center lg:justify-between"
          >
            <div className="min-w-0">
              <p className="text-[11px] font-semibold text-violet-300">
                Prototype: saved journeys live in this browser
              </p>
              <p className="mt-0.5 text-[11px] leading-5 text-zinc-400">
                In the product a recorded journey is immutable history. Clearing
                them here is how this prototype gets back to the empty state.
              </p>
            </div>
            <Button variant="ghost" size="md" onClick={clearSaved}>
              Clear saved journeys
            </Button>
          </section>
        </>
      )}

      <section
        aria-labelledby="examples-title"
        className="rounded-xl border border-zinc-800 bg-zinc-900 p-4"
      >
        <h2
          id="examples-title"
          className="text-base font-semibold text-zinc-50"
        >
          Example journeys from Studio, not your history
        </h2>
        <p className="mt-1 max-w-3xl text-xs leading-5 text-zinc-400">
          Studio ships these three so the inspector has something to show before
          you have recorded anything. They are Studio&apos;s own sample data:
          they prove nothing about your application, and they are never counted
          as your recordings.
        </p>
        <ul className="mt-4 space-y-2">
          {EXAMPLE_JOURNEYS.map((example) => (
            <ExampleRow key={example.id} example={example} />
          ))}
        </ul>
      </section>
    </div>
  );
}
