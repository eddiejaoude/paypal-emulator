/**
 * `components/approval/approve-buttons` inside the dashboard overlay (#1022).
 *
 * In the overlay the URL already is /approve. A return_url naming that same
 * page (Studio's own, which the Test Lab's subscriptions send) must settle in
 * place: following it is a hard navigation that drops the page beneath. The
 * standalone page keeps following it, because a workflow run's buyer step
 * reads the PayerID it carries.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApproveButtons } from "@/components/approval/approve-buttons";
import { InRouteModal } from "@/components/ui/route-modal";

const { approveOrderAction } = vi.hoisted(() => ({
  approveOrderAction: vi.fn(),
}));
vi.mock("@/app/actions/approval", () => ({ approveOrderAction }));

const assign = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/approve?token=I-OVERLAY1");
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, assign },
  });
});

function buttons(inOverlay: boolean) {
  return (
    <InRouteModal value={inOverlay}>
      <ApproveButtons token="I-OVERLAY1" kind="subscription" hasReturnUrl />
    </InRouteModal>
  );
}

describe("ApproveButtons and a return_url that is this page", () => {
  it("settles in place inside the overlay", async () => {
    approveOrderAction.mockResolvedValueOnce({
      success: true,
      // Studio's origin as lib/env.ts names it, not the host the page is on.
      returnUrl:
        "http://127.0.0.1:2999/approve?token=I-OVERLAY1&PayerID=MOCKPAYER123",
    });
    render(buttons(true));
    await userEvent.click(
      screen.getByRole("button", { name: "Approve payment" }),
    );
    expect(await screen.findByText("Subscription approved")).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it("boundary: still follows an app's return_url inside the overlay", async () => {
    approveOrderAction.mockResolvedValueOnce({
      success: true,
      returnUrl: "https://shop.example.com/return?token=I-OVERLAY1",
    });
    render(buttons(true));
    await userEvent.click(
      screen.getByRole("button", { name: "Approve payment" }),
    );
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        "https://shop.example.com/return?token=I-OVERLAY1",
      ),
    );
  });

  it("boundary: the standalone page follows Studio's own return_url", async () => {
    const own = `${window.location.origin}/approve?token=I-OVERLAY1&PayerID=MOCKPAYER123`;
    approveOrderAction.mockResolvedValueOnce({ success: true, returnUrl: own });
    render(buttons(false));
    await userEvent.click(
      screen.getByRole("button", { name: "Approve payment" }),
    );
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(own));
  });
});
