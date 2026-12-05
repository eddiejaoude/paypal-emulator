import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DOCS_SCREENSHOT_FRAME as F,
  DOCS_SCREENSHOT_SIZE as SIZE,
  DOCS_SCREENSHOT_VIEWPORT as VIEW,
} from "../../lib/docs-screenshots";

/**
 * The branded frame a raw capture is shown in: the `>_` mark and wordmark
 * (components/ui/icons.tsx, IconPayPalEmulatorMark), a window with the
 * route in its address bar, and the highlights drawn as a layer over the
 * capture. The capture itself is never painted on.
 *
 * Colors are the app's own Tailwind zinc and blue values, and the fonts are
 * the Geist files the app self-hosts, embedded so the frame page needs
 * nothing from the network.
 */

export type Box = { x: number; y: number; width: number; height: number };
export type PlacedHighlight = { box: Box; label: string };

const FONTS = resolve(__dirname, "../../node_modules/geist/dist/fonts");
const font = (file: string) =>
  readFileSync(resolve(FONTS, file)).toString("base64");

let fontCss: string | undefined;
function fonts(): string {
  fontCss ??= [
    `@font-face{font-family:Geist;src:url(data:font/woff2;base64,${font("geist-sans/Geist-Variable.woff2")}) format("woff2");font-weight:100 900}`,
    `@font-face{font-family:GeistMono;src:url(data:font/woff2;base64,${font("geist-mono/GeistMono-Variable.woff2")}) format("woff2");font-weight:100 900}`,
  ].join("");
  return fontCss;
}

const MARK =
  '<svg width="16" height="12" viewBox="0 0 14 10" fill="none" aria-hidden="true"><path d="M1 2l3.5 3L1 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M7 8h6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

/** Space between a highlighted element and its outline. */
const RING_PAD = 6;
/** Height of a label pill, and the gap between it and its outline. */
const LABEL_HEIGHT = 36;
const LABEL_GAP = 12;

const escape = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );

/** An outline around `box`, kept inside the capture. */
function ring(box: Box): Box {
  const x = Math.max(2, box.x - RING_PAD);
  const y = Math.max(2, box.y - RING_PAD);
  const right = Math.min(VIEW.width - 2, box.x + box.width + RING_PAD);
  const bottom = Math.min(VIEW.height - 2, box.y + box.height + RING_PAD);
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * A width no label of this many characters exceeds. Only the first render
 * uses it: the capture measures the rendered labels and renders again with
 * their real widths, which is what the placement below is judged on.
 */
const estimatedLabelWidth = (text: string) => 52 + 8 * text.length;

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

/**
 * Where each label goes, as CSS: below its outline when that is clear,
 * otherwise above it, and inside its top edge only when neither fits. Clear
 * means inside the capture and touching no other outline and no label
 * already placed, so two highlights side by side never stack their labels on
 * each other. A label hangs from its outline's left edge, or its right edge
 * when the outline sits in the right half, so it never runs off the capture.
 */
function labelPositions(rings: Box[], widths: number[]): string[] {
  const placed: Box[] = [];
  return rings.map((r, i) => {
    const width = widths[i]!;
    const fromRight = r.x + r.width / 2 > VIEW.width / 2;
    const x = fromRight ? r.x + r.width - width : r.x;
    const candidates = [
      r.y + r.height + LABEL_GAP,
      r.y - LABEL_GAP - LABEL_HEIGHT,
      r.y + LABEL_GAP,
    ]
      .map((y) => ({ x, y, width, height: LABEL_HEIGHT }))
      .filter((c) => c.y >= 8 && c.y + c.height <= VIEW.height - 8);
    const chosen = candidates.find(
      (c) =>
        !rings.some((other, j) => j !== i && overlaps(c, other)) &&
        !placed.some((p) => overlaps(c, p)),
    ) ??
      candidates[0] ?? { x, y: r.y + LABEL_GAP, width, height: LABEL_HEIGHT };
    placed.push(chosen);
    const horizontal = fromRight
      ? `right:${VIEW.width - (r.x + r.width)}px`
      : `left:${r.x}px`;
    return `top:${chosen.y}px;${horizontal}`;
  });
}

export function frameHtml(options: {
  capture: Buffer;
  title: string;
  address: string;
  highlights: PlacedHighlight[];
  /** Each label's rendered width; estimated when not yet measured. */
  labelWidths?: number[];
}): string {
  const rings = options.highlights.map((h) => ring(h.box));
  const holes = rings
    .map(
      (r) =>
        `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="12" fill="black"/>`,
    )
    .join("");
  const outlines = rings
    .map(
      (r) =>
        `<div class="ring" style="left:${r.x}px;top:${r.y}px;width:${r.width}px;height:${r.height}px"></div>`,
    )
    .join("");
  const positions = labelPositions(
    rings,
    options.labelWidths ??
      options.highlights.map((h) => estimatedLabelWidth(h.label)),
  );
  const labels = options.highlights
    .map(
      (h, i) =>
        `<div class="label" style="${positions[i]}"><span class="num">${i + 1}</span>${escape(h.label)}</div>`,
    )
    .join("");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
${fonts()}
*{box-sizing:border-box;margin:0}
html,body{background:transparent}
body{font-family:Geist,sans-serif;-webkit-font-smoothing:antialiased}
#frame{width:${SIZE.width}px;height:${SIZE.height}px;padding:${F.padTop}px ${F.padX}px ${F.padBottom}px;border-radius:16px;background:
  radial-gradient(900px 420px at 0% 0%,rgb(59 130 246/.22),transparent 60%),
  radial-gradient(700px 380px at 100% 100%,rgb(139 92 246/.16),transparent 60%),#09090b}
.brand{display:flex;align-items:center;gap:10px;height:${F.brandRow}px;margin-bottom:${F.brandGap}px;color:#f4f4f5}
.mark{display:flex;width:28px;height:28px;align-items:center;justify-content:center;border:1px solid #3f3f46;background:#18181b;border-radius:6px;color:#d4d4d8}
.word{font-weight:600;font-size:15px}
.chip{border:1px solid #3f3f46;background:#27272a;color:#a1a1aa;font-size:11px;font-weight:500;padding:2px 6px;border-radius:4px}
.title{margin-left:auto;color:#a1a1aa;font-size:13px}
.win{border:${F.border}px solid #3f3f46;border-radius:12px;overflow:hidden;background:#18181b;box-shadow:0 30px 80px -20px rgb(0 0 0/.8)}
.bar{display:flex;align-items:center;gap:7px;height:${F.windowBar + F.border}px;padding:0 14px;border-bottom:${F.border}px solid #27272a}
.dot{width:10px;height:10px;border-radius:50%;background:#3f3f46}
.url{margin-left:14px;flex:1;max-width:560px;height:22px;border-radius:6px;background:#09090b;border:1px solid #27272a;color:#a1a1aa;font:12px GeistMono,monospace;display:flex;align-items:center;padding:0 10px;white-space:nowrap;overflow:hidden}
.view{position:relative;width:${VIEW.width}px;height:${VIEW.height}px;overflow:hidden}
.view>img,.view>svg{position:absolute;inset:0;width:${VIEW.width}px;height:${VIEW.height}px}
.ring{position:absolute;border-radius:12px;border:2px solid #60a5fa;box-shadow:0 0 0 6px rgb(59 130 246/.28),0 0 32px rgb(59 130 246/.45)}
.label{position:absolute;display:flex;align-items:center;gap:8px;height:${LABEL_HEIGHT}px;white-space:nowrap;
  background:#2563eb;color:#fff;font-size:14px;font-weight:600;padding:0 12px 0 7px;border-radius:999px;box-shadow:0 8px 24px rgb(0 0 0/.5)}
.num{display:flex;width:22px;height:22px;align-items:center;justify-content:center;border-radius:50%;background:#fff;color:#1d4ed8;font-size:12px;font-weight:700}
</style></head><body><div id="frame">
<div class="brand"><span class="mark">${MARK}</span><span class="word">PayPal Emulator</span><span class="chip">Docs</span><span class="title">${escape(options.title)}</span></div>
<div class="win"><div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="url">${escape(options.address)}</span></div>
<div class="view"><img src="data:image/png;base64,${options.capture.toString("base64")}" alt="">
${
  rings.length
    ? `<svg viewBox="0 0 ${VIEW.width} ${VIEW.height}"><defs><mask id="spot"><rect width="${VIEW.width}" height="${VIEW.height}" fill="white"/>${holes}</mask></defs><rect width="${VIEW.width}" height="${VIEW.height}" fill="rgb(9 9 11 / 0.55)" mask="url(#spot)"/></svg>`
    : ""
}
${outlines}${labels}</div></div>
</div></body></html>`;
}
