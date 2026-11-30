/**
 * `components/dashboard/credential-hint-dismiss`: where focus lands once
 * dismissing the credential/target hint settles (#1192, #577).
 *
 * A successful press revalidates the page, which takes the hint and this
 * button away, so the settle hands focus to the main landmark first. The
 * button marks itself `aria-disabled` rather than `disabled` while the action
 * runs, so it keeps focus in every browser for the whole pending window, and
 * the settle finds focus on the pressed button itself: it is passed as `own`
 * to `settledFocusIsFree` for exactly that reason, and the first case is the
 * one that fails without it. The developer can still Tab on while the action
 * runs, and a settle that takes focus from there pulls them back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ActionResult } from "@/app/actions/result";
import { CredentialHintDismiss } from "@/components/dashboard/credential-hint-dismiss";
import { ToastProvider } from "@/components/ui/toast";

const actions = vi.hoisted(() => ({ dismissCredentialHintFor: vi.fn() }));
vi.mock("@/app/actions/credential-hint", () => actions);

beforeEach(() => vi.clearAllMocks());

/** The hint as a page shows it: something else to Tab to, and `#main`. */
function hint() {
  render(
    <ToastProvider>
      <button type="button">Elsewhere</button>
      <main id="main" tabIndex={-1}>
        <CredentialHintDismiss exchangeId="req-1-abcdef" />
      </main>
    </ToastProvider>,
  );
}

/** Press "Dismiss" from where focus is, and hand back its resolver. */
function dismiss() {
  const pending = Promise.withResolvers<ActionResult>();
  actions.dismissCredentialHintFor.mockReturnValueOnce(pending.promise);
  const button = screen.getByRole("button", { name: "Dismiss" });
  button.focus();
  fireEvent.click(button);
  expect(screen.getByRole("button", { name: "Dismissing…" })).toBe(button);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(actions.dismissCredentialHintFor).toHaveBeenCalledWith("req-1-abcdef");
  return { button, pending };
}

describe("credential hint dismiss focus at settle (#577)", () => {
  it("moves focus from the pressed button to the main landmark", async () => {
    hint();
    const { button, pending } = dismiss();
    // aria-disabled leaves the button focusable, so focus is still on it
    // when the action settles: the own control `settledFocusIsFree` allows.
    expect(document.activeElement).toBe(button);

    pending.resolve({ success: true });

    const main = screen.getByRole("main");
    await waitFor(() => expect(document.activeElement).toBe(main));
  });

  it("boundary, the developer Tabbed away while the dismiss ran: focus stays where they went", async () => {
    hint();
    const { pending } = dismiss();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    pending.resolve({ success: true });

    await screen.findByText(/Credentials hint hidden/);
    // The toast is pushed in the same `onSuccess` that decides on focus:
    // flush the settled commit, so the assertion reads that decision and
    // not the moment before it.
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });
});
