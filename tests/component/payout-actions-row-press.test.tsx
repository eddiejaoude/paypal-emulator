/**
 * `components/dashboard/payout-actions` inside the row that wraps it (#346).
 *
 * The Payouts table renders the batch cell inside a `ClickableTr`, whose
 * whole job is to open the batch when the row is pressed
 * (app/dashboard/payouts/page.tsx:87-122). So a press on Process batch
 * reached two handlers unless the cell stops the click: the batch started
 * processing AND the row navigated away from the table, for one press.
 *
 * Which is why the row is part of the fixture rather than mocked away. The
 * component alone cannot show the bug: it lives in the click's path from the
 * button to the `<tr>`, and a test that renders the cell on its own asserts
 * about a path that does not exist.
 *
 * The keyboard half is the same press. Enter and Space on a focused button
 * both dispatch a click, so it bubbles to the row exactly as the mouse's
 * does, and `useRovingRow` only opens the row for keys the row itself
 * received (components/ui/roving-rows.tsx:156-173). One guard covers all
 * three; all three are pinned here because the issue was reported for mouse
 * and keyboard both.
 *
 * The item cell has no navigation assertion: the batch page renders its
 * items as plain rows that open nothing (app/dashboard/payouts/[id]/page.tsx:121).
 * Its cancellation tests instead cover the two-step confirmation and focus.
 *
 * The Server Actions are mocked: what is under test is where a press goes,
 * not what any action would do to a batch or item.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  PayoutBatchActions,
  PayoutItemActions,
} from "@/components/dashboard/payout-actions";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import { ToastProvider } from "@/components/ui/toast";
import type { PayoutBatchStatus } from "@/types";

const BATCH_ID = "PO-FAKE-1";
const HREF = "/dashboard/payouts/PO-FAKE-1";

const routerPush = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => routerPush(href),
    refresh: vi.fn(),
    replace: vi.fn(),
  }),
  usePathname: () => "/dashboard/payouts",
}));

const processPayoutBatchAction = vi.fn(async (_id: string) => ({
  success: true,
}));
const completePayoutBatchAction = vi.fn(async (_id: string) => ({
  success: true,
}));
const cancelPayoutItemAction = vi.fn(async (_id: string) => ({
  success: true,
}));
vi.mock("@/app/actions/payout", () => ({
  processPayoutBatchAction: (id: string) => processPayoutBatchAction(id),
  completePayoutBatchAction: (id: string) => completePayoutBatchAction(id),
  cancelPayoutItemAction: (id: string) => cancelPayoutItemAction(id),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

/** The Payouts table's row, cut down to the identity cell and the actions. */
function renderRow(status: PayoutBatchStatus) {
  return render(
    <ToastProvider>
      <main id="main" tabIndex={0}>
        <table>
          <tbody>
            <RovingRowsProvider count={1}>
              <ClickableTr href={HREF} label={`Open payout batch ${BATCH_ID}`}>
                <td>{BATCH_ID}</td>
                <td>
                  <PayoutBatchActions batchId={BATCH_ID} status={status} />
                </td>
              </ClickableTr>
            </RovingRowsProvider>
          </tbody>
        </table>
      </main>
    </ToastProvider>,
  );
}

function renderItem() {
  return render(
    <ToastProvider>
      <main id="main" tabIndex={0}>
        <PayoutItemActions itemId="PAYOUT-ITEM-FAKE-1" status="UNCLAIMED" />
      </main>
    </ToastProvider>,
  );
}

/**
 * Both steps the batch cell offers, with the status that offers each. They
 * are separate branches of the cell, so a guard added to one and not the
 * other fails here.
 */
const PRESSES: Array<
  [PayoutBatchStatus, string, typeof processPayoutBatchAction]
> = [
  ["PENDING", "Process batch", processPayoutBatchAction],
  ["PROCESSING", "Complete batch", completePayoutBatchAction],
];

/**
 * Both keys that activate a control, because they do not travel the same
 * path. Enter fires the click on keydown, Space fires it on keyup, and the
 * row's own handler opens on either (components/ui/roving-rows.tsx:167). So
 * Space is where a regression in the row's `e.target !== e.currentTarget`
 * rule would surface first: the row would open on the keyup the button was
 * about to act on.
 */
const KEYS: Array<[string, string]> = [
  ["Enter", "{Enter}"],
  ["Space", " "],
];

/** Every button, pressed with every activation key. */
const KEYBOARD_PRESSES = PRESSES.flatMap(([status, name, action]) =>
  KEYS.map(([key, sequence]) => ({ status, name, action, key, sequence })),
);

describe("pressing a payout batch row action", () => {
  it.each(PRESSES)(
    "clicking %s's %s runs the action and leaves the page where it was",
    async (status, name, action) => {
      const user = userEvent.setup();
      renderRow(status);

      await user.click(screen.getByRole("button", { name }));

      expect(action).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledWith(BATCH_ID);
      expect(routerPush).not.toHaveBeenCalled();
    },
  );

  it.each(KEYBOARD_PRESSES)(
    "keyboard boundary: $key on $status's $name does the same as a click",
    async ({ status, name, action, sequence }) => {
      const user = userEvent.setup();
      renderRow(status);

      screen.getByRole("button", { name }).focus();
      await user.keyboard(sequence);

      expect(action).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledWith(BATCH_ID);
      expect(routerPush).not.toHaveBeenCalled();
    },
  );
});

describe("cancelling a payout item", () => {
  it("takes two presses, moves focus to Keep, and calls the action exactly once", async () => {
    const user = userEvent.setup();
    renderItem();

    await user.click(screen.getByRole("button", { name: "Cancel payout" }));

    expect(cancelPayoutItemAction).not.toHaveBeenCalled();
    const keep = screen.getByRole("button", { name: "Keep" });
    const confirm = screen.getByRole("button", { name: "Yes, cancel" });
    const question = document.getElementById(
      keep.getAttribute("aria-describedby") ?? "",
    );
    expect(document.activeElement).toBe(keep);
    expect(question?.textContent).toMatch(/money comes back to you/);
    expect(confirm.getAttribute("aria-describedby")).toBe(question?.id);

    await user.click(confirm);

    expect(cancelPayoutItemAction).toHaveBeenCalledTimes(1);
    expect(cancelPayoutItemAction).toHaveBeenCalledWith("PAYOUT-ITEM-FAKE-1");
    expect(document.activeElement).toBe(document.getElementById("main"));
  });

  it.each(KEYS)(
    "keyboard boundary: %s on Cancel payout opens the question without running the action",
    async (_key, sequence) => {
      const user = userEvent.setup();
      renderItem();

      screen.getByRole("button", { name: "Cancel payout" }).focus();
      await user.keyboard(sequence);

      expect(cancelPayoutItemAction).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Keep" }),
      );
    },
  );

  it.each(KEYS)(
    "keyboard boundary: %s on Yes, cancel runs the action exactly once",
    async (_key, sequence) => {
      const user = userEvent.setup();
      renderItem();

      await user.click(screen.getByRole("button", { name: "Cancel payout" }));
      screen.getByRole("button", { name: "Yes, cancel" }).focus();
      await user.keyboard(sequence);

      expect(cancelPayoutItemAction).toHaveBeenCalledTimes(1);
      expect(cancelPayoutItemAction).toHaveBeenCalledWith("PAYOUT-ITEM-FAKE-1");
      expect(document.activeElement).toBe(document.getElementById("main"));
    },
  );

  it("Escape dismisses the question and restores focus to Cancel payout", async () => {
    const user = userEvent.setup();
    renderItem();

    await user.click(screen.getByRole("button", { name: "Cancel payout" }));
    await user.keyboard("{Escape}");

    const cancel = screen.getByRole("button", { name: "Cancel payout" });
    expect(cancelPayoutItemAction).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(cancel);
  });

  it("Keep dismisses the question and restores focus to Cancel payout", async () => {
    const user = userEvent.setup();
    renderItem();

    await user.click(screen.getByRole("button", { name: "Cancel payout" }));
    await user.click(screen.getByRole("button", { name: "Keep" }));

    const cancel = screen.getByRole("button", { name: "Cancel payout" });
    expect(cancelPayoutItemAction).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(cancel);
  });
});

describe("pressing the payout batch row away from its actions", () => {
  it("row boundary: a click on another cell still opens the batch", async () => {
    const user = userEvent.setup();
    renderRow("PENDING");

    await user.click(screen.getByText(BATCH_ID));

    expect(routerPush).toHaveBeenCalledWith(HREF);
    expect(processPayoutBatchAction).not.toHaveBeenCalled();
  });

  it.each(KEYS)(
    "row boundary: %s on the row itself still opens the batch",
    async (_key, sequence) => {
      const user = userEvent.setup();
      renderRow("PENDING");

      screen.getByRole("row").focus();
      await user.keyboard(sequence);

      expect(routerPush).toHaveBeenCalledWith(HREF);
      expect(processPayoutBatchAction).not.toHaveBeenCalled();
    },
  );
});

/**
 * The cell's status gate, which had nothing holding it before this branch: a
 * batch PayPal has closed offers no step for PayPal Emulator to take at all
 * (app/actions/payout.ts refuses those transitions, so a button there could
 * only be refused). Nothing in the propagation guard can move that line, and
 * both cases passed on the base commit; they are here because "no button" is
 * the other answer to where a press goes, and this is the file that renders
 * the cell inside its row.
 */
describe("a payout batch whose status allows no action", () => {
  it.each<PayoutBatchStatus>(["SUCCESS", "DENIED"])(
    "offers no button on a %s batch",
    (status) => {
      renderRow(status);

      expect(screen.queryAllByRole("button")).toHaveLength(0);
    },
  );
});
