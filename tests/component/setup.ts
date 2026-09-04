/**
 * Setup for the `component` Vitest project (jsdom + @testing-library/react).
 *
 * Two jobs, both of them jsdom's gaps rather than ours:
 *   • unmount every tree between tests, so a component's own effect cleanup
 *     (listeners, timers, focus restoration) is exercised on the way out;
 *   • provide `matchMedia`, which jsdom does not implement at all. The toast
 *     host reads `prefers-reduced-motion` through it on every render, so
 *     without a stand-in the host cannot mount. It answers "no preference" —
 *     the browser default, and the branch that actually animates.
 *
 * A test that needs a media query to CHANGE should install its own
 * `matchMedia` rather than growing this one: a shared listener registry is a
 * shared fixture, and the point of this file is to have as little of one as
 * possible.
 */
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

afterEach(cleanup);

if (typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      media: query,
      matches: false,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      // The deprecated pair the DOM type still declares.
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
      // Cast once, here: the object above is every member the components
      // under test touch, and a full MediaQueryList double would be fiction.
    }) as MediaQueryList;
}
