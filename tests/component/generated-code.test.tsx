/**
 * `components/dashboard/generated-code` — what a developer reads when they
 * ask for a request as code (#362).
 *
 * Three promises, asserted off the DOM: a request the SDK can send is shown
 * as the call plus the one client setup it imports, with the package and
 * version beside them; a request it cannot send says why and hands over the
 * cURL command in the same place; and the two views are a keyboard-operable
 * tablist like every other in PayPal Emulator.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { GeneratedCode } from "@/components/dashboard/generated-code";

const CURL = "curl 'http://localhost:2999/api/paypal/v2/invoicing/invoices'";

describe("GeneratedCode", () => {
  it("shows an SDK call, its client setup and the version it assumes", () => {
    render(
      <GeneratedCode
        request={{
          method: "GET",
          path: "/v2/checkout/orders/ORD-1",
          headers: {},
        }}
        curl={CURL}
        idPrefix="t"
      />,
    );
    const panel = screen.getByRole("tabpanel", { name: "TypeScript SDK" });
    expect(panel.textContent).toContain("OrdersController.getOrder");
    expect(panel.textContent).toContain("@paypal/paypal-server-sdk@2.5.0");
    expect(
      screen.getByRole("button", { name: "Copy lib/paypal.ts" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Copy lib/get-order.ts" }),
    ).toBeTruthy();
    expect(panel.textContent).not.toContain(CURL);
  });

  it("falls back to cURL with the reason when the SDK has no method", () => {
    render(
      <GeneratedCode
        request={{
          method: "GET",
          path: "/v2/invoicing/invoices",
          headers: {},
        }}
        curl={CURL}
        idPrefix="t"
      />,
    );
    const panel = screen.getByRole("tabpanel", { name: "TypeScript SDK" });
    expect(panel.textContent).toContain(
      "has no method for GET /v2/invoicing/invoices",
    );
    expect(panel.textContent).toContain(CURL);
    expect(
      screen.getByRole("button", { name: "Copy the cURL command" }),
    ).toBeTruthy();
  });

  it("moves between the two views with the arrow keys", () => {
    render(
      <GeneratedCode
        request={{
          method: "GET",
          path: "/v2/checkout/orders/ORD-1",
          headers: {},
        }}
        curl={CURL}
        idPrefix="t"
      />,
    );
    const sdkTab = screen.getByRole("tab", { name: "TypeScript SDK" });
    expect(sdkTab.getAttribute("aria-selected")).toBe("true");
    sdkTab.focus();
    fireEvent.keyDown(sdkTab, { key: "ArrowRight" });
    const curlTab = screen.getByRole("tab", { name: "cURL" });
    expect(curlTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(curlTab);
    expect(
      screen.getByRole("tabpanel", { name: "cURL" }).textContent,
    ).toContain(CURL);
  });
});
