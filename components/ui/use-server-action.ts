"use client";

import { useState, useTransition } from "react";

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

interface Options {
  /** Message used when a failed action returns no `error` string. */
  fallbackError?: string;
}

export function useServerAction(options: Options = {}) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const { fallbackError = "Action failed" } = options;

  function run<R extends { success: boolean; error?: string }>(
    action: () => Promise<R>,
    handlers: RunHandlers<R> = {},
  ) {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (result.success) {
        handlers.onSuccess?.(result);
      } else {
        const message = result.error ?? fallbackError;
        if (handlers.onError) handlers.onError(message);
        else setError(message);
      }
    });
  }

  return { run, isPending, error, setError };
}
