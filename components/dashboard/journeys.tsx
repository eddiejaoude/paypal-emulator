"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { JOURNEY_CATALOG } from "@/lib/journey-catalog";
import { runJourneyAction } from "@/app/actions/journey";
import type { JourneyRunResult } from "@/lib/emulator/journeys";

/**
 * Journey cards — one-click multi-step stories. Each run generates a
 * coherent slice of history (consistent buyers, ordered webhooks at the
 * forward target) and shows a step-by-step log of what was fired.
 */
export function JourneysSection() {
  const router = useRouter();
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, JourneyRunResult>>({});
  const [, startTransition] = useTransition();

  function run(journeyId: string) {
    setRunning(journeyId);
    startTransition(async () => {
      const result = await runJourneyAction(journeyId);
      setResults((prev) => ({ ...prev, [journeyId]: result }));
      setRunning(null);
      router.refresh();
    });
  }

  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-500">
          Journeys — one-click stories
        </h2>
        <span className="text-xs text-zinc-500">
          Each run fires ordered webhooks at your forward target
        </span>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {JOURNEY_CATALOG.map((journey) => {
          const result = results[journey.id];
          const isRunning = running === journey.id;
          return (
            <div
              key={journey.id}
              data-journey={journey.id}
              className="flex flex-col rounded-lg border border-zinc-800 bg-zinc-900 p-5"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-zinc-100">
                    {journey.name}
                  </p>
                  <p className="mt-1 text-xs text-zinc-500">
                    {journey.description}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => run(journey.id)}
                  disabled={running !== null}
                  className="flex-shrink-0 rounded border border-blue-800/60 bg-blue-950/40 px-3 py-1.5 text-xs font-medium text-blue-400 transition-colors hover:bg-blue-900/40 disabled:cursor-wait disabled:opacity-50"
                >
                  {isRunning ? "Running…" : "Run"}
                </button>
              </div>

              {/* Planned beats (before a run) or the actual run log (after) */}
              {result ? (
                <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-3">
                  {result.steps.map((step, i) => (
                    <p key={i} className="flex items-baseline gap-2 text-xs">
                      <span className="text-green-400">✓</span>
                      <span className="text-zinc-300">{step.label}</span>
                      {step.detail && (
                        <span className="truncate font-mono text-[11px] text-zinc-500">
                          {step.detail}
                        </span>
                      )}
                    </p>
                  ))}
                  {result.error && (
                    <p className="text-xs text-red-400">✗ {result.error}</p>
                  )}
                  {result.success && (
                    <p className="pt-1 text-[11px] text-zinc-500">
                      Done — see Orders, Subscriptions, Disputes, and the
                      Webhooks feed for the story.
                    </p>
                  )}
                </div>
              ) : (
                <ol className="mt-4 space-y-1 border-t border-zinc-800 pt-3">
                  {journey.steps.map((step, i) => (
                    <li
                      key={i}
                      className="flex items-baseline gap-2 text-[11px] text-zinc-500"
                    >
                      <span className="font-mono text-zinc-500">{i + 1}.</span>
                      {step}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
