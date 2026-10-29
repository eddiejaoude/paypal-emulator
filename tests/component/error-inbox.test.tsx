/**
 * `ErrorInboxView` (components/dashboard/error-inbox.tsx): a group of
 * sandbox calls PayPal did not answer, or answered with a 5xx, links
 * PayPal's sandbox status page, whether or not the catalog explains the body
 * (#1033). A group's key holds its target and status, so the link is a fact
 * about every call in it rather than a guess about one.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ErrorInboxView } from "@/components/dashboard/error-inbox";
import { groupFailures, type InboxCall } from "@/lib/error-groups";
import { checkPayPalSandboxStatus } from "@/app/actions/paypal-status";

// "Check PayPal status" (#1192): mocked, so a render that called it would be
// caught. Nothing here may reach the network.
vi.mock("@/app/actions/paypal-status", () => ({
  checkPayPalSandboxStatus: vi.fn(),
}));

const CHECK_STATUS = { name: "Check PayPal status" };

const STATUS_LINK = "PayPal sandbox status (opens in a new tab)";

/** One recorded call through the proxy, failed as `over` says. */
function call(over: Partial<InboxCall>): InboxCall {
  return {
    id: "req-1",
    method: "POST",
    path: "/v2/checkout/orders",
    status: 503,
    target: "sandbox",
    createdAt: "2026-10-22T10:00:00.000Z",
    responseBody: "{}",
    resourceRefs: [],
    ...over,
  };
}

function inboxOf(over: Partial<InboxCall>) {
  render(<ErrorInboxView inbox={groupFailures([call(over)])} window={500} />);
}

describe("the error inbox links PayPal's sandbox status page (#1033)", () => {
  it.each([
    [
      "the catalog explains (INTERNAL_SERVICE_ERROR, 500)",
      500,
      JSON.stringify({ name: "INTERNAL_SERVICE_ERROR" }),
    ],
    ["no body names (a 502 gateway page)", 502, "<html>Bad Gateway</html>"],
    ["PayPal never answered (status 0)", 0, "fetch failed"],
  ])("for a sandbox group %s, in a new tab", (_, status, responseBody) => {
    inboxOf({ status, responseBody });

    const link = screen.getByRole("link", { name: STATUS_LINK });
    expect(link.getAttribute("href")).toBe(
      "https://www.paypal-status.com/product/sandbox",
    );
    expect(link.getAttribute("target")).toBe("_blank");
    // The button sits beside the link, once, and rendering it asks nothing.
    expect(screen.getAllByRole("button", CHECK_STATUS)).toHaveLength(1);
    expect(checkPayPalSandboxStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["sandbox", 422, JSON.stringify({ name: "UNPROCESSABLE_ENTITY" })],
    ["sandbox", 403, JSON.stringify({ name: "NOT_AUTHORIZED" })],
    ["emulator", 500, JSON.stringify({ name: "INTERNAL_SERVICE_ERROR" })],
    ["emulator", 0, "fetch failed"],
    ["cassette", 502, "<html>Bad Gateway</html>"],
  ])(
    "boundary: no link for a %s group answered %i",
    (target, status, responseBody) => {
      inboxOf({ target, status, responseBody });

      expect(screen.getByText("What this error means")).toBeTruthy();
      expect(screen.queryByRole("link", { name: STATUS_LINK })).toBeNull();
      expect(screen.queryByRole("button", CHECK_STATUS)).toBeNull();
    },
  );
});
