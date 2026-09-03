"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { JOURNEY_CATALOG } from "@/lib/journey-catalog";
import { runJourneyAction } from "@/app/actions/journey";
import { IconChevron } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";
import type { JourneyRunResult } from "@/lib/emulator/journeys";

/** The collapsible panel `aria-controls` points at. */
const PANEL_ID = "journey-scenarios";

/**
 * Journey cards — one-click multi-step stories. Each run generates a
 * coherent slice of history (consistent buyers, ordered webhooks at the
 * forward target) and shows a step-by-step log of what was fired.
 *
 * Collapsed by default: five cards of 3–7 beats each is a wall of text that
 * used to push the API tester's Create Order form off the screen. The
 * summary row keeps the scenarios one click away instead.
 */
export function JourneysSection() {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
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
        toast.success(`Journey complete — ${name}`, {
          link: { href: "/dashboard/webhooks", label: "View the webhook feed" },
        });
      } else {
        toast.error(result.error ?? `Journey failed — ${name}`);
      }
      router.refresh();
    });
  }

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-controls={PANEL_ID}
        className="flex w-full items-center gap-3 px-5 py-4 text-left transition-colors hover:bg-zinc-800/40"
      >
        <span className="text-zinc-500">
          <IconChevron open={open} />
        </span>
        <span className="flex-1">
          <span className="block text-sm font-semibold text-zinc-100">
            Scripted scenarios
          </span>
          <span className="mt-0.5 block text-xs text-zinc-400">
            {JOURNEY_CATALOG.length} one-click stories — each run fires ordered
            webhooks at your forward target.
          </span>
        </span>
        <span className="flex-shrink-0 text-xs text-zinc-400">
          {open ? "Hide" : "Show"}
        </span>
      </button>
      {open && (
        <div
          id={PANEL_ID}
          className="grid gap-4 border-t border-zinc-800 p-5 lg:grid-cols-2"
        >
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
                    <p className="mt-1 text-xs text-zinc-400">
                      {journey.description}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => run(journey.id)}
                    disabled={running !== null}
                    // Five buttons all named "Run" are indistinguishable in a
                    // screen reader's control list; the journey name is the
                    // only thing that tells them apart.
                    aria-label={`Run journey: ${journey.name}`}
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
                        className="flex items-baseline gap-2 text-[11px] text-zinc-400"
                      >
                        <span className="font-mono text-zinc-400">
                          {i + 1}.
                        </span>
                        {step}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
