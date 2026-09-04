"use client";

/**
 * The Settings credentials card: what the last token exchanges said, a button
 * that runs one now, and the profile switcher.
 *
 * Three questions a 401 makes a developer ask, answered in one place —
 * which app am I authenticated as (`app_id`), what may that token do
 * (`scope`), and is it still alive (the countdown) — followed by the two
 * controls that act on the answer.
 *
 * The countdown only runs after mount. The server renders the absolute
 * expiry; a relative "8h 59m left" computed during SSR is a different string
 * by the time React hydrates, which is a text mismatch in every engine.
 */

import { useEffect, useState } from "react";

import {
  removeCredentialProfile,
  saveCredentialProfile,
  switchCredentialProfile,
  testCredentials,
  type TestCredentialsResult,
} from "@/app/actions/credentials";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { describeExpiry, shortScope } from "@/lib/token-exchange";
import type { TokenExchange } from "@/lib/token-exchange";
import { fmtDateTimeFull } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useServerAction } from "@/components/ui/use-server-action";

interface Props {
  /** `.env.local` first, then the stored profiles. */
  profiles: CredentialProfileSummary[];
  /** The most recent recorded token exchanges, newest first. */
  exchanges: TokenExchange[];
  /** Whether `.env.local` carries a usable pair — profiles cannot change it. */
  envConfigured: boolean;
  /** The mode a credential test would run against. */
  mode: "offline" | "sandbox" | "live";
}

export function CredentialsSection({
  profiles,
  exchanges,
  envConfigured,
  mode,
}: Props) {
  return (
    <div className="flex flex-col gap-4">
      <TokenInspector exchanges={exchanges} />
      <TestCredentialsPanel mode={mode} />
      <ProfileSwitcher profiles={profiles} envConfigured={envConfigured} />
    </div>
  );
}

// ─── Token inspector ─────────────────────────────────────────────────────────

/**
 * The live countdown. `null` until mount so the server and the first client
 * render agree; after that it re-reads the clock every second, which is what
 * makes an expiring token visibly expire rather than needing a reload.
 */
function ExpiryCountdown({ expiresAt }: { expiresAt: string | null }) {
  const [now, setNow] = useState<number | null>(null);
  // The clock is an external system: subscribe to it, and let the first tick
  // (a frame after mount) be what moves the countdown off its server-rendered
  // absolute time. Reading Date.now() in the effect body instead would be a
  // synchronous setState, i.e. a second render for every mounted row.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  if (!expiresAt) return <span className="text-zinc-400">no expiry</span>;
  if (now === null) {
    return (
      <span className="text-zinc-400">
        expires {fmtDateTimeFull(expiresAt)}
      </span>
    );
  }

  const state = describeExpiry(expiresAt, now);
  if (!state) return <span className="text-zinc-400">no expiry</span>;
  return (
    <span
      className={state.expired ? "text-amber-400" : "text-green-400"}
      title={`Expires ${fmtDateTimeFull(expiresAt)}`}
    >
      {state.label}
    </span>
  );
}

function TokenInspector({ exchanges }: { exchanges: TokenExchange[] }) {
  if (exchanges.length === 0) {
    return (
      <div
        className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-4"
        data-testid="token-inspector"
      >
        <p className="text-xs font-medium text-zinc-300">Token inspector</p>
        <p className="mt-1 text-xs text-zinc-400">
          No token exchanges recorded yet. Point your app at the recording proxy
          (<span className="font-mono">/api/paypal</span>) or press{" "}
          <span className="font-mono">Test credentials</span> below — every
          exchange is stored with its scopes and expiry, never with the token.
        </p>
      </div>
    );
  }

  return (
    <div
      className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800"
      data-testid="token-inspector"
    >
      <div className="px-4 py-2.5">
        <p className="text-xs font-medium text-zinc-300">Token inspector</p>
        <p className="mt-0.5 text-xs text-zinc-400">
          The last {exchanges.length} recorded{" "}
          <span className="font-mono">POST /v1/oauth2/token</span>{" "}
          {exchanges.length === 1 ? "exchange" : "exchanges"}. The access token
          itself is never stored.
        </p>
      </div>
      {exchanges.map((exchange) => (
        <div key={exchange.id} className="px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span
              className={`font-mono text-xs ${
                exchange.status >= 400 ? "text-red-400" : "text-green-400"
              }`}
            >
              {exchange.status} · {exchange.target}
            </span>
            <span className="font-mono text-xs">
              <ExpiryCountdown expiresAt={exchange.expiresAt} />
            </span>
          </div>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-zinc-400">app_id</dt>
            <dd className="font-mono text-zinc-300">{exchange.appId ?? "—"}</dd>
            <dt className="text-zinc-400">expires_in</dt>
            <dd className="font-mono text-zinc-300">
              {exchange.expiresInSeconds === null
                ? "—"
                : `${exchange.expiresInSeconds}s`}
            </dd>
            <dt className="text-zinc-400">exchanged</dt>
            <dd className="font-mono text-zinc-300">
              {fmtDateTimeFull(exchange.at)}
            </dd>
            {exchange.error && (
              <>
                <dt className="text-zinc-400">error</dt>
                <dd className="font-mono text-red-400">{exchange.error}</dd>
              </>
            )}
          </dl>
          {exchange.scopes.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-zinc-400 hover:text-zinc-300">
                {exchange.scopes.length} scopes
              </summary>
              <ul className="mt-1.5 flex flex-wrap gap-1.5">
                {exchange.scopes.map((scope) => (
                  <li
                    key={scope}
                    title={scope}
                    className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-[11px] text-zinc-400"
                  >
                    {shortScope(scope)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── Test credentials ────────────────────────────────────────────────────────

function TestCredentialsPanel({ mode }: { mode: string }) {
  const [result, setResult] = useState<TestCredentialsResult | null>(null);
  const { run, isPending } = useServerAction();

  function handleTest() {
    setResult(null);
    // The result is taken from the thunk rather than from the hook's
    // handlers, because BOTH outcomes are the same rich payload: a refusal
    // carries the status and the error explainer — the Sandbox-vs-Live
    // sentence a 401 needs — and `onError` is handed the message alone,
    // which would throw the explanation away. `onError` is still passed so
    // the hook does not ALSO render that bare message under the card.
    run(
      async () => {
        const outcome = await testCredentials();
        setResult(outcome);
        return outcome;
      },
      { onError: () => undefined },
    );
  }

  return (
    <div
      className="rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-4"
      data-testid="test-credentials"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-zinc-300">Test credentials</p>
          <p className="mt-0.5 text-xs text-zinc-400">
            Exchanges the active profile&apos;s credentials for a token against
            the {mode} API base, right now — no cache.
          </p>
        </div>
        <Button
          variant="primary"
          onClick={handleTest}
          disabled={isPending}
          className="flex-shrink-0 font-medium"
        >
          {isPending ? "Testing…" : "Test credentials"}
        </Button>
      </div>

      {result?.success && (
        <div className="mt-3 rounded-md border border-green-900/40 bg-green-950/20 px-3 py-2.5">
          <p className="text-xs text-green-400">
            {result.profile} works against {result.mode}: PayPal returned a
            token
            {result.expiresInSeconds
              ? ` valid for ${result.expiresInSeconds}s`
              : ""}
            {result.scopeCount ? ` with ${result.scopeCount} scopes` : ""}
            {result.appId ? ` for app ${result.appId}` : ""}.
          </p>
        </div>
      )}

      {result && !result.success && (
        <div className="mt-3 rounded-md border border-red-900/50 bg-red-950/20 px-3 py-2.5">
          <p className="text-xs font-medium text-red-300">
            {result.status ? `${result.status} — ` : ""}
            {result.error}
          </p>
          {result.explanation && (
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-zinc-400">Means</dt>
              <dd className="text-zinc-300">{result.explanation.meaning}</dd>
              <dt className="text-zinc-400">Usually</dt>
              <dd className="text-zinc-300">{result.explanation.cause}</dd>
              <dt className="text-zinc-400">Fix</dt>
              <dd className="text-zinc-300">{result.explanation.fix}</dd>
            </dl>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Credential profiles ─────────────────────────────────────────────────────

function ProfileSwitcher({
  profiles,
  envConfigured,
}: {
  profiles: CredentialProfileSummary[];
  envConfigured: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const { run, isPending, error, setError } = useServerAction({
    fallbackError: "Saving the profile failed.",
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    run(() => saveCredentialProfile({ label, clientId, secret }), {
      onSuccess: () => {
        setLabel("");
        setClientId("");
        setSecret("");
        setAdding(false);
      },
    });
  }

  return (
    <div
      className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800"
      data-testid="credential-profiles"
    >
      <div className="flex items-start justify-between gap-4 px-4 py-3">
        <div>
          <p className="text-xs font-medium text-zinc-300">
            Credential profiles
          </p>
          <p className="mt-0.5 text-xs text-zinc-400">
            Several sandbox apps, switchable without editing .env.local. Their
            secrets are stored in Studio&apos;s data directory, not in
            .env.local.
          </p>
        </div>
        {!adding && (
          <Button onClick={() => setAdding(true)} className="flex-shrink-0">
            Add profile
          </Button>
        )}
      </div>

      {!envConfigured && (
        <p className="px-4 py-2.5 text-xs text-amber-300">
          .env.local has no credentials, so Studio stays offline and every call
          goes to the emulator. A profile chooses WHICH app Studio authenticates
          as; it cannot bring Studio online on its own.
        </p>
      )}

      {profiles.map((profile) => (
        <ProfileRow key={profile.id} profile={profile} />
      ))}

      {adding && (
        <form onSubmit={submit} className="px-4 py-3">
          <label className="block text-xs text-zinc-400">
            Name
            <Input
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Marketplace sandbox"
              aria-label="Profile name"
              required
              autoFocus
            />
          </label>
          <label className="mt-2 block text-xs text-zinc-400">
            Client ID
            <Input
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="AeA1QIZ…"
              aria-label="Profile client ID"
              required
            />
          </label>
          <label className="mt-2 block text-xs text-zinc-400">
            Secret
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="EL1tVxAj…"
              aria-label="Profile secret"
              required
            />
          </label>
          {error && (
            <p className="mt-2 text-[11px] text-red-400" role="alert">
              {error}
            </p>
          )}
          <div className="mt-3 flex items-center gap-2">
            <Button
              type="submit"
              variant="primary"
              disabled={isPending}
              className="font-medium"
            >
              {isPending ? "Saving…" : "Save profile"}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setAdding(false);
                setError(null);
              }}
              className="border border-zinc-800"
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function ProfileRow({ profile }: { profile: CredentialProfileSummary }) {
  const { run, isPending, error } = useServerAction({
    fallbackError: "Switching profile failed.",
  });

  return (
    <div
      // Addressable by the profile it shows: which one is ACTIVE is the whole
      // state of this card, and ".env.local" appears in the prose above it
      // too, so a test needs the row rather than the words.
      data-profile-id={profile.id}
      className="flex items-center justify-between gap-3 px-4 py-3"
    >
      <div className="min-w-0">
        <p className="flex items-center gap-2 text-xs font-medium text-zinc-300">
          {profile.label}
          {profile.active && (
            <span className="rounded border border-green-800 bg-green-950/60 px-1.5 py-0.5 text-[10px] font-medium text-green-400">
              active
            </span>
          )}
        </p>
        <p className="mt-0.5 truncate font-mono text-xs text-zinc-400">
          {profile.maskedClientId}
        </p>
        {error && (
          <p className="mt-1 text-[11px] text-red-400" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="flex flex-shrink-0 items-center gap-2">
        {!profile.active && (
          <Button
            onClick={() => run(() => switchCredentialProfile(profile.id))}
            disabled={isPending}
            aria-label={`Use credential profile ${profile.label}`}
          >
            Use
          </Button>
        )}
        {!profile.isEnv && (
          <Button
            variant="ghost"
            onClick={() => run(() => removeCredentialProfile(profile.id))}
            disabled={isPending}
            aria-label={`Delete credential profile ${profile.label}`}
            className="border border-zinc-800 hover:bg-red-950 hover:text-red-400"
          >
            Delete
          </Button>
        )}
      </div>
    </div>
  );
}
