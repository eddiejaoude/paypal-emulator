/**
 * The object pages' `?tab=` (#1223) and the id helpers the object
 * inspector, the command palette and the API Explorer share.
 */
import { describe, expect, it } from "vitest";
import { RESOURCE_TABS, selectedTab, tabLinks } from "@/lib/object-tabs";
import {
  explorerOperationHref,
  inspectHref,
  isInspectableId,
} from "@/lib/inspect-id";

describe("selectedTab", () => {
  it("opens the tab ?tab= names when the page has it", () => {
    expect(selectedTab("json", RESOURCE_TABS)).toBe("json");
    expect(selectedTab("events", RESOURCE_TABS)).toBe("events");
    // The first value of a repeated parameter wins.
    expect(selectedTab(["logs", "json"], RESOURCE_TABS)).toBe("logs");
  });

  it("keeps Overview the default, so every older link lands where it did", () => {
    expect(selectedTab(undefined, RESOURCE_TABS)).toBe("overview");
    expect(selectedTab("", RESOURCE_TABS)).toBe("overview");
    expect(selectedTab("nope", RESOURCE_TABS)).toBe("overview");
    // A tab another page has is not this page's.
    expect(selectedTab("json", ["overview", "logs", "events"] as const)).toBe(
      "overview",
    );
  });
});

describe("tabLinks", () => {
  it("makes Overview the bare URL and names every tab", () => {
    expect(tabLinks("/dashboard/invoices/INV2-1", RESOURCE_TABS)).toEqual([
      { id: "overview", label: "Overview", href: "/dashboard/invoices/INV2-1" },
      {
        id: "json",
        label: "Resource JSON (as your app receives it)",
        href: "/dashboard/invoices/INV2-1?tab=json",
      },
      {
        id: "logs",
        label: "Logs",
        href: "/dashboard/invoices/INV2-1?tab=logs",
      },
      {
        id: "events",
        label: "Events",
        href: "/dashboard/invoices/INV2-1?tab=events",
      },
    ]);
  });
});

describe("isInspectableId", () => {
  it("admits PayPal's ids", () => {
    for (const id of [
      "ORD-TEST01",
      "3XK90127TN364715T",
      "I-TEST00SUB01",
      "WH-58D329510W468432D-8HN650336L201105X",
      "a_b",
      "A".repeat(128),
    ]) {
      expect(isInspectableId(id), id).toBe(true);
    }
  });

  it("refuses anything else", () => {
    for (const id of ["", "../x", "a/b", "a b", "a%2Fb", "A".repeat(129)]) {
      expect(isInspectableId(id), id).toBe(false);
    }
  });
});

describe("links", () => {
  it("opens the inspector and an Explorer operation with only the id", () => {
    expect(inspectHref("ORD-1")).toBe("/dashboard/inspect/ORD-1");
    const href = new URL(
      explorerOperationHref("GET /v2/checkout/orders/{id}", "ORD-1"),
      "http://localhost",
    );
    expect(href.pathname).toBe("/dashboard/explorer");
    expect(Object.fromEntries(href.searchParams)).toEqual({
      op: "GET /v2/checkout/orders/{id}",
      id: "ORD-1",
    });
  });
});
