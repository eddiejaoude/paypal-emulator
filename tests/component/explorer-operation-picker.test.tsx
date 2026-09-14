/**
 * The API Explorer's operation picker.
 *
 * 102 operations behind one text field, so the picker IS discovery: an
 * operation it cannot surface is one a developer concludes PayPal does not
 * publish. The cases here are about what a query reaches, what the keyboard
 * can do without the caret leaving the field, and what a developer is told
 * when a query matches nothing.
 *
 * The rows are fixtures rather than the real catalog on purpose: this is
 * about the picker's behaviour on a set, and `tests/unit/explorer-catalog.test.ts`
 * is what holds the real set to its shape.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { OperationPicker } from "@/components/dashboard/explorer/operation-picker";
import { MODE_LABEL } from "@/lib/mode-copy";
import type {
  CatalogFamily,
  CatalogOperationSummary,
} from "@/lib/explorer/types";

const FAMILIES: CatalogFamily[] = [
  {
    key: "checkout_orders_v2",
    title: "Orders",
    version: "2.32",
    source: "openapi/checkout_orders_v2.json",
    docs: "https://developer.paypal.com/api/orders/v2",
  },
  {
    key: "invoicing_v2",
    title: "Invoices",
    version: "2.6",
    source: "openapi/invoicing_v2.json",
    docs: "https://developer.paypal.com/api/invoicing/v2",
  },
];

const OPERATIONS: CatalogOperationSummary[] = [
  {
    id: "POST /v2/checkout/orders",
    family: "checkout_orders_v2",
    method: "POST",
    path: "/v2/checkout/orders",
    summary: "Create order",
    tags: ["orders"],
    emulated: true,
  },
  {
    id: "GET /v2/checkout/orders/{id}",
    family: "checkout_orders_v2",
    method: "GET",
    path: "/v2/checkout/orders/{id}",
    summary: "Show order details",
    tags: ["orders"],
    emulated: true,
  },
  {
    id: "POST /v2/invoicing/invoices",
    family: "invoicing_v2",
    method: "POST",
    path: "/v2/invoicing/invoices",
    summary: "Create draft invoice",
    tags: ["invoices"],
    emulated: false,
  },
];

function picker(selectedId: string | null = null) {
  const onSelect = vi.fn();
  render(
    <OperationPicker
      operations={OPERATIONS}
      families={FAMILIES}
      selectedId={selectedId}
      onSelect={onSelect}
    />,
  );
  const search = screen.getByLabelText("Search operations");
  return { onSelect, search };
}

function optionTexts(): string[] {
  return screen.getAllByRole("option").map((one) => one.textContent ?? "");
}

describe("searching", () => {
  it("offers every operation before a query, grouped by its API", () => {
    const { search } = picker();
    fireEvent.focus(search);

    expect(screen.getAllByRole("option")).toHaveLength(OPERATIONS.length);
    const list = screen.getByRole("listbox", { name: "PayPal API operations" });
    expect(within(list).getByText("Orders")).toBeDefined();
    expect(within(list).getByText("Invoices")).toBeDefined();
    expect(
      screen.getByText(/3 operations, from PayPal's published API documents/),
    ).toBeDefined();
  });

  it("matches a summary, a path and a method, because all three are how a developer looks", () => {
    const { search } = picker();
    fireEvent.focus(search);

    fireEvent.change(search, { target: { value: "draft invoice" } });
    expect(optionTexts().join(" ")).toContain("/v2/invoicing/invoices");

    fireEvent.change(search, { target: { value: "/v2/checkout" } });
    expect(screen.getAllByRole("option")).toHaveLength(2);

    fireEvent.change(search, { target: { value: "get" } });
    expect(optionTexts().join(" ")).toContain("Show order details");
  });

  it("counts the matches for a sighted reader and announces them once", () => {
    const { search } = picker();
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "orders" } });

    expect(screen.getByText("2 of 3 operations match.")).toBeDefined();
    expect(screen.getByText("2 operations match")).toBeDefined();
  });

  it("says a query matched nothing rather than showing an empty list", () => {
    const { search } = picker();
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "zzzz" } });

    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(search.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(/No operation matches/)).toBeDefined();
  });

  it("marks the operations the emulator does not serve, in words", () => {
    const { search } = picker();
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "invoice" } });
    // Never colour alone: the row says it, in the one name the rest of the
    // page uses for that target (the loaded operation's chip and the Send
    // blocker both read it off MODE_LABEL).
    expect(optionTexts().join(" ")).toContain(
      `Needs the ${MODE_LABEL.sandbox}`,
    );
  });
});

describe("the keyboard", () => {
  it("moves a highlight the caret never leaves, and picks with Enter", () => {
    const { onSelect, search } = picker();
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "orders" } });

    expect(search.getAttribute("aria-activedescendant")).toBe(
      "explorer-operation-option-0",
    );

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(
      "explorer-operation-option-1",
    );
    // The end of the list is the end: it does not wrap onto a row the
    // developer cannot see moving.
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(
      "explorer-operation-option-1",
    );

    fireEvent.keyDown(search, { key: "ArrowUp" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("POST /v2/checkout/orders");
  });

  it("closes on Escape without picking anything", () => {
    const { onSelect, search } = picker();
    fireEvent.focus(search);
    expect(search.getAttribute("aria-expanded")).toBe("true");

    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.getAttribute("aria-expanded")).toBe("false");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("reopens a closed list on the first arrow rather than jumping a row", () => {
    const { search } = picker();
    fireEvent.focus(search);
    fireEvent.keyDown(search, { key: "Escape" });

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-expanded")).toBe("true");
    expect(search.getAttribute("aria-activedescendant")).toBe(
      "explorer-operation-option-0",
    );
  });

  it("does nothing on Enter with the list shut, so a form submit is not stolen", () => {
    const { onSelect, search } = picker();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("picking", () => {
  it("hands back the operation id a pointer chose", () => {
    const { onSelect, search } = picker();
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "draft invoice" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: /Create draft/ }));
    expect(onSelect).toHaveBeenCalledWith("POST /v2/invoicing/invoices");
  });

  it("says which operation is already selected", () => {
    const { search } = picker("POST /v2/checkout/orders");
    fireEvent.focus(search);
    const chosen = screen.getByRole("option", { name: /Create order/ });
    expect(chosen.textContent).toMatch(/Selected/);
  });
});

describe("rows the index and the family list disagree about", () => {
  it("keeps an operation whose family has no record, under its own key", () => {
    const orphan: CatalogOperationSummary = {
      id: "GET /v1/mystery",
      family: "not_in_the_family_list",
      method: "GET",
      path: "/v1/mystery",
      summary: "Mystery read",
      tags: [],
      emulated: true,
    };
    const onSelect = vi.fn();
    render(
      <OperationPicker
        operations={[...OPERATIONS, orphan]}
        families={FAMILIES}
        selectedId={null}
        onSelect={onSelect}
      />,
    );
    fireEvent.focus(screen.getByLabelText("Search operations"));
    // Listed, and grouped under the key the index gave it rather than dropped.
    expect(screen.getByRole("option", { name: /Mystery read/ })).toBeDefined();
    expect(screen.getByText("not_in_the_family_list")).toBeDefined();
  });

  it("marks a deprecated operation in the list", () => {
    const onSelect = vi.fn();
    render(
      <OperationPicker
        operations={[{ ...OPERATIONS[0]!, deprecated: true }]}
        families={FAMILIES}
        selectedId={null}
        onSelect={onSelect}
      />,
    );
    fireEvent.focus(screen.getByLabelText("Search operations"));
    expect(screen.getByText("Deprecated")).toBeDefined();
  });

  it("resets the highlight when the query changes", () => {
    const { onSelect, search } = picker();
    fireEvent.focus(search);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(
      "explorer-operation-option-1",
    );

    // A new query is a new list, so the highlight goes back to its top rather
    // than staying on a row that is now something else.
    fireEvent.change(search, { target: { value: "invoice" } });
    expect(search.getAttribute("aria-activedescendant")).toBe(
      "explorer-operation-option-0",
    );
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("POST /v2/invoicing/invoices");
  });

  it("announces nothing until there is a query to answer", () => {
    const { search } = picker();
    fireEvent.focus(search);
    expect(screen.queryByText(/operations match$/)).toBeNull();
  });

  it("closes when focus leaves the field", () => {
    const { search } = picker();
    fireEvent.focus(search);
    expect(search.getAttribute("aria-expanded")).toBe("true");
    fireEvent.blur(search);
    expect(search.getAttribute("aria-expanded")).toBe("false");
  });
});
