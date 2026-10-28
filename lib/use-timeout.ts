import { useCallback, useEffect, useRef } from "react";

/**
 * Schedules `fn` to run after `ms`, superseding whatever run the same hook
 * instance still had pending. Stable across renders, so it is safe to name in
 * a dependency list.
 */
export type ScheduleTimeout = (fn: () => void, ms: number) => void;

const NOOP = () => {};

/**
 * Schedule a one-shot callback that is cancelled when the component unmounts.
 *
 * PayPal Emulator's transient confirmations ("Saved ✓", "Reset complete", the retry
 * banner) all revert themselves a few seconds later with a `setTimeout` that
 * calls `setState`. Written inline, none of them survived the user navigating
 * away mid-toast: the timer kept running and fired against an unmounted tree.
 * Every *interval* in the repo already clears itself (`sync-indicator.tsx`,
 * `settings-credentials.tsx`); these one-shots are the same contract, so they
 * share one hook instead of five hand-rolled effects.
 *
 * One hook instance owns ONE pending timer: scheduling again supersedes the
 * previous run, which is what a repeated save should do. Two independent
 * confirmations in the same component therefore need two instances — sharing
 * one would let the second action strand the first banner on screen forever.
 */
export function useTimeout(): ScheduleTimeout {
  // The pending timer is held as its own cancel closure rather than a raw
  // handle: the handle type differs between the DOM and Node lib, and nothing
  // outside this module needs to know which one this build resolved to.
  const cancel = useRef(NOOP);

  useEffect(() => () => cancel.current(), []);

  return useCallback((fn: () => void, ms: number) => {
    cancel.current();
    const handle = setTimeout(() => {
      cancel.current = NOOP;
      fn();
    }, ms);
    cancel.current = () => clearTimeout(handle);
  }, []);
}
