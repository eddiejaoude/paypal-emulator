import { useEffect, useRef, type RefObject } from "react";

/**
 * Call `onOutside` when a mousedown lands outside `ref`. Shared by the header
 * popovers (sync indicator, tunnel toggle, MCP toggle) that were each carrying
 * a verbatim copy of this effect.
 *
 * The callback is held in a ref so passing a fresh inline function every render
 * doesn't re-subscribe the listener — one document listener for the element's
 * lifetime, matching the original hand-rolled behaviour.
 */
export function useOutsideClick(
  ref: RefObject<HTMLElement | null>,
  onOutside: () => void,
): void {
  // Keep the latest callback in a ref (updated in an effect, not during render)
  // so a fresh inline function each render doesn't re-subscribe the listener.
  const cb = useRef(onOutside);
  useEffect(() => {
    cb.current = onOutside;
  });

  useEffect(() => {
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        cb.current();
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [ref]);
}
