"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import {
  approveLoginAction,
  denyLoginAction,
  type LoginConsentResult,
} from "@/app/actions/login";
import { Button } from "@/components/ui/button";

/** One synthetic identity, as the radio list shows it. */
export interface ConsentUser {
  id: string;
  name: string;
  email: string;
  /** Account type and email verification, in words. */
  detail: string;
}

interface Props {
  /** The authorization request's query, which the actions validate again. */
  params: Record<string, string>;
  users: readonly ConsentUser[];
}

/** What the page says when an action answered without a sentence of its own. */
const NO_ANSWER =
  "PayPal Emulator did not answer the sign-in request, so nothing was sent to " +
  "your app. Try again, or start the sign-in again from your app.";

/**
 * The consent choice for the mock Log in with PayPal provider (#983). A form,
 * so Enter on a selected identity shares it, but never a native submission:
 * each choice runs its Server Action and then navigates with
 * `window.location.assign`, the /approve pattern
 * (components/approval/approve-buttons.tsx), because the app's callback is on
 * another origin and `form-action 'self'` governs a form's redirects.
 *
 * A refusal keeps both buttons, so the reader can retry, and moves focus to
 * the error, which is announced as an alert.
 */
export function ConsentForm({ params, users }: Props) {
  const [userId, setUserId] = useState(users[0]?.id ?? "");
  const [error, setError] = useState("");
  const [choice, setChoice] = useState<"approve" | "deny" | null>(null);
  const [isPending, startTransition] = useTransition();
  const errorRef = useRef<HTMLDivElement>(null);

  // Focus follows a new refusal to the summary that explains it. Focus is
  // the DOM's, not React state, so this effect sets nothing.
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  function settle(result: LoginConsentResult) {
    if (result.success && result.redirectUrl) {
      window.location.assign(result.redirectUrl);
      return;
    }
    setError(result.error ?? NO_ANSWER);
    setChoice(null);
  }

  function run(next: "approve" | "deny") {
    setError("");
    setChoice(next);
    startTransition(async () => {
      try {
        settle(
          next === "approve"
            ? await approveLoginAction(params, userId)
            : await denyLoginAction(params),
        );
      } catch (thrown) {
        // A refused action (assertLocalRequest) or a server that went away.
        // The detail is in PayPal Emulator's terminal; the reader gets the
        // next step.
        console.warn("[paypal-emulator] consent action failed", thrown);
        settle({ success: false, error: NO_ANSWER });
      }
    });
  }

  const busy = isPending || choice !== null;

  return (
    <form
      className="mt-5"
      aria-describedby={error ? "consent-error" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        run("approve");
      }}
    >
      {error && (
        <div
          id="consent-error"
          ref={errorRef}
          role="alert"
          tabIndex={-1}
          className="mb-4 rounded-md border border-red-900/60 bg-red-950/40 px-4 py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-400"
        >
          <p className="text-sm font-medium text-red-300">
            Sign-in could not continue
          </p>
          <p className="mt-1 text-sm text-zinc-300">{error}</p>
        </div>
      )}

      <fieldset disabled={busy}>
        <legend className="text-sm font-semibold text-zinc-100">
          Synthetic identity
        </legend>
        <div className="mt-2 space-y-2">
          {users.map((user) => (
            <label
              key={user.id}
              htmlFor={`identity-${user.id}`}
              className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 has-[:checked]:border-blue-500"
            >
              <input
                id={`identity-${user.id}`}
                type="radio"
                name="identity"
                value={user.id}
                checked={userId === user.id}
                onChange={() => setUserId(user.id)}
                className="mt-1 h-4 w-4 accent-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
              />
              <span className="text-sm">
                <span className="block font-medium text-zinc-100">
                  {user.name}
                </span>
                <span className="block text-zinc-300">{user.email}</span>
                <span className="block text-xs text-zinc-400">
                  {user.detail}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="mt-5 flex flex-col gap-2">
        <Button
          type="submit"
          variant="primary"
          size="lg"
          disabled={busy}
          className="min-h-11 w-full font-semibold"
        >
          {choice === "approve"
            ? "Returning to your app…"
            : "Share identity and continue"}
        </Button>
        <Button
          variant="default"
          size="lg"
          disabled={busy}
          onClick={() => run("deny")}
          className="min-h-11 w-full"
        >
          {choice === "deny"
            ? "Returning to your app…"
            : "Deny and return to app"}
        </Button>
      </div>
    </form>
  );
}
