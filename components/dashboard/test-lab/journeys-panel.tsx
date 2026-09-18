"use client";

import { useState, useTransition } from "react";
import { JOURNEY_CATALOG } from "@/lib/journey-catalog";
import { runJourneyAction } from "@/app/actions/journey";
import { Button } from "@/components/ui/button";
import { SandboxSection } from "@/components/dashboard/test-lab/section";
import { useToast } from "@/components/ui/toast";
import type { JourneyRunResult } from "@/lib/emulator/journeys";
import { InspectJourneyLink } from "@/components/dashboard/inspect-journey-link";

/**
 * Journey cards: one-click multi-step stories. Each run generates a coherent
 * slice of history and shows a step-by-step log of what was fired. The task
 * tab now controls visibility, so the cards render directly without a second
 * disclosure.
 */
export function JourneysSection() {
  const toast = useToast();
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, JourneyRunResult>>({});
  const [, startTransition] = useTransition();

  function run(journeyId: string) {
    setRunning(journeyId);
    startTransition(async () => {
      const result = await runJourneyAction(journeyId);
      setResults((prev) => ({ ...prev, [journeyId]: result }));
      setRunning(null);
      // The step log below stays on the card, but a journey run is a webhook
      // sequence: the feed is where the ordering it just produced is
      // readable, and the panel it was launched from may be scrolled away.
      // The whole run, not one of its events — anchoring on any single one
      // of five would hide the sequence that IS the journey.
      const name =
        JOURNEY_CATALOG.find((j) => j.id === journeyId)?.name ?? journeyId;
      if (result.success) {
        toast.success(`Journey complete: ${name}`, {
          link: { href: "/dashboard/webhooks", label: "View the webhook feed" },
        });
      } else {
        // The action always sends a sentence now (lib/emulator/journeys.ts),
        // and `??` guards only the optional field. "Journey failed: <name>"
        // named the scenario and no next step, and the step log is right
        // here on the card (#431).
        toast.error(
          result.error ??
            `Studio could not finish ${name}. Run it again, and check the ` +
              "step list on the card for how far it got.",
        );
      }
    });
  }

  return (
    <SandboxSection
      id="scenarios"
      title="Scripted scenarios"
      description={`${JOURNEY_CATALOG.length} one-click stories. Each run fires ordered webhooks, forwarded to your target when STUDIO_FORWARD_URL is set. With no target set, Studio still stores and shows every event.`}
    >
      <div className="grid gap-4 lg:grid-cols-2">
        {JOURNEY_CATALOG.map((journey) => {
          const result = results[journey.id];
          const isRunning = running === journey.id;
          return (
            <div
              key={journey.id}
              id={`journey-${journey.id}`}
              data-journey={journey.id}
              className="flex flex-col rounded-lg border border-zinc-800 bg-zinc-900 p-5"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-zinc-100">
                    {journey.name}
                  </p>
                  <p className="mt-1 text-xs text-zinc-400">
                    {journey.description}
                  </p>
                </div>
                <Button
                  variant="primary"
                  onClick={() => run(journey.id)}
                  disabled={running !== null}
                  // Five buttons all named "Run" are indistinguishable in a
                  // screen reader's control list; the journey name is the
                  // only thing that tells them apart.
                  aria-label={`Run journey: ${journey.name}`}
                  className="flex-shrink-0 font-medium"
                >
                  {isRunning ? "Running…" : "Run"}
                </Button>
              </div>

              {/* Planned beats (before a run) or the actual run log (after) */}
              {result ? (
                <div className="mt-4 space-y-1.5 border-t border-zinc-800 pt-3">
                  {result.steps.map((step, i) => (
                    <p key={i} className="flex items-baseline gap-2 text-xs">
                      <span className="text-green-400">✓</span>
                      <span className="text-zinc-300">{step.label}</span>
                      {step.detail && (
                        <span className="truncate font-mono text-[11px] text-zinc-400">
                          {step.detail}
                        </span>
                      )}
                    </p>
                  ))}
                  {result.error && (
                    <p className="text-xs text-red-400">✗ {result.error}</p>
                  )}
                  {result.success && (
                    <p className="pt-1 text-[11px] text-zinc-400">
                      Done. See Orders, Subscriptions, Disputes, and the
                      Webhooks feed for the story.
                    </p>
                  )}
                  {/* Every step of a run now goes through the recording proxy,
                      so the run leaves recorded evidence and its order can be
                      read as one story: the calls, the deliveries that named
                      it and each forwarding attempt (#447). Offered per
                      resource the run reports rather than per journey,
                      because a run that failed early created fewer. */}
                  {(result.resources ?? []).map((resource) => (
                    <InspectJourneyLink
                      key={`${resource.kind}:${resource.id}`}
                      id={resource.id}
                      className="text-[11px]"
                    />
                  ))}
                </div>
              ) : (
                <ol className="mt-4 space-y-1 border-t border-zinc-800 pt-3">
                  {journey.steps.map((step, i) => (
                    <li
                      key={i}
                      className="flex items-baseline gap-2 text-[11px] text-zinc-400"
                    >
                      <span className="font-mono text-zinc-400">{i + 1}.</span>
                      {step}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          );
        })}
      </div>
    </SandboxSection>
  );
}
