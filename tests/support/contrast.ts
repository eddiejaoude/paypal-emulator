/**
 * Measured contrast for the unit tests: Tailwind's oklch palette resolved to
 * sRGB, alpha composited, and put through WCAG's relative luminance.
 *
 * Tailwind v4 ships its palette as oklch, so the only way to judge a class
 * name's contrast is to resolve the oklch triple to sRGB first. The values in
 * `PALETTE` are copied from node_modules/tailwindcss/theme.css and hardcoded
 * on purpose, so a test measures the colours the classes actually mean rather
 * than re-deriving them from whatever CSS a build happens to emit.
 *
 * It lives here rather than inside one test file because four suites now
 * measure the same palette: tests/unit/badge-contrast.test.ts for the status
 * badges, tests/unit/diff-row-contrast.test.ts for the code block's diff
 * rows (#402), tests/component/environment-hues.test.tsx for the
 * environment chips (#270), and tests/component/timeline-kind-pill.test.tsx
 * for the customer timeline's kind pills (#674). Two contrast implementations
 * are how two tests come to disagree about what 4.5:1 means.
 *
 * The browser-side measurement in e2e/support/contrast.ts is deliberately
 * NOT this code: it reads what Chromium painted, composited through the real
 * element tree, which is the other half of the evidence and cannot be had
 * without a DOM. This half needs no browser, so it can walk a whole palette
 * table in milliseconds and fail the moment a class changes.
 */

import { key } from "./at";

/** An sRGB triple, each channel gamma-encoded in 0..1. */
export type Rgb = readonly [number, number, number];

/** An oklch triple as theme.css writes it, with L as a fraction of 1. */
type Oklch = readonly [number, number, number];

/** Every shade the tests measure, copied from tailwindcss/theme.css. */
export const PALETTE: Record<string, Oklch> = {
  "amber-300": [0.879, 0.169, 91.605],
  "amber-400": [0.828, 0.189, 84.429],
  "amber-900": [0.414, 0.112, 45.904],
  "amber-950": [0.279, 0.077, 45.635],
  "blue-400": [0.707, 0.165, 254.624],
  "blue-950": [0.282, 0.091, 267.935],
  "emerald-400": [0.765, 0.177, 163.223],
  "emerald-500": [0.696, 0.17, 162.48],
  "emerald-950": [0.262, 0.051, 172.552],
  "fuchsia-400": [0.74, 0.238, 322.16],
  "fuchsia-950": [0.293, 0.136, 325.661],
  "green-300": [0.871, 0.15, 154.449],
  "green-400": [0.792, 0.209, 151.711],
  "green-900": [0.393, 0.095, 152.535],
  "green-950": [0.266, 0.065, 152.934],
  "orange-400": [0.75, 0.183, 55.934],
  "orange-900": [0.408, 0.123, 38.172],
  "orange-950": [0.266, 0.079, 36.259],
  "purple-400": [0.714, 0.203, 305.504],
  "purple-950": [0.291, 0.149, 302.717],
  "red-400": [0.704, 0.191, 22.216],
  "red-500": [0.637, 0.237, 25.331],
  "red-900": [0.396, 0.141, 25.723],
  "red-950": [0.258, 0.092, 26.042],
  "sky-300": [0.828, 0.111, 230.318],
  "teal-300": [0.855, 0.138, 181.071],
  "teal-950": [0.277, 0.046, 192.524],
  "violet-300": [0.811, 0.111, 293.571],
  "violet-400": [0.702, 0.183, 293.541],
  "violet-900": [0.38, 0.189, 293.745],
  "violet-950": [0.283, 0.141, 291.089],
  "zinc-300": [0.871, 0.006, 286.286],
  "zinc-400": [0.705, 0.015, 286.067],
  "zinc-700": [0.37, 0.013, 285.805],
  "zinc-800": [0.274, 0.006, 286.033],
  "zinc-900": [0.21, 0.006, 285.885],
  "zinc-950": [0.141, 0.005, 285.823],
};

/** Linear light to gamma-encoded sRGB, clamped into gamut (IEC 61966-2-1). */
function encode(v: number): number {
  const c = Math.min(1, Math.max(0, v));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

/** The inverse: one gamma-encoded sRGB channel back to linear light. */
function linearize(u: number): number {
  return u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4;
}

/** A shade name such as `zinc-400` to its sRGB triple. */
export function srgb(shade: string): Rgb {
  // oklch to sRGB, via Oklab and the linear-sRGB matrix (Björn Ottosson).
  const [L, C, h] = key(PALETTE, shade);
  const hRad = (h * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;

  return [
    encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** The WCAG 2.1 contrast ratio between two opaque sRGB triples. */
export function ratio([ar, ag, ab]: Rgb, [br, bg, bb]: Rgb): number {
  const la =
    0.2126 * linearize(ar) + 0.7152 * linearize(ag) + 0.0722 * linearize(ab);
  const lb =
    0.2126 * linearize(br) + 0.7152 * linearize(bg) + 0.0722 * linearize(bb);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * `top` painted over `under` at `alpha`, the way a browser composites it.
 *
 * In gamma-encoded sRGB, because that is what the engine paints and what the
 * eye gets: it blends the encoded channel values, not their linear
 * equivalents. Used for both a translucent background (`bg-red-950/40`) and
 * translucent text (`opacity-70`), which composite over the same backdrop.
 */
export function over(top: Rgb, under: Rgb, alpha: number): Rgb {
  return [
    top[0] * alpha + under[0] * (1 - alpha),
    top[1] * alpha + under[1] * (1 - alpha),
    top[2] * alpha + under[2] * (1 - alpha),
  ];
}

/** A colour class resolved to the shade it names and the alpha it carries. */
export interface Layer {
  shade: string;
  /** The `/40` slash opacity, as a fraction of 1. Absent means opaque. */
  alpha: number;
}

/** A palette colour after its prefix: `red-950`, or `red-950/40`. */
const SHADE = /^[a-z]+-\d+(?:\/\d+)?$/;

/**
 * The `<prefix>-*` colour class inside a class string, or a failure naming
 * what it searched. `bg-red-950/40` reads as `red-950` at alpha 0.4.
 *
 * A class string is the input rather than a bare shade because a class string
 * is what a component holds: a test asks the component what it paints instead
 * of restating it, so a recolour fails the measurement rather than passing a
 * stale one. Only `<prefix>-<family>-<step>[/<alpha>]` counts, because a
 * component's string also carries sizes under the same prefix: `text-sm` and
 * `text-[9px]` are not a shade.
 */
export function colorLayer(classes: string, prefix: string): Layer {
  const start = prefix.length + 1;
  const found = classes
    .split(/\s+/)
    .find((cls) => cls.startsWith(`${prefix}-`) && SHADE.test(cls.slice(start)))
    ?.slice(start);
  if (found === undefined) {
    throw new Error(
      `Expected a ${prefix}-<family>-<step> class in "${classes}"`,
    );
  }
  const [shade = "", slash] = found.split("/");
  return { shade, alpha: slash === undefined ? 1 : fraction(slash, found) };
}

/**
 * The opacity a class string applies to its own content, as a fraction of 1.
 * No `opacity-*` class means fully opaque.
 *
 * Unreadable rather than ignored on purpose: an arbitrary value this cannot
 * parse (`opacity-[var(--dim)]`) has to fail the measurement, because reading
 * it as opaque would report a ratio that nothing on screen has.
 */
export function opacity(classes: string): number {
  const found = classes.split(/\s+/).find((cls) => cls.startsWith("opacity-"));
  if (found === undefined) return 1;
  const value = found.slice("opacity-".length);
  const arbitrary = value.match(/^\[(.+)]$/)?.[1];
  if (arbitrary === undefined) return fraction(value, found);
  const parsed = Number(arbitrary);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Cannot measure the opacity in "${found}"`);
  }
  return parsed;
}

/** A Tailwind opacity step, `"40"`, as the fraction 0.4 that it paints. */
function fraction(value: string, source: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Cannot measure the opacity in "${source}"`);
  }
  return parsed / 100;
}
