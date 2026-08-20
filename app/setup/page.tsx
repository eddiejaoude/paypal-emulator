"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";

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
      <span className="ml-2 text-xs text-zinc-500">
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
        <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Welcome to PayPal Studio
        </h2>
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
              <p className="text-xs text-zinc-500">{item.desc}</p>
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

      <p className="text-xs text-zinc-500">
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
        <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Create a PayPal app
        </h2>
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
                  className="mt-1 flex items-center gap-1.5 text-xs text-zinc-500 underline underline-offset-2 hover:text-zinc-300"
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
  environment,
  setEnvironment,
}: {
  clientId: string;
  setClientId: (v: string) => void;
  clientSecret: string;
  setClientSecret: (v: string) => void;
  environment: string;
  setEnvironment: (v: string) => void;
}) {
  const [showSecret, setShowSecret] = useState(false);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Copy your credentials
        </h2>
        <p className="mt-2 text-sm text-zinc-400">
          From your app page in the Developer Dashboard, copy the Client ID and
          Client Secret. Paste them here — we&apos;ll build your{" "}
          <code className="font-mono text-zinc-300">.env</code> file in the next
          step.
        </p>
      </div>

      <div className="space-y-4">
        {/* Environment */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-zinc-400">
            Environment
          </label>
          <div className="flex gap-2">
            {(["sandbox", "live"] as const).map((env) => (
              <button
                key={env}
                type="button"
                onClick={() => setEnvironment(env)}
                className={`flex-1 rounded-md border px-4 py-2.5 text-sm font-medium transition-colors ${
                  environment === env
                    ? "border-zinc-500 bg-zinc-800 text-zinc-50"
                    : "border-zinc-800 bg-zinc-900 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300"
                }`}
              >
                {env === "sandbox" ? "🧪 Sandbox" : "🚀 Live"}
              </button>
            ))}
          </div>
          {environment === "live" && (
            <p className="mt-1.5 text-xs text-amber-500">
              Using Live means real money moves. Start with Sandbox if
              you&apos;re still building.
            </p>
          )}
        </div>

        {/* Client ID */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-zinc-400">
            Client ID
          </label>
          <input
            type="text"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            placeholder="AaBbCcDdEe..."
            className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 font-mono text-sm text-zinc-200 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
          />
        </div>

        {/* Client Secret */}
        <div>
          <label className="mb-1.5 block text-xs font-medium text-zinc-400">
            Client Secret
          </label>
          <div className="relative">
            <input
              type={showSecret ? "text" : "password"}
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder="EeFfGgHhIi..."
              className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 pr-20 font-mono text-sm text-zinc-200 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowSecret(!showSecret)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-zinc-500 hover:text-zinc-400"
            >
              {showSecret ? "Hide" : "Show"}
            </button>
          </div>
        </div>
      </div>

      <p className="text-xs text-zinc-500">
        These are only used locally. They&apos;ll never leave your machine.
      </p>
    </div>
  );
}

/**
 * Live check: has the server actually picked up the credentials? The wizard
 * never writes anything itself — without this, "Go to Dashboard" implied
 * completion even if the user skipped creating .env.local or never restarted.
 * Polling survives the required dev-server restart: requests fail while it's
 * down, then flip to "detected" as soon as it's back with the new env.
 */
function CredentialProbe() {
  const [state, setState] = useState<"checking" | "detected" | "missing">(
    "checking",
  );

  const check = useCallback(async () => {
    try {
      const res = await fetch("/api/studio/sync-status", {
        cache: "no-store",
      });
      const data = (await res.json()) as { hasCredentials?: boolean };
      setState(data.hasCredentials ? "detected" : "missing");
    } catch {
      // Server restarting — keep the current state and try again shortly
    }
  }, []);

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
  const [copied, setCopied] = useState(false);

  const envContent = [
    `PAYPAL_CLIENT_ID=${clientId || "YOUR_CLIENT_ID"}`,
    `PAYPAL_CLIENT_SECRET=${clientSecret || "YOUR_CLIENT_SECRET"}`,
    `PAYPAL_ENVIRONMENT=${environment}`,
  ].join("\n");

  function handleCopy() {
    navigator.clipboard.writeText(envContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Add to your .env file
        </h2>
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
          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-1.5 rounded px-2 py-1 text-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
          >
            {copied ? <IconCheck /> : <IconCopy />}
            {copied ? "Copied!" : "Copy"}
          </button>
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
        <p className="text-xs text-zinc-500">
          <span className="font-medium text-zinc-400">Why restart?</span>{" "}
          Next.js reads environment variables at startup. A restart is needed to
          pick up changes to <code className="font-mono">.env.local</code>.
        </p>
      </div>

      <CredentialProbe />
    </div>
  );
}

// ─── Main wizard ─────────────────────────────────────────────────────────────

export default function SetupPage() {
  const [step, setStep] = useState(0);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [environment, setEnvironment] = useState("sandbox");

  function canProceed() {
    if (step === 2)
      return clientId.trim().length > 0 && clientSecret.trim().length > 0;
    return true;
  }

  return (
    <div className="flex min-h-full flex-col items-center justify-center px-4 py-16">
      {/* Card */}
      <div className="w-full max-w-lg">
        {/* Header bar */}
        <div className="mb-6 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="flex h-6 w-6 items-center justify-center rounded bg-zinc-50">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                aria-label="PayPal Studio"
              >
                <path d="M7 4h7a6 6 0 0 1 0 12H9l-2 8H4L7 4Z" fill="#09090b" />
                <path
                  d="M10 10h4a3 3 0 0 1 0 6h-3l-1 4H7l3-10Z"
                  fill="#09090b"
                  opacity="0.4"
                />
              </svg>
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
              environment={environment}
              setEnvironment={setEnvironment}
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
            <button
              type="button"
              onClick={() => setStep((s) => Math.max(0, s - 1))}
              disabled={step === 0}
              className="rounded-md px-4 py-2 text-sm text-zinc-500 transition-colors hover:text-zinc-300 disabled:pointer-events-none disabled:opacity-0"
            >
              Back
            </button>

            {step < TOTAL_STEPS - 1 ? (
              <button
                type="button"
                onClick={() => setStep((s) => s + 1)}
                disabled={!canProceed()}
                className="rounded-md bg-zinc-50 px-5 py-2 text-sm font-medium text-zinc-950 transition-colors hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Continue
              </button>
            ) : (
              <Link
                href="/"
                className="rounded-md bg-zinc-50 px-5 py-2 text-sm font-medium text-zinc-950 transition-colors hover:bg-zinc-200"
              >
                Go to Dashboard
              </Link>
            )}
          </div>
        </div>

        <p className="mt-4 text-center text-xs text-zinc-500">
          Prefer to look around first?{" "}
          <Link
            href="/dashboard"
            className="text-zinc-500 underline underline-offset-2 hover:text-zinc-300"
          >
            Go straight to the dashboard
          </Link>{" "}
          — it runs offline with sample data until you add credentials.
        </p>
      </div>
    </div>
  );
}
