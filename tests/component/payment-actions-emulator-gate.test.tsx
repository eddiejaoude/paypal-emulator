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
 * regression: no money button while PayPal's sandbox is the target, and the
 * emulator's own lifecycle exactly as it was.
 *
 * One thing a sandbox row CAN do is local: Remove, for an observation PayPal
 * may never report (#339). Which rows offer it is part of the same contract,
 * because offering it on a row the sync owns would be the #335 mistake
 * again, in the other direction.
 *
 * The Server Actions are mocked: what is under test is which buttons the
 * component offers, not what any of them would do.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PaymentActions } from "@/components/dashboard/payment-actions";
import { ToastProvider } from "@/components/ui/toast";
import type { Order, PaymentSource, PaymentStatus } from "@/types";

/** Which page the component is rendered on, per test. */
let pathname = "/dashboard/payments";
const routerReplace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
    replace: (href: string) => routerReplace(href),
  }),
  usePathname: () => pathname,
}));
const { refundOrderAction, voidAuthorizationAction } = vi.hoisted(() => ({
  refundOrderAction: vi.fn(async () => ({ success: true })),
  voidAuthorizationAction: vi.fn(async () => ({ success: true })),
}));
vi.mock("@/app/actions/order", () => ({
  captureOrderAction: vi.fn(),
  refundOrderAction,
  settleCaptureAction: vi.fn(),
  authorizeOrderAction: vi.fn(),
  captureAuthorizationAction: vi.fn(),
  voidAuthorizationAction,
}));
const removeObservedPayment = vi.fn(async (_id: string) => ({
  success: true,
}));
vi.mock("@/app/actions/reset", () => ({
  removeObservedPayment: (id: string) => removeObservedPayment(id),
}));

beforeEach(() => {
  vi.clearAllMocks();
  pathname = "/dashboard/payments";
});

function actions(
  status: PaymentStatus,
  offline: boolean,
  intent: Order["intent"] = "CAPTURE",
  // The source each mode really holds. An observation exists only on the
  // sandbox target: the proxy write is gated on it, and the approval fetch
  // that writes `orders_api` never runs offline. An `emulator` row exists
  // only in the offline file.
  source: PaymentSource = offline ? "emulator" : "proxy",
) {
  return (
    <ToastProvider>
      <PaymentActions
        paymentId="ORD-FAKE-9"
        status={status}
        intent={intent}
        amount={42}
        offline={offline}
        source={source}
      />
    </ToastProvider>
  );
}

function renderActions(
  status: PaymentStatus,
  offline: boolean,
  intent: Order["intent"] = "CAPTURE",
  source: PaymentSource = offline ? "emulator" : "proxy",
) {
  return render(actions(status, offline, intent, source));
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

/**
 * Asserted as "every button in this cell is the Remove control", not as a
 * list of money-button names. A name pattern is the assertion that leaks:
 * `/Settle/` does not match "Fail settlement", so the button this file
 * exists to refuse would have passed the case it was written for.
 */
function buttonNames(): string[] {
  return screen.queryAllByRole("button").map((b) => b.textContent ?? "");
}

describe("an order row while PayPal's sandbox is the target", () => {
  it.each(ACTIONABLE)(
    "offers no money button on a %s order, only Remove",
    (status, intent) => {
      renderActions(status, false, intent);

      // Not "the Refund button is gone": ANY money button here is one the
      // Server Action refuses, and a disabled-looking one is still a click.
      // Remove is the exception, and it is local (#339).
      expect(buttonNames()).toEqual(["Remove"]);
      expect(screen.getByText("emulator only")).toBeTruthy();
    },
  );

  it("is keyboard reachable and carries its explanation in the focused label", async () => {
    const user = userEvent.setup();
    renderActions("COMPLETED", false);

    let label: Element | null = null;
    for (let i = 0; i < 10 && label === null; i += 1) {
      await user.tab();
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        active.textContent?.startsWith("emulator only")
      ) {
        label = active;
      }
    }

    expect(label).not.toBeNull();
    expect(label?.textContent).toMatch(/real in PayPal's sandbox/);
    expect(label?.textContent).toMatch(/lifecycle actions/);
    expect(label?.textContent).toMatch(/PayPal account/);
    // A completed payment has no next step in the developer's server. Its
    // remaining management happens in the PayPal account, so the approved
    // row's server instruction must not leak into this status.
    expect(label?.textContent).not.toMatch(/from your server/);
  });

  it("points an approved order at the intent's own next step", () => {
    // The recording proxy stores an approved order before PayPal's reporting
    // API publishes it (#326). That observed order advances only when the
    // developer's server makes the Orders v2 call, and intent chooses the verb.
    const capture = renderActions("APPROVED", false);
    expect(screen.getByText("emulator only").textContent).toMatch(
      /Capture it from your server/,
    );
    capture.unmount();

    renderActions("APPROVED", false, "AUTHORIZE");
    expect(screen.getByText("emulator only").textContent).toMatch(
      /Authorize it from your server/,
    );
  });

  it("still says a pending order is waiting for its buyer", () => {
    // The buyer approves at PayPal, not in PayPal Emulator, so this row's answer is
    // about the buyer rather than about the emulator.
    renderActions("PENDING", false);

    expect(buttonNames()).toEqual(["Remove"]);
    expect(screen.getByText("awaiting buyer")).toBeTruthy();
    expect(screen.queryByText("emulator only")).toBeNull();
  });

  it("leaves a refunded order no note and no money button", () => {
    // Terminal in both modes: naming the emulator here would imply that
    // switching target would give this row something to press.
    renderActions("REFUNDED", false);

    expect(buttonNames()).toEqual(["Remove"]);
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

/**
 * The Remove control (#339). The row it belongs to is one PayPal Emulator owns
 * outright: an observation PayPal may never report. Which rows offer it, and
 * that it cannot fire on one press, are the contract here; what the delete
 * itself refuses is pinned server-side in
 * tests/unit/destructive-action-gate.test.ts and against real SQL in
 * tests/unit/payment-provenance.test.ts.
 */
describe("removing an observation", () => {
  it("takes two presses, and says what it does inside the control", async () => {
    const user = userEvent.setup();
    renderActions("COMPLETED", false, "CAPTURE", "proxy");

    const remove = screen.getByRole("button", { name: "Remove" });
    // Described, not named: the accessible name stays one word, and the
    // sentence is in the element the description points at. Before this the
    // name was the whole paragraph, read out on every focus.
    const described = document.getElementById(
      remove.getAttribute("aria-describedby") ?? "",
    );
    expect(described?.textContent).toMatch(/still exists at PayPal/);
    expect(described?.textContent).toMatch(/nothing is sent there/);

    await user.click(remove);
    // One press asks; it does not delete.
    expect(removeObservedPayment).not.toHaveBeenCalled();
    expect(
      screen.getByText(/PayPal has not reported this payment/),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    expect(removeObservedPayment).toHaveBeenCalledWith("ORD-FAKE-9");
  });

  it("lets the developer keep the row instead", async () => {
    const user = userEvent.setup();
    renderActions("COMPLETED", false, "CAPTURE", "orders_api");

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Keep" }));

    expect(removeObservedPayment).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("is absent on a row PayPal reported", () => {
    // A reporting row reaches the table as a `kind: "transaction"` row, which
    // renders no actions at all; this is the belt to that braces, because the
    // source is what the Server Action checks.
    renderActions("COMPLETED", false, "CAPTURE", "reporting");

    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("is absent on the emulator's own order, which has real actions", () => {
    renderActions("COMPLETED", true, "CAPTURE", "emulator");

    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByRole("button", { name: "Refund" })).toBeTruthy();
  });

  it("leaves the payment's own page for the list once the row is gone", async () => {
    // The removed row IS that page. Its next render finds nothing and
    // redirects to the list with a notice blaming a sync or a mode switch
    // (app/dashboard/payments/[id]/page.tsx), so the press navigates itself
    // and the developer never sees a wrong explanation of their own action.
    pathname = "/dashboard/payments/ORD-FAKE-9";
    const user = userEvent.setup();
    renderActions("COMPLETED", false, "CAPTURE", "proxy");

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));

    expect(routerReplace).toHaveBeenCalledWith("/dashboard/payments");
  });

  it("stays on the table, and hands focus to the main region", async () => {
    // The row unmounts under the button that was pressed, so focus would
    // fall to <body>. The main landmark is the skip link's own target and
    // the page's scroll container.
    const main = document.createElement("main");
    main.id = "main";
    main.tabIndex = 0;
    document.body.appendChild(main);
    const user = userEvent.setup();
    renderActions("COMPLETED", false, "CAPTURE", "proxy");

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));

    expect(routerReplace).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(main);
    main.remove();
  });

  it("leaves focus where the developer moved it while the removal ran (#577)", async () => {
    // The row disables only its own controls, so the rest of the page is
    // still a Tab away during the removal. A settle that sends focus to the
    // main region from there pulls the developer back from where they went.
    const main = document.createElement("main");
    main.id = "main";
    main.tabIndex = 0;
    document.body.appendChild(main);
    const removal = Promise.withResolvers<{ success: boolean }>();
    removeObservedPayment.mockReturnValueOnce(removal.promise);
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Elsewhere</button>
        {actions("COMPLETED", false, "CAPTURE", "proxy")}
      </>,
    );

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    removal.resolve({ success: true });

    await waitFor(() =>
      expect(
        screen.getByRole("status", { name: "Action updates" }).textContent,
      ).toContain("Observation removed"),
    );
    expect(document.activeElement).toBe(elsewhere);
    main.remove();
  });
});

/**
 * Every element focus moved TO while `act` ran, in order. Asserted as events
 * rather than as `document.activeElement` because an event is what assistive
 * technology acts on: React reconciles one of these buttons into the other
 * when their keys do not differ, and a relabelled node that was already
 * focused leaves `activeElement` looking correct while nothing is announced.
 */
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

/**
 * Resolves once the row's money action has settled: the row disables its own
 * controls while the action's transition is pending, so the named trigger
 * being enabled again is the observable end of it. The settled row is the
 * one the server's revalidated render replaces.
 *
 * A terminal rerender sent before this point raced the transition (#588):
 * `useServerAction` runs the action in an async `startTransition`, and a
 * synchronous `rerender` that landed while React still held that transition
 * suspended inside `act` ("A component suspended inside an `act` scope"), so
 * the terminal row had not committed when the test looked for it. On a quiet
 * machine the transition always finished first; under a loaded full unit run
 * it sometimes did not.
 */
async function settled(trigger: string): Promise<void> {
  await waitFor(() =>
    expect(screen.getByRole("button", { name: trigger })).toHaveProperty(
      "disabled",
      false,
    ),
  );
}

/**
 * The money confirmations (#344). Same flaw as Remove had, and it predates
 * the Remove control: the press that asks the question unmounts the button
 * it came from, so focus fell to <body>, the question was on screen with
 * nobody told about it, and the answer took several tabs to reach.
 *
 * Void reached that state by a longer road, which is why its two buttons
 * carry keys. Unkeyed, React reconciled the Void button into Keep, since
 * both states of that slot are fragments whose second child is a Button:
 * the node survived with new text, so focus never moved and no focus event
 * fired. Keyed, the trigger unmounts and the effect's focus is a real one.
 * The other two questions get the remount from their own shapes rather than
 * from keys: refund's slot is a fragment while the question is open and a
 * bare Button while it is not, and Remove's two fragments differ at their
 * first child, a span against a Button.
 *
 * The two questions do not have the same answer. Void's is Keep, the safe
 * half, which is where PayPal Emulator's other confirmations land
 * (settings-reset.tsx, settings-credentials.tsx). Refund's is the amount
 * input: it opens pre-filled with the remaining balance, and reading or
 * changing that number is the whole reason the question carries a field.
 * The value starts selected so the likely edit replaces it, which jsdom
 * cannot report for a `type="number"` input (`selectionStart` is null for
 * one), so only the focus target is asserted here.
 */
describe("asking before terminal money moves", () => {
  it("moves focus to Keep when the void question opens, and describes both answers", async () => {
    const user = userEvent.setup();
    renderActions("AUTHORIZED", true, "AUTHORIZE");

    screen.getByRole("button", { name: "Void" }).focus();
    const moves = await focusMoves(() => user.keyboard("{Enter}"));

    const keep = screen.getByRole("button", { name: "Keep" });
    // One move, to the safe answer. Never the destructive half, never
    // <body>, and never a silent nothing: a keyboard user would otherwise be
    // tabbing from the top of the page to reach a prompt nobody announced.
    expect(moves).toEqual([keep]);
    expect(document.activeElement).toBe(keep);
    const described = document.getElementById(
      keep.getAttribute("aria-describedby") ?? "",
    );
    expect(described?.textContent).toMatch(/releases the reserved funds/);
    expect(
      screen
        .getByRole("button", { name: "Yes, void" })
        .getAttribute("aria-describedby"),
    ).toBe(described?.id);
  });

  it("hands focus back to Void when the void question is declined, not to the body", async () => {
    const user = userEvent.setup();
    renderActions("AUTHORIZED", true, "AUTHORIZE");

    screen.getByRole("button", { name: "Void" }).focus();
    await user.keyboard("{Enter}");
    // Keep unmounts itself, so without the way back the developer who
    // changed their mind is left on <body>, one control further from where
    // they started than when they pressed Void.
    const moves = await focusMoves(() =>
      user.click(screen.getByRole("button", { name: "Keep" })),
    );

    const voidButton = screen.getByRole("button", { name: "Void" });
    expect(moves.at(-1)).toBe(voidButton);
    expect(document.activeElement).toBe(voidButton);
  });

  it("moves focus to the labeled amount when the refund question opens, and describes it", async () => {
    const user = userEvent.setup();
    renderActions("COMPLETED", true);

    screen.getByRole("button", { name: "Refund" }).focus();
    const moves = await focusMoves(() => user.keyboard("{Enter}"));

    const amount = screen.getByLabelText("Refund amount");
    const label = screen.getByText("Refund amount");
    // Not Keep: this question asks for a number, pre-filled with what is
    // left to refund, and that field is what the developer came to read.
    expect(moves).toEqual([amount]);
    expect(document.activeElement).toBe(amount);
    expect(amount).toHaveProperty("value", "42.00");
    expect(amount.getAttribute("aria-label")).toBeNull();
    expect(label.tagName).toBe("LABEL");
    expect(label.getAttribute("for")).toBe(amount.id);
    screen.getByRole("button", { name: "Keep" }).focus();
    await user.click(label);
    expect(document.activeElement).toBe(amount);
    const described = document.getElementById(
      amount.getAttribute("aria-describedby") ?? "",
    );
    expect(described?.textContent).toMatch(/cannot be undone/);
  });

  it("hands focus back to Refund when the refund question is declined, not to the body", async () => {
    const user = userEvent.setup();
    renderActions("COMPLETED", true);

    screen.getByRole("button", { name: "Refund" }).focus();
    await user.keyboard("{Enter}");
    const moves = await focusMoves(() =>
      user.click(screen.getByRole("button", { name: "Keep" })),
    );

    const refund = screen.getByRole("button", { name: "Refund" });
    expect(moves.at(-1)).toBe(refund);
    expect(document.activeElement).toBe(refund);
  });

  it("moves focus to the named payment action group after refund confirmation and keeps it for a terminal row", async () => {
    const user = userEvent.setup();
    const view = renderActions("COMPLETED", true);

    screen.getByRole("button", { name: "Refund" }).focus();
    await user.keyboard("{Enter}");
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");

    const group = screen.getByRole("group", {
      name: "Payment actions for ORD-FAKE-9",
    });
    expect(refundOrderAction).toHaveBeenCalledWith("ORD-FAKE-9", 42);
    expect(document.activeElement).toBe(group);

    await settled("Refund");
    expect(document.activeElement).toBe(group);
    view.rerender(actions("REFUNDED", true));
    expect(screen.getByText("no actions")).toBeTruthy();
    expect(document.activeElement).toBe(group);
  });

  it("moves focus to the named payment action group after void confirmation and keeps it for a terminal row", async () => {
    const user = userEvent.setup();
    const view = renderActions("AUTHORIZED", true, "AUTHORIZE");

    screen.getByRole("button", { name: "Void" }).focus();
    await user.keyboard("{Enter}");
    await user.tab();
    await user.keyboard("{Enter}");

    const group = screen.getByRole("group", {
      name: "Payment actions for ORD-FAKE-9",
    });
    expect(voidAuthorizationAction).toHaveBeenCalledWith("ORD-FAKE-9");
    expect(document.activeElement).toBe(group);

    await settled("Void");
    expect(document.activeElement).toBe(group);
    view.rerender(actions("VOIDED", true, "AUTHORIZE"));
    expect(screen.getByText("no actions")).toBeTruthy();
    expect(document.activeElement).toBe(group);
  });

  it("keeps a partly typed refund amount while the question stays open", async () => {
    // The keys above make a question remount when it opens or closes. The
    // value must not ride on that: `refundValue` is state in the component,
    // above the branch, so an amount the developer has already typed
    // survives every re-render the open question goes through.
    const user = userEvent.setup();
    renderActions("COMPLETED", true);

    await user.click(screen.getByRole("button", { name: "Refund" }));
    const amount = screen.getByLabelText("Refund amount");
    await user.clear(amount);
    // Four keystrokes, so four renders of the open question after the one
    // the keys made it mount with.
    await user.type(amount, "7.25");

    expect(screen.getByLabelText("Refund amount")).toHaveProperty(
      "value",
      "7.25",
    );
    expect(document.activeElement).toBe(amount);
  });
});
