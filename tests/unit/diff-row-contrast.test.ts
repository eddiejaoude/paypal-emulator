import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CONTAINER, DIFF_ROW } from "@/components/ui/code-block";
import { TOKEN_CLASS, type TokenType } from "@/lib/highlight";
import {
  colorLayer,
  opacity,
  over,
  PALETTE,
  ratio,
  srgb,
  type Rgb,
} from "../support/contrast";

/**
 * A diff row's code has to stay readable, whichever half of the diff it is.
 *
 * The rows are the one place in PayPal Emulator where syntax colours are painted over
 * something other than the plain page: a `del` row tints itself red and an
 * `add` row green, both translucent, so every token's real backdrop is a
 * composite. `del` rows also used to dim their text to 70%, which put four
 * token types under AA (#402) — the reason this file exists.
 *
 * Everything measured here is READ FROM THE COMPONENT: the container's own
 * background, each row's tint and its alpha, the opacity the text carries,
 * and the whole TOKEN_CLASS table. Nothing is restated as a literal, so a
 * recolour of a token, of a tint, or of the surface is measured rather than
 * assumed still fine. The resolver is shared with the badge test
 * (tests/support/contrast.ts).
 */

/** What the block paints for itself, and so what a row's tint sits on. */
const SURFACE = srgb(colorLayer(CONTAINER, "bg").shade);

/** One row's backdrop as the eye gets it: its tint composited over the block. */
function backdrop(tint: string): Rgb {
  if (tint === "") return SURFACE;
  const { shade, alpha } = colorLayer(tint, "bg");
  return over(srgb(shade), SURFACE, alpha);
}

/** The `text-*` shade of a class string, composited at `alpha` over `bg`. */
function painted(classes: string, bg: Rgb, alpha: number): Rgb {
  return over(srgb(colorLayer(classes, "text").shade), bg, alpha);
}

/** The token types `opacity-70` took under the floor on a deleted row. */
const DIMMED_TOKENS: TokenType[] = ["keyword", "fn", "punct", "comment"];

describe("diff row contrast", () => {
  it("every token type clears 4.5:1 on every kind of row", () => {
    const measured: string[] = [];
    for (const [type, style] of Object.entries(DIFF_ROW)) {
      const bg = backdrop(style.bg);
      for (const [token, classes] of Object.entries(TOKEN_CLASS)) {
        const { shade } = colorLayer(classes, "text");
        const r = ratio(painted(classes, bg, opacity(style.text)), bg);
        measured.push(`${type}/${token}`);
        expect(
          r,
          `${token} (${shade}) on a ${type} row is ${r.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
    // Every row type against every token, not whichever pair comes first.
    expect(measured).toHaveLength(
      Object.keys(DIFF_ROW).length * Object.keys(TOKEN_CLASS).length,
    );
  });

  it("a deleted row still composites to the #22090a the numbers name", () => {
    // The ratios recorded beside `DiffRowStyle.text` were measured on this
    // exact colour. Change the tint, its alpha or the surface under it and
    // that comment is stale, which is a comment lying about contrast.
    const composite = backdrop(DIFF_ROW.del.bg)
      .map((channel) =>
        Math.round(channel * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("");
    expect(`#${composite}`).toBe("#22090a");
  });

  it("boundary: opacity-70 on a deleted row failed four token types", () => {
    // What #402 fixed, kept as the reproduction and spelled the way the
    // component spelled it, so the dimming goes through the same parser the
    // measurement above uses: a resolver that read every `opacity-*` as
    // opaque would report the undimmed ratios here and pass.
    const bg = backdrop(DIFF_ROW.del.bg);
    const dimmed = opacity(`${DIFF_ROW.del.text} opacity-70`);
    expect(dimmed).toBeCloseTo(0.7, 10);
    for (const token of DIMMED_TOKENS) {
      const r = ratio(painted(TOKEN_CLASS[token], bg, dimmed), bg);
      expect(
        r,
        `${token} at opacity-70 measures ${r.toFixed(2)}:1`,
      ).toBeLessThan(4.5);
    }
  });

  it("boundary: an opacity the resolver cannot read is a failure, not opaque", () => {
    // The promise tests/support/contrast.ts makes, and the reason a row's
    // whole class string lives in the table: an opacity nothing can parse
    // must not be measured as full opacity, because that reports a ratio the
    // screen does not have. Spelled out rather than built from the table,
    // because the subject here is the parser, not what the rows paint.
    expect(opacity("whitespace-pre opacity-[0.55]")).toBeCloseTo(0.55, 10);
    expect(() => opacity("whitespace-pre opacity-[var(--dim)]")).toThrowError(
      /Cannot measure the opacity/,
    );
  });

  it("a deleted row is marked as well as tinted, and the marker is legible", () => {
    // Why dropping the dimming costs a sighted reader nothing they rely on:
    // the tint was never the only carrier. A context row's marker is a
    // space, so there is nothing there to measure — that is the absence of a
    // marker, by design. None of it reaches a screen reader, which is what
    // `DiffRowStyle.announcement` now carries instead (#413); the text of
    // that announcement is asserted where it is rendered, in
    // tests/component/code-block-diff-state.test.tsx.
    expect(DIFF_ROW.del.sym).toBe("-");
    expect(DIFF_ROW.add.sym).toBe("+");
    for (const type of ["del", "add"] as const) {
      const style = DIFF_ROW[type];
      const bg = backdrop(style.bg);
      const { shade } = colorLayer(style.gutter, "text");
      const r = ratio(srgb(shade), bg);
      expect(
        r,
        `the ${type} marker (${shade}) measures ${r.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("the palette these numbers come from", () => {
  it("still matches the installed tailwindcss theme.css", () => {
    // All three suites measure from the hardcoded copy in
    // tests/support/contrast.ts, and a comment full of recorded ratios rests
    // on it. A Tailwind bump that moves a shade is the one way every contrast
    // test here stays green while the screen changes underneath it, and
    // nothing else would say so.
    const theme = readFileSync("node_modules/tailwindcss/theme.css", "utf8");
    for (const [shade, triple] of Object.entries(PALETTE)) {
      const declared = theme.match(
        new RegExp(
          `--color-${shade}:\\s*oklch\\(([\\d.]+)% ([\\d.]+) ([\\d.]+)\\)`,
        ),
      );
      expect(declared, `theme.css declares no --color-${shade}`).not.toBeNull();
      const [, L = "", C = "", h = ""] = declared ?? [];
      const [lightness, chroma, hue] = triple;
      // Per channel, not as a triple: theme.css writes L as a percentage, and
      // `27.9 / 100` is not the same double as `0.279`.
      expect(Number(L) / 100, `${shade} lightness`).toBeCloseTo(lightness, 10);
      expect(Number(C), `${shade} chroma`).toBeCloseTo(chroma, 10);
      expect(Number(h), `${shade} hue`).toBeCloseTo(hue, 10);
    }
  });
});
