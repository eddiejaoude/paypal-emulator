import type { Locator } from "@playwright/test";

/**
 * The WCAG 2.1 contrast ratio of `target`'s colour as Chromium painted it,
 * against the alpha-composited backdrop behind it, rounded to two decimals.
 *
 * For the text this suite's axe will not fail. By default axe's
 * color-contrast check files a one-character text that falls short under
 * `incomplete` ("Element content is too short to determine if it is actual
 * text content", messageKey `shortTextContent`) instead of under
 * violations, and an audit reads only violations and rules that threw, so a
 * step number at 3.67:1 passed every audit it was ever in (#864). The
 * check's `ignoreLength` option would make it a violation, but
 * @axe-core/playwright's `AxeBuilder` has no `configure()` to set a check
 * option (only `options()`, `withRules()` and `disableRules()`), so this
 * measures it instead.
 *
 * Measured in the page rather than from the class name: Tailwind v4 emits
 * oklch, so the numbers only exist once the engine has resolved and painted
 * them. tests/support/contrast.ts is the class-name half of the evidence.
 *
 * `property` "outlineColor" measures a focus ring instead of the text (#1093).
 * Its backdrop depends on where the ring is drawn: pulled wholly inside the
 * border edge by a negative outline-offset it sits on the element's own
 * background, at or past the edge it sits on the parent's. A ring that
 * straddles the edge has two backdrops, so that throws instead of guessing.
 */
export async function paintedContrast(
  target: Locator,
  property: "color" | "outlineColor" = "color",
): Promise<number> {
  return target.evaluate((el, paintedProperty) => {
    const canvas = document
      .createElement("canvas")
      .getContext("2d", { willReadFrequently: true });
    if (!canvas) throw new Error("no 2d canvas to resolve colours on");
    canvas.globalCompositeOperation = "copy";

    /**
     * Any CSS colour → [r, g, b, a] in 0..1 sRGB. Chromium serialises
     * fillStyle straight back as `oklch(…)`, so the value is painted onto a
     * 1×1 canvas and read back instead of parsed: that is the engine's own
     * oklch → sRGB conversion, which is what the eye gets.
     */
    const toRgba = (css: string): [number, number, number, number] => {
      canvas.fillStyle = "rgba(0, 0, 0, 0)";
      canvas.fillStyle = css;
      canvas.fillRect(0, 0, 1, 1);
      // A 1x1 read always carries its four bytes; the defaults are what
      // says so without asserting.
      const [r = 0, g = 0, b = 0, a = 0] = canvas.getImageData(0, 0, 1, 1).data;
      return [r / 255, g / 255, b / 255, a / 255];
    };

    /** What the eye actually sees behind `node`, alpha composited. */
    function backdrop(node: Element | null): [number, number, number] {
      const layers: [number, number, number, number][] = [];
      for (let at: Element | null = node; at; at = at.parentElement) {
        const layer = toRgba(getComputedStyle(at).backgroundColor);
        if (layer[3] === 0) continue;
        layers.push(layer);
        if (layer[3] === 1) break;
      }
      // Nothing opaque found: the canvas below is the browser's white.
      let [r, g, b] = [1, 1, 1];
      for (const [lr, lg, lb, la] of layers.reverse()) {
        r = lr * la + r * (1 - la);
        g = lg * la + g * (1 - la);
        b = lb * la + b * (1 - la);
      }
      return [r, g, b];
    }

    function luminance([r, g, b]: [number, number, number]): number {
      const [lr = 0, lg = 0, lb = 0] = [r, g, b].map((u) =>
        u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4,
      );
      return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    }

    const style = getComputedStyle(el);
    const declared = style[paintedProperty];
    const [tr, tg, tb, ta] = toRgba(declared);
    if (ta === 0) throw new Error(`canvas could not paint colour ${declared}`);
    let behind: Element | null = el;
    if (paintedProperty === "outlineColor") {
      const offset = parseFloat(style.outlineOffset);
      const width = parseFloat(style.outlineWidth);
      if (offset >= 0) behind = el.parentElement;
      else if (offset + width > 0) {
        throw new Error(
          `outline straddles the border edge (offset ${style.outlineOffset}, width ${style.outlineWidth}): no single backdrop to measure against`,
        );
      }
    }
    const bg = backdrop(behind);
    // The colour's alpha composites over the same backdrop.
    const painted: [number, number, number] = [
      tr * ta + bg[0] * (1 - ta),
      tg * ta + bg[1] * (1 - ta),
      tb * ta + bg[2] * (1 - ta),
    ];
    const a = luminance(painted);
    const b = luminance(bg);
    const [hi, lo] = a > b ? [a, b] : [b, a];
    return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
  }, property);
}
