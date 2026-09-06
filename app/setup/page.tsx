"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, ButtonLink } from "@/components/ui/button";
import { IconStudioMark } from "@/components/ui/icons";
import { Step0 } from "@/app/setup/steps/step-0";
import { Step1 } from "@/app/setup/steps/step-1";
import { Step2 } from "@/app/setup/steps/step-2";
import { Step3 } from "@/app/setup/steps/step-3";
import { credentialLooksPlausible } from "@/lib/setup-credentials";

const TOTAL_STEPS = 4;

function StepIndicator({ current }: { current: number }) {
  return (
    <div className="flex items-center gap-2">
      {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
        <div key={i} className="flex items-center gap-2">
          <div
            className={`h-1.5 w-6 rounded-full transition-all duration-300 ${
              i < current
                ? "bg-zinc-50"
                : i === current
                  ? "bg-zinc-400"
                  : "bg-zinc-800"
            }`}
          />
        </div>
      ))}
      <span className="ml-2 text-xs text-zinc-400">
        {current + 1} / {TOTAL_STEPS}
      </span>
    </div>
  );
}

// ─── Main wizard ─────────────────────────────────────────────────────────────

export default function SetupPage() {
  const [step, setStep] = useState(0);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  // Studio is sandbox-only for now — the .env still records the environment.
  const environment = "sandbox";

  // Step 2 is the only gated step: a Client ID or Secret that cannot be one
  // (too short, or broken by whitespace) would otherwise sail through to a
  // .env snippet that reads `PAYPAL_CLIENT_ID=x`.
  function canProceed() {
    if (step === 2)
      return (
        credentialLooksPlausible(clientId) &&
        credentialLooksPlausible(clientSecret)
      );
    return true;
  }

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
            {/* Studio's own mark, same as the rail's — the first screen a new
                developer sees must not echo PayPal's logo (#100). */}
            <div className="flex h-6 w-6 items-center justify-center rounded border border-zinc-700 bg-zinc-800 text-zinc-200">
              <IconStudioMark />
            </div>
            <span className="text-sm font-semibold text-zinc-50">
              PayPal Studio
            </span>
          </div>
          <StepIndicator current={step} />
        </div>

        {/* Step content */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-8">
          {step === 0 && <Step0 />}
          {step === 1 && <Step1 />}
          {step === 2 && (
            <Step2
              clientId={clientId}
              setClientId={setClientId}
              clientSecret={clientSecret}
              setClientSecret={setClientSecret}
            />
          )}
          {step === 3 && (
            <Step3
              clientId={clientId}
              clientSecret={clientSecret}
              environment={environment}
            />
          )}

          {/* Navigation */}
          <div className="mt-8 flex items-center justify-between">
            <Button
              variant="ghost"
              size="lg"
              onClick={() => setStep((s) => Math.max(0, s - 1))}
              disabled={step === 0}
              className="rounded-md disabled:pointer-events-none disabled:opacity-0!"
            >
              Back
            </Button>

            {/* The wizard's one CTA keeps its solid light treatment — the only
                one in Studio, and the whole point of the page. `!` because it
                must beat the ghost variant's own text colour. */}
            {step < TOTAL_STEPS - 1 ? (
              <Button
                variant="ghost"
                size="none"
                onClick={() => setStep((s) => s + 1)}
                disabled={!canProceed()}
                className="rounded-md bg-zinc-50 px-5 py-2 text-sm font-medium text-zinc-950! hover:bg-zinc-200 disabled:cursor-not-allowed! disabled:opacity-40!"
              >
                Continue
              </Button>
            ) : (
              <ButtonLink
                href="/"
                variant="ghost"
                size="none"
                className="rounded-md bg-zinc-50 px-5 py-2 text-sm font-medium text-zinc-950! hover:bg-zinc-200"
              >
                Go to Dashboard
              </ButtonLink>
            )}
          </div>
        </div>

        <p className="mt-4 text-center text-xs text-zinc-400">
          Prefer to look around first?{" "}
          <Link
            href="/dashboard"
            className="text-zinc-400 underline underline-offset-2 hover:text-zinc-300"
          >
            Go straight to the dashboard
          </Link>{" "}
          — it runs offline with sample data until you add credentials.
        </p>
      </div>
    </main>
  );
}
