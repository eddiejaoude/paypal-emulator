/**
 * `components/dashboard/saved-methods` — Forget asks first (#1193).
 *
 * Deleting a payment token is permanent: PayPal's vault never charges it
 * again. The row used to delete on one click while every other terminal row
 * action asked, so the question, its focus contract (Keep focused on open,
 * Keep and Escape back to Forget) and the landing place once the row is gone
 * are held here. The Server Action is the one seam mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { deletePaymentTokenAction } from "@/app/actions/vault";
import { DeleteSavedMethod } from "@/components/dashboard/saved-methods";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("@/app/actions/vault", () => ({
  deletePaymentTokenAction: vi.fn(),
}));

const TOKEN = "TOKEN-SAMPLE-4242";
const HEADING = "saved-methods-heading";

beforeEach(() => vi.clearAllMocks());

function renderRow() {
  return render(
    <ToastProvider>
      <h2 id={HEADING} tabIndex={-1}>
        Saved payment methods
      </h2>
      <button type="button">Elsewhere</button>
      <DeleteSavedMethod
        tokenId={TOKEN}
        label="Visa ···· 4242"
        headingId={HEADING}
      />
    </ToastProvider>,
  );
}

const forget = () => screen.getByRole("button", { name: "Forget" });

describe("Forget on a saved payment method", () => {
  it("asks first, with Keep focused, and sends nothing", async () => {
    const user = userEvent.setup();
    renderRow();

    await user.click(forget());

    const question = screen.getByText(
      "Forget Visa ···· 4242? The token cannot be charged again.",
    );
    expect(question.getAttribute("role")).toBe("alert");
    const keep = screen.getByRole("button", { name: "Keep" });
    expect(document.activeElement).toBe(keep);
    for (const name of ["Keep", "Yes, forget"]) {
      expect(
        screen.getByRole("button", { name }).getAttribute("aria-describedby"),
      ).toBe(question.id);
    }
    expect(deletePaymentTokenAction).not.toHaveBeenCalled();
  });

  it.each([
    [
      "Keep",
      (user: UserEvent) =>
        user.click(screen.getByRole("button", { name: "Keep" })),
    ],
    ["Escape", (user: UserEvent) => user.keyboard("{Escape}")],
  ])("backs out on %s, with focus back on Forget", async (_, backOut) => {
    const user = userEvent.setup();
    renderRow();

    forget().focus();
    await user.keyboard("{Enter}");
    await backOut(user);

    expect(screen.queryByText(/cannot be charged again/)).toBeNull();
    expect(document.activeElement).toBe(forget());
    expect(deletePaymentTokenAction).not.toHaveBeenCalled();
  });

  it("forgets the token on Yes, says so, and hands focus to the section heading", async () => {
    vi.mocked(deletePaymentTokenAction).mockResolvedValueOnce({
      success: true,
    });
    const user = userEvent.setup();
    renderRow();

    await user.click(forget());
    await user.click(screen.getByRole("button", { name: "Yes, forget" }));

    expect(deletePaymentTokenAction).toHaveBeenCalledExactlyOnceWith(TOKEN);
    await waitFor(() =>
      expect(
        screen.getByRole("status", { name: "Action updates" }).textContent,
      ).toContain("Forgot Visa ···· 4242"),
    );
    // The row goes with the refresh; focus must not drop to <body> with it.
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Saved payment methods" }),
    );
  });

  it("leaves focus alone when the developer moved on while the delete ran", async () => {
    const deleted = Promise.withResolvers<{ success: true }>();
    vi.mocked(deletePaymentTokenAction).mockReturnValueOnce(deleted.promise);
    const user = userEvent.setup();
    renderRow();

    await user.click(forget());
    await user.click(screen.getByRole("button", { name: "Yes, forget" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    deleted.resolve({ success: true });
    await waitFor(() =>
      expect(
        screen.getByRole("status", { name: "Action updates" }).textContent,
      ).not.toBe(""),
    );
    await act(async () => {});

    expect(document.activeElement).toBe(elsewhere);
  });

  it("reports a refused delete and asks again, with the row still usable", async () => {
    vi.mocked(deletePaymentTokenAction).mockResolvedValueOnce({
      success: false,
      error: "PayPal Emulator could not find that payment token.",
    });
    const user = userEvent.setup();
    renderRow();

    await user.click(forget());
    await user.click(screen.getByRole("button", { name: "Yes, forget" }));

    const keep = await screen.findByRole("button", { name: "Keep" });
    await waitFor(() =>
      expect(
        screen.getByRole("alert", { name: "Action errors" }).textContent,
      ).toContain("PayPal Emulator could not find that payment token."),
    );
    // The question reopens in a commit made after the action's await, and
    // the effect that focuses Keep runs after that commit, in a Scheduler
    // task of its own (#1511).
    await waitFor(() => expect(document.activeElement).toBe(keep));
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Yes, forget" })
          .matches(":disabled"),
      ).toBe(false),
    );
  });
});
