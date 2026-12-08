import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  acceptClaim,
  adjudicateDispute,
  escalateDispute,
  makeDisputeOffer,
  provideDisputeEvidence,
  sendDisputeMessage,
  type DisputeActionResult,
} from "@/app/actions/dispute";
import { DisputeActions } from "@/components/dashboard/dispute-actions";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("@/app/actions/dispute", () => ({
  acceptClaim: vi.fn(),
  acceptDisputeOffer: vi.fn(),
  adjudicateDispute: vi.fn(),
  escalateDispute: vi.fn(),
  makeDisputeOffer: vi.fn(),
  provideDisputeEvidence: vi.fn(),
  sendDisputeMessage: vi.fn(),
}));

const baseProps = {
  disputeId: "PP-D-FOCUS",
  resolved: false,
  stage: "INQUIRY",
  awaitingSeller: true,
  offerPending: false,
  amount: 42,
} satisfies ComponentProps<typeof DisputeActions>;

function actions(
  overrides: Partial<ComponentProps<typeof DisputeActions>> = {},
) {
  return (
    <ToastProvider>
      <DisputeActions {...baseProps} {...overrides} />
    </ToastProvider>
  );
}

function renderActions(
  overrides: Partial<ComponentProps<typeof DisputeActions>> = {},
) {
  return render(actions(overrides));
}

beforeEach(() => vi.clearAllMocks());

async function focusMoves(act: () => Promise<void>): Promise<Element[]> {
  const moves: Element[] = [];
  const record = (event: Event) => moves.push(event.target as Element);
  document.addEventListener("focusin", record);
  try {
    await act();
  } finally {
    document.removeEventListener("focusin", record);
  }
  return moves;
}

const forms = [
  {
    name: "message",
    trigger: "Message",
    target: "Message to the buyer",
    close: "Cancel",
  },
  {
    name: "evidence",
    trigger: "Evidence",
    target: "Tracking number",
    close: "Cancel",
  },
  {
    name: "offer",
    trigger: "Offer",
    target: "Offer amount",
    close: "Cancel",
  },
  {
    name: "escalate",
    trigger: "Escalate",
    target: "Escalation note",
    close: "Cancel",
  },
  {
    name: "accept",
    trigger: "Accept claim",
    target: "Keep",
    close: "Keep",
  },
  {
    name: "seller-win",
    trigger: "Win as seller",
    target: "Keep",
    close: "Keep",
  },
  {
    name: "buyer-win",
    trigger: "Buyer wins",
    target: "Keep",
    close: "Keep",
  },
] as const;

function focusedControl(name: (typeof forms)[number]["target"]): HTMLElement {
  return name === "Keep"
    ? screen.getByRole("button", { name })
    : screen.getByLabelText(name);
}

function terminalTarget(): HTMLElement {
  const target = screen.getByText("no actions").parentElement;
  if (!target) throw new Error("The terminal focus target is missing.");
  return target;
}

const successfulForms = [
  {
    name: "message",
    trigger: "Message",
    field: ["Message to the buyer", "Delivered"] as const,
    submit: "Send",
    mockSuccess: () =>
      vi.mocked(sendDisputeMessage).mockResolvedValueOnce({ success: true }),
    wasCalled: () => expect(sendDisputeMessage).toHaveBeenCalledOnce(),
    nextProps: { awaitingSeller: false },
    destination: "Message",
    findDestination: () => screen.getByRole("button", { name: "Message" }),
  },
  {
    name: "evidence",
    trigger: "Evidence",
    field: ["Tracking number", "443844607820"] as const,
    submit: "File evidence",
    mockSuccess: () =>
      vi
        .mocked(provideDisputeEvidence)
        .mockResolvedValueOnce({ success: true }),
    wasCalled: () => expect(provideDisputeEvidence).toHaveBeenCalledOnce(),
    nextProps: { awaitingSeller: false },
    destination: "Accept claim",
    findDestination: () => screen.getByRole("button", { name: "Accept claim" }),
  },
  {
    name: "offer",
    trigger: "Offer",
    field: ["Offer amount", "5.00"] as const,
    submit: "Send offer",
    mockSuccess: () =>
      vi.mocked(makeDisputeOffer).mockResolvedValueOnce({ success: true }),
    wasCalled: () => expect(makeDisputeOffer).toHaveBeenCalledOnce(),
    nextProps: { awaitingSeller: false, offerPending: true },
    destination: "Buyer accepts offer",
    findDestination: () =>
      screen.getByRole("button", { name: "Buyer accepts offer" }),
  },
  {
    name: "escalation",
    trigger: "Escalate",
    field: ["Escalation note", "No answer"] as const,
    submit: "Escalate",
    mockSuccess: () =>
      vi.mocked(escalateDispute).mockResolvedValueOnce({ success: true }),
    wasCalled: () => expect(escalateDispute).toHaveBeenCalledOnce(),
    nextProps: { stage: "CHARGEBACK" as const, awaitingSeller: true },
    destination: "Evidence",
    findDestination: () => screen.getByRole("button", { name: "Evidence" }),
  },
  {
    name: "accept claim",
    trigger: "Accept claim",
    field: null,
    submit: "Yes, accept",
    mockSuccess: () =>
      vi.mocked(acceptClaim).mockResolvedValueOnce({ success: true }),
    wasCalled: () => expect(acceptClaim).toHaveBeenCalledOnce(),
    nextProps: { resolved: true },
    destination: "no actions",
    findDestination: terminalTarget,
  },
  {
    name: "win as seller",
    trigger: "Win as seller",
    field: null,
    submit: "Yes, settle",
    mockSuccess: () =>
      vi.mocked(adjudicateDispute).mockResolvedValueOnce({ success: true }),
    wasCalled: () =>
      expect(adjudicateDispute).toHaveBeenCalledExactlyOnceWith(
        baseProps.disputeId,
        "SELLER_FAVOR",
      ),
    nextProps: { resolved: true },
    destination: "no actions",
    findDestination: terminalTarget,
  },
  {
    name: "buyer wins",
    trigger: "Buyer wins",
    field: null,
    submit: "Yes, refund",
    mockSuccess: () =>
      vi.mocked(adjudicateDispute).mockResolvedValueOnce({ success: true }),
    wasCalled: () =>
      expect(adjudicateDispute).toHaveBeenCalledExactlyOnceWith(
        baseProps.disputeId,
        "BUYER_FAVOR",
      ),
    nextProps: { resolved: true },
    destination: "no actions",
    findDestination: terminalTarget,
  },
] as const;

describe("dispute inline form focus", () => {
  it.each(forms)(
    "moves focus to the named control when $name opens",
    async ({ trigger, target }) => {
      const user = userEvent.setup();
      renderActions();

      screen.getByRole("button", { name: trigger }).focus();
      const moves = await focusMoves(() => user.keyboard("{Enter}"));

      const control = focusedControl(target);
      expect(moves.at(-1)).toBe(control);
      expect(document.activeElement).toBe(control);
    },
  );

  it.each(forms)(
    "returns focus to the $name trigger when the form is closed",
    async ({ trigger, close }) => {
      const user = userEvent.setup();
      renderActions();

      await user.click(screen.getByRole("button", { name: trigger }));
      const closer = screen.getByRole("button", { name: close });
      const moves = await focusMoves(() => user.click(closer));

      const returned = screen.getByRole("button", { name: trigger });
      expect(returned).not.toBe(closer);
      expect(moves.at(-1)).toBe(returned);
      expect(document.activeElement).toBe(returned);
    },
  );

  it.each(forms)(
    "returns focus to the $name trigger when Escape closes the form",
    async ({ trigger, target, close }) => {
      const user = userEvent.setup();
      renderActions();

      await user.click(screen.getByRole("button", { name: trigger }));
      expect(document.activeElement).toBe(focusedControl(target));
      await user.keyboard("{Escape}");

      const returned = screen.getByRole("button", { name: trigger });
      expect(document.activeElement).toBe(returned);
      expect(screen.queryByRole("button", { name: close })).toBeNull();
    },
  );

  it.each(successfulForms)(
    "$name success moves focus to $destination",
    async ({
      trigger,
      field,
      submit,
      mockSuccess,
      wasCalled,
      nextProps,
      findDestination,
    }) => {
      mockSuccess();
      const user = userEvent.setup();
      const view = renderActions();

      await user.click(screen.getByRole("button", { name: trigger }));
      if (field) await user.type(screen.getByLabelText(field[0]), field[1]);
      await user.click(screen.getByRole("button", { name: submit }));
      await waitFor(wasCalled);
      await waitFor(() =>
        expect(
          screen.getByRole("status", { name: "Action updates" }).textContent,
        ).not.toBe(""),
      );

      view.rerender(actions(nextProps));
      const destination = findDestination();
      await waitFor(() => expect(document.activeElement).toBe(destination));
    },
  );

  it("does not steal focus when refreshed props change an open form", async () => {
    const user = userEvent.setup();
    const view = renderActions();

    await user.click(screen.getByRole("button", { name: "Offer" }));
    const note = screen.getByLabelText("Offer note");
    await user.tab();
    expect(document.activeElement).toBe(note);

    view.rerender(actions({ awaitingSeller: false }));

    expect(document.activeElement).toBe(note);
  });

  it("reopens a failed form with its typed values and focus intact", async () => {
    vi.mocked(makeDisputeOffer).mockResolvedValueOnce({
      success: false,
      error: "PayPal Emulator refused that offer.",
    });
    const user = userEvent.setup();
    renderActions();

    await user.click(screen.getByRole("button", { name: "Offer" }));
    await user.type(screen.getByLabelText("Offer amount"), "5.00");
    await user.type(screen.getByLabelText("Offer note"), "Five back?");
    await user.click(screen.getByRole("button", { name: "Send offer" }));

    const amount = await screen.findByLabelText("Offer amount");
    const note = screen.getByLabelText("Offer note");
    expect((amount as HTMLInputElement).value).toBe("5.00");
    expect((note as HTMLInputElement).value).toBe("Five back?");
    // The form reopens in a commit made after the action's await, outside the
    // press's act, and the effect that focuses its first field runs after
    // that commit, in a Scheduler task of its own (#1511).
    await waitFor(() => expect(document.activeElement).toBe(amount));
    expect(
      screen.getByRole("alert", { name: "Action errors" }).textContent,
    ).toContain("PayPal Emulator refused that offer.");
  });

  it("clears a stale success destination before restoring a form trigger", async () => {
    vi.mocked(makeDisputeOffer).mockResolvedValueOnce({ success: true });
    const user = userEvent.setup();
    const view = renderActions();

    await user.click(screen.getByRole("button", { name: "Offer" }));
    await user.type(screen.getByLabelText("Offer amount"), "5.00");
    await user.click(screen.getByRole("button", { name: "Send offer" }));
    await waitFor(() => expect(makeDisputeOffer).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(
        screen.getByRole("status", { name: "Action updates" }).textContent,
      ).not.toBe(""),
    );

    // The toast commits a render ahead of the end of pending: `onSuccess`
    // runs after the action's await, outside the transition. Every trigger
    // stays disabled until pending ends, so a press that lands between the
    // two commits opens nothing (#1511).
    const accept = screen.getByRole("button", { name: "Accept claim" });
    await waitFor(() => expect(accept.matches(":disabled")).toBe(false));
    await user.click(accept);
    await user.click(screen.getByRole("button", { name: "Keep" }));

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Accept claim" }),
    );

    // The buyer-offer destination was never reached, because the row had not
    // refreshed while it was set. Mounting it now must not revive it: the
    // trigger the user actually returned to keeps focus.
    view.rerender(actions({ offerPending: true }));

    const buyerAnswer = screen.getByRole("button", {
      name: "Buyer accepts offer",
    });
    expect(document.activeElement).not.toBe(buyerAnswer);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Accept claim" }),
    );
  });

  it("returns focus in the chargeback layout without reusing Keep", async () => {
    const user = userEvent.setup();
    renderActions({ stage: "CHARGEBACK", awaitingSeller: false });

    await user.click(screen.getByRole("button", { name: "Accept claim" }));
    const keep = screen.getByRole("button", { name: "Keep" });
    const moves = await focusMoves(() => user.click(keep));

    const returned = screen.getByRole("button", { name: "Accept claim" });
    expect(returned).not.toBe(keep);
    expect(moves.at(-1)).toBe(returned);
    expect(document.activeElement).toBe(returned);
  });

  it("does not reuse Send as the buyer's pending-offer action", async () => {
    const user = userEvent.setup();
    const send = Promise.withResolvers<DisputeActionResult>();
    vi.mocked(sendDisputeMessage).mockReturnValueOnce(send.promise);
    renderActions({ offerPending: true });

    await user.click(screen.getByRole("button", { name: "Message" }));
    await user.type(screen.getByLabelText("Message to the buyer"), "Delivered");
    const submit = screen.getByRole("button", { name: "Send" });
    await user.click(submit);

    const buyerAnswer = screen.getByRole("button", {
      name: "Buyer accepts offer",
    });
    expect(buyerAnswer).not.toBe(submit);

    // Settled before the test ends: React entangles every async transition
    // in flight, so an action left pending here held isPending true in the
    // next test's row as well.
    send.resolve({ success: true });
    await waitFor(() => expect(buyerAnswer.matches(":disabled")).toBe(false));
  });

  it.each([
    ["Accept claim", "Yes, accept", /refunds the buyer/],
    ["Win as seller", "Yes, settle", /money stays captured/],
    ["Buyer wins", "Yes, refund", /refunds the capture/],
  ] as const)(
    "announces the %s question and associates both answers with it",
    async (trigger, confirm, question) => {
      const user = userEvent.setup();
      renderActions();

      await user.click(screen.getByRole("button", { name: trigger }));

      const asked = screen.getByText(question);
      expect(asked.getAttribute("role")).toBe("alert");
      for (const name of ["Keep", confirm]) {
        expect(
          screen.getByRole("button", { name }).getAttribute("aria-describedby"),
        ).toBe(asked.id);
      }
    },
  );

  it.each(["Win as seller", "Buyer wins"] as const)(
    "sends nothing when %s is backed out of with Keep or Escape",
    async (trigger) => {
      const user = userEvent.setup();
      renderActions();

      await user.click(screen.getByRole("button", { name: trigger }));
      await user.click(screen.getByRole("button", { name: "Keep" }));
      await user.click(screen.getByRole("button", { name: trigger }));
      await user.keyboard("{Escape}");

      expect(adjudicateDispute).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: trigger })).toBeTruthy();
    },
  );

  it("reports a refused adjudication and asks again, with the row still usable", async () => {
    vi.mocked(adjudicateDispute).mockResolvedValueOnce({
      success: false,
      error: "PayPal Emulator could not adjudicate PP-D-FOCUS.",
    });
    const user = userEvent.setup();
    renderActions();

    await user.click(screen.getByRole("button", { name: "Buyer wins" }));
    await user.click(screen.getByRole("button", { name: "Yes, refund" }));

    const keep = await screen.findByRole("button", { name: "Keep" });
    expect(
      screen.getByRole("alert", { name: "Action errors" }).textContent,
    ).toContain("PayPal Emulator could not adjudicate PP-D-FOCUS.");
    // The reopened question takes focus in an effect that runs after the
    // commit findByRole resolved on, in a Scheduler task of its own (#1511).
    await waitFor(() => expect(document.activeElement).toBe(keep));
    // Backing out returns the row, every action enabled once pending ends,
    // which is a later commit than the refusal's.
    await user.click(keep);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Buyer wins" }).matches(":disabled"),
      ).toBe(false),
    );
  });
});

/**
 * The row disables only its own controls while an action is in flight, so a
 * keyboard user can Tab on to the rest of the page. The settle restores focus
 * only from the body, where the unmounted submit control left it; from
 * anywhere else it would pull the developer back into the row they left.
 */
describe("a settled dispute action after focus moved on (#577)", () => {
  function beside(
    overrides: Partial<ComponentProps<typeof DisputeActions>> = {},
  ) {
    return (
      <>
        <button type="button">Elsewhere</button>
        {actions(overrides)}
      </>
    );
  }

  it("leaves focus where it went when a message lands", async () => {
    const send = Promise.withResolvers<DisputeActionResult>();
    vi.mocked(sendDisputeMessage).mockReturnValueOnce(send.promise);
    const user = userEvent.setup();
    const view = render(beside());

    await user.click(screen.getByRole("button", { name: "Message" }));
    await user.type(screen.getByLabelText("Message to the buyer"), "Delivered");
    await user.click(screen.getByRole("button", { name: "Send" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    send.resolve({ success: true });

    // Message re-enabling is the settled transition, the moment the success
    // destination would have been focused.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Message" }).matches(":disabled"),
      ).toBe(false),
    );
    // That commit can reach the DOM before its passive effects run, and they
    // run in a Scheduler task of their own, which on a busy machine can come
    // later than any fixed drain: the settle effect had not yet seen focus on
    // Elsewhere, and the rerender below flushed it with focus on the body
    // instead (#743, #1511). Its decision leaves nothing in the DOM to wait
    // for, but React runs a commit's effects before it starts the next
    // render, so render once more here, while focus is still Elsewhere: both
    // assertions then check the effect's real decision.
    view.rerender(beside());
    expect(document.activeElement).toBe(elsewhere);

    // The destination must be cleared even though it was not taken: once
    // focus drops to the body, a refreshed render that re-runs the effect
    // would otherwise revive it and pull the developer back to Message.
    elsewhere.blur();
    view.rerender(beside({ awaitingSeller: false }));

    expect(document.activeElement).toBe(document.body);
  });

  it("reopens a failed form without taking focus back", async () => {
    const offer = Promise.withResolvers<DisputeActionResult>();
    vi.mocked(makeDisputeOffer).mockReturnValueOnce(offer.promise);
    const user = userEvent.setup();
    render(beside());

    await user.click(screen.getByRole("button", { name: "Offer" }));
    await user.type(screen.getByLabelText("Offer amount"), "5.00");
    await user.click(screen.getByRole("button", { name: "Send offer" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    offer.resolve({
      success: false,
      error: "PayPal Emulator refused that offer.",
    });

    const amount = await screen.findByLabelText("Offer amount");
    // The reopened form is the settled commit; the effect that decides
    // whether it takes focus runs after it, so flush it first (#743).
    await act(async () => {});
    expect((amount as HTMLInputElement).value).toBe("5.00");
    expect(document.activeElement).toBe(elsewhere);
  });
});
