/**
 * `components/ui/pagination` — the clamping the URL bar can always break.
 *
 * `?page=` is user input on six tables, and the component is the only thing
 * standing between a typed number and the count line: `?page=0` must read as
 * page 1 rather than "-9–0 of 60", and `?page=999` must not claim to be
 * showing rows that are not on screen (#73 §2.7). None of this was testable
 * before the component project existed.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Pagination } from "@/components/ui/pagination";

const PAGES = { pageSize: 10, total: 60, basePath: "/dashboard/payments" };

/** The Prev/Next targets, as a reader of the DOM sees them. */
function pagerHrefs() {
  return {
    prev: screen.queryByRole("link", { name: "← Prev" })?.getAttribute("href"),
    next: screen.queryByRole("link", { name: "Next →" })?.getAttribute("href"),
  };
}

describe("Pagination", () => {
  it("names the range, the page and the total on a normal page", () => {
    render(<Pagination page={2} label="orders" {...PAGES} />);

    expect(screen.getByText("11 to 20 of 60 orders")).toBeTruthy();
    expect(screen.getByText("Page 2 of 6")).toBeTruthy();
    expect(pagerHrefs()).toEqual({
      prev: "/dashboard/payments?page=1",
      next: "/dashboard/payments?page=3",
    });
    expect(
      screen.getByRole("navigation", { name: "orders pagination" }),
    ).toBeTruthy();
  });

  it("clamps ?page=0 to the first page and disables Prev", () => {
    render(<Pagination page={0} label="orders" {...PAGES} />);

    expect(screen.getByText("1 to 10 of 60 orders")).toBeTruthy();
    expect(screen.getByText("Page 1 of 6")).toBeTruthy();
    // Prev is a span, not a link, so there is nothing to follow backwards.
    expect(pagerHrefs().prev).toBeUndefined();
    expect(screen.getByText("← Prev").getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(pagerHrefs().next).toBe("/dashboard/payments?page=2");
  });

  it("clamps a negative page the same way", () => {
    render(<Pagination page={-5} label="orders" {...PAGES} />);

    expect(screen.getByText("1 to 10 of 60 orders")).toBeTruthy();
    expect(screen.getByText("Page 1 of 6")).toBeTruthy();
  });

  it("clamps ?page=999 to the last page, and stops claiming a range", () => {
    render(<Pagination page={999} label="orders" {...PAGES} />);

    // The rows for page 6 are NOT on screen (the query asked for page 999),
    // so the count line names the total alone rather than "51–60 of 60".
    expect(screen.getByText("60 orders")).toBeTruthy();
    expect(screen.queryByText("51 to 60 of 60 orders")).toBeNull();
    expect(screen.getByText("Page 6 of 6")).toBeTruthy();
    expect(pagerHrefs().prev).toBe("/dashboard/payments?page=5");
    expect(pagerHrefs().next).toBeUndefined();
    expect(screen.getByText("Next →").getAttribute("aria-disabled")).toBe(
      "true",
    );
  });

  it("still names the range on the last real page", () => {
    render(<Pagination page={6} label="orders" {...PAGES} />);

    expect(screen.getByText("51 to 60 of 60 orders")).toBeTruthy();
    expect(pagerHrefs().next).toBeUndefined();
  });

  it("shows a bare zero and no pager when there is nothing to page", () => {
    render(
      <Pagination
        page={1}
        label="orders"
        pageSize={10}
        total={0}
        basePath="/dashboard/payments"
      />,
    );

    expect(screen.getByText("0 orders")).toBeTruthy();
    expect(screen.queryByText("← Prev")).toBeNull();
    expect(screen.queryByText(/^Page /)).toBeNull();
  });

  it("keeps the active filters in both page links", () => {
    render(
      <Pagination
        page={2}
        label="orders"
        {...PAGES}
        extraParams={{ status: "COMPLETED", q: "sarah chen" }}
      />,
    );

    expect(pagerHrefs()).toEqual({
      prev: "/dashboard/payments?status=COMPLETED&q=sarah+chen&page=1",
      next: "/dashboard/payments?status=COMPLETED&q=sarah+chen&page=3",
    });
  });

  it("appends the hint to the count line", () => {
    render(
      <Pagination
        page={1}
        label="orders"
        {...PAGES}
        hint="filtered by status"
      />,
    );

    expect(
      screen.getByText("1 to 10 of 60 orders · filtered by status"),
    ).toBeTruthy();
  });
});
