/**
 * `components/approval/approve-buttons` inside the dashboard overlay (#1022).
 *
 * In the overlay the URL already is /approve. A return_url or cancel_url that
 * the server found to be PayPal Emulator's own approval page (`returnsToPayPalEmulator`,
 * `cancelsToPayPalEmulator`, from lib/env.ts isPayPalEmulatorApprovalPage) must settle in
 * place, and the copy must say so rather than promise a redirect. An app's
 * own URL, a loopback /approve included, is still followed; and the
 * standalone page keeps following PayPal Emulator's own, because a workflow run's
 * buyer step reads the PayerID it carries.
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
const PAYPAL_EMULATOR_RETURN =
  "http://localhost:2999/approve?subscription_id=I-OVERLAY1&ba_token=BA-OVERLAY1&token=EC-OVERLAY1";
const PAYPAL_EMULATOR_CANCEL = "http://localhost:2999/approve?cancelled=1";

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, assign },
  });
});

function buttons(
  inOverlay: boolean,
  toPayPalEmulator: boolean,
  cancelUrl?: string,
) {
  return (
    <InRouteModal value={inOverlay}>
      <ApproveButtons
        token="I-OVERLAY1"
        kind="subscription"
        cardTitleAs={inOverlay ? "h2" : "h1"}
        hasReturnUrl
        cancelUrl={cancelUrl}
        returnsToPayPalEmulator={toPayPalEmulator}
        cancelsToPayPalEmulator={toPayPalEmulator}
      />
    </InRouteModal>
  );
}

async function press(name: string) {
  await userEvent.click(screen.getByRole("button", { name }));
}

describe("ApproveButtons and PayPal Emulator's own return leg", () => {
  it("settles approval in place inside the overlay, and says why", async () => {
    approveOrderAction.mockResolvedValueOnce({
      success: true,
      returnUrl: PAYPAL_EMULATOR_RETURN,
    });
    render(buttons(true, true));
    // No promise of a redirect that will not happen.
    expect(screen.queryByText(/Approving redirects/)).toBeNull();
    await press("Approve subscription");
    expect(await screen.findByText("Subscription approved")).toBeTruthy();
    expect(
      screen.getByText(/return_url is PayPal Emulator's own approval page/),
    ).toBeTruthy();
    expect(screen.queryByText(/would be redirected/)).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it("settles a cancel in place inside the overlay, and says why", async () => {
    render(buttons(true, true, PAYPAL_EMULATOR_CANCEL));
    await press("Cancel and return");
    expect(await screen.findByText("Subscription not approved")).toBeTruthy();
    expect(
      screen.getByText(/cancel_url is PayPal Emulator's own approval page/),
    ).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it("boundary: follows an app's loopback /approve inside the overlay", async () => {
    const app =
      "http://localhost:3000/approve?subscription_id=I-OVERLAY1&ba_token=BA-OVERLAY1&token=EC-OVERLAY1";
    approveOrderAction.mockResolvedValueOnce({ success: true, returnUrl: app });
    render(buttons(true, false));
    expect(screen.getByText(/Approving redirects/)).toBeTruthy();
    await press("Approve subscription");
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(app));
  });

  it("boundary: the standalone page follows PayPal Emulator's own return_url", async () => {
    approveOrderAction.mockResolvedValueOnce({
      success: true,
      returnUrl: PAYPAL_EMULATOR_RETURN,
    });
    render(buttons(false, true));
    expect(screen.getByText(/Approving redirects/)).toBeTruthy();
    await press("Approve subscription");
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith(PAYPAL_EMULATOR_RETURN),
    );
  });
});
