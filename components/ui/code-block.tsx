import { TOKEN_CLASS, tokenizeTs, type Token } from "@/lib/highlight";
import { diffLines, type LineType } from "@/lib/catalog/diff-lines";

/**
 * Tokens as coloured spans. Every code surface renders through this, so the
 * token→colour step exists once however the code was scanned.
 */
export function Highlighted({ tokens }: { tokens: readonly Token[] }) {
  return (
    <>
      {tokens.map((t, i) => (
        <span key={i} className={TOKEN_CLASS[t.type]}>
          {t.text}
        </span>
      ))}
    </>
  );
}

/** Syntax-highlighted spans for one line of code (never empty — keeps height). */
function LineTokens({ text }: { text: string }) {
  const tokens = tokenizeTs(text);
  if (tokens.length === 0) return <>{" "}</>;
  return <Highlighted tokens={tokens} />;
}

interface Props {
  code: string;
  /**
   * The previously-saved code. When provided and different from `code`, the
   * block renders a line diff (added/removed) instead of a plain listing —
   * showing exactly what Save would write.
   */
  prev?: string;
  /** Extra classes for the container (sizing, scroll). */
  className?: string;
}

// tabIndex 0 on the container (below): the block scrolls in both axes, and a
// scroll container that cannot take focus cannot be scrolled from the
// keyboard at all — the catalog page's committed-file view is exactly that
// (axe: scrollable-region-focusable, serious).
//
// Exported because it names the surface a diff row's tint is painted over,
// which is what the row's contrast is measured against.
export const CONTAINER =
  "overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 text-xs leading-relaxed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500";

interface DiffRowStyle {
  /** The row tint, painted over the container's own zinc-950. */
  bg: string;
  /** The gutter marker's colour. */
  gutter: string;
  /** The gutter marker itself — what says "deleted" when colour does not. */
  sym: string;
}

/**
 * How a diff row paints, by line type: the row tint, and the gutter marker
 * that says which half of the diff the line belongs to.
 *
 * One exported table rather than three ternaries inside the render, so the
 * contrast a reader actually gets is measurable without a DOM — the same
 * reason TOKEN_CLASS lives in lib/highlight rather than in this component
 * (tests/unit/diff-row-contrast.test.ts).
 */
export const DIFF_ROW: Record<LineType, DiffRowStyle> = {
  add: { bg: "bg-emerald-950/40", gutter: "text-emerald-500", sym: "+" },
  del: { bg: "bg-red-950/40", gutter: "text-red-500", sym: "-" },
  // A context line is untinted, and its marker is a space: the gutter keeps
  // its column so every line's code starts at the same x.
  context: { bg: "", gutter: "text-zinc-700", sym: " " },
};

/**
 * A diff row's code, at full opacity on every line type.
 *
 * A `del` row used to carry `opacity-70`, which put the tokens a reader most
 * needs under the floor: `bg-red-950/40` over the container's zinc-950
 * composites to #22090a, and dimmed to 70% against that, `keyword`
 * (violet-400) measured 3.79:1, `fn` (blue-400) 3.98:1, and `punct` and
 * `comment` (zinc-400) 4.05:1 — all short of the 4.5:1 body text has to
 * clear (#402). Dropped rather than brightened a shade, because clearing the
 * floor at opacity-70 would have meant recolouring three TOKEN_CLASS entries
 * for the one surface that dims them, and the dimming is not what carries the
 * row: the red tint and the gutter's `-` both stay. Undimmed, the worst
 * token on that composite measures 6.65:1 and the best 13.10:1.
 *
 * Those are palette numbers, from tests/unit/diff-row-contrast.test.ts. In
 * Chromium, painting this component with the app's own CSS, the row
 * composites one rounding step away at #21090b and the worst token on a
 * rendered deleted row measures 7.23:1.
 */
export const DIFF_TEXT = "whitespace-pre";

/**
 * Syntax-highlighted code block. Pass `prev` to show unsaved edits as a diff.
 * Dependency-free — highlighting is local (lib/highlight), diffing too
 * (lib/catalog/diff-lines).
 */
export function CodeBlock({ code, prev, className = "" }: Props) {
  const isDiff = prev != null && prev !== code;

  if (!isDiff) {
    return (
      <pre tabIndex={0} className={`${CONTAINER} p-4 ${className}`}>
        <code className="font-mono">
          <Highlighted tokens={tokenizeTs(code)} />
        </code>
      </pre>
    );
  }

  const lines = diffLines(prev, code);
  return (
    <div tabIndex={0} className={`${CONTAINER} p-2 font-mono ${className}`}>
      {lines.map((line, i) => {
        const { bg, gutter, sym } = DIFF_ROW[line.type];
        return (
          <div key={i} className={`flex ${bg}`}>
            <span
              aria-hidden
              className={`w-5 shrink-0 select-none text-center ${gutter}`}
            >
              {sym}
            </span>
            <span className={DIFF_TEXT}>
              <LineTokens text={line.text} />
            </span>
          </div>
        );
      })}
    </div>
  );
}
