"use client";

import { useState, useTransition } from "react";
import type { Dispatch, SetStateAction } from "react";

/**
 * The transition + result-dispatch every Server-Action button repeats.
 *
 * A client action button does the same three things: mark itself pending with
 * `useTransition`, await the action, and split success from `{ success:
 * false, error }`. Twelve components hand-rolled that block, each with its
 * own `useState<string | null>` for the error and its own `run`.
 *
 * `run(action, handlers)` takes the thunk at call time, so one hook serves both
 * the toast buttons (a different action + headline per press) and the
 * inline-error forms (one action, its message shown in place):
 *
 *   const { run, isPending, error } = useServerAction();
 *   run(() => deleteWebhookEndpoint(id), { onSuccess: () => setGone(true) });
 *
 * With no `onError`, a failure lands in `error` (cleared on the next run) so a
 * form can render it inline; pass `onError` to route it to a toast instead.
 * A THROWN action takes that same path (#397). `run` used to await the action
 * bare, so an action that rejected reached neither branch and the transition
 * never settled: `isPending` stayed true for ever and the button sat disabled
 * saying nothing, in all twelve-plus components at once. Rejection is not
 * hypothetical — `assertLocalRequest` throws on a non-loopback Host or
 * Origin, and `exchangeToken` throws PayPal's 401 as a sentence — and Next's
 * error boundaries do not cover it, because the rejection belongs to a
 * promise this client awaited rather than to a render. The catch lives here
 * rather than at each call site for the reason the hook exists: twelve
 * hand-rolled copies of one rule is how the rule ends up applied eleven
 * times.
 *
 * What the reader gets is one sentence, never the stack: in a production
 * build the thrown message is not even there to show, because React's flight
 * client replaces it with "An error occurred in the Server Components
 * render" plus a digest (the compiled react-server-dom client under
 * next/dist/compiled, production build), so `fallbackError` is what most
 * users will read and it is worth writing.
 *
 * It deliberately does NOT call `router.refresh()` (#24). Every action it
 * fires revalidates through `refreshDashboard()`, and Next's docs are explicit
 * that a Server Function's `revalidatePath` "updates the UI immediately (if
 * viewing the affected path)" — so the refresh was a SECOND RSC render of the
 * whole layout and page for one action, and on the failure path (where
 * nothing revalidated) it re-rendered the tree to show the same data. A
 * client that needs a refresh is one whose data changed WITHOUT a Server
 * Action: the SSE listener in the header, and the two webhook drawer buttons
 * that POST to a Route Handler (whose revalidation, per the same docs, only
 * marks the path for the next visit). Those call `router.refresh()` directly.
 */

interface RunHandlers<R> {
  onSuccess?: (result: R) => void;
  onError?: (message: string) => void;
}

/** Options for {@link useServerAction}. */
export interface ServerActionOptions {
  /** Message used when a failed action returns no `error` string, or when a thrown one carries none. */
  fallbackError?: string;
}

/** The runner and its state, as {@link useServerAction} hands them back. */
export interface ServerActionRunner {
  run: <R extends { success: boolean; error?: string }>(
    action: () => Promise<R>,
    handlers?: RunHandlers<R>,
  ) => void;
  isPending: boolean;
  error: string | null;
  setError: Dispatch<SetStateAction<string | null>>;
}

export function useServerAction(
  options: ServerActionOptions = {},
): ServerActionRunner {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const { fallbackError = "Action failed" } = options;

  function run<R extends { success: boolean; error?: string }>(
    action: () => Promise<R>,
    handlers: RunHandlers<R> = {},
  ) {
    setError(null);
    startTransition(async () => {
      let result: R;
      // Only the action is guarded: a throw from `onSuccess` is the caller's
      // own bug and must not be reported to the user as an action failure.
      try {
        result = await action();
      } catch (cause) {
        // Two audiences: the log keeps the error object, and its stack, for
        // whoever has to fix it.
        console.error(
          "[studio] useServerAction: the Server Action threw instead of " +
            "returning a result.",
          cause,
        );
        report(
          cause instanceof Error && cause.message.trim() !== ""
            ? cause.message
            : fallbackError,
        );
        return;
      }
      if (result.success) {
        handlers.onSuccess?.(result);
      } else {
        report(result.error ?? fallbackError);
      }
    });

    /** The one place a failure message is routed, thrown or returned. */
    function report(message: string) {
      if (handlers.onError) handlers.onError(message);
      else setError(message);
    }
  }

  return { run, isPending, error, setError };
}
