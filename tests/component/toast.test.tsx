/**
 * `components/ui/toast` — the one action-feedback surface in the dashboard.
 *
 * Every row action in three tables pushes into this host, so a regression
 * here is silent everywhere at once: the message says nothing, or the stack
 * grows over the rows the developer is acting on, or the Undo they were
 * reaching for vanishes mid-Tab. The e2e suite drives it through real
 * actions; these tests pin the host's own rules directly — the two named
 * live regions inside their named landmark, the three-card cap, the
 * self-clearing success window that PAUSES while focus is inside a card or
 * the pointer is over it (#856), the link and the one-shot follow-up
 * (#114), and the composition of the message itself.
 */
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ERROR_REGION,
  NOTIFICATIONS_LANDMARK,
  SUCCESS_REGION,
  ToastProvider,
  actionLink,
  actionMessage,
  useToast,
  type ToastExtras,
} from "@/components/ui/toast";
import { NEXT_BILLING_UNSET } from "@/lib/subscription-status";
import { key } from "../support/at";

/** A push the test can fire on demand, from inside the provider. */
function Pusher({
  tone,
  message,
  extras,
  label,
}: {
  tone: "success" | "error";
  message: string;
  extras?: ToastExtras;
  label?: string;
}) {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast[tone](message, extras)}>
      {label ?? `push ${tone}`}
    </button>
  );
}

/**
 * The two regions, by the role each one actually carries: successes are a
 * polite `role="status"`, failures an assertive `role="alert"`. Both are
 * named, because Next.js ships its own unnamed route announcer and the name
 * is the only thing that says which region is which.
 */
const REGION_ROLE: Record<string, string> = {
  [SUCCESS_REGION]: "status",
  [ERROR_REGION]: "alert",
};
const region = (name: string) =>
  screen.getByRole(key(REGION_ROLE, name), { name });
const cards = (name: string) =>
  region(name).querySelectorAll(":scope > div").length;

describe("ToastProvider", () => {
  it("renders both live regions empty from first paint", () => {
    // A live region only announces content added to a region that was
    // ALREADY in the accessibility tree — mounting a region together with its
    // first message is silent in most screen readers.
    render(
      <ToastProvider>
        <p>page</p>
      </ToastProvider>,
    );

    const errors = screen.getByRole("alert");
    expect(errors.getAttribute("aria-label")).toBe(ERROR_REGION);
    expect(errors.getAttribute("aria-live")).toBe("assertive");
    expect(errors.textContent).toBe("");

    const successes = screen.getByRole("status");
    expect(successes.getAttribute("aria-label")).toBe(SUCCESS_REGION);
    expect(successes.getAttribute("aria-live")).toBe("polite");
    expect(successes.textContent).toBe("");
  });

  it("keeps both regions inside one named landmark", () => {
    // The host renders last in the document, so without a landmark of its
    // own the toasts were the one part of every dashboard page a
    // screen-reader user could only reach by walking to the end of it —
    // axe's `region` rule, moderate, on all fourteen routes (#134).
    render(
      <ToastProvider>
        <p>page</p>
      </ToastProvider>,
    );

    const landmark = screen.getByRole("region", {
      name: NOTIFICATIONS_LANDMARK,
    });
    expect(landmark.contains(region(ERROR_REGION))).toBe(true);
    expect(landmark.contains(region(SUCCESS_REGION))).toBe(true);
  });

  it("announces a success politely and clears it without being asked", async () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Pusher tone="success" message="Renewal fired" />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push success" }));
    expect(screen.getByText("Renewal fired")).toBeTruthy();
    expect(region(SUCCESS_REGION).textContent).toContain("Renewal fired");

    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(screen.queryByText("Renewal fired")).toBeNull();
    vi.useRealTimers();
  });

  it("keeps an error until it is dismissed — an error is an instruction, not a receipt", async () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Pusher tone="error" message="Capture refused: ORDER_NOT_APPROVED" />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push error" }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(region(ERROR_REGION).textContent).toContain(
      "Capture refused: ORDER_NOT_APPROVED",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );
    expect(
      screen.queryByText("Capture refused: ORDER_NOT_APPROVED"),
    ).toBeNull();
    vi.useRealTimers();
  });

  it("caps the stack at three, dropping the oldest", () => {
    render(
      <ToastProvider>
        <Pusher tone="error" message="first" label="1" />
        <Pusher tone="error" message="second" label="2" />
        <Pusher tone="error" message="third" label="3" />
        <Pusher tone="error" message="fourth" label="4" />
      </ToastProvider>,
    );

    for (const label of ["1", "2", "3"]) {
      fireEvent.click(screen.getByRole("button", { name: label }));
    }
    expect(cards(ERROR_REGION)).toBe(3);

    fireEvent.click(screen.getByRole("button", { name: "4" }));

    expect(cards(ERROR_REGION)).toBe(3);
    expect(screen.queryByText("first")).toBeNull();
    expect(screen.getByText("fourth")).toBeTruthy();
  });

  it("caps the stack even when React batches the pushes into one commit", () => {
    // The cap lives in the state updater, not beside it, so it holds however
    // many pushes land in a single commit.
    function PushFour() {
      const toast = useToast();
      return (
        <button
          type="button"
          onClick={() => {
            toast.error("first");
            toast.error("second");
            toast.error("third");
            toast.error("fourth");
          }}
        >
          push four
        </button>
      );
    }
    render(
      <ToastProvider>
        <PushFour />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push four" }));

    expect(cards(ERROR_REGION)).toBe(3);
    expect(screen.queryByText("first")).toBeNull();
  });

  it("names the destination inside the announced paragraph and retires the card when it is followed", async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Pusher
          tone="success"
          message="Order captured"
          extras={{ link: { href: "/dashboard/payments/PAY-1" } }}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push success" }));

    const link = screen.getByRole("link", { name: "View" });
    expect(link.getAttribute("href")).toBe("/dashboard/payments/PAY-1");
    // Inside the live region, so it is announced with the message it belongs to.
    expect(region(SUCCESS_REGION).contains(link)).toBe(true);

    await user.click(link);
    expect(screen.queryByText("Order captured")).toBeNull();
  });

  it("uses the label the action reported for its link", () => {
    render(
      <ToastProvider>
        <Pusher
          tone="success"
          message="Event fired"
          extras={{ link: { href: "/dashboard/webhooks", label: "View feed" } }}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push success" }));

    expect(
      screen.getByRole("link", { name: "View feed" }).getAttribute("href"),
    ).toBe("/dashboard/webhooks");
  });

  it("runs a one-shot follow-up once, and retires the card before running it", async () => {
    const user = userEvent.setup();
    const run = vi.fn();
    render(
      <ToastProvider>
        <Pusher
          tone="success"
          message="Switched to Sandbox"
          extras={{ action: { label: "Undo", run } }}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push success" }));
    await user.click(screen.getByRole("button", { name: "Undo" }));

    expect(run).toHaveBeenCalledOnce();
    // The card is gone, so the follow-up cannot be pressed a second time
    // against state it already reversed.
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByText("Switched to Sandbox")).toBeNull();
  });

  it("holds the dismiss window while focus is inside the card, and runs it again on the way out", async () => {
    vi.useFakeTimers();
    const run = vi.fn();
    render(
      <ToastProvider>
        <Pusher
          tone="success"
          message="Switched to Sandbox"
          extras={{ action: { label: "Undo", run } }}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push success" }));
    const undo = screen.getByRole("button", { name: "Undo" });

    await act(async () => {
      undo.focus();
    });
    // Four seconds is a reading window, not a deadline for acting on it: a
    // control that disappears while it is being reached for is not a control.
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

    await act(async () => {
      undo.blur();
    });
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    vi.useRealTimers();
  });

  /** The one card in a region, as the pointer reaches it. */
  const card = (name: string) => {
    const node = region(name).querySelector(":scope > div");
    if (!node) throw new Error(`no card in ${name}`);
    return node;
  };

  it("holds the window while the pointer is over a success toast, and restarts a full one when it leaves (#856)", async () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Pusher tone="success" message="Switched to Sandbox" />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push success" }));
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    fireEvent.pointerEnter(card(SUCCESS_REGION));
    // Past the original four seconds, and well past it: hover is how a
    // pointer user extends the time limit (WCAG 2.2.1).
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByText("Switched to Sandbox")).toBeTruthy();

    fireEvent.pointerLeave(card(SUCCESS_REGION));
    // A FULL window from the leave, not what was left of the first one.
    await act(() => vi.advanceTimersByTimeAsync(3_999));
    expect(screen.getByText("Switched to Sandbox")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.queryByText("Switched to Sandbox")).toBeNull();
    vi.useRealTimers();
  });

  it.each<[string, "pointer" | "focus"]>([
    ["focus inside, then the pointer leaves first", "pointer"],
    ["the pointer over it, then focus leaves first", "focus"],
  ])(
    "hover and focus together: %s, the window stays held until both have gone",
    async (_name, leavesFirst) => {
      vi.useFakeTimers();
      const run = vi.fn();
      render(
        <ToastProvider>
          <Pusher
            tone="success"
            message="Switched to Sandbox"
            extras={{ action: { label: "Undo", run } }}
          />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "push success" }));
      const undo = screen.getByRole("button", { name: "Undo" });
      const leaveFocus = async () => {
        await act(async () => {
          undo.blur();
        });
      };
      const leavePointer = () => fireEvent.pointerLeave(card(SUCCESS_REGION));

      await act(async () => {
        undo.focus();
      });
      fireEvent.pointerEnter(card(SUCCESS_REGION));

      if (leavesFirst === "pointer") leavePointer();
      else await leaveFocus();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

      if (leavesFirst === "pointer") await leaveFocus();
      else leavePointer();
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
      vi.useRealTimers();
    },
  );

  it.each([
    [
      "the × button",
      () =>
        fireEvent.click(
          screen.getByRole("button", { name: "Dismiss notification" }),
        ),
    ],
    [
      "Escape",
      () =>
        fireEvent.keyDown(
          screen.getByRole("button", { name: "Dismiss notification" }),
          { key: "Escape" },
        ),
    ],
  ])(
    "dismissed while hovered by %s: a later pointer leave arms nothing for the removed toast",
    async (_name, dismiss) => {
      vi.useFakeTimers();
      render(
        <ToastProvider>
          <Pusher tone="success" message="Switched to Sandbox" />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "push success" }));
      await act(() => vi.advanceTimersByTimeAsync(100));
      const hovered = card(SUCCESS_REGION);
      fireEvent.pointerEnter(hovered);

      dismiss();
      expect(screen.queryByText("Switched to Sandbox")).toBeNull();
      fireEvent.pointerLeave(hovered);

      // No dismiss timer, and no entrance frame either: the card is gone.
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    },
  );

  it("error tone: hovering and leaving an error never starts a window", async () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <Pusher tone="error" message="Capture refused: ORDER_NOT_APPROVED" />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push error" }));
    await act(() => vi.advanceTimersByTimeAsync(100));
    fireEvent.pointerEnter(card(ERROR_REGION));
    fireEvent.pointerLeave(card(ERROR_REGION));

    expect(vi.getTimerCount()).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(region(ERROR_REGION).textContent).toContain(
      "Capture refused: ORDER_NOT_APPROVED",
    );
    vi.useRealTimers();
  });

  it("dismisses the card focus is inside on Escape", async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Pusher tone="error" message="Capture refused" />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "push error" }));
    screen.getByRole("button", { name: "Dismiss notification" }).focus();
    await user.keyboard("{Escape}");

    expect(screen.queryByText("Capture refused")).toBeNull();
  });

  it("throws when a component pushes feedback with no host mounted", () => {
    // Feedback that silently goes nowhere is the bug this module exists to
    // fix, so it fails loudly instead.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      render(<Pusher tone="success" message="nowhere" />),
    ).toThrowError(/requires <ToastProvider>/);
    errors.mockRestore();
  });
});

describe("actionMessage", () => {
  it("degrades to the bare headline when the action reported nothing", () => {
    expect(actionMessage("Renewal fired")).toBe("Renewal fired");
    expect(actionMessage("Renewal fired", {})).toBe("Renewal fired");
  });

  it("names the event the action fired", () => {
    expect(
      actionMessage("Renewal fired", {
        firedEvent: "PAYMENT.SALE.COMPLETED",
      }),
    ).toBe("Renewal fired: PAYMENT.SALE.COMPLETED sent");
  });

  it("names the event and the new billing date together", () => {
    expect(
      actionMessage("Renewal fired", {
        firedEvent: "PAYMENT.SALE.COMPLETED",
        nextBillingDate: "2025-08-14",
      }),
    ).toBe(
      "Renewal fired: PAYMENT.SALE.COMPLETED sent, next billing Aug 14, 2025",
    );
  });

  it("never formats an absent billing date, old sentinel or new", () => {
    // The store writes NEXT_BILLING_UNSET now (#337) and rows earlier builds
    // wrote still hold "—". Neither may reach fmtDate, which throws a
    // RangeError rather than printing "Invalid Date".
    expect(actionMessage("Plan changed", { nextBillingDate: "—" })).toBe(
      "Plan changed",
    );
    expect(
      actionMessage("Plan changed", { nextBillingDate: NEXT_BILLING_UNSET }),
    ).toBe("Plan changed");
  });
});

describe("actionLink", () => {
  it("is absent unless the action reported a destination", () => {
    expect(actionLink()).toBeUndefined();
    expect(
      actionLink({ firedEvent: "PAYMENT.SALE.COMPLETED" }),
    ).toBeUndefined();
  });

  it("carries the action's own href and label", () => {
    expect(actionLink({ href: "/dashboard/payments/PAY-1" })).toEqual({
      href: "/dashboard/payments/PAY-1",
      label: undefined,
    });
    expect(
      actionLink({ href: "/dashboard/webhooks", hrefLabel: "View feed" }),
    ).toEqual({ href: "/dashboard/webhooks", label: "View feed" });
  });
});
