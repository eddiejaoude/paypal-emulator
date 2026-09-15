/**
 * `components/ui/code-block` — what a diff row tells a screen reader (#413).
 *
 * The row's visual state is a tint plus a gutter marker, and the marker is
 * `aria-hidden` so it is not read as stray punctuation. That left the state
 * carried by colour alone: a deleted line and an added line came out of the
 * accessibility tree as the same node with different code in it, measured on
 * `/dashboard/catalog` with one field edited.
 *
 * So what is asserted here is the TEXT AN ASSISTIVE TECHNOLOGY GETS — the row
 * with every aria-hidden subtree removed — and never a class name. A test
 * that asserted `sr-only` was on the span would pass just as happily with the
 * span empty, or announced as "Deleted" on the added row.
 *
 * The contrast half of the same table is tests/unit/diff-row-contrast.test.ts,
 * which needs no DOM; this needs one, because the question is what the render
 * puts on the row.
 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { CodeBlock, DIFF_ROW } from "@/components/ui/code-block";

/** One line of the committed file, edited: one del row and one add row. */
const SAVED = `export default defineCatalog({
  products: {
    "studio-pro": { name: "Studio Pro" },
  },
});`;
const EDITED = SAVED.replace("Studio Pro", "Studio Pro Edited");

/**
 * The text an assistive technology reads from `element`: its text with every
 * aria-hidden subtree dropped, which is what removes the gutter marker.
 */
function announcedText(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const hidden of clone.querySelectorAll("[aria-hidden]")) hidden.remove();
  return clone.textContent ?? "";
}

/** The rows of a rendered diff, in document order. */
function diffRows(code: string, prev: string): Element[] {
  const { container } = render(<CodeBlock code={code} prev={prev} />);
  const block = container.firstElementChild;
  if (block === null) throw new Error("CodeBlock rendered nothing");
  return [...block.children];
}

describe("a diff row's state, as a screen reader gets it", () => {
  it("announces a deleted line as removed and an added line as added", () => {
    const rows = diffRows(EDITED, SAVED).map(announcedText);

    expect(rows).toContain(
      'Removed:     "studio-pro": { name: "Studio Pro" },',
    );
    expect(rows).toContain(
      'Added:     "studio-pro": { name: "Studio Pro Edited" },',
    );
  });

  it("boundary: a context line is announced as nothing at all", () => {
    // The unchanged lines. Announcing them too would be three quarters of
    // this file read as "Removed" or "Added", which is worse than silence:
    // the point of the prefix is that it separates the two halves.
    const unchanged = diffRows(EDITED, SAVED)
      .map(announcedText)
      .filter((text) => !/^(Removed|Added): /.test(text));

    expect(unchanged).toEqual([
      "export default defineCatalog({",
      "  products: {",
      "  },",
      "});",
    ]);
  });

  it("boundary: a listing with no previous version announces nothing", () => {
    // `prev` absent, or equal to `code`, renders a plain listing and not a
    // diff — there is no add or del to announce, and a listing that said
    // "Added" about every line of the committed file would be a lie.
    const { container } = render(<CodeBlock code={SAVED} />);

    expect(announcedText(container)).toBe(SAVED);
    expect(container.textContent).not.toContain("Added:");
  });

  it("the announcement is the table's, not a literal the render invented", () => {
    // DIFF_ROW is what tests/unit/diff-row-contrast.test.ts measures and
    // what this component renders from, so a row whose state was edited in
    // one place and not the other is caught here rather than on the page.
    expect(DIFF_ROW.del.announcement).toBe("Removed");
    expect(DIFF_ROW.add.announcement).toBe("Added");
    expect(DIFF_ROW.context.announcement).toBeNull();

    const rows = diffRows(EDITED, SAVED).map(announcedText);
    for (const type of ["del", "add"] as const) {
      const announcement = DIFF_ROW[type].announcement;
      expect(
        rows.some((text) => text.startsWith(`${announcement}: `)),
        `no row is announced "${announcement}"`,
      ).toBe(true);
    }
  });
});
