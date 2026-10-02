/**
 * `ApprovalChrome` (components/approval/approval-chrome.tsx): what the header
 * badge and the line under the card say about where the buyer approved.
 *
 * Only the emulator's own approval is a simulation. A real PayPal sandbox
 * return (an approved order or subscription, or a cancel landing) came back
 * from a buyer who signed in to a sandbox account at PayPal, and the chrome
 * used to call every one of them "Offline checkout" and "Simulated buyer
 * approval: no account, no money" (#671).
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ApprovalReturn } from "@/lib/approval-return";
import { ApprovalChrome } from "@/components/approval/approval-chrome";

function renderChrome(kind: ApprovalReturn["kind"]) {
  return render(
    <ApprovalChrome
      kind={kind}
      footerEnd={<a href="/dashboard">Back to Studio</a>}
    >
      <p>card body</p>
    </ApprovalChrome>,
  );
}

describe("ApprovalChrome", () => {
  it("frames the emulator's approval as an offline simulation", () => {
    const { container } = renderChrome("emulator");
    const text = container.textContent ?? "";

    expect(screen.getByText("Offline checkout")).toBeTruthy();
    expect(text).toContain("Simulated buyer approval: no account, no money.");
    expect(text).not.toMatch(/PayPal sandbox|PayPal's sandbox/);
    expect(screen.getByText("card body")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Studio" })).toBeTruthy();
  });

  it.each<ApprovalReturn["kind"]>([
    "real-order",
    "real-subscription",
    "real-cancelled",
  ])("names PayPal's sandbox, not a simulation, on a %s return", (kind) => {
    const { container } = renderChrome(kind);
    const text = container.textContent ?? "";

    expect(screen.getByText("PayPal sandbox")).toBeTruthy();
    expect(text).toContain(
      "Returned from PayPal's sandbox: no real money moved.",
    );
    expect(text).not.toMatch(/offline|simulated|no account/i);
    // House voice: a colon, never a dash, in anything the buyer reads.
    expect(text).not.toMatch(/[\u2013\u2014]/);
    expect(screen.getByText("card body")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Studio" })).toBeTruthy();
  });
});
