import Link from "next/link";
import { StatusChip } from "@/components/dashboard/journey-status-chip";
import {
  completedCount,
  failedStep,
  JOURNEY_MODE_LABEL,
  outcomeChip,
  sourceFor,
  type Journey,
} from "@/lib/journey-model";
import {
  ILLUSTRATIVE_NOTICE,
  JOURNEY_EXAMPLES,
  type JourneyExample,
} from "@/lib/journey-examples";
import type { JourneySummary } from "@/lib/journey-store";
import { ButtonLink } from "@/components/ui/button";
import { chipStyles } from "@/components/ui/badge";
import { EmptyPanel } from "@/components/ui/empty-state";
import { cn } from "@/lib/cn";
import { fmtRelativeTime } from "@/lib/format";

/**
 * The Journeys list for issues #444, #356 and #453: recorded evidence and
 * PayPal Emulator's static learning references, separated so one can never be read as
 * the other.
 *
 * Every row under Your recordings is a journey the developer recorded: a
 * `journeys` row whose recording id was stamped onto the proxy evidence while
 * it was open. Illustrative examples use the same presentation shape, but live
 * in `lib/journey-examples.ts`, use a collision-free route namespace and never
 * enter persistence.
 *
 * Three distinctions stay explicit:
 *
 *   A SOURCE TRAVELS WITH ITS COVERAGE. Every recorded row carries its source
 *   and the sentence saying what that source does not prove.
 *
 *   INCOMPLETE AND FAILED ARE DIFFERENT WORDS. A journey stopped before its
 *   evidence arrived is incomplete; a definitive refusal is a finished
 *   journey with a failure in it.
 *
 *   ILLUSTRATIVE DATA IS NEVER HISTORY. Its own section, route namespace,
 *   badge and provenance sentence keep synthetic reference data out of
 *   recording counts and empty-state semantics.
 */

/** A fact about a row: its source, its mode, what it is. It reuses the shared
   chip palette (components/ui/badge.tsx) rather than a sixth hand-rolled chip
   vocabulary; a meta fact carries no outcome, so it wears the neutral hue. */
function MetaChip({ children }: { children: React.ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-xs",
        chipStyles.inert,
      )}
    >
      {children}
    </span>
  );
}

const ROW_LINK =
  "group block min-w-0 flex-1 rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500";

const ROW_TITLE =
  "text-sm font-semibold text-zinc-100 underline-offset-2 group-hover:underline";

function JourneyRow({ journey }: { journey: JourneySummary }) {
  const source = sourceFor(journey.source);
  /* The outcome chip and its label come from the projection's one source, so
     "Incomplete: 5 of 6" here and on the journey itself read from one object
     rather than two lookalikes (review finding 1). The saved row carries the
     four summary columns the chip needs, so nothing is recomputed here. */
  const outcome = outcomeChip(journey);
  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-950 p-3">
      <Link href={`/dashboard/journeys/${journey.id}`} className={ROW_LINK}>
        <span className="flex flex-wrap items-center gap-2">
          <span className={ROW_TITLE}>{journey.title}</span>
          <StatusChip state={outcome.state} label={outcome.label} />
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

function ExampleJourneyRow({ example }: { example: JourneyExample }) {
  const steps = example.journey.steps;
  const failed = failedStep(steps);
  const outcome = outcomeChip({
    outcome: example.journey.outcome,
    completedSteps: completedCount(steps),
    totalSteps: steps.length,
    ...(failed ? { failedPosition: failed.position } : {}),
  });

  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-950 p-3">
      <Link
        href={`/dashboard/journeys/examples/${example.journey.id}`}
        className={ROW_LINK}
      >
        <span className="flex flex-wrap items-center gap-2">
          <span className={ROW_TITLE}>{example.journey.title}</span>
          <StatusChip state={outcome.state} label={outcome.label} />
          <MetaChip>Illustrative example</MetaChip>
        </span>
        <span className="mt-1.5 block max-w-3xl text-[13px] leading-5 text-zinc-300">
          {example.description}
        </span>
        <span className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          <span className="font-mono text-zinc-300">{example.journey.id}</span>
          <MetaChip>{JOURNEY_MODE_LABEL[example.journey.mode]}</MetaChip>
          <span>{example.journey.events.length} illustrative events</span>
        </span>
        <span className="mt-2 block max-w-3xl text-xs leading-5 text-zinc-400">
          {ILLUSTRATIVE_NOTICE}
        </span>
      </Link>
    </li>
  );
}

/**
 * The empty Journeys page: what a fresh installation opens on.
 *
 * Both ways in sit here beside the sentence that explains them, rather than
 * leaving the recommended one top-right in the header far from the copy a
 * first-timer actually reads: record your own application, or record the
 * bundled example store and read a journey through before connecting anything.
 * It reuses the shared EmptyPanel (components/ui/empty-state.tsx) rather than a
 * second empty-state look.
 */
function EmptyJourneys() {
  return (
    <EmptyPanel
      title="No journeys recorded yet"
      message="Record a journey to see your own checkout end to end. If no application is pointed at PayPal Emulator yet, record the bundled example store instead and read a journey through before you connect anything."
      hint="The example store is a bundled application. A saved run remains labeled as example-application recording evidence."
      action={
        <>
          <ButtonLink
            href="/dashboard/journeys/record"
            variant="primary"
            size="md"
          >
            Record your application
          </ButtonLink>
          <ButtonLink
            href="/dashboard/journeys/record?source=example"
            variant="default"
            size="md"
          >
            Try the example store
          </ButtonLink>
        </>
      }
    />
  );
}

export function JourneysIndex({
  journeys,
  recording,
}: {
  /** Saved journeys, newest first, as the store ordered them. */
  journeys: readonly JourneySummary[];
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

      <section
        aria-labelledby="examples-title"
        className="rounded-lg border border-zinc-800 bg-zinc-900 p-4"
      >
        <h2 id="examples-title" className="text-sm font-semibold text-zinc-100">
          Example journeys
        </h2>
        <p className="mt-1 max-w-3xl text-[13px] leading-5 text-zinc-300">
          Read-only reference traces for common outcomes. They are separate from
          Your recordings, never counted there and never written to the journey
          database.
        </p>
        <p className="mt-2 max-w-3xl text-xs leading-5 text-zinc-400">
          {ILLUSTRATIVE_NOTICE}
        </p>
        <ul className="mt-4 space-y-2">
          {JOURNEY_EXAMPLES.map((example) => (
            <ExampleJourneyRow key={example.journey.id} example={example} />
          ))}
        </ul>
      </section>
    </div>
  );
}
