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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  type RenderResult,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import {
  advanceSubscriptionTo,
  cancelSubscriber,
  expireSubscription,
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
  advanceSubscriptionTo: vi.fn(),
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
  plans: [{ id: "P-PRO", name: "Pro", price: { amount: 20, currency: "USD" } }],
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

/**
 * A refresh nobody in this row asked for (the header's live listener, a
 * cancel in another tab) can remove the control that holds focus. Focus
 * stays in the row, on what it still has, and only when it was in the row.
 */
describe("subscriber row focus when a refresh removes its controls (#1096)", () => {
  // jsdom lays nothing out, and the Simulate menu closes itself when its
  // button has a zero rect, which reads as scrolled out of sight. Any
  // on-screen rect lets it open (simulate-menu.test.tsx holds the placing).
  let layout: { mockRestore: () => void };
  beforeEach(() => {
    layout = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ x: 600, y: 100, width: 80 }));
  });
  afterEach(() => layout.mockRestore());

  /** Opens the row's Simulate menu from the keyboard and returns its first item. */
  async function focusSimulateItem(): Promise<HTMLElement> {
    const user = userEvent.setup();
    screen.getByRole("button", { name: /Simulate/ }).focus();
    await user.keyboard("{ArrowDown}");
    const item = await screen.findByRole("menuitem", { name: /Renew now/ });
    await waitFor(() => expect(document.activeElement).toBe(item));
    return item;
  }

  async function refresh(
    view: RenderResult,
    overrides: Partial<ComponentProps<typeof SubscriberActions>>,
  ): Promise<void> {
    await act(async () => {
      view.rerender(row(overrides));
    });
  }

  it("hands focus from a Simulate item to the status when the row ends", async () => {
    const view = render(row());
    await focusSimulateItem();

    await refresh(view, { status: "CANCELLED" });

    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByText("cancelled"));
  });

  it.each([
    ["Suspend", "CANCELLED"],
    ["Cancel subscription", "CANCELLED"],
    ["Simulate", "EXPIRED"],
  ] as const)(
    "hands focus from %s to the status when the row turns %s",
    async (control, status) => {
      const view = render(row());
      screen.getByRole("button", { name: new RegExp(`^${control}`) }).focus();

      await refresh(view, { status });

      expect(document.activeElement).toBe(
        screen.getByText(status.toLowerCase()),
      );
    },
  );

  it("hands focus from the open cancel question to the status when the row ends", async () => {
    const user = userEvent.setup();
    const view = render(row());
    await user.click(
      screen.getByRole("button", { name: "Cancel subscription" }),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Keep" }),
    );

    await refresh(view, { status: "CANCELLED" });

    expect(document.activeElement).toBe(screen.getByText("cancelled"));
  });

  it("hands focus to the first control left when the row survives without the menu", async () => {
    const view = render(row());
    await focusSimulateItem();

    await refresh(view, { status: "SUSPENDED" });

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Reactivate" }),
    );
  });

  it("closes the menu to its button when a Simulate item goes and the button stays", async () => {
    const view = render(row());
    await focusSimulateItem();

    // The trial view of the same ACTIVE row: "Renew now" is gone, the menu
    // and its button are not. The menu closes the way Escape closes it.
    await refresh(view, { inTrial: true });

    expect(screen.queryByRole("menu")).toBeNull();
    const trigger = screen.getByRole("button", { name: /Simulate/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps the record through a blur that goes nowhere, the one Chrome fires during the removal", async () => {
    const view = render(row());
    const item = await focusSimulateItem();
    // jsdom fires nothing when it removes a focused node; Chrome fires a
    // focusout with no related target, which must not count as leaving.
    fireEvent.focusOut(item, { relatedTarget: null });
    await Promise.resolve();

    await refresh(view, { status: "CANCELLED" });

    expect(document.activeElement).toBe(screen.getByText("cancelled"));
  });

  it("leaves the row's own cancel to its destination, not to the Suspend still showing", async () => {
    const cancel = Promise.withResolvers<SubscriberActionResult>();
    vi.mocked(cancelSubscriber).mockReturnValueOnce(cancel.promise);
    const user = userEvent.setup();
    const view = render(row());
    await user.click(
      screen.getByRole("button", { name: "Cancel subscription" }),
    );
    await user.click(screen.getByRole("button", { name: "Yes, cancel" }));

    await act(async () => cancel.resolve({ success: true }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Yes, cancel" })).toBeNull(),
    );
    // Settled, but the refresh that turns the row CANCELLED has not landed:
    // the row still shows Suspend, on a subscription just cancelled.
    expect(document.activeElement).not.toBe(
      screen.getByRole("button", { name: "Suspend" }),
    );

    await refresh(view, { status: "CANCELLED" });

    expect(document.activeElement).toBe(screen.getByText("cancelled"));
  });

  it("leaves focus where the developer moved it when the row ends", async () => {
    const view = render(row());
    await focusSimulateItem();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    await refresh(view, { status: "CANCELLED" });

    expect(document.activeElement).toBe(elsewhere);
  });

  it("leaves focus on the page when the developer clicked away before the row ended", async () => {
    const view = render(row());
    const suspend = screen.getByRole("button", { name: "Suspend" });
    suspend.focus();
    // A click on empty page: focus goes to the body and Suspend stays.
    suspend.blur();
    expect(document.activeElement).toBe(document.body);
    // The click has long finished by the time a refresh arrives.
    await Promise.resolve();

    await refresh(view, { status: "CANCELLED" });

    expect(document.activeElement).toBe(document.body);
  });

  it("takes no focus when nothing in the row had it", async () => {
    const view = render(row());
    expect(document.activeElement).toBe(document.body);

    await refresh(view, { status: "CANCELLED" });

    expect(document.activeElement).toBe(document.body);
  });
});

/**
 * Advance to date… opens an inline date picker in the row, with the plan
 * picker's focus contract (#1182): the input takes focus, and Keep or
 * Escape hands it back to the Simulate button the picker came from.
 */
describe("the Advance to date… picker", () => {
  let layout: { mockRestore: () => void };
  beforeEach(() => {
    layout = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ x: 600, y: 100, width: 80 }));
  });
  afterEach(() => layout.mockRestore());

  /** Opens the picker from the keyboard: Simulate, down to the item, Enter. */
  async function openPicker(user: UserEvent): Promise<HTMLInputElement> {
    screen.getByRole("button", { name: /Simulate/ }).focus();
    await user.keyboard("{ArrowDown}");
    const item = await screen.findByRole("menuitem", {
      name: "Advance to date…",
    });
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(document.activeElement).toBe(item));
    await user.keyboard("{Enter}");
    const input = await screen.findByLabelText("Advance billing to");
    if (!(input instanceof HTMLInputElement)) throw new Error("no date input");
    return input;
  }

  it("happy path: focus moves to the date, which starts at the next charge date", async () => {
    render(row({ nextChargeDate: "2026-11-01" }));
    const input = await openPicker(userEvent.setup());
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.type).toBe("date");
    expect(input.value).toBe("2026-11-01");
    expect(input.min).toBe("2026-11-01");
  });

  it.each([
    ["Escape", (user: UserEvent) => user.keyboard("{Escape}")],
    [
      "Keep",
      (user: UserEvent) =>
        user.click(screen.getByRole("button", { name: "Keep" })),
    ],
  ])(
    "boundary: %s closes it, bills nothing and returns focus to Simulate",
    async (_name, dismiss) => {
      const user = userEvent.setup();
      render(row({ nextChargeDate: "2026-11-01" }));
      const input = await openPicker(user);
      await waitFor(() => expect(document.activeElement).toBe(input));
      await dismiss(user);

      expect(screen.queryByLabelText("Advance billing to")).toBeNull();
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: /Simulate/ }),
        ),
      );
      expect(advanceSubscriptionTo).not.toHaveBeenCalled();
    },
  );

  it("happy path: Advance bills to the chosen date and reports how far", async () => {
    vi.mocked(advanceSubscriptionTo).mockResolvedValueOnce({
      success: true,
      firedEvent: "PAYMENT.SALE.COMPLETED",
      nextBillingDate: "2027-03-01",
      cyclesBilled: 4,
      billedThrough: "2027-02-01",
    });
    const user = userEvent.setup();
    render(row({ nextChargeDate: "2026-11-01" }));
    const input = await openPicker(user);
    fireEvent.change(input, { target: { value: "2027-02-15" } });
    await user.click(screen.getByRole("button", { name: "Advance" }));

    expect(advanceSubscriptionTo).toHaveBeenCalledWith("I-FOCUS", "2027-02-15");
    expect(
      await screen.findByText(/4 renewals billed through 2027-02-01/),
    ).toBeTruthy();
    // The toast commits on its own, at default priority. The picker closes
    // in the transition that ends pending, which React renders outside act
    // in 5 ms Scheduler slices: under load a slice runs out between the two
    // commits, and the toast is on screen while the picker is still open
    // (#1510).
    await waitFor(() =>
      expect(screen.queryByLabelText("Advance billing to")).toBeNull(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /Simulate/ }),
      ),
    );
  });
});

/**
 * Expire term is terminal like Cancel subscription (the subscription becomes
 * EXPIRED and cannot be reactivated), so it asks first, in the same row
 * confirm (#975): the question, Keep focused, Yes, expire. Keep and Escape
 * hand focus back to the Simulate button the item came from.
 */
describe("Expire term asks first (#975)", () => {
  let layout: { mockRestore: () => void };
  beforeEach(() => {
    layout = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ x: 600, y: 100, width: 80 }));
  });
  afterEach(() => layout.mockRestore());

  const QUESTION =
    "Expire the term? The subscription ends and cannot be reactivated.";

  async function askToExpire(user: UserEvent): Promise<HTMLElement> {
    await user.click(screen.getByRole("button", { name: /Simulate/ }));
    await user.click(
      await screen.findByRole("menuitem", { name: /Expire term/ }),
    );
    return screen.findByText(QUESTION);
  }

  it("happy path: the question opens with Keep focused, and nothing expires yet", async () => {
    const user = userEvent.setup();
    render(row());

    const question = await askToExpire(user);

    const keep = screen.getByRole("button", { name: "Keep" });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    for (const name of ["Keep", "Yes, expire"]) {
      expect(
        screen.getByRole("button", { name }).getAttribute("aria-describedby"),
      ).toBe(question.id);
    }
    expect(expireSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ["Escape", (user: UserEvent) => user.keyboard("{Escape}")],
    [
      "Keep",
      (user: UserEvent) =>
        user.click(screen.getByRole("button", { name: "Keep" })),
    ],
  ])(
    "boundary: %s backs out, expires nothing and returns focus to Simulate",
    async (_name, dismiss) => {
      const user = userEvent.setup();
      render(row());
      await askToExpire(user);
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: "Keep" }),
        ),
      );

      await dismiss(user);

      expect(screen.queryByText(QUESTION)).toBeNull();
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: /Simulate/ }),
        ),
      );
      expect(expireSubscription).not.toHaveBeenCalled();
    },
  );

  it("happy path: Yes, expire ends the term, reports it, and lands on the status", async () => {
    vi.mocked(expireSubscription).mockResolvedValueOnce({
      success: true,
      firedEvent: "BILLING.SUBSCRIPTION.EXPIRED",
    });
    const user = userEvent.setup();
    const view = render(row());
    await askToExpire(user);

    await user.click(screen.getByRole("button", { name: "Yes, expire" }));

    expect(expireSubscription).toHaveBeenCalledExactlyOnceWith("I-FOCUS");
    await waitFor(() =>
      expect(
        screen.getByRole("status", { name: "Action updates" }).textContent,
      ).toContain("Term expired"),
    );
    await act(async () => {
      view.rerender(row({ status: "EXPIRED" }));
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByText("expired")),
    );
  });

  it("boundary: a refused expiry reports it and keeps the question, with the row usable", async () => {
    vi.mocked(expireSubscription).mockResolvedValueOnce({
      success: false,
      error: "PayPal Emulator could not expire I-FOCUS.",
    });
    const user = userEvent.setup();
    render(row());
    await askToExpire(user);

    await user.click(screen.getByRole("button", { name: "Yes, expire" }));

    await waitFor(() =>
      expect(
        screen.getByRole("alert", { name: "Action errors" }).textContent,
      ).toContain("PayPal Emulator could not expire I-FOCUS."),
    );
    expect(screen.getByText(QUESTION)).toBeTruthy();
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Yes, expire" })
          .matches(":disabled"),
      ).toBe(false),
    );
  });

  it("leaves Cancel subscription asking as before", async () => {
    const user = userEvent.setup();
    render(row());

    await user.click(
      screen.getByRole("button", { name: "Cancel subscription" }),
    );

    expect(
      screen.getByText("Cancel this subscription? It cannot be undone."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Yes, cancel" })).toBeTruthy();
    expect(cancelSubscriber).not.toHaveBeenCalled();
  });
});
