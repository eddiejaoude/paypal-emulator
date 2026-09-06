"use client";

import { useCallback, useEffect, useState } from "react";
import { copyLabel, useCopied } from "@/components/ui/copy-button";
import { Button } from "@/components/ui/button";
import { IconCheck, IconCopy } from "@/app/setup/steps/step-icons";
import type { SyncStatus } from "@/lib/sync-status";
import { reconcileProbe, type ProbeVerdict } from "@/lib/setup-credentials";

/**
 * Step 4: the .env snippet, and the live check that says whether the server
 * has actually picked it up. `CredentialProbe` ships with this step because it
 * is the step's own answer to "did that work?" — nothing else polls it.
 */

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

export function Step3({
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
