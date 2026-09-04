"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { copyLabel, useCopied } from "@/components/ui/copy-button";
import { Button, ButtonLink } from "@/components/ui/button";
import { IconStudioMark } from "@/components/ui/icons";
import type { SyncStatus } from "@/lib/sync-status";
import {
  credentialLooksPlausible,
  credentialShapeHint,
  reconcileProbe,
  type ProbeVerdict,
} from "@/lib/setup-credentials";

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

function IconExternal() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M6 2H2v12h12V10M14 2H9m5 0v5m-6-4 6 6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconCopy() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="5"
        y="5"
        width="9"
        height="9"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M11 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 8l4 4 6-7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── Steps ───────────────────────────────────────────────────────────────────

function Step0() {
  return (
    <div className="space-y-6">
      <div>
        {/* The step's title is the page's title: one step is on screen at a
            time, so this is the wizard's <h1> (#134). Same classes, same
            pixels — Tailwind's preflight resets heading sizes. */}
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Welcome to PayPal Studio
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          A local developer dashboard for managing your PayPal integration —
          orders, subscriptions, webhooks, and sandbox tooling, all in one
          place.
        </p>
      </div>

      <div className="space-y-3">
        {[
          {
            icon: "⬡",
            label: "Orders",
            desc: "View and manage one-off payment orders",
          },
          {
            icon: "◎",
            label: "Subscriptions",
            desc: "Manage billing plans and subscribers",
          },
          {
            icon: "⬤",
            label: "Webhooks",
            desc: "Monitor event delivery and endpoints",
          },
          {
            icon: "⬡",
            label: "Sandbox tools",
            desc: "Test cards, accounts, and simulators",
          },
        ].map((item) => (
          <div
            key={item.label}
            className="flex items-center gap-4 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3"
          >
            <span className="text-lg text-zinc-500">{item.icon}</span>
            <div>
              <p className="text-sm font-medium text-zinc-200">{item.label}</p>
              <p className="text-xs text-zinc-400">{item.desc}</p>
            </div>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between gap-4 rounded-lg border border-violet-900/40 bg-violet-950/20 px-4 py-3.5">
        <div>
          <p className="text-sm font-medium text-violet-200">
            No PayPal account? Start offline.
          </p>
          <p className="mt-0.5 text-xs text-violet-300/70">
            The dashboard runs fully offline against a built-in PayPal emulator
            with sample data — build first, add credentials later.
          </p>
        </div>
        <Link
          href="/dashboard"
          className="flex-shrink-0 rounded-md border border-violet-800/60 bg-violet-950/40 px-4 py-2 text-sm font-medium text-violet-200 transition-colors hover:bg-violet-900/40"
        >
          Continue offline →
        </Link>
      </div>

      <p className="text-xs text-zinc-400">
        Setting up credentials takes about 2 minutes and needs a PayPal
        Developer account.
      </p>
    </div>
  );
}

function Step1() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Create a PayPal app
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          PayPal Studio needs an app to authenticate API requests. You&apos;ll
          create one (or use an existing one) in the PayPal Developer Dashboard.
        </p>
      </div>

      <ol className="space-y-4">
        {[
          {
            step: "1",
            text: "Go to the PayPal Developer Dashboard",
            link: "https://developer.paypal.com/dashboard/",
            linkLabel: "developer.paypal.com/dashboard",
          },
          {
            step: "2",
            text: "Select Apps & Credentials from the sidebar",
          },
          {
            step: "3",
            text: 'Click Create App — give it a name like "PayPal Studio"',
          },
          {
            step: "4",
            text: "Leave the type as Merchant and click Create App",
          },
        ].map((item) => (
          <div key={item.step} className="flex gap-4">
            <div className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border border-zinc-700 bg-zinc-800 text-xs font-medium text-zinc-400">
              {item.step}
            </div>
            <div className="pt-0.5">
              <p className="text-sm text-zinc-300">{item.text}</p>
              {item.link && (
                <a
                  href={item.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1 flex items-center gap-1.5 text-xs text-zinc-400 underline underline-offset-2 hover:text-zinc-300"
                >
                  {item.linkLabel}
                  <IconExternal />
                </a>
              )}
            </div>
          </div>
        ))}
      </ol>
    </div>
  );
}

function Step2({
  clientId,
  setClientId,
  clientSecret,
  setClientSecret,
}: {
  clientId: string;
  setClientId: (v: string) => void;
  clientSecret: string;
  setClientSecret: (v: string) => void;
}) {
  const [showSecret, setShowSecret] = useState(false);
  const clientIdHint = credentialShapeHint(clientId, "clientId");
  const clientSecretHint = credentialShapeHint(clientSecret, "clientSecret");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Copy your credentials
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          From your app page in the Developer Dashboard, copy the Client ID and
          Client Secret. Paste them here — we&apos;ll build your{" "}
          <code className="font-mono text-zinc-300">.env</code> file in the next
          step.
        </p>
      </div>

      <div className="space-y-4">
        {/* Environment — Studio is sandbox-only for now */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-zinc-400">
            Environment
          </label>
          <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-200">
            🧪 Sandbox
            <span className="ml-auto text-xs font-normal text-zinc-500">
              Studio is sandbox-only for now
            </span>
          </div>
        </div>

        {/* Client ID */}
        <div>
          <label
            className="mb-1.5 block text-xs font-medium text-zinc-400"
            htmlFor="setup-client-id"
          >
            Client ID
          </label>
          <input
            id="setup-client-id"
            type="text"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            placeholder="AaBbCcDdEe..."
            aria-invalid={clientIdHint !== null}
            aria-describedby={clientIdHint ? "setup-client-id-hint" : undefined}
            className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 font-mono text-sm text-zinc-200 placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
          />
          {clientIdHint && (
            <p
              id="setup-client-id-hint"
              className="mt-1.5 text-xs text-amber-300"
            >
              {clientIdHint}
            </p>
          )}
        </div>

        {/* Client Secret */}
        <div>
          <label
            className="mb-1.5 block text-xs font-medium text-zinc-400"
            htmlFor="setup-client-secret"
          >
            Client Secret
          </label>
          <div className="relative">
            <input
              id="setup-client-secret"
              type={showSecret ? "text" : "password"}
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder="EeFfGgHhIi..."
              aria-invalid={clientSecretHint !== null}
              aria-describedby={
                clientSecretHint ? "setup-client-secret-hint" : undefined
              }
              className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 pr-20 font-mono text-sm text-zinc-200 placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
            />
            <Button
              variant="ghost"
              size="none"
              onClick={() => setShowSecret(!showSecret)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-xs"
            >
              {showSecret ? "Hide" : "Show"}
            </Button>
          </div>
          {clientSecretHint && (
            <p
              id="setup-client-secret-hint"
              className="mt-1.5 text-xs text-amber-300"
            >
              {clientSecretHint}
            </p>
          )}
        </div>
      </div>

      <p className="text-xs text-zinc-400">
        These are read server-side only and stay in your{" "}
        <code className="font-mono">.env.local</code> — they are sent nowhere
        except PayPal&apos;s own API, to mint a token.
      </p>
    </div>
  );
}

/**
 * Live check: has the server actually picked up the credentials the wizard was
 * given? The wizard never writes anything itself — without this, "Go to
 * Dashboard" implied completion even if the user skipped creating .env.local
 * or never restarted. Polling survives the required dev-server restart:
 * requests fail while it's down, then flip to "detected" as soon as it's back
 * with the new env.
 *
 * The server's answer alone is not enough: credentials from an earlier session
 * would light the green banner up for a .env.local that was never saved. So
 * the verdict compares the server's client-id fingerprint with what was typed
 * here, and calls out the disagreement as its own state. Only the id takes
 * part — the typed secret is never sent anywhere.
 */
function CredentialProbe({ clientId }: { clientId: string }) {
  const [state, setState] = useState<"checking" | ProbeVerdict>("checking");

  const check = useCallback(async () => {
    try {
      const res = await fetch("/api/studio/sync-status", {
        cache: "no-store",
      });
      const data = (await res.json()) as SyncStatus;
      setState(reconcileProbe(data, clientId));
    } catch {
      // Server restarting — keep the current state and try again shortly
    }
  }, [clientId]);

  useEffect(() => {
    // `check` only calls setState after an `await`, so there is no synchronous
    // state update / cascading render here — a standard poll-on-mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void check();
    const id = setInterval(() => void check(), 5_000);
    return () => clearInterval(id);
  }, [check]);

  if (state === "detected") {
    return (
      <div className="flex items-start gap-2.5 rounded-lg border border-green-900/40 bg-green-950/20 px-4 py-3">
        <span className="mt-0.5 text-green-400">
          <IconCheck />
        </span>
        <p className="text-xs text-green-400">
          Credentials detected — Studio picked them up. You&apos;re ready to go.
        </p>
      </div>
    );
  }

  if (state === "mismatch") {
    return (
      <div className="flex items-start gap-2.5 rounded-lg border border-amber-900/40 bg-amber-950/20 px-4 py-3">
        <span className="mt-0.5 h-2 w-2 flex-shrink-0 rounded-full bg-amber-400" />
        <p className="text-xs text-amber-300">
          Studio sees credentials, but they don&apos;t match what you entered
          here — did you paste into .env.local and restart?
        </p>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-amber-900/40 bg-amber-950/20 px-4 py-3">
      <span className="mt-0.5 h-2 w-2 flex-shrink-0 animate-pulse rounded-full bg-amber-400" />
      <p className="text-xs text-amber-300">
        {state === "checking"
          ? "Checking whether Studio can see your credentials…"
          : "Not detected yet — Studio still can't see PAYPAL_CLIENT_ID. Complete the steps above (including the restart); this check updates automatically."}
      </p>
    </div>
  );
}

function Step3({
  clientId,
  clientSecret,
  environment,
}: {
  clientId: string;
  clientSecret: string;
  environment: string;
}) {
  // Trimmed: a pasted credential often carries a trailing newline, and
  // `PAYPAL_CLIENT_ID=AaBb… ` would ship that whitespace into .env.local —
  // where it is invisible and breaks the token request. The shape check and
  // the probe's comparison judge the trimmed value too, so all three agree.
  const envContent = [
    `PAYPAL_CLIENT_ID=${clientId.trim() || "YOUR_CLIENT_ID"}`,
    `PAYPAL_CLIENT_SECRET=${clientSecret.trim() || "YOUR_CLIENT_SECRET"}`,
    `PAYPAL_ENVIRONMENT=${environment}`,
  ].join("\n");

  const { state, copy } = useCopied(envContent);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Add to your .env file
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          Create a <code className="font-mono text-zinc-300">.env.local</code>{" "}
          file in the root of this project and paste the following. Then restart
          your dev server.
        </p>
      </div>

      {/* .env snippet */}
      <div className="relative rounded-lg border border-zinc-800 bg-zinc-950">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2">
          <span className="font-mono text-xs text-zinc-500">.env.local</span>
          <Button
            variant={state === "failed" ? "warn" : "ghost"}
            size="sm"
            onClick={copy}
            aria-live="polite"
            className="text-xs hover:bg-zinc-800"
          >
            {state === "copied" ? <IconCheck /> : <IconCopy />}
            {copyLabel(state, "Copy")}
          </Button>
        </div>
        <pre className="overflow-x-auto p-4 font-mono text-sm leading-6 text-zinc-300">
          {envContent}
        </pre>
      </div>

      <ol className="space-y-3">
        {[
          "Create .env.local in the project root",
          "Paste the snippet above",
          "Stop your dev server (Ctrl+C)",
          "Run npm run dev again",
          "Visit localhost:2999 — setup is complete",
        ].map((step, i) => (
          <li key={i} className="flex items-center gap-3 text-sm text-zinc-400">
            <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border border-zinc-800 text-xs text-zinc-500">
              {i + 1}
            </span>
            {step}
          </li>
        ))}
      </ol>

      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3">
        <p className="text-xs text-zinc-400">
          <span className="font-medium text-zinc-400">Why restart?</span>{" "}
          Next.js reads environment variables at startup. A restart is needed to
          pick up changes to <code className="font-mono">.env.local</code>.
        </p>
      </div>

      <CredentialProbe clientId={clientId} />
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
