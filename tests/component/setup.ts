/**
 * Setup for the `component` Vitest project (jsdom + @testing-library/react).
 *
 * Three jobs, all of them jsdom's gaps rather than ours:
 *   • unmount every tree between tests, so a component's own effect cleanup
 *     (listeners, timers, focus restoration) is exercised on the way out;
 *   • provide `matchMedia`, which jsdom does not implement at all. The toast
 *     host reads `prefers-reduced-motion` through it on every render, so
 *     without a stand-in the host cannot mount. It answers "no preference" —
 *     the browser default, and the branch that actually animates.
 *   • provide `Element.prototype.scrollIntoView`, which jsdom does not
 *     implement either. Two roving-focus surfaces call it right after
 *     `focus({ preventScroll: true })` — the table cursor
 *     (components/ui/roving-rows.tsx) and the header's sandbox menu — because
 *     `focus()`'s own scroll reveals the focused CONTROL and nothing else, so
 *     a row whose identity block sits below its button arrived with that block
 *     off screen. Left undefined the arrow keys throw a TypeError in jsdom, so
 *     the very keyboard path those tests exercise could not run. A no-op: it
 *     is called for its scroll effect, which jsdom has no layout to have, and
 *     a test that asserts WHICH element was scrolled spies on it.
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

if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}
