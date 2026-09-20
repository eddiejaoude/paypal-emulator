/**
 * The reduced-motion half of the #523 grammar, pinned against globals.css.
 *
 * jsdom cannot evaluate prefers-reduced-motion, so the check that matters is
 * textual: every motion class the grammar defines must appear inside the
 * reduce block doing something about its movement, and the two colour fades
 * must NOT be there — tint is the feedback reduced motion keeps, so a guard
 * that killed .recording-flash or [data-transfer-pulse] would remove the
 * state entirely.
 *
 * The parse is deliberately naive: the rules live in ONE block per file and
 * a brace-counted slice is enough to tell inside from outside.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");

/** The contents of the `prefers-reduced-motion` media block. */
function reducedMotionBlock(): string {
  const start = css.indexOf("@media (prefers-reduced-motion: reduce)");
  expect(start).toBeGreaterThan(-1);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open, i);
    }
  }
  throw new Error("unclosed prefers-reduced-motion block");
}

// Comments stripped: the block's own notes name the tints it keeps, and a
// naive contains() would read the comment as the rule it describes.
const reduced = reducedMotionBlock().replace(/\/\*[\s\S]*?\*\//g, "");

describe("motion removed under prefers-reduced-motion", () => {
  it.each([
    ["overlay-enter", "anchored overlay drop"],
    ["modal-enter", "modal rise"],
    ["drawer-enter", "drawer slide"],
    ["toolbar-enter", "chip drop-in"],
    ["copy-check", "check draw-on"],
    ["skeleton", "shimmer sweep"],
    ["nav-marker", "marker slide"],
  ])("neutralises .%s (%s)", (cls) => {
    expect(reduced).toContain(`.${cls}`);
  });

  it("stops every toolbar transform under reduced motion", () => {
    expect(reduced).toContain(".toolbar-chip");
    expect(reduced).toContain(
      "transition-property: color, background-color, border-color",
    );
    expect(reduced).toMatch(/\.toolbar-chip:active\s*\{\s*transform:\s*none/);
  });

  it("zeroes every view-transition snapshot's animation", () => {
    for (const pseudo of ["old", "new", "group"]) {
      expect(reduced).toContain(`::view-transition-${pseudo}(*)`);
    }
    expect(reduced).toContain("animation-duration: 0s");
  });
});

describe("feedback preserved under prefers-reduced-motion", () => {
  it("leaves the tint fades alone", () => {
    expect(reduced).not.toContain(".recording-flash");
    expect(reduced).not.toContain("data-transfer-pulse");
    expect(reduced).not.toContain("transfer-tint");
  });
});

describe("the grammar itself", () => {
  it("pins the direct and stronger arrival timing bands", () => {
    expect(css).toContain("--motion-fast: 160ms");
    expect(css).toContain("--motion-direct: 200ms");
    expect(css).toContain("--motion-arrival: 1200ms");
  });

  it("delays the skeleton sweep so a fast load stays still", () => {
    // The delay IS the contract: an undelayed shimmer animates a skeleton
    // that vanishes ~310ms after mount, so the sweep waits past that.
    expect(css).toMatch(/skeleton-shimmer 1600ms ease-in-out 500ms/);
  });

  it("gives the transfer pulse a tint per kind and a failure override", () => {
    for (const kind of ["api-request", "webhook", "sync"]) {
      expect(css).toContain(`[data-transfer-kind="${kind}"]`);
    }
    expect(css).toContain('[data-transfer-outcome="failed"]');
  });

  it("gives toolbar controls an obvious hover and press response", () => {
    expect(css).toContain(".toolbar-chip:hover");
    expect(css).toContain("translateY(-2px)");
    expect(css).toContain("scale(0.94)");
  });

  it("shares one copy confirmation flash", () => {
    expect(css).toContain(".copy-confirm");
    expect(css).toContain("@keyframes copy-confirm");
  });
});

describe("toolbar consumers", () => {
  it("keeps the MCP toggle in the shared interaction grammar", () => {
    const mcp = readFileSync(
      resolve(__dirname, "../../components/layout/header/mcp-toggle.tsx"),
      "utf8",
    );
    expect(mcp).toContain('"toolbar-chip font-medium disabled:opacity-70"');
    expect(mcp).toContain("Updating MCP…");
    expect(mcp).toContain("animate-spin");
  });
});
