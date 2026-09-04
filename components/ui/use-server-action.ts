"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

/**
 * The transition + result-dispatch every Server-Action button repeats.
 *
 * A client action button does the same four things: mark itself pending with
 * `useTransition`, await the action, split success from `{ success: false,
 * error }`, and re-render the route. Twelve components hand-rolled that block,
 * each with its own `useState<string | null>` for the error and its own `run`.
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
 * `refresh` controls the `router.refresh()`: "settled" (default) always,
 * "success" only when the action succeeded, false never.
 */

interface RunHandlers<R> {
  onSuccess?: (result: R) => void;
  onError?: (message: string) => void;
}

interface Options {
  refresh?: "settled" | "success" | false;
  /** Message used when a failed action returns no `error` string. */
  fallbackError?: string;
}

export function useServerAction(options: Options = {}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const { refresh = "settled", fallbackError = "Action failed" } = options;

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
      if (refresh === "settled" || (refresh === "success" && result.success)) {
        router.refresh();
      }
    });
  }

  return { run, isPending, error, setError };
}
