"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { credentialShapeHint } from "@/lib/setup-credentials";

/**
 * Step 3: paste the credentials. The only gated step — `credentialShapeHint`
 * is what stops a Client ID that cannot be one reaching the .env snippet.
 */

export function Step2({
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
