import { describe, expect, it } from "vitest";
import { hueStyles, statusHues, type BadgeHue } from "@/components/ui/badge";
import { key } from "../support/at";

/**
 * Status badges must stay readable, and their hue must mean the outcome.
 *
 * Tailwind v4 ships its palette as oklch, so the only way to judge a badge's
 * contrast is to resolve the oklch triple to sRGB and run WCAG's relative
 * luminance on it. The values below are copied from
 * node_modules/tailwindcss/theme.css — hardcoded on purpose, so the test
 * measures the colours the classes actually mean rather than re-deriving them
 * from whatever CSS a build happens to emit.
 */
const PALETTE: Record<string, [number, number, number]> = {
  "green-400": [0.792, 0.209, 151.711],
  "green-900": [0.393, 0.095, 152.535],
  "green-950": [0.266, 0.065, 152.934],
  "amber-400": [0.828, 0.189, 84.429],
  "amber-900": [0.414, 0.112, 45.904],
  "amber-950": [0.279, 0.077, 45.635],
  "red-400": [0.704, 0.191, 22.216],
  "red-900": [0.396, 0.141, 25.723],
  "red-950": [0.258, 0.092, 26.042],
  "orange-400": [0.75, 0.183, 55.934],
  "orange-900": [0.408, 0.123, 38.172],
  "orange-950": [0.266, 0.079, 36.259],
  "zinc-400": [0.705, 0.015, 286.067],
  "zinc-700": [0.37, 0.013, 285.805],
  "zinc-800": [0.274, 0.006, 286.033],
  "violet-400": [0.702, 0.183, 293.541],
  "violet-900": [0.38, 0.189, 293.745],
  "violet-950": [0.283, 0.141, 291.089],
};

/** oklch → sRGB, via Oklab and the linear-sRGB matrix (Björn Ottosson). */
function oklchToSrgb([L, C, h]: [number, number, number]): [
  number,
  number,
  number,
] {
  const hRad = (h * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;

  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];

  return linear.map((v) => {
    const c = Math.min(1, Math.max(0, v));
    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  }) as [number, number, number];
}

/** WCAG 2.1 relative luminance of an sRGB triple. */
function luminance([r, g, b]: [number, number, number]): number {
  const [lr = 0, lg = 0, lb = 0] = [r, g, b].map((u) =>
    u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function contrast(fg: string, bg: string): number {
  const a = luminance(oklchToSrgb(key(PALETTE, fg)));
  const b = luminance(oklchToSrgb(key(PALETTE, bg)));
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/** "bg-green-950 text-green-400 border-green-900" → the three shades. */
function shades(badge: string) {
  const shade = (prefix: string) => {
    const found = badge
      .split(" ")
      .find((cls) => cls.startsWith(`${prefix}-`))
      ?.slice(prefix.length + 1);
    if (!found) throw new Error(`no ${prefix}- class in "${badge}"`);
    return found;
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
    // Studio's own refusal keeps its own hue: it is not a handler failure.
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
