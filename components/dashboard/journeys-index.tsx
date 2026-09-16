import Link from "next/link";
import {
  StatusChip,
  type ChipState,
} from "@/components/dashboard/journey-visuals";
import {
  completedCount,
  failedStep,
  JOURNEY_MODE_LABEL,
  sourceFor,
  type Journey,
  type JourneyOutcome,
} from "@/lib/journey-model";
import { ButtonLink } from "@/components/ui/button";
import { fmtRelativeTime } from "@/lib/format";

/**
 * The Journeys list for issues #444 and #356: the page the sidebar's Journeys
 * item opens, and the way into a recording.
 *
 * Every row is a journey the developer recorded: a `journeys` row whose
 * recording id was stamped onto the calls Studio's proxy wrote while it was
 * open. There is no synthetic history and no sample row, because a journey
 * that nobody recorded would be a claim about an integration nobody exercised.
 * A server component on purpose: the rows are links, the open recording is a
 * link, and the page re-renders itself from the dashboard layout's SSE refresh
 * (components/layout/header/index.tsx) without a client bundle or a poll.
 *
 * Three things the list refuses to blur, because they are the point of #444:
 *
 *   A SOURCE TRAVELS WITH ITS COVERAGE. Every row carries its source's badge
 *   AND the sentence saying what that source does not prove, so an
 *   example-store or Test Lab recording can never be read as a recording of
 *   the developer's own checkout UI.
 *
 *   INCOMPLETE AND FAILED ARE DIFFERENT WORDS. A journey stopped before its
 *   evidence arrived is incomplete; a journey whose capture PayPal rejected is
 *   a finished journey with a failure in it. The words come from
 *   `journey.outcome`, which lib/journey-model.ts derives from the steps, so
 *   the list, the recording guide and the saved journey cannot disagree.
 *
 *   AN OPEN RECORDING IS NOT HISTORY. It sits above the list, linking back to
 *   the guide, and is not listed as a journey until it is saved.
 *
 * And one thing it says exactly once: what a journey is, and how to record
 * one. Both used to appear twice, in the header and again in the empty state,
 * which is two answers to the same question on one screen.
 */

/* The list says a state the way the recording page and the saved page say it:
   the shared chip, so "Incomplete: 5 of 6" here and on the journey itself are
   one object rather than two lookalikes. */
const OUTCOME_CHIP: Record<JourneyOutcome, ChipState> = {
  complete: "completed",
  failed: "failed",
  incomplete: "waiting",
};

/**
 * The outcome as the row's chip says it: the word, and the count behind it.
 *
 * Read from the projection rather than recomputed here. The position of a
 * failure is the one number the journey does not carry as a field, because
 * only this label needs it.
 */
function outcomeLabel(journey: Journey): string {
  const total = journey.steps.length;
  if (journey.outcome === "complete") return "Complete";
  const failed = failedStep(journey.steps);
  if (failed) return `Failed at step ${failed.position} of ${total}`;
  return `Incomplete: ${completedCount(journey.steps)} of ${total}`;
}

/** A fact about a row: its source, its mode, what it is. */
function MetaChip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-300">
      {children}
    </span>
  );
}

const ROW_LINK =
  "group block min-w-0 flex-1 rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500";

const ROW_TITLE =
  "text-sm font-semibold text-zinc-100 underline-offset-2 group-hover:underline";

function JourneyRow({ journey }: { journey: Journey }) {
  const source = sourceFor(journey.source);
  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-950 p-3">
      <Link href={`/dashboard/journeys/${journey.id}`} className={ROW_LINK}>
        <span className="flex flex-wrap items-center gap-2">
          <span className={ROW_TITLE}>{journey.title}</span>
          <StatusChip
            state={OUTCOME_CHIP[journey.outcome]}
            label={outcomeLabel(journey)}
          />
        </span>
        <span className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          <span className="font-mono text-zinc-300">{journey.id}</span>
          <MetaChip>{source.badge}</MetaChip>
          <MetaChip>{JOURNEY_MODE_LABEL[journey.mode]}</MetaChip>
          {journey.savedAt ? (
            <>
              <span>Saved</span>
              <time dateTime={journey.savedAt}>
                {fmtRelativeTime(journey.savedAt)}
              </time>
            </>
          ) : null}
        </span>
        {/* What the source proves, as the claim it is: a sentence, not a
            state-coloured badge. */}
        <span className="mt-2 block max-w-2xl text-xs leading-5 text-zinc-400">
          {source.coverage}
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
      className="rounded-lg border border-zinc-800 bg-zinc-900 px-6 py-10 text-center"
    >
      <h2 id="empty-title" className="text-sm font-semibold text-zinc-100">
        No journeys recorded yet
      </h2>
      <p className="mx-auto mt-2 max-w-xl text-[13px] leading-5 text-zinc-300">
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
      <p className="mx-auto mt-6 max-w-xl text-xs leading-5 text-zinc-400">
        The example store is a bundled application. Its recordings are labeled
        as examples and are never listed as your own history.
      </p>
    </section>
  );
}

export function JourneysIndex({
  journeys,
  recording,
}: {
  /** Saved journeys, newest first, as the store ordered them. */
  journeys: readonly Journey[];
  /** The session that is still open, which is not history yet. */
  recording: Journey | null;
}) {
  return (
    <div className="flex flex-col gap-4 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-zinc-50">Journeys</h1>
          <p className="mt-1 max-w-3xl text-[13px] leading-5 text-zinc-300">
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

      {recording ? (
        <section
          aria-labelledby="open-session-title"
          className="rounded-lg border border-blue-900/50 bg-blue-950/20 p-3"
        >
          <h2
            id="open-session-title"
            className="text-xs font-semibold text-blue-300"
          >
            Recording in progress
          </h2>
          <p className="mt-1 max-w-3xl text-[13px] leading-5 text-blue-200/90">
            A session is still open: {recording.title}. It keeps collecting
            evidence until you save it, and it is not listed below until you do.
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

      {journeys.length === 0 ? (
        recording ? null : (
          <EmptyJourneys />
        )
      ) : (
        <section
          aria-labelledby="recordings-title"
          className="rounded-lg border border-zinc-800 bg-zinc-900 p-4"
        >
          <h2
            id="recordings-title"
            className="text-sm font-semibold text-zinc-100"
          >
            Your recordings
          </h2>
          <p className="mt-1 max-w-3xl text-[13px] leading-5 text-zinc-300">
            Newest first. Each row keeps the source it was recorded from and
            what that source proves, because only a recording of your own
            application proves your own checkout UI.
          </p>
          <ul className="mt-4 space-y-2">
            {journeys.map((journey) => (
              <JourneyRow key={journey.id} journey={journey} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
