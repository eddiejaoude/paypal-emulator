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
 * The keyboard half is the same press. Enter on a focused button dispatches a
 * click, so it bubbles to the row exactly as the mouse's does, and
 * `useRovingRow` only opens the row for keys the row itself received
 * (components/ui/roving-rows.tsx:156-173). One guard covers both; both are
 * pinned here because the issue was reported for both.
 *
 * The item cell is deliberately absent: the batch page renders its items as
 * plain rows that open nothing (app/dashboard/payouts/[id]/page.tsx:121), so
 * there is no navigation for a press there to trigger and nothing to assert.
 *
 * The Server Actions are mocked: what is under test is where a press goes,
 * not what any action would do to a batch.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PayoutBatchActions } from "@/components/dashboard/payout-actions";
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
vi.mock("@/app/actions/payout", () => ({
  processPayoutBatchAction: (id: string) => processPayoutBatchAction(id),
  completePayoutBatchAction: (id: string) => completePayoutBatchAction(id),
  cancelPayoutItemAction: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

/** The Payouts table's row, cut down to the identity cell and the actions. */
function renderRow(status: PayoutBatchStatus) {
  return render(
    <ToastProvider>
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

  it.each(PRESSES)(
    "keyboard boundary: Enter on %s's %s does the same as a click",
    async (status, name, action) => {
      const user = userEvent.setup();
      renderRow(status);

      screen.getByRole("button", { name }).focus();
      await user.keyboard("{Enter}");

      expect(action).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledWith(BATCH_ID);
      expect(routerPush).not.toHaveBeenCalled();
    },
  );
});

describe("pressing the payout batch row away from its actions", () => {
  it("row boundary: a click on another cell still opens the batch", async () => {
    const user = userEvent.setup();
    renderRow("PENDING");

    await user.click(screen.getByText(BATCH_ID));

    expect(routerPush).toHaveBeenCalledWith(HREF);
    expect(processPayoutBatchAction).not.toHaveBeenCalled();
  });

  it("row boundary: Enter on the row itself still opens the batch", async () => {
    const user = userEvent.setup();
    renderRow("PENDING");

    screen.getByRole("row").focus();
    await user.keyboard("{Enter}");

    expect(routerPush).toHaveBeenCalledWith(HREF);
    expect(processPayoutBatchAction).not.toHaveBeenCalled();
  });
});

/**
 * The cell's other half: a finished batch still offers nothing. Asserted
 * because the guard is added to the branches that render buttons, and a batch
 * PayPal has closed has no step left for Studio to take
 * (app/actions/payout.ts).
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
