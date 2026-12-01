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
 *   const { run, isPending, error } = useServerAction({
 *     fallbackError: "PayPal Emulator could not delete that endpoint. Reload the " +
 *       "page to see whether it went, then try again.",
 *   });
 *   run(() => deleteWebhookEndpoint(id), { onSuccess: () => setGone(true) });
 *
 * With no `onError`, a failure lands in `error` (cleared on the next run) so a
 * form can render it inline; pass `onError` to route it somewhere else, to a
 * toast or to a surface of the caller's own. Passing one TAKES OVER the
 * message: `error` is then never filled, so an `onError` that does not put
 * `message` on screen has swallowed it. That is #425, where two handlers
 * reverted their control and showed nothing, and it looks like working code
 * in review.
 * A THROWN action settles the same transition, but reports `fallbackError`
 * rather than the thrown text (#397). `run` used to await the action bare,
 * so an action that rejected reached neither branch and the transition never
 * settled: `isPending` stayed true for ever and the button sat disabled
 * saying nothing, in all twelve-plus components at once. Rejection is not
 * hypothetical: `assertLocalRequest` throws on a non-loopback Host or
 * Origin, `exchangeToken` throws PayPal's 401 as a sentence, and Next's
 * error boundaries cover neither, because the rejection belongs to a promise
 * this client awaited rather than to a render. The catch lives here rather
 * than at each call site for the reason the hook exists: twelve hand-rolled
 * copies of one rule is how the rule ends up applied eleven times.
 *
 * The thrown text is never shown, because by the time it reaches this client
 * it is not the action's sentence. A production build strips the message on
 * the server (the flight server emits `{ digest }` alone,
 * react-server-dom-webpack-server.node.production.js:1925-1927) and the
 * client rebuilds the rejection as `Error("Minified React error #441; visit
 * https://react.dev/errors/441 ...")` with the digest attached and the stack
 * replaced (…client.browser.production.js:13-27, 1598-1601, 1734-1743).
 * A development build does keep the real message, so honoring it would mean
 * a developer testing locally never sees the string a user gets. The other
 * rejections that arrive here are the same kind of thing: "Failed to fetch"
 * from a dropped connection, and Next's "Server Action was not found on the
 * server". So the reader always gets `fallbackError`, and the console gets
 * the error object with its digest for whoever has to match it to a server
 * log.
 *
 * Which is why the option is REQUIRED rather than defaulted (#415). It used
 * to fall back to "Action failed", which named neither what failed nor what
 * to do about it, and thirteen call sites took it: "Cancel" on a payout and
 * "Save" on a webhook endpoint read identically. A default that can never
 * be good copy, because it does not know which action it stands in for, is
 * better expressed as a type error at the one moment somebody could still
 * write the sentence. The long version of that decision is on #415.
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

/**
 * Call the thunk and hand back its promise, with a synchronous throw turned
 * into a rejection.
 *
 * A thunk written without `async` can throw before it ever returns a promise,
 * and that throw would otherwise escape the rejection handler below and leave
 * the transition unsettled again. The call happens here, and not from inside
 * the promise chain, so that it lands in the same tick as the `run` that
 * asked for it. Routing it through `Promise.resolve().then(action)` costs a
 * microtask and breaks that: tests/component/explorer-client.test.tsx:981-983
 * clicks Send twice and asserts `toHaveBeenCalledTimes(1)` with no await in
 * between, which fails at 0 when the first click has only queued the call.
 * What stops the second click is separate and unaffected, the
 * `sending.isPending` guard at components/dashboard/explorer/index.tsx:357,
 * since `useTransition` raises that flag synchronously.
 */
function start<R>(action: () => Promise<R>): Promise<R> {
  try {
    return action();
  } catch (cause) {
    return Promise.reject(cause);
  }
}

/**
 * Both handlers run after the action's `await`, before `isPending` falls,
 * and React does not count a state update there as part of the transition
 * (see `report` in the hook). So a handler that sets rendered state commits
 * it a render ahead of the end of pending: an inline refusal set from
 * `onError` shows beside a control still disabled and saying it is working
 * (#910). A handler whose update must land with the end of pending wraps
 * that update itself, `startTransition(() => setFailure(message))`. The hook
 * cannot do it for the caller without turning a throwing handler into a
 * render error.
 */
interface RunHandlers<R> {
  /** Called with the success member alone, so a split result needs no guard. */
  onSuccess?: (result: R & { success: true }) => void;
  onError?: (message: string) => void;
}

/**
 * `run`'s success check as a type guard. A plain `result.success` does not
 * narrow a generic `R`, and an action whose result is a union split on
 * `success` (`ExplorerSendResult`) would hand `onSuccess` its failure member
 * too, leaving the caller to guard fields the success member always carries.
 */
function succeeded<R extends { success: boolean }>(
  result: R,
): result is R & { success: true } {
  return result.success;
}

/** Options for {@link useServerAction}. */
export interface ServerActionOptions {
  /**
   * Message shown when a failed action returns no `error` string, and for
   * every throw. Required: see the note above the hook. It says what failed,
   * what it affected, and what to do next, per the house voice rules.
   */
  fallbackError: string;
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
  options: ServerActionOptions,
): ServerActionRunner {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const { fallbackError } = options;

  const run: ServerActionRunner["run"] = (action, handlers = {}) => {
    setError(null);
    startTransition(async () => {
      // The pair of `then` arguments, rather than a try block around
      // everything, is what keeps the guard on the action alone: a throw
      // from `onSuccess` is the caller's own bug and must not reach the
      // reader as a failure of an action that succeeded.
      await start(action).then(
        (result) => {
          if (succeeded(result)) handlers.onSuccess?.(result);
          else report(result.error ?? fallbackError);
        },
        (cause: unknown) => {
          // Two audiences. The log gets the error object, which in
          // production carries the digest that matches a line in the
          // server's output (the stack is overwritten there, so the digest
          // is the thing to search for). The reader gets the caller's
          // sentence, because the thrown text is React's placeholder by
          // then: see the note above the hook.
          console.error(
            "[paypal-emulator] useServerAction: the Server Action threw instead of " +
              "returning a result.",
            cause,
          );
          report(fallbackError);
        },
      );
    });

    /**
     * The one place a failure message is routed, thrown or returned.
     *
     * `setError` goes through `startTransition` because it runs after the
     * `await`, and React does not count an update there as part of the
     * transition (react.dev/reference/react/useTransition, "React doesn't
     * treat my state update after await as a Transition"; Next's
     * interactive-apps guide gives the same wrap as the workaround). Bare,
     * it committed a render ahead of `isPending` falling, so for that frame
     * a form showed its refusal beside a button still disabled and saying
     * it was working, and the refusal alert was announced against it
     * (#910). Wrapped, the message and the end of pending are one commit.
     * The caller's handlers are not wrapped, so an `onError` that sets its
     * own inline state does not get this guarantee: see `RunHandlers`.
     */
    function report(message: string) {
      if (handlers.onError) handlers.onError(message);
      else startTransition(() => setError(message));
    }
  };

  return { run, isPending, error, setError };
}

/**
 * Whether a control may move focus now that its Server Action has settled.
 *
 * The one rule every action row follows (#577): a settle takes focus only
 * from nowhere. Pressing Send, Yes, or Remove unmounts the control that was
 * pressed, and every browser drops focus to `<body>` when the focused node
 * is removed, so the ordinary case finds `document.activeElement` on the
 * body and the settle restores focus as it always has. Anything else means
 * the developer moved on during the pending window (each row disables only
 * its own controls, the rest of the page stays operable), and pulling them
 * back into the row they left is the bug.
 *
 * A control that is only disabled is different: every current browser
 * moves focus off it to the body, but Firefox and Safari kept focus on
 * the disabled control until they shipped the focus fixup rule in 2023
 * (Firefox 110, WebKit 260067@main; whatwg/html#8392), and under that
 * rule the move waits for the next rendering update. So a caller whose
 * pressed control stays mounted at settle passes it as `own`: focus
 * already there is not taken from anyone either. Where the settle then
 * moves focus to a different element, `own` is what lets it happen while
 * focus is still on the pressed control: without it the move is silently
 * withheld. That is a disabled control the browser has left focus on,
 * and in every browser a control that is only `aria-disabled` and so
 * never loses focus. Where the settle restores focus to the pressed
 * control itself, `own` changes nothing a user can observe: a browser
 * that dropped focus to the body gets it restored either way, and one
 * that kept it on the control has nothing to restore, whether the guard
 * lets the redundant `focus()` through (with `own`) or skips it
 * (without).
 *
 * Call it at the moment of focusing, not when the action was sent: the
 * pending window is exactly when focus may move.
 */
export function settledFocusIsFree(own?: Element | null): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active === own;
}
