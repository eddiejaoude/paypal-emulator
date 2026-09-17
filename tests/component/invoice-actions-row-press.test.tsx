/**
 * `components/dashboard/invoice-actions` inside the row that wraps it (#346).
 *
 * The Invoices table renders this cell inside a `ClickableTr`, whose whole
 * job is to open the invoice when the row is pressed
 * (app/dashboard/invoices/page.tsx:85-124). So a press on an action button
 * inside it reaches two handlers unless the cell stops the click: the button
 * sent the invoice AND the row navigated away from the table, for one press.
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
 * The Server Actions are mocked: what is under test is where a press goes,
 * not what any action would do to an invoice.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InvoiceActions } from "@/components/dashboard/invoice-actions";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import { ToastProvider } from "@/components/ui/toast";
import type { InvoiceStatus } from "@/types";

const INVOICE_ID = "INV-FAKE-1";
const HREF = "/dashboard/invoices/INV-FAKE-1";

const routerPush = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => routerPush(href),
    refresh: vi.fn(),
    replace: vi.fn(),
  }),
  usePathname: () => "/dashboard/invoices",
}));

const sendInvoiceAction = vi.fn(async (_id: string) => ({ success: true }));
const recordInvoicePaymentAction = vi.fn(async (_id: string) => ({
  success: true,
}));
const cancelInvoiceAction = vi.fn(async (_id: string) => ({ success: true }));
vi.mock("@/app/actions/invoice", () => ({
  sendInvoiceAction: (id: string) => sendInvoiceAction(id),
  recordInvoicePaymentAction: (id: string) => recordInvoicePaymentAction(id),
  cancelInvoiceAction: (id: string) => cancelInvoiceAction(id),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

/** The Invoices table's row, cut down to the identity cell and the actions. */
function renderRow(status: InvoiceStatus) {
  return render(
    <ToastProvider>
      <table>
        <tbody>
          <RovingRowsProvider count={1}>
            <ClickableTr href={HREF} label={`Open invoice ${INVOICE_ID}`}>
              <td>{INVOICE_ID}</td>
              <td>
                <InvoiceActions invoiceId={INVOICE_ID} status={status} />
              </td>
            </ClickableTr>
          </RovingRowsProvider>
        </tbody>
      </table>
    </ToastProvider>,
  );
}

/**
 * Every button the cell offers, with the status that offers it and the action
 * it is meant to run. Each one is a separate press on the same row, so a
 * guard added to one branch of the cell and not another fails here.
 */
const PRESSES: Array<[InvoiceStatus, string, typeof sendInvoiceAction]> = [
  ["DRAFT", "Send", sendInvoiceAction],
  ["SENT", "Record payment", recordInvoicePaymentAction],
  ["SENT", "Cancel", cancelInvoiceAction],
  ["PARTIALLY_PAID", "Record payment", recordInvoicePaymentAction],
];

describe("pressing an invoice row action", () => {
  it.each(PRESSES)(
    "clicking %s's %s runs the action and leaves the page where it was",
    async (status, name, action) => {
      const user = userEvent.setup();
      renderRow(status);

      await user.click(screen.getByRole("button", { name }));

      expect(action).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledWith(INVOICE_ID);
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
      expect(action).toHaveBeenCalledWith(INVOICE_ID);
      expect(routerPush).not.toHaveBeenCalled();
    },
  );
});

describe("pressing the invoice row away from its actions", () => {
  it("row boundary: a click on another cell still opens the invoice", async () => {
    const user = userEvent.setup();
    renderRow("DRAFT");

    await user.click(screen.getByText(INVOICE_ID));

    expect(routerPush).toHaveBeenCalledWith(HREF);
    expect(sendInvoiceAction).not.toHaveBeenCalled();
  });

  it("row boundary: Enter on the row itself still opens the invoice", async () => {
    const user = userEvent.setup();
    renderRow("DRAFT");

    screen.getByRole("row").focus();
    await user.keyboard("{Enter}");

    expect(routerPush).toHaveBeenCalledWith(HREF);
    expect(sendInvoiceAction).not.toHaveBeenCalled();
  });
});

/**
 * The cell's other half: a status with nothing to press still has nothing to
 * press. Asserted because the guard is added to the branches that render
 * buttons, and a cell that grew a button while acquiring one would offer an
 * action the emulator refuses (app/actions/invoice.ts).
 */
describe("an invoice whose status allows no action", () => {
  it.each<InvoiceStatus>(["PAID", "CANCELLED"])(
    "offers no button on a %s invoice",
    (status) => {
      renderRow(status);

      expect(screen.queryAllByRole("button")).toHaveLength(0);
    },
  );
});
