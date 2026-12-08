/**
 * `components/approval/approve-buttons`: the buyer's choice is announced and
 * named (#865).
 *
 * Pressing approve or cancel swaps both buttons for a result card. Without a
 * focus target, the button that held focus is gone, focus falls to <body>,
 * and a screen reader says nothing. The approve button names what the buyer
 * approves, and a failed approval offers the reload its sentence asks for.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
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
}[] = [
  {
    kind: "order",
    approve: "Approve payment",
    approved: "Order approved",
    cancelled: "Checkout cancelled",
  },
  {
    kind: "subscription",
    approve: "Approve subscription",
    approved: "Subscription approved",
    cancelled: "Subscription not approved",
  },
  {
    kind: "plan-change",
    approve: "Approve plan change",
    approved: "Plan change approved",
    cancelled: "Plan change not approved",
  },
  {
    kind: "setup-token",
    approve: "Save payment method",
    approved: "Payment method approved",
    cancelled: "Payment method not saved",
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
      // The card is set after the action's await, outside the press's act, so
      // React commits it from a Scheduler task, and the effect that focuses
      // its heading runs after that commit, in a Scheduler task of its own.
      // findByRole resolves on the commit, and on a loaded machine the
      // effect's task can run after it has (#1511): wait for the focus too.
      await waitFor(() => expect(document.activeElement).toBe(heading));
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
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(within(alert).getByText("Order TOKEN-865 not found")).toBeTruthy();

    await userEvent.click(
      within(alert).getByRole("button", { name: "Reload page" }),
    );
    expect(reload).toHaveBeenCalledOnce();
  });

  // The action always sends a sentence on failure (app/actions/approval.ts),
  // so this pins only the fallback behind `??`: one non-order kind, to show
  // the sentence names what was approved rather than a hard-coded "order".
  it("boundary failure with no reason: the fallback sentence names the subscription", async () => {
    approveOrderAction.mockResolvedValueOnce({ success: false });
    renderButtons("subscription");
    await userEvent.click(
      screen.getByRole("button", { name: "Approve subscription" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "PayPal Emulator could not approve that subscription. Reload the page",
    );
  });

  it("boundary redirect: with a returnUrl the page navigates, and no result card renders or takes focus", async () => {
    const returnUrl = "http://localhost:3000/return?token=TOKEN-865&PayerID=X";
    approveOrderAction.mockResolvedValueOnce({ success: true, returnUrl });
    renderButtons("order");
    const approve = screen.getByRole("button", { name: "Approve payment" });
    // Every element that takes focus from the press on, in order.
    const focused: EventTarget[] = [];
    const record = (event: FocusEvent) => {
      if (event.target) focused.push(event.target);
    };
    document.addEventListener("focusin", record);
    try {
      await userEvent.click(approve);
      await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(returnUrl));
    } finally {
      document.removeEventListener("focusin", record);
    }

    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    // Nothing script-moved focus: the press put it on the button and nothing
    // took it after that. Whether it is still on the button is jsdom's call,
    // not the component's: since 31.0.0 jsdom moves focus off the button the
    // pending approval disables, at its next rendering update, as Chromium
    // does, and whether one falls inside that window is timing.
    expect(focused).toEqual([approve]);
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
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });
});
