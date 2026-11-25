"use client";

import { useLayoutEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, ButtonLink, type ButtonProps } from "@/components/ui/button";
import { IconPayPalEmulatorMark } from "@/components/ui/icons";
import { loadMockData } from "@/app/actions/sync";
import { Step0 } from "@/app/setup/steps/step-0";
import { Step1 } from "@/app/setup/steps/step-1";
import { Step2 } from "@/app/setup/steps/step-2";
import { Step3 } from "@/app/setup/steps/step-3";
import { useHydrated } from "@/lib/use-hydrated";
import { BETA_NOTICE } from "@/lib/project-status-copy";

const TOTAL_STEPS = 4;

function StepIndicator({ current }: { current: number }) {
  return (
    <div data-testid="setup-step-indicator" className="flex items-center gap-2">
      {/* The bars tell steps apart by color alone, so assistive tech skips
          them and reads the words beside them instead (#844). */}
      <div aria-hidden="true" className="flex items-center gap-2">
        {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
          <div
            key={i}
            className={`h-1.5 w-6 rounded-full transition-all duration-300 ${
              i < current
                ? "bg-zinc-50"
                : i === current
                  ? "bg-zinc-400"
                  : "bg-zinc-800"
            }`}
          />
        ))}
      </div>
      <span className="ml-2 text-xs text-zinc-400">
        Step {current + 1} of {TOTAL_STEPS}
      </span>
    </div>
  );
}

/**
 * The escape hatch, offered on every step until a sandbox is connected.
 *
 * PayPal Emulator is usable with no network and no PayPal account, and the dashboard
 * refuses to open until the developer has either added a sandbox or SAID they
 * want offline — so this control is the other half of that gate, not a
 * footnote. A plain link to /dashboard would not do: it leaves the data source
 * unchosen, the gate fires again, and the developer bounces straight back to
 * this page. It has to be the action that records the choice.
 *
 * `loadMockData` is the existing offline switch (it also seeds the sample set
 * when offline.db is empty, which is what makes the dashboard it lands on
 * populated rather than fourteen empty tables).
 *
 * The weight is the call site's: a bordered secondary button beside Continue
 * on the Welcome and Create-an-app steps, where it is an equal first choice
 * (#1017), and a link under the form's submit on the add-sandbox step, where
 * the form is the action.
 */
function StartOffline({
  variant,
  size,
  className,
}: Pick<ButtonProps, "variant" | "size" | "className">) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          await loadMockData();
          router.push("/dashboard");
        })
      }
    >
      {pending ? "Loading sample data…" : "Start offline instead"}
    </Button>
  );
}

/** What "Start offline instead" costs: nothing, and that is the reassurance. */
function OfflineNote({ className }: { className: string }) {
  return (
    <p className={className}>
      No PayPal account needed. The dashboard runs against the built-in emulator
      with sample data.
    </p>
  );
}

// ─── Main wizard ─────────────────────────────────────────────────────────────

export default function SetupPage() {
  const [step, setStep] = useState(0);
  // Set by the add-profile form on step 2 and read by the success screen. The
  // profile itself is already stored server-side by then; this is only what
  // the last step has to SHOW.
  const [appId, setAppId] = useState<string | null>(null);
  // Continue is inert until React has hydrated it; the e2e suite waits on
  // this before it reads where focus is on first load (#121, #844).
  const hydrated = useHydrated();

  // The steps swap in place inside one card, so the only cue a screen reader
  // gets that the step changed is focus arriving somewhere new, and without
  // a move it falls to <body> whenever the focused control unmounts (Continue
  // into step 2, the form's submit into step 3). Every change of step puts
  // focus on the new step's heading, which has it read (#844).
  //
  // `focusedStep` is the step focus was last moved for, starting at the first
  // one, so the first render moves nothing and page load keeps the browser's
  // own focus. A comparison rather than a "skip the first run" flag, because
  // Strict Mode runs a mount effect twice in development and would spend the
  // flag on the first run.
  //
  // A layout effect, so it runs in the same commit as the new step's mount,
  // before paint, and AFTER the add-sandbox form's autoFocus on its Name
  // field: React applies autoFocus while committing that child, ahead of
  // this parent's layout effects. The heading wins, and the developer's next
  // Tab still reaches Name first. Turning that autofocus off in the wizard,
  // so Name is never focused on the way, is #909.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusedStep = useRef(step);
  useLayoutEffect(() => {
    if (focusedStep.current === step) return;
    focusedStep.current = step;
    headingRef.current?.focus();
  }, [step]);

  return (
    // The wizard IS the page, so the page's one landmark is this column
    // (#134) — the same element as before, named rather than added, so the
    // layout is untouched.
    <main className="flex min-h-full flex-col items-center justify-center px-4 py-16">
      {/* Card */}
      <div className="w-full max-w-lg">
        {/* Header bar */}
        <div className="mb-6 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            {/* PayPal Emulator's own mark, same as the rail's — the first screen a new
                developer sees must not echo PayPal's logo (#100). */}
            <div className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-800 text-zinc-200">
              <IconPayPalEmulatorMark />
            </div>
            <span className="text-sm font-semibold text-zinc-50">
              PayPal Emulator
            </span>
          </div>
          <StepIndicator current={step} />
        </div>

        {/* Step content */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-8">
          {step === 0 && <Step0 headingRef={headingRef} />}
          {step === 1 && <Step1 headingRef={headingRef} />}
          {step === 2 && (
            <Step2
              headingRef={headingRef}
              // Saving is the whole of step 2, so it is also what advances the
              // wizard: there is no Continue button to press afterwards.
              onSaved={(result) => {
                setAppId(result.appId);
                setStep(3);
              }}
              footer={
                <div className="flex flex-col items-center gap-1 border-t border-zinc-800 pt-4">
                  <StartOffline variant="link" size="none" />
                  <OfflineNote className="text-center text-xs text-zinc-400" />
                </div>
              }
            />
          )}
          {step === 3 && <Step3 headingRef={headingRef} appId={appId} />}

          {/* Navigation */}
          <div className="mt-8 flex items-center justify-between gap-3">
            <Button
              variant="ghost"
              size="lg"
              onClick={() => setStep((s) => Math.max(0, s - 1))}
              // Hidden on the last step too: the sandbox is already saved by
              // then, so "Back" would offer to add it again.
              disabled={step === 0 || step === TOTAL_STEPS - 1}
              className="rounded-md disabled:pointer-events-none disabled:opacity-0!"
            >
              Back
            </Button>

            {/* The Welcome and Create-an-app steps offer two first choices
                side by side, stacked on a phone: go offline now, or carry on
                towards a sandbox app. The offline door used to sit under the
                card as a link, below the fold at 1440x900, while the landing
                page promised a boot with no credentials (#1017). It comes
                first in the row, so Tab reaches it before Continue in the
                order it is drawn.

                Continue keeps the solid light treatment, the only one in
                PayPal Emulator: it is still the path the wizard is about. `!`
                because it must beat the ghost variant's own text colour.
                The add-sandbox step has neither here: its form's own submit
                is the action and its footer carries the offline door. The
                success step does not carry it either: a sandbox is connected
                by then, the dashboard gate is already satisfied, and
                pressing it would quietly point PayPal Emulator back at the emulator
                (#835). The success step already says how to switch later,
                from the API target control in the sidebar. */}
            {step < 2 && (
              <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:gap-3">
                <StartOffline
                  variant="default"
                  size="lg"
                  className="rounded-md"
                />
                <Button
                  variant="ghost"
                  size="none"
                  onClick={() => setStep((s) => s + 1)}
                  data-hydrated={hydrated ? "true" : "false"}
                  className="rounded-md bg-zinc-50 px-5 py-2 text-sm font-medium text-zinc-950! hover:bg-zinc-200"
                >
                  Continue
                </Button>
              </div>
            )}
            {step === TOTAL_STEPS - 1 && (
              <ButtonLink
                href="/dashboard"
                variant="ghost"
                size="none"
                className="rounded-md bg-zinc-50 px-5 py-2 text-sm font-medium text-zinc-950! hover:bg-zinc-200"
              >
                Go to dashboard
              </ButtonLink>
            )}
          </div>
          {/* The Welcome step's callout already says this above the
              buttons; the Create-an-app step has nothing else that does. */}
          {step === 1 && (
            <OfflineNote className="mt-3 text-xs text-zinc-400 sm:text-right" />
          )}
        </div>
        {/* Below the card, so it is on every step without being part of any
            one of them (#1026), and so is the beta sentence after it
            (#1361). No "open-source" here while #899 decides whether PayPal
            Emulator may say it. */}
        <p className="mt-6 text-center text-[11px] leading-relaxed text-zinc-400">
          Not affiliated with PayPal. PayPal and the PayPal logo are trademarks
          of PayPal, Inc. This is an independent developer tool that integrates
          with PayPal&apos;s public APIs and is not endorsed by, sponsored by,
          or associated with PayPal, Inc. {BETA_NOTICE}
        </p>
      </div>
    </main>
  );
}
