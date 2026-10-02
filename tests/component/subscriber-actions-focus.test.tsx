/**
 * `components/dashboard/subscriber-actions`: where focus lands once a
 * subscription action settles (#577).
 *
 * The press that sends the action unmounts or disables the control it came
 * from, so focus sits on the body until the settle hands it to the next
 * thing to do: the approval link after a plan change, the terminal status
 * after a cancel. The row disables only its own controls, though, so a
 * keyboard user can Tab on while the action runs, and a settle that takes
 * focus from there pulls them back into the row they left.
 */
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  cancelSubscriber,
  reviseSubscriber,
  type ReviseSubscriberResult,
  type SubscriberActionResult,
} from "@/app/actions/subscription";
import { SubscriberActions } from "@/components/dashboard/subscriber-actions";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("@/app/actions/subscription", () => ({
  approveSubscriber: vi.fn(),
  reviseSubscriber: vi.fn(),
  suspendSubscriber: vi.fn(),
  cancelSubscriber: vi.fn(),
  reactivateSubscriber: vi.fn(),
  fireRenewal: vi.fn(),
  advanceCycles: vi.fn(),
  failNextPayment: vi.fn(),
  endTrialNow: vi.fn(),
  startBillingNow: vi.fn(),
  expireSubscription: vi.fn(),
  refundLastPayment: vi.fn(),
  reverseLastPaymentByPayPal: vi.fn(),
}));

const baseProps = {
  subscriptionId: "I-FOCUS",
  status: "ACTIVE",
  planId: "P-BASIC",
  plans: [{ id: "P-PRO", name: "Pro", price: 20, currency: "USD" }],
  offline: true,
} satisfies ComponentProps<typeof SubscriberActions>;

function row(
  overrides: Partial<ComponentProps<typeof SubscriberActions>> = {},
) {
  return (
    <>
      <button type="button">Elsewhere</button>
      <ToastProvider>
        <SubscriberActions {...baseProps} {...overrides} />
      </ToastProvider>
    </>
  );
}

const APPROVE_URL = "https://www.sandbox.paypal.com/webapps/billing/approve";

beforeEach(() => vi.clearAllMocks());

async function requestPlanChange(
  result: Promise<ReviseSubscriberResult>,
): Promise<void> {
  vi.mocked(reviseSubscriber).mockReturnValueOnce(result);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Change plan" }));
  await user.click(screen.getByRole("button", { name: "Request change" }));
}

describe("subscriber action focus at settle (#577)", () => {
  it("hands focus to the approval link when nobody has moved it", async () => {
    render(row());
    await requestPlanChange(
      Promise.resolve({ success: true, approveUrl: APPROVE_URL }),
    );

    const approve = await screen.findByRole("link", { name: /Approve change/ });
    await waitFor(() => expect(document.activeElement).toBe(approve));
  });

  it("leaves focus where it went when a plan change lands", async () => {
    const revise = Promise.withResolvers<ReviseSubscriberResult>();
    render(row());
    await requestPlanChange(revise.promise);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    revise.resolve({ success: true, approveUrl: APPROVE_URL });

    await screen.findByRole("link", { name: /Approve change/ });
    // The link mounts in the settled commit, which can reach the DOM before
    // the effect that consumes the success destination runs (#743). Flush
    // it, so the assertion checks that effect's decision.
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });

  it("leaves focus where it went when a cancel lands", async () => {
    const cancel = Promise.withResolvers<SubscriberActionResult>();
    vi.mocked(cancelSubscriber).mockReturnValueOnce(cancel.promise);
    const user = userEvent.setup();
    const view = render(row());

    await user.click(
      screen.getByRole("button", { name: "Cancel subscription" }),
    );
    await user.click(screen.getByRole("button", { name: "Yes, cancel" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    cancel.resolve({ success: true });

    // The confirmation closing is the settle; the refreshed status is what
    // mounts the terminal span the success destination names.
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Yes, cancel" })).toBeNull(),
    );
    // The rerender has to be awaited (#720). The confirmation closes in its
    // own commit, before the transition that clears isPending has rendered.
    // On a busy machine that transition render can still be in progress
    // here, and React finishes it before the new props: a default-priority
    // update does not interrupt a transition. That render reads
    // useTransition's thenable, and a synchronous act stops flushing once a
    // render has read a promise and left work queued, so the CANCELLED props
    // never committed inside it and React warned that the act was not
    // awaited. An awaited act keeps flushing until nothing is queued.
    await act(async () => {
      view.rerender(row({ status: "CANCELLED" }));
    });

    expect(screen.getByText("cancelled")).toBeTruthy();
    expect(document.activeElement).toBe(elsewhere);
  });
});
