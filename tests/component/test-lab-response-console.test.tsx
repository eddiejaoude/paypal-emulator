/**
 * `components/dashboard/test-lab/response-console` — the Test Lab's only
 * output surface.
 *
 * Four things it promises and nothing checked: the empty state says where a
 * response will appear, a refusal prints its reason, the status line names a
 * bodiless success as one (the file's own comment records 204 having read
 * "Error" beside a green status and a filled body), and the request body sits
 * behind a disclosure so the response is what you see first. The bodies
 * themselves now render through `JsonBlock` (#400), so this also covers the
 * disclosure actually producing the JSON it hides.
 *
 * And one per target (#1091): on the emulator the create response's approve
 * URL is not a chip, because the panel's in-place control is the approve
 * step and the chip was a new-tab route around it; on PayPal's sandbox the
 * chip still links PayPal's approve URL, the only route there is.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  ResponseConsole,
  type ConsoleEntry,
} from "@/components/dashboard/test-lab/response-console";

/** A capture the way the Test Lab reports one. */
const CAPTURED: ConsoleEntry = {
  from: "Capture order",
  result: {
    success: true,
    statusCode: 201,
    method: "POST",
    endpoint: "/v2/checkout/orders/ORD-1/capture",
    requestBody: { note_to_payer: "Thanks" },
    responseBody: {
      id: "CAP-1",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "42.00" },
      final_capture: true,
    },
  },
};

const console_ = () => screen.getByRole("region", { name: "Response" });
const requestToggle = () =>
  screen.getByRole("button", { name: /Request body/ });

describe("ResponseConsole", () => {
  it("says where a response will appear before there is one", () => {
    render(<ResponseConsole entry={null} target="emulator" />);

    expect(console_().textContent).toContain("Response will appear here");
    expect(console_().querySelector("pre")).toBeNull();
  });

  it("reports the call, its status and its body", () => {
    render(<ResponseConsole entry={CAPTURED} target="emulator" />);

    const text = console_().textContent ?? "";
    expect(text).toContain("Capture order");
    expect(text).toContain("POST");
    expect(text).toContain("/v2/checkout/orders/ORD-1/capture");
    expect(text).toContain("201 Created");
    expect(text).toContain('"status": "COMPLETED"');
  });

  it("keeps the request body behind a disclosure", () => {
    render(<ResponseConsole entry={CAPTURED} target="emulator" />);

    // The answer is what a developer came for; what they sent is one press
    // away, and until then it is not in the document at all.
    expect(console_().textContent).not.toContain("note_to_payer");
    expect(requestToggle().textContent).toContain("+");

    fireEvent.click(requestToggle());

    expect(console_().textContent).toContain('"note_to_payer": "Thanks"');
    expect(requestToggle().textContent).toContain("−");

    fireEvent.click(requestToggle());
    expect(console_().textContent).not.toContain("note_to_payer");
  });

  it("names both bodies, so two tab stops in a row are told apart", () => {
    render(<ResponseConsole entry={CAPTURED} target="emulator" />);

    // Each body is a focusable scroll region (#400). Back to back and
    // nameless, a keyboard user hears two helpings of raw JSON and cannot
    // tell which is the one they sent.
    expect(
      screen.getByRole("group", { name: "Response body" }).textContent,
    ).toContain('"status": "COMPLETED"');

    fireEvent.click(requestToggle());

    expect(
      screen.getByRole("group", { name: "Request body" }).textContent,
    ).toContain('"note_to_payer": "Thanks"');
  });

  it("prints a refusal's reason, and no body it does not have", () => {
    render(
      <ResponseConsole
        entry={{
          from: "Capture order",
          result: {
            success: false,
            error: "Enter a PayPal order id",
            method: "POST",
            endpoint: "/v2/checkout/orders/{id}/capture",
          },
        }}
        target="sandbox"
      />,
    );

    expect(console_().textContent).toContain("Enter a PayPal order id");
    expect(console_().textContent).toContain("Error");
    // No request and no response, so neither block is rendered.
    expect(console_().querySelector("pre")).toBeNull();
    expect(screen.queryByRole("button", { name: /Request body/ })).toBeNull();
  });

  it("names each status the way PayPal answers it", () => {
    // 204 is the boundary this ladder exists for: a bodiless success that the
    // old fallback labelled "Error" beside a green status line.
    for (const [statusCode, label] of [
      [200, "200 OK"],
      [201, "201 Created"],
      [202, "202 Accepted"],
      [204, "204 No Content"],
      [422, "422 Error"],
    ] as const) {
      const view = render(
        <ResponseConsole
          entry={{
            from: "Void authorization",
            result: {
              success: statusCode < 400,
              statusCode,
              method: "POST",
              endpoint: "/v2/payments/authorizations/AUTH-1/void",
            },
          }}
          target="emulator"
        />,
      );
      expect(console_().textContent, label).toContain(label);
      view.unmount();
    }
  });

  it("falls back to the success flag when the action reported no status", () => {
    // Not every Test Lab action is an HTTP call: the webhook senders report
    // success without a status code, and "OK" is what the console has to say.
    const view = render(
      <ResponseConsole
        entry={{
          from: "Send webhook",
          result: {
            success: true,
            method: "POST",
            endpoint: "/api/webhooks/paypal",
          },
        }}
        target="emulator"
      />,
    );
    expect(console_().textContent).toContain("OK");

    view.unmount();
    render(
      <ResponseConsole
        entry={{
          from: "Send webhook",
          result: {
            success: false,
            method: "POST",
            endpoint: "/api/webhooks/paypal",
          },
        }}
        target="emulator"
      />,
    );
    expect(console_().textContent).toContain("Error");
  });

  /** A create response the way sandboxCreateOrder/Subscription reports it. */
  const created = (
    meta: Record<string, string>,
    endpoint = "/v2/checkout/orders",
  ): ConsoleEntry => ({
    from: "Orders",
    result: {
      success: true,
      statusCode: 201,
      method: "POST",
      endpoint,
      meta,
    },
  });

  const newTabLinks = () =>
    Array.from(console_().querySelectorAll("a")).filter(
      (a) => a.getAttribute("target") === "_blank",
    );

  it.each([
    [
      "order",
      "/v2/checkout/orders",
      "ORD-1",
      {
        orderId: "ORD-1",
        approveUrl: "http://127.0.0.1:4000/api/mock/approve?token=ORD-1",
      },
    ],
    [
      "subscription",
      "/v1/billing/subscriptions",
      "I-SUB1",
      {
        subscriptionId: "I-SUB1",
        approveUrl: "http://127.0.0.1:4000/api/mock/approve?token=I-SUB1",
      },
    ],
  ])(
    "emulator: the %s create response keeps its id chip and opens nothing in a new tab",
    (_what, endpoint, id, meta) => {
      render(
        <ResponseConsole entry={created(meta, endpoint)} target="emulator" />,
      );

      // getByRole throws when the id chip is missing.
      screen.getByRole("link", { name: new RegExp(id) });
      expect(screen.queryByRole("link", { name: /approval page/ })).toBeNull();
      expect(console_().textContent).not.toContain("approveUrl");
      expect(newTabLinks()).toEqual([]);
    },
  );

  it("emulator: a create response whose only meta is the approve URL renders no empty chip strip", () => {
    const entry = created({
      approveUrl: "http://127.0.0.1:4000/api/mock/approve?token=ORD-2",
    });
    render(
      <ResponseConsole
        entry={{
          ...entry,
          result: { ...entry.result, requestBody: { intent: "CAPTURE" } },
        }}
        target="emulator"
      />,
    );

    // With every chip filtered out, the strip itself has to go too: the
    // status bar is followed directly by the request body disclosure, not by
    // an empty bordered row.
    const statusBar = screen.getByText("201 Created").parentElement;
    const next = statusBar?.nextElementSibling ?? null;
    expect(next?.contains(requestToggle())).toBe(true);
  });

  it("sandbox: the create response still links PayPal's approve URL in a new tab", () => {
    const href = "https://www.sandbox.paypal.com/checkoutnow?token=ORD-3";
    render(
      <ResponseConsole
        entry={created({ orderId: "ORD-3", approveUrl: href })}
        target="sandbox"
      />,
    );

    const approve = screen.getByRole("link", { name: /Open approval page/ });
    expect(approve.getAttribute("href")).toBe(href);
    expect(approve.getAttribute("target")).toBe("_blank");
    expect(approve.getAttribute("rel")).toBe("noopener noreferrer");
    expect(newTabLinks()).toEqual([approve]);
  });

  it("sandbox: an approve URL that is not http(s) prints as text, never a link", () => {
    render(
      <ResponseConsole
        entry={created({ orderId: "ORD-4", approveUrl: "javascript:alert(1)" })}
        target="sandbox"
      />,
    );

    expect(console_().textContent).toContain("javascript:alert(1)");
    expect(
      screen.queryByRole("link", { name: /Open approval page/ }),
    ).toBeNull();
    expect(newTabLinks()).toEqual([]);
  });
});
