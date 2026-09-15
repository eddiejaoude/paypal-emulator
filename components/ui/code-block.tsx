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
// `relative` is what keeps the diff rows' sr-only announcements INSIDE this
// scroller. An absolutely positioned box is contained by its nearest
// positioned ancestor, and with none here each announcement was laid out
// against the page instead: measured on /dashboard/catalog with one field
// edited, the document's scrollHeight went from 870 to 1680 at 1280x720 and
// from 667 to 3680 at 375x667, and an announcement stayed at y=1679 while its
// own row scrolled to y=244. `relative` with no offsets moves nothing itself
// and puts the announcement back at its static position in its row (#413).
//
// Exported because it names the surface a diff row's tint is painted over,
// which is what the row's contrast is measured against.
export const CONTAINER =
  "relative overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 text-xs leading-relaxed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500";

interface DiffRowStyle {
  /** The row tint, painted over the container's own zinc-950. */
  bg: string;
  /** The gutter marker's colour. */
  gutter: string;
  /**
   * The gutter marker itself: what tells a SIGHTED reader "deleted" when
   * colour does not. It is aria-hidden in the render, so it would otherwise
   * be read as stray punctuation; `announcement` below is the half a screen
   * reader gets.
   */
  sym: string;
  /**
   * What a screen reader is told the row is, announced from an `sr-only`
   * span in front of the code: "Removed" or "Added", and null on a context
   * line, which stays unannounced.
   *
   * Text rather than `<del>` / `<ins>`, which carry the meaning natively
   * and do not say it: MDN's `<del>` page states that its presence "is not
   * announced by most screen reading technology in its default
   * configuration", and its remedy is `::before` / `::after` content, which
   * is this string in a place no test can read. Long version, with the
   * options table, on #413.
   */
  announcement: string | null;
  /**
   * Every class on the row's code, and the whole of it: the render puts this
   * string on the span and nothing else, so a row's paint lives in this
   * table alone and the contrast test walks it per row.
   *
   * Which is why none of the three carries `opacity-*`. A `del` row used to
   * dim its code to 70%, and that put the tokens a reader most needs under
   * the floor: `bg-red-950/40` over the container's zinc-950 composites to
   * #22090a, and dimmed against that, `keyword` (violet-400) measured
   * 3.79:1, `fn` (blue-400) 3.98:1, and `punct` and `comment` (zinc-400)
   * 4.05:1 — all short of the 4.5:1 body text has to clear (#402). Dropped
   * rather than brightened a shade, because clearing the floor at
   * opacity-70 would have meant recolouring three TOKEN_CLASS entries for
   * the one surface that dims them, and the dimming was never what carried
   * the row: the red tint and the gutter's `-` both stay. Undimmed, the
   * worst token on that composite is `keyword` at 6.65:1 and the best is
   * `number` and `literal` (amber-300) at 13.10:1.
   *
   * Those are palette numbers, from tests/unit/diff-row-contrast.test.ts.
   * Chromium, painting this component with the app's own CSS over a deleted
   * line carrying every token type, agrees: the row composites to #21090b
   * and `keyword` measures 6.65:1, `fn` 7.18:1, `punct` and `comment`
   * 7.23:1 against 7.21:1 predicted, the 0.02 being the 8-bit quantisation
   * of both the text (zinc-400 paints #9f9fa9) and the composite.
   */
  text: string;
}

/**
 * How a diff row paints, by line type: the row tint, the gutter marker that
 * says which half of the diff the line belongs to, the code itself, and what
 * a screen reader is told instead of that marker.
 *
 * One exported table rather than three ternaries inside the render, so the
 * contrast a reader actually gets is measurable without a DOM — the same
 * reason TOKEN_CLASS lives in lib/highlight rather than in this component
 * (tests/unit/diff-row-contrast.test.ts).
 */
export const DIFF_ROW: Record<LineType, DiffRowStyle> = {
  add: {
    bg: "bg-emerald-950/40",
    gutter: "text-emerald-500",
    sym: "+",
    announcement: "Added",
    text: "whitespace-pre",
  },
  del: {
    bg: "bg-red-950/40",
    gutter: "text-red-500",
    sym: "-",
    announcement: "Removed",
    text: "whitespace-pre",
  },
  // A context line is untinted, and its marker is a space: the gutter keeps
  // its column so every line's code starts at the same x. It is unchanged by
  // the edit, so it is announced as nothing at all.
  context: {
    bg: "",
    gutter: "text-zinc-700",
    sym: " ",
    announcement: null,
    text: "whitespace-pre",
  },
};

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
        const row = DIFF_ROW[line.type];
        return (
          <div key={i} className={`flex ${row.bg}`}>
            <span
              aria-hidden
              className={`w-5 shrink-0 select-none text-center ${row.gutter}`}
            >
              {row.sym}
            </span>
            {/* The row's state as TEXT, because that is the half the gutter
                marker cannot carry: it is aria-hidden, so without this a
                deleted line and an added line read as one run of code
                (#413). In front of the code span rather than inside its
                `whitespace-pre` run, so nothing here depends on how that
                run treats a clipped child.

                `select-none` for the same reason the gutter marker above
                wears it: the panel invites the reader to copy the block by
                hand, and without it a drag-select pasted "Removed:" and
                "Added:" in with the code. Chromium exposes the text as
                StaticText either way, so the announcement is unaffected.

                Out of flow, so it adds no row height, but NOT free of
                layout: `sr-only` is position:absolute, and it is
                `relative` on CONTAINER that keeps it inside this
                scroller. That comment has the measurement. */}
            {row.announcement !== null && (
              <span className="sr-only select-none">{`${row.announcement}: `}</span>
            )}
            <span className={row.text}>
              <LineTokens text={line.text} />
            </span>
          </div>
        );
      })}
    </div>
  );
}
