/**
 * `components/dashboard/payment-actions` — which rows may press a money
 * button, and what a row says when none of them may.
 *
 * The gate that decides this is the server's. Every action in
 * `app/actions/order.ts` goes through `requireOrder`, which refuses outside
 * offline mode because the capture and authorization ids it sends are
 * derived from the order id (`lib/emulator/wire`) and address nothing at
 * PayPal. The table rendered the buttons anyway, so an order the recording
 * proxy watched pass through on the sandbox target (#326) carried a Refund
 * button whose only possible answer was that refusal (#335).
 *
 * Both halves are pinned here, because a fix in either direction alone is a
 * regression: nothing pressable while PayPal's sandbox is the target, and
 * the emulator's own lifecycle exactly as it was.
 *
 * The Server Actions are mocked: what is under test is which buttons the
 * component offers, not what any of them would do.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { PaymentActions } from "@/components/dashboard/payment-actions";
import { ToastProvider } from "@/components/ui/toast";
import type { Order, PaymentStatus } from "@/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/dashboard/payments",
}));
vi.mock("@/app/actions/order", () => ({
  captureOrderAction: vi.fn(),
  refundOrderAction: vi.fn(),
  settleCaptureAction: vi.fn(),
  authorizeOrderAction: vi.fn(),
  captureAuthorizationAction: vi.fn(),
  voidAuthorizationAction: vi.fn(),
}));

function renderActions(
  status: PaymentStatus,
  offline: boolean,
  intent: Order["intent"] = "CAPTURE",
) {
  return render(
    <ToastProvider>
      <PaymentActions
        paymentId="ORD-FAKE-9"
        status={status}
        intent={intent}
        amount={42}
        offline={offline}
      />
    </ToastProvider>,
  );
}

/**
 * Every state that offers something to press offline. Each one is a state an
 * observed order really reaches on the sandbox target: the proxy stores the
 * create, the capture and the authorize answers it forwards, and a buyer
 * approval return stores the order it fetched.
 */
const ACTIONABLE: Array<[PaymentStatus, Order["intent"]]> = [
  ["APPROVED", "CAPTURE"],
  ["APPROVED", "AUTHORIZE"],
  ["AUTHORIZED", "AUTHORIZE"],
  ["COMPLETED", "CAPTURE"],
  ["PARTIALLY_REFUNDED", "CAPTURE"],
  ["PENDING_SETTLEMENT", "CAPTURE"],
];

describe("an order row while PayPal's sandbox is the target", () => {
  it.each(ACTIONABLE)(
    "offers nothing to press on a %s order",
    (status, intent) => {
      renderActions(status, false, intent);

      // Not "the Refund button is gone": ANY button here is one the Server
      // Action refuses, and a disabled-looking one is still a click.
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      expect(screen.getByText("emulator only")).toBeTruthy();
    },
  );

  it("says why, in a sentence a screen reader reaches too", () => {
    renderActions("COMPLETED", false);

    // The visible words are the short answer; the sentence behind them names
    // the reason and where the refund actually happens. Both live in the
    // rendered text, so neither is hover-only.
    const cell = screen.getByText("emulator only").closest("span");
    expect(cell?.textContent).toMatch(/local emulator/);
    expect(cell?.textContent).toMatch(/PayPal account/);
    // Captured money is PayPal's to manage, so this row gets no server-side
    // next step. Asserted as an absence because "PayPal account" alone is
    // in both answers now, and would pass for the approved row's too.
    expect(cell?.textContent).not.toMatch(/from your server/);
  });

  it("points an approved order at the capture only its own server can make", () => {
    // The state the recording proxy stores an observed order in before the
    // developer's app captures it (#326). Nothing in the PayPal account
    // advances an approved order: the only thing that does is the Orders v2
    // call the developer's own server makes, which is the call that put this
    // row on the page. The intent picks the verb, as the offline buttons do.
    const capture = renderActions("APPROVED", false).container;
    expect(capture.textContent).toMatch(/Capture it from your server/);

    const authorize = renderActions("APPROVED", false, "AUTHORIZE").container;
    expect(authorize.textContent).toMatch(/Authorize it from your server/);
  });

  it("still says a pending order is waiting for its buyer", () => {
    // The buyer approves at PayPal, not in Studio, so this row's answer is
    // about the buyer rather than about the emulator.
    renderActions("PENDING", false);

    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByText("awaiting buyer")).toBeTruthy();
    expect(screen.queryByText("emulator only")).toBeNull();
  });

  it("leaves a refunded order the same dash it has offline", () => {
    // Terminal in both modes: naming the emulator here would imply that
    // switching target would give this row something to press.
    renderActions("REFUNDED", false);

    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByText("emulator only")).toBeNull();
  });
});

describe("the same order rows against the local emulator", () => {
  it("offers Refund on a completed capture", () => {
    renderActions("COMPLETED", true);

    expect(screen.getByRole("button", { name: "Refund" })).toBeTruthy();
    expect(screen.queryByText("emulator only")).toBeNull();
  });

  it("offers the intent's own next step on an approved order", () => {
    renderActions("APPROVED", true);
    expect(screen.getByRole("button", { name: "Capture" })).toBeTruthy();

    renderActions("APPROVED", true, "AUTHORIZE");
    expect(screen.getByRole("button", { name: "Authorize" })).toBeTruthy();
  });

  it("sends a pending order to buyer approval", () => {
    renderActions("PENDING", true);

    expect(screen.getByRole("button", { name: "Approve →" })).toBeTruthy();
  });

  it("offers eCheck settlement on a pending capture", () => {
    renderActions("PENDING_SETTLEMENT", true);

    expect(screen.getByRole("button", { name: "Settle" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Fail settlement" }),
    ).toBeTruthy();
  });
});
