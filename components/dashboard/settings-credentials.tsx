"use client";

/**
 * The Settings credentials card: what the last token exchanges said, a button
 * that runs one now, and the sandbox profile list.
 *
 * Three questions a 401 makes a developer ask, answered in one place —
 * which app am I authenticated as (`app_id`), what may that token do
 * (`scope`), and is it still alive (the countdown) — followed by the two
 * controls that act on the answer.
 *
 * The countdown only runs after mount. The server renders the absolute
 * expiry; a relative "8h 59m left" computed during SSR is a different string
 * by the time React hydrates, which is a text mismatch in every engine.
 *
 * Adding a sandbox here renders the SAME component the first-run wizard and
 * the header's "+" render. It used to be this card's own form, which is how
 * Settings ended up as the only place that could add a profile without
 * proving the credentials first.
 */

import { useEffect, useRef, useState } from "react";

import {
  removeCredentialProfile,
  revealCredentialProfile,
  switchCredentialProfile,
  testCredentials,
  type TestCredentialsResult,
} from "@/app/actions/credentials";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { describeExpiry, shortScope } from "@/lib/token-exchange";
import type { TokenExchange } from "@/lib/token-exchange";
import { fmtDateTimeFull } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { CredentialProfileForm } from "@/components/dashboard/credential-profile-form";
import { CredentialProfileIdentity } from "@/components/dashboard/credential-profile-identity";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";

interface Props {
  /** Every stored sandbox profile, in the order they were added. */
  profiles: CredentialProfileSummary[];
  /** The most recent recorded token exchanges, newest first. */
  exchanges: TokenExchange[];
  /** The mode a credential test would run against. */
  mode: "offline" | "sandbox";
}

export function CredentialsSection({ profiles, exchanges, mode }: Props) {
  return (
    <div className="flex flex-col gap-4">
      <TokenInspector exchanges={exchanges} />
      <TestCredentialsPanel mode={mode} />
      <ProfileSwitcher profiles={profiles} />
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
          <span className="font-mono">Test credentials</span> below. Every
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
          {/* "Not returned" where the exchange's answer carried no such
              field: a lone dash in a <dd> reads as nothing at all to
              assistive tech (#578). */}
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-zinc-400">app_id</dt>
            <dd className="font-mono text-zinc-300">
              {exchange.appId ?? "Not returned"}
            </dd>
            <dt className="text-zinc-400">expires_in</dt>
            <dd className="font-mono text-zinc-300">
              {exchange.expiresInSeconds === null
                ? "Not returned"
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
  const { run, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not test those credentials. Nothing about the sandbox " +
      "changed: try the test again.",
  });

  /**
   * The button disables itself while the exchange runs, and the browser
   * takes focus off a control the moment it is disabled, so a keyboard user
   * who pressed it found focus on `body` when the result arrived (#963). The
   * restore waits for `isPending` to go false, because `.focus()` on a
   * still-disabled button does nothing, and takes focus only when the
   * disable is what dropped it: the rule every action row shares,
   * `settledFocusIsFree` in use-server-action.ts. The button stays mounted
   * either way, so the result card below it is the next thing a reader
   * reaches, a refusal is announced through its alert and a success through
   * the polite status region below (#1171).
   */
  const button = useRef<HTMLButtonElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (isPending || !pressed.current) return;
    pressed.current = false;
    if (!settledFocusIsFree(button.current)) return;
    button.current?.focus();
  }, [isPending]);

  function handleTest() {
    pressed.current = true;
    setResult(null);
    // The result is taken from the thunk rather than from the hook's
    // handlers, because a RETURNED refusal carries the explainer (the
    // wrong-environment sentence a 401 needs) that `onError`,
    // handed the message alone, would throw away. But a THROWN testCredentials
    // (the #397 class: a non-loopback Host, a dropped connection, a stale
    // action id) never reaches `setResult`, so onError routes its sentence
    // into the same failure card (#415 review). The hook reports a RETURNED
    // failure through onError too, so the functional updater only fills the
    // card when the thunk set nothing: the rich returned payload is kept.
    run(
      async () => {
        const outcome = await testCredentials();
        setResult(outcome);
        return outcome;
      },
      {
        onError: (message) =>
          setResult((current) => current ?? { success: false, error: message }),
      },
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
            the {mode} API base, right now: no cache.
          </p>
        </div>
        <Button
          ref={button}
          variant="primary"
          onClick={handleTest}
          disabled={isPending}
          className="flex-shrink-0 font-medium"
        >
          {isPending ? "Testing…" : "Test credentials"}
        </Button>
      </div>

      {/* A polite live region that is on the page BEFORE the success
          sentence fills it, so the result is announced and not only painted
          (#1171): a region mounted together with its text is not reliably
          read out. The same always-mounted `role="status"` the sync and
          forward-target cards use. Empty, it takes no space. The refusal
          stays outside it, in its own alert, so a failure is not announced
          twice. */}
      <div role="status">
        {result?.success && (
          <div className="mt-3 rounded-md border border-green-900/40 bg-green-950/20 px-3 py-2.5">
            <p className="text-xs text-green-400">
              {result.profile} works against {result.mode}: PayPal returned a
              token
              {result.expiresInSeconds
                ? ` valid for ${result.expiresInSeconds}s`
                : ""}
              {result.scopeCount
                ? ` with ${result.scopeCount} scope${result.scopeCount === 1 ? "" : "s"}`
                : ""}
              {result.appId ? ` for app ${result.appId}` : ""}.
            </p>
          </div>
        )}
      </div>

      {result && !result.success && (
        <div className="mt-3 rounded-md border border-red-900/50 bg-red-950/20 px-3 py-2.5">
          {/* The sentence carries the status itself (#914), so no bare
              `401: ` prefix ahead of it. An alert, like this file's other
              inline refusals, so a screen reader hears the result. */}
          <p className="text-xs font-medium text-red-300" role="alert">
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

// ─── Sandbox profiles ────────────────────────────────────────────────────────

function ProfileSwitcher({
  profiles,
}: {
  profiles: CredentialProfileSummary[];
}) {
  const [adding, setAdding] = useState(false);

  return (
    <div
      className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800"
      data-testid="credential-profiles"
    >
      <div className="flex items-start justify-between gap-4 px-4 py-3">
        <div>
          <p className="text-xs font-medium text-zinc-300">Sandbox profiles</p>
          <p className="mt-0.5 text-xs text-zinc-400">
            Every sandbox app PayPal Emulator can authenticate as. Secrets are
            stored in PayPal Emulator&apos;s own data directory, and PayPal has
            to accept a set of credentials before PayPal Emulator keeps them.
          </p>
        </div>
        {!adding && (
          <Button onClick={() => setAdding(true)} className="flex-shrink-0">
            Add sandbox app
          </Button>
        )}
      </div>

      {profiles.length === 0 && !adding && (
        <p className="px-4 py-2.5 text-xs text-amber-300">
          No sandbox stored, so every call goes to the built-in emulator. Adding
          one stores and selects it; the API target moves only when you move it.
        </p>
      )}

      {profiles.map((profile) => (
        <ProfileRow key={profile.id} profile={profile} />
      ))}

      {adding && (
        <div className="px-4 py-4">
          {/* The same component the first-run wizard renders.
              `activateAsDataSource` is deliberately NOT set here: a
              developer adding a second sandbox from Settings has already made
              the offline/sandbox choice, and moving them out from under it
              would be a surprise the wizard's first save has earned and this
              one has not. */}
          <CredentialProfileForm
            dense
            onSaved={() => setAdding(false)}
            secondaryAction={
              <Button
                variant="ghost"
                onClick={() => setAdding(false)}
                className="border border-zinc-800"
              >
                Cancel
              </Button>
            }
          />
        </div>
      )}
    </div>
  );
}

/**
 * One profile. Everything PayPal and the developer can say about which app
 * this is comes from the shared identity block — the same component the
 * header's switcher renders, so the two surfaces cannot start disagreeing
 * about what "verified" means. This row owns the label, the active pill, the
 * two buttons that act on the answer, and the strip that makes Delete ask
 * before a profile's database can go with it.
 */
function ProfileRow({ profile }: { profile: CredentialProfileSummary }) {
  const { run, isPending, error } = useServerAction({
    // One hook for both of this row's actions, so the sentence covers the
    // switch and the delete rather than naming one of them.
    fallbackError:
      "PayPal Emulator could not change that sandbox. Reload the page to see the " +
      "stored sandboxes, then try again.",
  });
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteData, setDeleteData] = useState(false);

  // The confirm strip replaces the buttons, so focus would otherwise fall to
  // <body> and leave a keyboard user tabbing from the top of the page to
  // reach a prompt they were never told about. Land on the safe choice.
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirmingDelete) cancelRef.current?.focus();
  }, [confirmingDelete]);

  return (
    <div
      // Addressable by the profile it shows: which one is ACTIVE is the whole
      // state of this card, and a label is the developer's own free text, so
      // a test needs the row rather than the words.
      data-profile-id={profile.id}
      className="px-4 py-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-xs font-medium text-zinc-300">
            {profile.label}
            {profile.active && (
              <span className="rounded border border-green-800 bg-green-950/60 px-1.5 py-0.5 text-[10px] font-medium text-green-400">
                active
              </span>
            )}
          </p>
          <CredentialProfileIdentity profile={profile} />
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
              aria-label={`Use sandbox app ${profile.label}`}
            >
              Use
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => setConfirmingDelete(true)}
            disabled={isPending || confirmingDelete}
            aria-label={`Delete sandbox app ${profile.label}`}
            className="border border-zinc-800 hover:bg-red-950 hover:text-red-400"
          >
            Delete
          </Button>
        </div>
      </div>

      <CredentialReveal profile={profile} />

      {confirmingDelete && (
        <div className="mt-3 rounded-md border border-red-900/50 bg-red-950/20 px-3 py-3">
          {/* role=alert so the prompt is spoken when it appears; without it
              the strip is silent and only the buttons change. */}
          <p className="text-xs font-medium text-red-300" role="alert">
            Delete {profile.label}? PayPal Emulator forgets its client id and
            secret, and stops being able to authenticate as that app.
          </p>
          {/* Default OFF, and it has to stay that way. Everything a sandbox
              file holds can be synced again except its subscribers: PayPal
              has no list-subscribers API, so those rows only ever arrived by
              webhook and cannot be re-fetched. A mis-click on Delete is not
              consent to destroy them. */}
          <label className="mt-2.5 flex items-start gap-2">
            <input
              type="checkbox"
              checked={deleteData}
              onChange={(event) => setDeleteData(event.target.checked)}
              className="mt-0.5 flex-shrink-0 accent-red-500"
            />
            <span className="text-xs text-red-300/80">
              Also delete its data ({`sandbox.${profile.id}.db`}): synced
              records, subscribers and webhook events. Kept by default, and
              cannot be undone.
            </span>
          </label>
          <div className="mt-3 flex items-center gap-2">
            <Button ref={cancelRef} onClick={() => setConfirmingDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={isPending}
              onClick={() =>
                run(() => removeCredentialProfile(profile.id, { deleteData }))
              }
              className="font-medium"
            >
              {deleteData
                ? "Yes, delete profile and data"
                : "Yes, delete profile"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** How long a revealed pair stays on screen before it hides itself again. */
const REVEAL_TIMEOUT_MS = 60_000;

/**
 * The stored pair, on request, with a copy chip on each half.
 *
 * PayPal Emulator holds the credentials a developer pasted in and every other surface
 * shows the mask, so the value they need for their own `.env` was the one
 * thing they had to go back to PayPal's dashboard for. This is the one place
 * that hands it back, and it works the way that dashboard does: nothing is
 * on screen until it is asked for.
 *
 * The pair is fetched per press rather than rendered with the row. A field on
 * the profile summary would put the secret in the payload of every page that
 * lists profiles — the header switcher and the sidebar badge both do — where
 * it would sit in the DOM of a tab nobody asked to reveal anything in.
 *
 * It hides itself after a minute for the same reason it starts hidden: the
 * exposure here is a screen, not a network. A pair left open behind a dozen
 * tabs is one screen-share away from being read out loud, and nobody
 * remembers to press Hide.
 */
function CredentialReveal({ profile }: { profile: CredentialProfileSummary }) {
  const [pair, setPair] = useState<{
    clientId: string;
    secret: string;
  } | null>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not read those credentials. Nothing was revealed: try " +
      "showing them again.",
  });

  useEffect(() => {
    if (!pair) return;
    const timer = setTimeout(() => setPair(null), REVEAL_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pair]);

  return (
    <div className="mt-2">
      <Button
        variant="ghost"
        // One toggle, so focus stays where the developer put it instead of
        // falling to <body> when the panel replaces the button.
        onClick={() => {
          if (pair) {
            setPair(null);
            return;
          }
          run(() => revealCredentialProfile(profile.id), {
            onSuccess: (result) => {
              // Both fields are optional on the type, because the failure
              // path carries neither: a success that somehow arrived without
              // them must not render an empty pair with a copy chip on it.
              if (result.clientId && result.secret) {
                setPair({ clientId: result.clientId, secret: result.secret });
              }
            },
          });
        }}
        disabled={isPending}
        aria-expanded={pair !== null}
        aria-label={`${pair ? "Hide" : "Show"} credentials for ${profile.label}`}
        className="border border-zinc-800 px-2 py-0.5 text-[11px]"
      >
        {pair ? "Hide credentials" : "Show credentials"}
      </Button>

      {error && (
        <p className="mt-1 text-[11px] text-red-400" role="alert">
          {error}
        </p>
      )}

      {pair && (
        <div
          data-testid="credential-reveal"
          className="mt-2 rounded-md border border-amber-900/50 bg-amber-950/20 px-3 py-2.5"
        >
          <RevealedValue
            name="Client ID"
            copy="Copy client ID"
            value={pair.clientId}
            profileLabel={profile.label}
          />
          <RevealedValue
            name="Secret"
            copy="Copy secret"
            value={pair.secret}
            profileLabel={profile.label}
          />
          <p className="mt-2 text-[11px] text-amber-300/80">
            On screen for a minute, then hidden again.
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * One revealed value. `break-all` because a client id is 80 characters of
 * unbroken base64 and this card sits in a column: wrapping it is what makes
 * it readable rather than a horizontal scroll inside a panel that is already
 * temporary.
 */
function RevealedValue({
  name,
  copy,
  value,
  profileLabel,
}: {
  name: string;
  /** The chip's own wording: "ID" is an abbreviation, so it is not derived. */
  copy: string;
  value: string;
  profileLabel: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3 py-1">
      <div className="min-w-0">
        <p className="text-[11px] text-zinc-400">{name}</p>
        <p className="font-mono text-[11px] break-all text-zinc-200">{value}</p>
      </div>
      {/* The accessible name carries the app as well as the field: a card
          with several profiles revealed would otherwise offer a screen-reader
          user four buttons all called "Copy secret". */}
      <CopyButton
        text={value}
        label={copy}
        ariaLabel={`${copy} for ${profileLabel}`}
      />
    </div>
  );
}
