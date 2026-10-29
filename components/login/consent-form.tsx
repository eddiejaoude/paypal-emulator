"use client";

import { useEffect, useRef, useState } from "react";
import { approveLoginAction, denyLoginAction } from "@/app/actions/login";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";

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

/**
 * What the page says when an action threw (a refused `assertLocalRequest`, or
 * a server that went away) rather than answering with a sentence of its own.
 */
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
 * the error, which is announced as an alert. `useServerAction` owns the
 * pending state and the error, so the refusal and the end of pending land in
 * one commit (#910).
 */
export function ConsentForm({ params, users }: Props) {
  const [userId, setUserId] = useState(users[0]?.id ?? "");
  // Which choice was pressed, so only its button says it is working.
  const [choice, setChoice] = useState<"approve" | "deny" | null>(null);
  // Set once the action answered with the app's URL: the page is leaving,
  // so the choices stay disabled after pending falls and until it has gone.
  // Set bare from `onSuccess`, a commit ahead of pending falling, which
  // shows nothing new because pending already disables everything.
  const [leaving, setLeaving] = useState(false);
  const { run, isPending, error } = useServerAction({
    fallbackError: NO_ANSWER,
  });
  const errorRef = useRef<HTMLDivElement>(null);

  // Focus follows a new refusal to the summary that explains it. Focus is
  // the DOM's, not React state, so this effect sets nothing.
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  function choose(next: "approve" | "deny") {
    setChoice(next);
    run(
      () =>
        next === "approve"
          ? approveLoginAction(params, userId)
          : denyLoginAction(params),
      {
        onSuccess: ({ redirectUrl }) => {
          setLeaving(true);
          window.location.assign(redirectUrl);
        },
      },
    );
  }

  const busy = isPending || leaving;

  return (
    <form
      className="mt-5"
      aria-describedby={error ? "consent-error" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        choose("approve");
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
          {busy && choice === "approve"
            ? "Returning to your app…"
            : "Share identity and continue"}
        </Button>
        <Button
          variant="default"
          size="lg"
          disabled={busy}
          onClick={() => choose("deny")}
          className="min-h-11 w-full"
        >
          {busy && choice === "deny"
            ? "Returning to your app…"
            : "Deny and return to app"}
        </Button>
      </div>
    </form>
  );
}
