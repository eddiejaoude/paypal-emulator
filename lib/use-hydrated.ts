import { useSyncExternalStore } from "react";

/** Subscribing to nothing: this "store" only ever answers its snapshot. */
const noSubscribe = () => () => {};

/**
 * Whether React has taken this tree over on the client.
 *
 * Read as an external store rather than a flag set in an effect, the same way
 * `useCommandShortcut` reads its listener: the server snapshot is `false` and
 * the client snapshot is `true`, so the FIRST client render matches the server
 * HTML exactly and the swap happens in the re-render React schedules after
 * hydration. No `useState` + `useEffect` cascade, and — the point — no
 * hydration mismatch.
 *
 * Two things need it:
 *   • a value that cannot agree across the boundary (the activity feed's
 *     "3m ago", which is `Date.now()` minus a timestamp, and a minute can
 *     tick between the server render and hydration) — render something
 *     server-stable, then swap;
 *   • a control that is inert until its handler exists (the Apply button,
 *     whose `data-hydrated` the e2e suite waits for — #121, #135).
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}
