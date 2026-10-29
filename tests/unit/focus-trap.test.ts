import { describe, it, expect } from "vitest";
import {
  FOCUSABLE_SELECTOR,
  lockScroll,
  nextTrapFocus,
} from "../../lib/focus-trap";

/**
 * The focus trap shared by every PayPal Emulator dialog (#3). These are the rules a
 * keyboard user feels: Tab never escapes an open dialog, and the page behind
 * it is left exactly as it was found.
 */

describe("nextTrapFocus", () => {
  const focusables = ["close", "link", "submit"];

  it("wraps Tab off the last focusable back to the first", () => {
    expect(nextTrapFocus(focusables, "submit", false)).toBe("close");
  });

  it("wraps Shift+Tab off the first focusable to the last", () => {
    expect(nextTrapFocus(focusables, "close", true)).toBe("submit");
  });

  it("leaves focus alone in the middle of the cycle — the browser handles it", () => {
    expect(nextTrapFocus(focusables, "link", false)).toBeNull();
    expect(nextTrapFocus(focusables, "link", true)).toBeNull();
  });

  it("wraps a single focusable onto itself, in both directions", () => {
    expect(nextTrapFocus(["only"], "only", false)).toBe("only");
    expect(nextTrapFocus(["only"], "only", true)).toBe("only");
  });

  it("has nowhere to send focus in an empty dialog", () => {
    expect(nextTrapFocus([], null, false)).toBeNull();
    expect(nextTrapFocus([], null, true)).toBeNull();
  });

  it("does not move focus that is outside the dialog entirely", () => {
    // Focus on the page behind a just-opened dialog: neither end matches, so
    // the trap must not yank it somewhere of its own choosing.
    expect(nextTrapFocus(focusables, "elsewhere", false)).toBeNull();
    expect(nextTrapFocus(focusables, null, true)).toBeNull();
  });

  it("matches the elements every dialog agrees are focusable", () => {
    // The selector is part of the contract: a dialog whose only control is a
    // link, a select or a textarea must still trap Tab. That it skips
    // disabled controls and hidden inputs (#806) is a DOM question, answered
    // in tests/component/route-modal.test.tsx.
    for (const fragment of [
      "button",
      "a[href]",
      "input",
      "select",
      "textarea",
      '[tabindex]:not([tabindex="-1"])',
    ]) {
      expect(FOCUSABLE_SELECTOR).toContain(fragment);
    }
  });
});

describe("lockScroll", () => {
  it("pins scrolling while the dialog is open and restores the previous value", () => {
    const body = { style: { overflow: "auto" } };

    const unlock = lockScroll(body);
    expect(body.style.overflow).toBe("hidden");

    unlock();
    expect(body.style.overflow).toBe("auto");
  });

  it("restores an empty overflow rather than inventing one", () => {
    const body = { style: { overflow: "" } };

    lockScroll(body)();

    expect(body.style.overflow).toBe("");
  });
});
