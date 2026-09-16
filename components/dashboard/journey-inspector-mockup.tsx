"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  formatElapsed,
  JourneyTrace,
  LANES,
  OutcomeIcon,
  outcomeTone,
  ResourceMap,
  StateChip,
  Storefront,
  TabStrip,
  TONE_CLASSES,
  PlayIcon,
  type JourneyEvent,
  type Tone,
} from "@/components/dashboard/journey-visuals";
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
 * The lanes, tones, state chips, customer screen and swimlane trace live in
 * components/dashboard/journey-visuals.tsx, because the guided recording
 * prototype for #444 draws the same journey while it is still being recorded.
 * This file owns the playback, the evidence panel and the status strip.
 *
 * The page shell belongs to components/dashboard/journey-detail-mockup.tsx,
 * which resolves the journey from the route and says plainly that an example
 * journey is Studio's own sample data rather than the developer's history.
 */

const PLAYBACK_STEP_MS = 850;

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

  return (
    <section
      aria-labelledby="event-title"
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950"
    >
      <div className="border-b border-zinc-800 p-4">
        <p className="text-[11px] font-medium text-zinc-400">
          Selected event {position} of {total}
        </p>
        <div className="mt-1 flex items-start justify-between gap-3">
          <h2
            id="event-title"
            className="min-w-0 text-sm font-semibold text-zinc-100"
          >
            {event.title}
          </h2>
          <span
            className={cn(
              "flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border",
              TONE_CLASSES[outcomeTone(event.outcome)],
            )}
          >
            <OutcomeIcon outcome={event.outcome} />
          </span>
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
          className="mt-3 flex rounded-lg border border-zinc-800 bg-zinc-900 p-1"
          tabClassName={(selected) =>
            cn(
              "flex-1 rounded px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500",
              selected
                ? "bg-zinc-700 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200",
            )
          }
        />
      </div>
      <div
        role="tabpanel"
        id="evidence-panel"
        aria-labelledby={`evidence-panel-tab-${tab}`}
      >
        {tab === "summary" ? (
          <div className="space-y-4 p-4">
            <p className="text-xs leading-5 text-zinc-300">{event.summary}</p>
            <dl className="space-y-2 border-t border-zinc-800 pt-3 text-xs">
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">From</dt>
                <dd className="text-right text-zinc-300">{source}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">To</dt>
                <dd className="text-right text-zinc-300">
                  {target}
                  {event.viaStudio ? " (through Studio)" : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-zinc-400">At</dt>
                <dd className="tabular-nums text-zinc-300">
                  {formatElapsed(event.at)}
                </dd>
              </div>
              {event.durationMs ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-zinc-400">Took</dt>
                  <dd className="tabular-nums text-zinc-300">
                    {formatElapsed(event.durationMs)}
                  </dd>
                </div>
              ) : null}
            </dl>
            {event.touches?.length ? (
              <div className="flex flex-wrap gap-1.5 border-t border-zinc-800 pt-3">
                {event.touches.map((touch) => (
                  <StateChip key={`${touch.kind}:${touch.to}`} touch={touch} />
                ))}
              </div>
            ) : null}
            <div className="rounded-lg border border-blue-900/50 bg-blue-950/20 p-3">
              <p className="text-xs font-semibold text-blue-300">
                Why Studio linked this
              </p>
              <p className="mt-1 text-xs leading-5 text-blue-200/80">
                {event.evidenceLabel}. No amount or timestamp matching.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3 p-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-zinc-400">
                Recorded request
              </p>
              <span className="rounded border border-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
                Redacted
              </span>
            </div>
            <pre
              tabIndex={0}
              aria-label="Recorded request payload"
              className="max-h-48 overflow-auto rounded-lg border border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
            >
              <code>{JSON.stringify(event.requestEvidence, null, 2)}</code>
            </pre>
            {event.responseEvidence ? (
              <>
                <p className="text-xs font-medium text-zinc-400">
                  Recorded response
                </p>
                <pre
                  tabIndex={0}
                  aria-label="Recorded response payload"
                  className="max-h-48 overflow-auto rounded-lg border border-zinc-800 bg-black/30 p-3 font-mono text-xs leading-5 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                >
                  <code>{JSON.stringify(event.responseEvidence, null, 2)}</code>
                </pre>
              </>
            ) : null}
            <p className="text-xs leading-5 text-zinc-400">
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
  const selectedEvent = journey.events[selectedIndex] ?? journey.events[0]!;
  const selectedKinds = new Set(
    (selectedEvent.touches ?? []).map((touch) => touch.kind),
  );
  const finalEvent = journey.events[lastIndex]!;
  const totalMs = finalEvent.at + (finalEvent.durationMs ?? 0);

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
  const tone: Tone = complete
    ? journey.outcome === "Passed"
      ? "green"
      : "red"
    : "blue";
  /* One place for progress and outcome (item 10). The old header carried a
     "Failed" pill, a 100% progress bar and a counter at once, so a failed
     journey read as a completed one.

     Counted in events, not steps: a saved recording's checklist counts steps
     of the checkout guide, and one word for both is how "step 4 of 5" and
     "step 4 of 6" end up on two pages meaning different things. */
  const status = complete
    ? journey.outcome === "Failed"
      ? `Failed at event ${failureIndex + 1} of ${journey.events.length}`
      : `Passed in ${journey.events.length} events`
    : `Event ${cursor + 1} of ${journey.events.length}`;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <section
        aria-label="Journey playback"
        className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 p-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <p className="min-w-0 text-[11px] leading-5 text-zinc-400">
          Replay the recorded events in order, or select any row to read its
          evidence. Playback reads the journey and never changes it.
        </p>
        <div className="flex items-center gap-2">
          <Button
            size="md"
            variant="ghost"
            onClick={() => selectEvent(Math.max(0, cursor - 1))}
            disabled={cursor === 0}
          >
            Previous
          </Button>
          <Button size="md" variant="primary" onClick={togglePlayback}>
            <PlayIcon playing={playing} />
            {playing ? "Pause" : cursor >= lastIndex ? "Replay" : "Play"}
          </Button>
          <Button
            size="md"
            variant="ghost"
            onClick={() => selectEvent(Math.min(lastIndex, cursor + 1))}
            disabled={cursor === lastIndex}
          >
            Next
          </Button>
        </div>
      </section>

      <div
        className={cn(
          "flex flex-col gap-2 rounded-xl border-l-2 bg-zinc-900 px-4 py-3 md:flex-row md:items-center md:justify-between",
          tone === "red"
            ? "border-l-red-700"
            : tone === "green"
              ? "border-l-green-700"
              : "border-l-blue-600",
        )}
      >
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-zinc-50">
            {journey.title}
          </h2>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-zinc-400">
            {journey.description}
          </p>
        </div>
        <p
          className={cn(
            "shrink-0 rounded-full border px-3 py-1 text-xs font-semibold tabular-nums",
            TONE_CLASSES[tone],
          )}
        >
          {status} · {formatElapsed(totalMs)} · Sandbox
        </p>
      </div>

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

      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[12rem_minmax(0,1fr)] xl:grid-cols-[12rem_minmax(0,1fr)_17rem]">
        {/* Storefront and resource map are both "state at this moment", so
            they share the left column and the trace keeps the width. */}
        <div className="flex min-w-0 flex-col gap-4">
          <Storefront
            state={journey.events[cursor]?.experience ?? "checkout"}
          />
          <ResourceMap
            resources={journey.resources}
            events={journey.events}
            cursor={cursor}
            selectedKinds={selectedKinds}
            onSelect={selectEvent}
          />
        </div>
        <JourneyTrace
          events={journey.events}
          cursor={cursor}
          playing={playing}
          selectedIndex={selectedIndex}
          selectedKinds={selectedKinds}
          onSelect={selectEvent}
        />
        <aside
          aria-label="Selected event"
          className="lg:col-span-2 xl:sticky xl:top-4 xl:col-span-1"
        >
          <EvidencePanel
            key={selectedEvent.id}
            event={selectedEvent}
            position={selectedIndex + 1}
            total={journey.events.length}
          />
        </aside>
      </div>
    </div>
  );
}
