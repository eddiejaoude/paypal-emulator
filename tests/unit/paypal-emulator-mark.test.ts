/**
 * PayPal Emulator has exactly one mark, and it is not a PayPal one.
 *
 * README's first callout says PayPal Emulator is "not affiliated with PayPal" and that
 * "PayPal and the PayPal logo are trademarks of PayPal, Inc.". Every surface
 * honoured that with a neutral `>_` terminal prompt except the setup wizard,
 * which drew a double-"P" monogram on a white tile — the first screen a new
 * developer saw was the one contradicting the disclaimer (#100).
 *
 * Two mechanical rules keep it from drifting back:
 *
 *   1. No P-shaped glyph in any SVG under app/, components/ or public/.
 *   2. The four surfaces that show a mark render `IconPayPalEmulatorMark`, rather than
 *      each inlining its own SVG — which is how they drifted apart.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const REPO = path.resolve(__dirname, "../..");

/** Where marks and icons live. `public/` is included for when it appears. */
const ROOTS = ["app", "components", "public"];

/** Every surface that renders the mark. Each must import the one component. */
const CONSUMERS = [
  "components/layout/sidebar.tsx",
  "app/setup/page.tsx",
  "app/page.tsx",
  "app/docs/layout.tsx",
];

const MARK_MODULE = "@/components/ui/icons";
const MARK = "IconPayPalEmulatorMark";

/**
 * The monogram this test exists to keep out, verbatim from
 * `app/setup/page.tsx:544-549` before the fix: a stem with a closed bowl,
 * drawn twice to make the interlocking double "P".
 */
const MONOGRAM_PATHS = [
  "M7 4h7a6 6 0 0 1 0 12H9l-2 8H4L7 4Z",
  "M10 10h4a3 3 0 0 1 0 6h-3l-1 4H7l3-10Z",
];

/**
 * A "P" is a bowl on a stem: run right, arc back to the same x on an equal
 * radius, close the letterform. Coordinates and radii are free, so a redrawn
 * or rescaled monogram is caught too — but the shape is specific enough that
 * nothing in PayPal Emulator's icon set draws it.
 *
 * Matched only against paths that PAINT AN AREA. Stroked outlines legitimately
 * arc back on themselves: the dashboard's "$" is two such arcs on a vertical
 * stem, and it is not a letter P.
 */
const P_SHAPED =
  /[hH][\d.]+\s*[aA]\s*([\d.]+)[\s,]+\1[\s,]+[\d.]+[\s,]+[01][\s,]+[01][\s,]+0[\s,]+-?[\d.]+/;

/** The bowl-on-a-stem run, plus the `Z` that closes the letterform. */
const isPShaped = (d: string) => P_SHAPED.test(d) && /[zZ]/.test(d);

/** Every .svg/.tsx under the scanned roots, repo-relative, sorted. */
const drawingFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(svg|tsx)$/.test(entry.name))
        out.push(path.relative(REPO, full));
    }
  };
  for (const root of ROOTS) {
    const dir = path.join(REPO, root);
    if (existsSync(dir)) walk(dir);
  }
  return out.sort();
};

type Painted = { file: string; d: string };

/**
 * The `d` of every area-painting `<path>` in the given files.
 *
 * A path paints an area when it carries a `fill` other than "none", or when it
 * names neither `fill` nor `stroke` — then it inherits, and SVG's initial fill
 * is solid black.
 */
const paintedPaths = (files: string[]): Painted[] => {
  const found: Painted[] = [];
  for (const file of files) {
    const source = readFileSync(path.join(REPO, file), "utf8");
    // `[^>]` spans newlines, so this catches JSX paths whose attributes are
    // spread over several lines — which is all of them.
    for (const [element] of source.matchAll(/<path\b[^>]*>/g)) {
      const d = /\bd="([^"]+)"/.exec(element)?.[1];
      if (!d) continue;
      const fill = /\bfill="([^"]+)"/.exec(element)?.[1];
      const stroked = /\bstroke="/.test(element);
      const paints = fill ? fill !== "none" : !stroked;
      if (paints) found.push({ file, d });
    }
  }
  return found;
};

describe("the PayPal Emulator mark", () => {
  const files = drawingFiles();

  it("finds the drawings to check", () => {
    // A broken walk, or a `<path>` regex that stopped matching, would make
    // every assertion below vacuously true.
    expect(files.length).toBeGreaterThan(20);
    expect(paintedPaths(files).length).toBeGreaterThan(0);
  });

  it("recognises the monogram it was written to keep out", () => {
    for (const d of MONOGRAM_PATHS) expect(isPShaped(d)).toBe(true);
  });

  it("does not mistake stroked arcs for letters", () => {
    // The dashboard's "$" — a stem with two arcs — and the mark's own `>_`.
    expect(
      isPShaped("M8 1v14M5 3.5h4.5a2.5 2.5 0 0 1 0 5H6a2.5 2.5 0 0 0 0 5H11"),
    ).toBe(false);
    expect(isPShaped("M1 2l3.5 3L1 8")).toBe(false);
    expect(isPShaped("M7 8h6")).toBe(false);
  });

  it("is the only mark: no P-shaped glyph in any SVG", () => {
    const offenders = paintedPaths(files)
      .filter(({ d }) => isPShaped(d))
      .map(({ file, d }) => `${file}: ${d}`);

    expect(
      offenders,
      `A filled path draws a letter "P". PayPal Emulator is not affiliated with PayPal ` +
        `(README's first callout), so its marks must not echo PayPal's logo. ` +
        `Use <${MARK} /> from "${MARK_MODULE}".\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });

  it.each(CONSUMERS)("%s renders IconPayPalEmulatorMark", (consumer) => {
    const source = readFileSync(path.join(REPO, consumer), "utf8");

    expect(
      source,
      `${consumer} must import ${MARK} from "${MARK_MODULE}" instead of ` +
        `inlining a mark — four inline copies is how the setup wizard drifted ` +
        `to a PayPal monogram unnoticed.`,
      // Matched as a named import from that module, alone or grouped: the
      // rail now takes three more icons from there (#146), and prettier
      // wraps a four-name import across lines.
    ).toMatch(
      new RegExp(
        `import\\s*\\{[^}]*\\b${MARK}\\b[^}]*\\}\\s*from\\s*"${MARK_MODULE}"`,
      ),
    );

    expect(source, `${consumer} imports ${MARK} but never renders it`).toMatch(
      new RegExp(`<${MARK}[\\s/>]`),
    );
  });
});
