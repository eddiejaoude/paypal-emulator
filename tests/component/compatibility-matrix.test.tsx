/**
 * The compatibility matrix as a reader meets it on /docs/compatibility
 * (#725). The evidence prose in lib/emulator/compatibility-matrix.ts marks
 * field names, pointers and values with Markdown backticks, and the page
 * printed every one of them as text. tests/unit/emulator-compatibility-
 * matrix.test.ts holds the module's cells to that rule; this file holds the
 * component that renders them, which is where a cell printed as one plain
 * string would bring every backtick back.
 */
import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { CompatibilityMatrix } from "@/components/docs/compatibility-matrix";

describe("the rendered compatibility matrix", () => {
  it("shows no backtick in any cell of any table", () => {
    const { container } = render(<CompatibilityMatrix />);
    const cells = [...container.querySelectorAll("td")];
    // Guards the check below against passing on a table that rendered nothing.
    expect(cells.length).toBeGreaterThan(0);
    const literal = cells
      .map((cell) => cell.textContent ?? "")
      .filter((text) => text.includes("`"));
    expect(literal).toEqual([]);
  });

  it("renders a span the evidence marks with backticks as code", () => {
    render(<CompatibilityMatrix />);
    const row = screen
      .getByRole("rowheader", {
        name: "PATCH /v2/checkout/orders/{id}/trackers/{tracker}",
      })
      .closest("tr");
    expect(row).not.toBeNull();
    if (row === null) return;
    // The sandbox cell's "A `replace` of `/notify_payer` ..." from #725. The
    // row's evidence names the pointer more than once, so every match counts:
    // a cell printed as one plain string matches none and fails the query.
    const spans = within(row).getAllByText("/notify_payer");
    expect(spans.map((span) => span.tagName)).toEqual(spans.map(() => "CODE"));
  });
});
