import Link from "next/link";

import { FirstSessionDismiss } from "@/components/dashboard/first-session-dismiss";
import { CARD } from "@/components/ui/card";
import { cn } from "@/lib/cn";
import type { FirstSessionStep } from "@/lib/first-session";

/**
 * The first-session card at the top of the Overview (#1027): five links, each
 * with a tick derived from stored data (lib/first-session.ts), and a dismiss
 * that holds for good.
 *
 * Kept to one short block so the stat cards below stay near the fold: the
 * five rows sit side by side from xl, three and two from lg, and two by two
 * from sm with the fifth across the whole width, so no width leaves one row
 * alone in half a line. A tick is a shape AND a word (the check against the
 * empty ring, and the visually hidden "Done" or "To do"), never a color
 * alone.
 */
export function FirstSessionCard({ steps }: { steps: FirstSessionStep[] }) {
  const done = steps.filter((step) => step.done).length;
  const allDone = done === steps.length;
  return (
    <section
      aria-labelledby="first-session-title"
      className={cn(CARD, "flex flex-col gap-4")}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-3xl">
          <h2
            id="first-session-title"
            className="text-sm font-medium text-zinc-50"
          >
            First session
          </h2>
          <p className="mt-1 text-xs text-zinc-400">
            {allDone
              ? `All ${steps.length} steps are done: PayPal Emulator is working with your integration. Record another journey any time to check the full loop again.`
              : `${done} of ${steps.length} done. Recording a journey from your app is where PayPal Emulator proves the full loop, step by step, from the first request to your handler's answer.`}
          </p>
        </div>
        <FirstSessionDismiss allDone={allDone} />
      </div>
      <ol className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {steps.map((step) => (
          <li
            key={step.id}
            data-testid="first-session-step"
            data-step={step.id}
            data-done={step.done ? "true" : "false"}
            className="relative flex min-w-0 items-start gap-2.5 sm:max-lg:last:col-span-2"
          >
            <StepMark done={step.done} />
            <div className="min-w-0">
              {/* The detail is the reason a row is or is not ticked, so it
                  is the link's description: a screen-reader user Tabbing
                  through hears why, not only "To do". */}
              <Link
                href={step.href}
                aria-describedby={`first-session-${step.id}-detail`}
                className="rounded-sm text-sm font-medium text-blue-400 underline-offset-2 hover:text-blue-300 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
              >
                <span className="sr-only">
                  {step.done ? "Done: " : "To do: "}
                </span>
                {step.label}
              </Link>
              <p
                id={`first-session-${step.id}-detail`}
                className="mt-0.5 text-xs text-zinc-400"
              >
                {step.detail}
              </p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** A filled check for a done step, an empty ring for one still to do. */
function StepMark({ done }: { done: boolean }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      className={cn(
        "mt-px flex-shrink-0",
        done ? "text-green-400" : "text-zinc-500",
      )}
    >
      <circle cx="9" cy="9" r="7.25" stroke="currentColor" strokeWidth="1.5" />
      {done && (
        <path
          d="M5.75 9.25l2.25 2.25 4.25-4.75"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
