import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

/**
 * How many mounted triggers hold the ⌘K listener right now. Module scope on
 * purpose: it is what makes {@link useCommandShortcut}'s snapshot a statement
 * about the DOM listener rather than about a render having happened.
 */
let liveChords = 0;

/**
 * Own the ⌘K / Ctrl+K chord that opens the command palette, and report whether
 * it is live.
 *
 * Read as an external store rather than tracked in an effect, for the reason
 * `data-hydrated` exists at all (#121, #123): the header's trigger is
 * server-rendered, so nothing about it says whether the shortcut it advertises
 * works yet, and a keystroke that arrives first is swallowed without a trace —
 * which is how a cold CI runner flaked e2e/search.spec.ts (#135).
 *
 * `subscribe` is what installs the listener, so a `true` snapshot cannot reach
 * the DOM before the listener exists: React renders `false`, commits,
 * subscribes, and the re-render that follows is the first one that can paint
 * `data-hydrated="true"`. A boolean flipped in the same effect would paint
 * "ready" in the commit BEFORE the listener — the bug, not the fix.
 *
 * The callback is held in a ref, like `useOutsideClick`, so a fresh inline
 * function each render neither re-subscribes the listener nor blinks the
 * signal off and on again.
 */
export function useCommandShortcut(onFire: () => void): boolean {
  const cb = useRef(onFire);
  useEffect(() => {
    cb.current = onFire;
  });

  const subscribe = useCallback((onStoreChange: () => void) => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        cb.current();
      }
    }
    window.addEventListener("keydown", onKey);
    liveChords += 1;
    // The store changed between render and subscribe — saying so is what makes
    // the trigger re-render, now reporting the chord it can actually offer.
    onStoreChange();
    return () => {
      window.removeEventListener("keydown", onKey);
      liveChords -= 1;
      onStoreChange();
    };
  }, []);

  return useSyncExternalStore(
    subscribe,
    () => liveChords > 0,
    () => false,
  );
}
