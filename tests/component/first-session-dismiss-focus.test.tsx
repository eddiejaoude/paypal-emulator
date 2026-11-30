/**
 * `components/dashboard/first-session-dismiss`: where focus lands once
 * hiding the first-session card settles (#1027, #577).
 *
 * A successful press revalidates the Overview, which takes the card and this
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
import { FirstSessionDismiss } from "@/components/dashboard/first-session-dismiss";
import { ToastProvider } from "@/components/ui/toast";

const actions = vi.hoisted(() => ({ dismissFirstSessionCard: vi.fn() }));
vi.mock("@/app/actions/first-session", () => actions);

beforeEach(() => vi.clearAllMocks());

/** The card as the Overview shows it: something else to Tab to, and `#main`. */
function card() {
  render(
    <ToastProvider>
      <button type="button">Elsewhere</button>
      <main id="main" tabIndex={-1}>
        <FirstSessionDismiss allDone={false} />
      </main>
    </ToastProvider>,
  );
}

/** Press "Hide this card" from where focus is, and hand back its resolver. */
function hide() {
  const pending = Promise.withResolvers<ActionResult>();
  actions.dismissFirstSessionCard.mockReturnValueOnce(pending.promise);
  const button = screen.getByRole("button", { name: "Hide this card" });
  button.focus();
  fireEvent.click(button);
  expect(screen.getByRole("button", { name: "Hiding…" })).toBe(button);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  return { button, pending };
}

describe("first session dismiss focus at settle (#577)", () => {
  it("moves focus from the pressed button to the main landmark", async () => {
    card();
    const { button, pending } = hide();
    // aria-disabled leaves the button focusable, so focus is still on it
    // when the action settles: the own control `settledFocusIsFree` allows.
    expect(document.activeElement).toBe(button);

    pending.resolve({ success: true });

    const main = screen.getByRole("main");
    await waitFor(() => expect(document.activeElement).toBe(main));
  });

  it("boundary, the developer Tabbed away while the dismiss ran: focus stays where they went", async () => {
    card();
    const { pending } = hide();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    pending.resolve({ success: true });

    await screen.findByText(/First session card hidden/);
    // The toast is pushed in the same `onSuccess` that decides on focus:
    // flush the settled commit, so the assertion reads that decision and
    // not the moment before it.
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });
});
