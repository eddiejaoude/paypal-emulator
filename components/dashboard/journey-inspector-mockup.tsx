"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  formatElapsed,
  JourneyTrace,
  LANES,
  PlayIcon,
  ResourceStateLine,
  StatusChip,
  Storefront,
  TabStrip,
  type ChipState,
  type JourneyEvent,
  type Outcome,
  type Tone,
} from "@/components/dashboard/journey-visuals";
import {
  JourneyBanner,
  JourneySessionLine,
} from "@/components/dashboard/journey-recording-mockup";
import {
  openingEvent,
  type ExampleJourney,
} from "@/components/dashboard/journey-fixtures";
import { cn } from "@/lib/cn";

/**
 * Journey inspector, interaction prototype for issue #356. Nothing here reads
 * Studio records: the journey handed in is one of the fixed example journeys
 * in components/dashboard/journey-fixtures.ts.
 *
 * The lanes, tones, chips, customer screen and swimlane trace live in
 * components/dashboard/journey-visuals.tsx; the header row, session line,
 * stepper and banner live in components/dashboard/journey-recording-mockup.tsx.
 * This page is deliberately the same shape as a saved recording: one session
 * line, one outcome card, one stage of trace plus panel. An example journey
 * and a recorded one differ in what they legitimately differ in, not in how
 * they are drawn.
 *
 * This file owns the playback, the evidence panel and the trace controls. The
 * controls are exported because the saved journey page replays its own history
 * with the same three buttons in the same place.
 *
 * The page shell belongs to components/dashboard/journey-detail-mockup.tsx,
 * which resolves the journey from the route and says plainly that an example
 * journey is Studio's own sample data rather than the developer's history.
 */

export const PLAYBACK_STEP_MS = 850;

/**
 * Previous, Play or Replay, Next: the trace header's right end.
 *
 * It lives in the trace header rather than in a strip of its own, so replay is
 * read as something done to the trace. 24px ghost buttons, because the header
 * band is 32px and the controls are not the reason the region exists.
 */
export function TraceControls({
  playing,
  finished,
  canGoBack,
  canGoForward,
  onPrevious,
  onToggle,
  onNext,
}: {
  playing: boolean;
  /** Playback has reached the end, so the middle button offers it again. */
  finished: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onPrevious: () => void;
  onToggle: () => void;
  onNext: () => void;
}) {
  return (
    <div
      role="group"
      aria-label="Replay controls"
      className="flex shrink-0 items-center gap-1"
    >
      <Button
        variant="ghost"
        size="none"
        className="rounded px-2 py-1 text-xs"
        onClick={onPrevious}
        disabled={!canGoBack}
      >
        Previous
      </Button>
      <Button
        variant="ghost"
        size="none"
        className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
        onClick={onToggle}
      >
        <PlayIcon playing={playing} />
        {playing ? "Pause" : finished ? "Replay" : "Play"}
      </Button>
      <Button
        variant="ghost"
        size="none"
        className="rounded px-2 py-1 text-xs"
        onClick={onNext}
        disabled={!canGoForward}
      >
        Next
      </Button>
    </div>
  );
}

/** One event's outcome in the shared state language: icon, word, no fill. */
const EVENT_CHIP: Record<Outcome, { state: ChipState; label: string }> = {
  success: { state: "completed", label: "Succeeded" },
  error: { state: "failed", label: "Failed" },
  missing: { state: "not-expected", label: "Not recorded" },
};

function EvidencePanel({
  event,
  position,
  total,
}: {
  event: JourneyEvent;
  position: number;
  total: number;
}) {
  const [tab, setTab] = useState<"summary" | "evidence">("summary");
  const source = LANES.find((lane) => lane.id === event.from)?.label;
  const target = LANES.find((lane) => lane.id === event.to)?.label;
  const chip = EVENT_CHIP[event.outcome];

  return (
    <section
      aria-labelledby="event-title"
      className="flex h-[504px] min-w-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950"
    >
      <div className="shrink-0 border-b border-zinc-800 p-4">
        <p className="text-xs text-zinc-400">
          Selected event {position} of {total}
        </p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <h2
            id="event-title"
            className="min-w-0 text-sm font-semibold text-zinc-100"
          >
            {event.title}
          </h2>
          <StatusChip state={chip.state} label={chip.label} />
        </div>
        <p className="mt-1 font-mono text-xs text-zinc-400">{event.id}</p>
        <TabStrip
          items={[
            { value: "summary", label: "Summary" },
            { value: "evidence", label: "Evidence" },
          ]}
          value={tab}
          onChange={setTab}
          label="Event details"
          panelId="evidence-panel"
          className="mt-3 flex rounded-md border border-zinc-800 bg-zinc-900 p-1"
          tabClassName={(selected) =>
            cn(
              "flex-1 rounded px-2 py-1 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
              selected
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200",
            )
          }
        />
      </div>
      <div
        role="tabpanel"
        id="evidence-panel"
        aria-labelledby={`evidence-panel-tab-${tab}`}
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {tab === "summary" ? (
          <div className="space-y-4 p-4">
            <p className="text-[13px] leading-5 text-zinc-300">
              {event.summary}
            </p>
            <dl className="space-y-1.5 border-t border-zinc-800 pt-4 text-xs">
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">From</dt>
                <dd className="text-right text-zinc-200">{source}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">To</dt>
                <dd className="text-right text-zinc-200">
                  {target}
                  {event.viaStudio ? " (through Studio)" : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">At</dt>
                <dd className="font-mono tabular-nums text-zinc-200">
                  {formatElapsed(event.at)}
                </dd>
              </div>
              {event.durationMs ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-zinc-400">Took</dt>
                  <dd className="font-mono tabular-nums text-zinc-200">
                    {formatElapsed(event.durationMs)}
                  </dd>
                </div>
              ) : null}
            </dl>
            {event.touches?.length ? (
              /* The same line the trace's state gutter draws for this row, so
                 the panel and the trace say it one way. */
              <div className="space-y-1 border-t border-zinc-800 pt-4">
                {event.touches.map((touch) => (
                  <ResourceStateLine
                    key={`${touch.kind}:${touch.to}`}
                    touch={touch}
                    className="justify-between"
                  />
                ))}
              </div>
            ) : null}
            <p className="border-t border-zinc-800 pt-4 text-[13px] leading-5 text-zinc-400">
              Why Studio linked this: {event.evidenceLabel}.
            </p>
          </div>
        ) : (
          <div className="space-y-3 p-4">
            <div className="flex items-center justify-between">
              <p className="text-xs text-zinc-400">Recorded request</p>
              <span className="rounded border border-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
                Redacted
              </span>
            </div>
            <pre
              tabIndex={0}
              aria-label="Recorded request payload"
              className="max-h-48 overflow-auto rounded-md border border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
            >
              <code>{JSON.stringify(event.requestEvidence, null, 2)}</code>
            </pre>
            {event.responseEvidence ? (
              <>
                <p className="text-xs text-zinc-400">Recorded response</p>
                <pre
                  tabIndex={0}
                  aria-label="Recorded response payload"
                  className="max-h-48 overflow-auto rounded-md border border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                >
                  <code>{JSON.stringify(event.responseEvidence, null, 2)}</code>
                </pre>
              </>
            ) : null}
            <p className="text-[13px] leading-5 text-zinc-400">
              Raw payloads are available for verification, but they are not the
              primary explanation.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

export function JourneyInspectorMockup({
  journey,
}: {
  journey: ExampleJourney;
}) {
  const lastIndex = journey.events.length - 1;
  const [cursor, setCursor] = useState(lastIndex);
  const [selectedIndex, setSelectedIndex] = useState(() =>
    openingEvent(journey.events),
  );
  const [playing, setPlaying] = useState(false);
  const selectedEvent = journey.events[selectedIndex] ?? journey.events[0];
  const selectedKinds = new Set(
    (selectedEvent?.touches ?? []).map((touch) => touch.kind),
  );
  const finalEvent = journey.events[lastIndex];
  const totalMs = finalEvent ? finalEvent.at + (finalEvent.durationMs ?? 0) : 0;

  useEffect(() => {
    if (!playing || cursor >= lastIndex) return;
    const next = cursor + 1;
    const timer = window.setTimeout(() => {
      setCursor(next);
      setSelectedIndex(next);
      if (next === lastIndex) setPlaying(false);
    }, PLAYBACK_STEP_MS);
    return () => window.clearTimeout(timer);
  }, [cursor, lastIndex, playing]);

  function selectEvent(index: number) {
    setCursor(index);
    setSelectedIndex(index);
    setPlaying(false);
  }

  function togglePlayback() {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (cursor >= lastIndex) {
      setCursor(0);
      setSelectedIndex(0);
    }
    setPlaying(true);
  }

  const complete = !playing && cursor >= lastIndex;
  const failureIndex = journey.events.findIndex(
    (event) => event.outcome !== "success",
  );
  const failed = journey.outcome === "Failed";
  /* One place for progress, one for the outcome. Counted in events, not steps:
     a saved recording counts steps of the checkout guide, and one word for
     both is how "step 4 of 5" and "step 4 of 6" end up on two pages meaning
     different things. */
  const chip: { state: ChipState; label: string } = complete
    ? failed
      ? {
          state: "failed",
          label: `Failed at event ${failureIndex + 1} of ${journey.events.length}`,
        }
      : {
          state: "completed",
          label: `Passed in ${journey.events.length} events`,
        }
    : {
        state: "waiting",
        label: `Event ${cursor + 1} of ${journey.events.length}`,
      };
  const tone: Tone = failed ? "red" : "green";

  return (
    <>
      <JourneySessionLine
        facts={[
          <span key="id" className="font-mono">
            {journey.id}
          </span>,
          "Studio's example data",
          "Sandbox",
          `${journey.events.length} recorded events`,
          <span key="elapsed" className="font-mono tabular-nums">
            {formatElapsed(totalMs)}
          </span>,
        ]}
        right={<StatusChip state={chip.state} label={chip.label} />}
      />

      <JourneyBanner tone={tone}>
        {journey.title}. {journey.description} This is Studio&apos;s own sample
        data, not a recording of your application.
      </JourneyBanner>

      <p aria-live="polite" role="status" className="sr-only">
        {`Event ${cursor + 1} of ${journey.events.length}. ${
          journey.events[cursor]?.title ?? ""
        }${
          journey.events[cursor]?.status
            ? `. Status ${journey.events[cursor]?.status} ${
                journey.events[cursor]?.statusLabel ?? ""
              }`
            : ""
        }`}
      </p>

      {/* The stage: the trace is the primary region and keeps the width; the
          panel beside it reads the selected row. The buyer's screen sits under
          the panel, because an example journey is history too. */}
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <JourneyTrace
          events={journey.events}
          cursor={cursor}
          playing={playing}
          selectedIndex={selectedIndex}
          selectedKinds={selectedKinds}
          onSelect={selectEvent}
          caption="Studio's own example data. Select a row to read its evidence."
          resources={journey.resources}
          onSelectResource={selectEvent}
          controls={
            <TraceControls
              playing={playing}
              finished={complete}
              canGoBack={selectedIndex > 0}
              canGoForward={selectedIndex < lastIndex}
              onPrevious={() => selectEvent(Math.max(0, selectedIndex - 1))}
              onToggle={togglePlayback}
              onNext={() => selectEvent(Math.min(lastIndex, selectedIndex + 1))}
            />
          }
        />
        <div className="flex min-w-0 flex-col gap-4">
          {selectedEvent ? (
            <EvidencePanel
              key={selectedEvent.id}
              event={selectedEvent}
              position={selectedIndex + 1}
              total={journey.events.length}
            />
          ) : null}
          <Storefront
            state={journey.events[cursor]?.experience ?? "checkout"}
          />
        </div>
      </div>
    </>
  );
}
