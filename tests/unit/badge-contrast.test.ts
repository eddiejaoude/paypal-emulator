import { describe, expect, it } from "vitest";
import { hueStyles, statusHues, type BadgeHue } from "@/components/ui/badge";
import { colorLayer, ratio, srgb } from "../support/contrast";

/**
 * Status badges must stay readable, and their hue must mean the outcome.
 *
 * The measurement itself lives in tests/support/contrast.ts, where the code
 * block's diff rows now read it too (#402): Tailwind v4 ships its palette as
 * oklch, so a class name only has a contrast ratio once its triple has been
 * resolved to sRGB, and one resolver means the two suites cannot come to
 * disagree about what 4.5:1 is.
 */

/** The ratio between two shades of the same badge. */
function contrast(fg: string, bg: string): number {
  return ratio(srgb(fg), srgb(bg));
}

/**
 * "bg-green-950 text-green-400 border-green-900" → the three shades.
 *
 * Every one has to be opaque. Before the resolver moved out of this file a
 * translucent class reached `key(PALETTE, "green-950/40")` and threw; the
 * shared `colorLayer` reads that alpha instead, so dropping it here would
 * measure a badge nobody can see and report a ratio the screen does not
 * have. This test measures flat shades against each other, so the honest
 * answer to a translucent badge is to refuse it and composite it in
 * tests/support/contrast.ts first.
 */
function shades(badge: string) {
  const shade = (prefix: string) => {
    const layer = colorLayer(badge, prefix);
    if (layer.alpha !== 1) {
      throw new Error(
        `badge "${badge}" paints ${prefix}-${layer.shade} at alpha ` +
          `${layer.alpha}; this test measures opaque shades only, so ` +
          "composite it with over() in tests/support/contrast.ts first",
      );
    }
    return layer.shade;
  };
  return { text: shade("text"), bg: shade("bg"), border: shade("border") };
}

describe("badge palette", () => {
  it("every hue's label clears 4.5:1 against its own background", () => {
    const measured: Record<string, number> = {};
    for (const [hue, style] of Object.entries(hueStyles)) {
      const { text, bg } = shades(style.badge);
      measured[hue] = contrast(text, bg);
      expect(
        measured[hue],
        `${hue}: ${text} on ${bg} is ${measured[hue].toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    // Every hue is exercised, not just the one that happens to be first.
    expect(Object.keys(measured).sort()).toEqual(Object.keys(hueStyles).sort());
  });

  it("every status resolves to a hue whose text clears 4.5:1", () => {
    for (const [status, hue] of Object.entries(statusHues)) {
      const style = hueStyles[hue];
      expect(style, `${status} → unknown hue ${hue}`).toBeDefined();
      const { text, bg } = shades(style.badge);
      expect(
        contrast(text, bg),
        `${status} (${hue}): ${text} on ${bg}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the dot matches the label colour, so the badge reads as one thing", () => {
    for (const [hue, style] of Object.entries(hueStyles)) {
      const { text } = shades(style.badge);
      expect(style.dot, hue).toBe(`bg-${text}`);
    }
  });

  it("the unknown-status fallback is a real, readable hue", () => {
    const fallback = hueStyles["inert"];
    expect(fallback).toBeDefined();
    const { text, bg } = shades(fallback.badge);
    expect(contrast(text, bg)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("badge hues", () => {
  const byHue = (hue: BadgeHue) =>
    Object.entries(statusHues)
      .filter(([, h]) => h === hue)
      .map(([status]) => status)
      .sort();

  it("groups statuses by outcome, not by API surface", () => {
    expect(byHue("settled")).toEqual(["ACTIVE", "COMPLETED", "DELIVERED"]);
    expect(byHue("waiting")).toEqual([
      "APPROVAL_PENDING",
      "APPROVED",
      "AUTHORIZED",
      "PARTIALLY_REFUNDED",
      "PENDING",
      "PENDING_SETTLEMENT",
    ]);
    expect(byHue("failed")).toEqual([
      "CANCELLED",
      "DECLINED",
      "FAILED",
      "SUSPENDED",
    ]);
    expect(byHue("inert")).toEqual([
      "EXPIRED",
      "INACTIVE",
      "REFUNDED",
      "VOIDED",
    ]);
    // PayPal Emulator's own refusal keeps its own hue: it is not a handler failure.
    expect(byHue("blocked")).toEqual(["BLOCKED"]);
    // A status PayPal reports that this build does not document is its own
    // outcome — never dressed as settled, failed or over.
    expect(byHue("unknown")).toEqual(["UNKNOWN"]);
  });

  it("regression: in-flight states no longer wear four unrelated blues", () => {
    // APPROVED sky, AUTHORIZED indigo, REFUNDED blue and PARTIALLY_REFUNDED
    // cyan used to imply four different kinds of thing.
    for (const [, style] of Object.entries(hueStyles)) {
      expect(style.badge).not.toMatch(/\b(sky|indigo|blue|cyan)-/);
    }
    expect(statusHues["APPROVED"]).toBe(statusHues["AUTHORIZED"]);
    expect(statusHues["APPROVED"]).toBe(statusHues["PENDING"]);
  });
});
