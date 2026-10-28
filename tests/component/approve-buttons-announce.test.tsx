/**
 * `components/approval/approve-buttons`: the buyer's choice is announced and
 * named (#865).
 *
 * Pressing approve or cancel swaps both buttons for a result card. Without a
 * live region and a focus target, the button that held focus is gone, focus
 * falls to <body>, and a screen reader says nothing. The approve button names
 * what the buyer approves, and a failed approval offers the reload its
 * sentence asks for.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApproveButtons } from "@/components/approval/approve-buttons";

const { approveOrderAction } = vi.hoisted(() => ({
  approveOrderAction: vi.fn(),
}));
vi.mock("@/app/actions/approval", () => ({ approveOrderAction }));

const assign = vi.fn();
const reload = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, assign, reload },
  });
});

type Kind = "order" | "subscription" | "plan-change" | "setup-token";

const KINDS: {
  kind: Kind;
  approve: string;
  approved: string;
  cancelled: string;
  subject: string;
}[] = [
  {
    kind: "order",
    approve: "Approve payment",
    approved: "Order approved",
    cancelled: "Checkout cancelled",
    subject: "that order",
  },
  {
    kind: "subscription",
    approve: "Approve subscription",
    approved: "Subscription approved",
    cancelled: "Subscription not approved",
    subject: "that subscription",
  },
  {
    kind: "plan-change",
    approve: "Approve plan change",
    approved: "Plan change approved",
    cancelled: "Plan change not approved",
    subject: "that plan change",
  },
  {
    kind: "setup-token",
    approve: "Save payment method",
    approved: "Payment method approved",
    cancelled: "Payment method not saved",
    subject: "that payment method",
  },
];

function renderButtons(kind: Kind, cardTitleAs: "h1" | "h2" = "h1") {
  render(
    <ApproveButtons
      token="TOKEN-865"
      kind={kind}
      cardTitleAs={cardTitleAs}
      hasReturnUrl={false}
    />,
  );
}

describe("ApproveButtons names the choice and announces its result", () => {
  it.each(KINDS)(
    "happy path ($kind): the button reads $approve, and approving focuses the result heading in a status region",
    async ({ kind, approve, approved }) => {
      approveOrderAction.mockResolvedValueOnce({ success: true });
      renderButtons(kind);
      await userEvent.click(screen.getByRole("button", { name: approve }));

      const status = await screen.findByRole("status");
      const heading = within(status).getByRole("heading", {
        name: approved,
        level: 2,
      });
      expect(document.activeElement).toBe(heading);
      expect(screen.queryByRole("button")).toBeNull();
    },
  );

  it.each(KINDS)(
    "boundary cancel ($kind): with no cancelUrl and no opener, the cancelled heading takes focus",
    async ({ kind, cancelled }) => {
      renderButtons(kind);
      await userEvent.click(
        screen.getByRole("button", { name: "Cancel and return" }),
      );

      const status = await screen.findByRole("status");
      const heading = within(status).getByRole("heading", { name: cancelled });
      expect(document.activeElement).toBe(heading);
      expect(approveOrderAction).not.toHaveBeenCalled();
    },
  );

  it("boundary failure: a refused approval focuses the error title and offers a reload", async () => {
    approveOrderAction.mockResolvedValueOnce({
      success: false,
      error: "Order TOKEN-865 not found",
    });
    renderButtons("order");
    await userEvent.click(
      screen.getByRole("button", { name: "Approve payment" }),
    );

    const alert = await screen.findByRole("alert");
    const title = within(alert).getByRole("heading", {
      name: "Approval failed",
    });
    expect(document.activeElement).toBe(title);
    expect(within(alert).getByText("Order TOKEN-865 not found")).toBeTruthy();

    await userEvent.click(
      within(alert).getByRole("button", { name: "Reload page" }),
    );
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each(KINDS)(
    "boundary failure with no reason ($kind): the fallback sentence names $subject",
    async ({ kind, approve, subject }) => {
      approveOrderAction.mockResolvedValueOnce({ success: false });
      renderButtons(kind);
      await userEvent.click(screen.getByRole("button", { name: approve }));

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(
        `PayPal Emulator could not approve ${subject}. Reload the page`,
      );
      expect(
        within(alert).getByRole("button", { name: "Reload page" }),
      ).toBeTruthy();
    },
  );

  it("boundary redirect: with a returnUrl the page navigates, and no result card renders or takes focus", async () => {
    const returnUrl = "http://localhost:3000/return?token=TOKEN-865&PayerID=X";
    approveOrderAction.mockResolvedValueOnce({ success: true, returnUrl });
    renderButtons("order");
    const approve = screen.getByRole("button", { name: "Approve payment" });
    await userEvent.click(approve);

    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(returnUrl));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    // Focus stays where the press left it; nothing script-moved it.
    expect(document.activeElement).toBe(approve);
  });

  it("boundary overlay: under an h2 card title the result heading is an h3", async () => {
    approveOrderAction.mockResolvedValueOnce({ success: true });
    renderButtons("order", "h2");
    await userEvent.click(
      screen.getByRole("button", { name: "Approve payment" }),
    );

    const heading = await screen.findByRole("heading", {
      name: "Order approved",
    });
    expect(heading.tagName).toBe("H3");
    expect(document.activeElement).toBe(heading);
  });
});
