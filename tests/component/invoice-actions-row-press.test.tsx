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
 * The keyboard half is the same press. Enter and Space on a focused button
 * both dispatch a click, so it bubbles to the row exactly as the mouse's
 * does, and `useRovingRow` only opens the row for keys the row itself
 * received (components/ui/roving-rows.tsx:156-173). One guard covers all
 * three; all three are pinned here because the issue was reported for mouse
 * and keyboard both.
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
      <main id="main" tabIndex={0}>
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
      </main>
    </ToastProvider>,
  );
}

/**
 * Every one-step button the cell offers, with the status that offers it and
 * the action it is meant to run. Each one is a separate press on the same row,
 * so a guard added to one branch of the cell and not another fails here.
 */
const PRESSES: Array<[InvoiceStatus, string, typeof sendInvoiceAction]> = [
  ["DRAFT", "Send", sendInvoiceAction],
  ["SENT", "Record payment", recordInvoicePaymentAction],
  ["PARTIALLY_PAID", "Record payment", recordInvoicePaymentAction],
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

  it.each(KEYBOARD_PRESSES)(
    "keyboard boundary: $key on $status's $name does the same as a click",
    async ({ status, name, action, sequence }) => {
      const user = userEvent.setup();
      renderRow(status);

      screen.getByRole("button", { name }).focus();
      await user.keyboard(sequence);

      expect(action).toHaveBeenCalledTimes(1);
      expect(action).toHaveBeenCalledWith(INVOICE_ID);
      expect(routerPush).not.toHaveBeenCalled();
    },
  );
});

describe("cancelling an invoice", () => {
  it("takes two presses, moves focus to Keep, and calls the action exactly once", async () => {
    const user = userEvent.setup();
    renderRow("SENT");

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(cancelInvoiceAction).not.toHaveBeenCalled();
    expect(routerPush).not.toHaveBeenCalled();
    const keep = screen.getByRole("button", { name: "Keep" });
    const confirm = screen.getByRole("button", { name: "Yes, cancel" });
    const question = document.getElementById(
      keep.getAttribute("aria-describedby") ?? "",
    );
    expect(document.activeElement).toBe(keep);
    expect(question?.textContent).toMatch(/cannot be undone/);
    expect(confirm.getAttribute("aria-describedby")).toBe(question?.id);

    await user.click(confirm);

    expect(cancelInvoiceAction).toHaveBeenCalledTimes(1);
    expect(cancelInvoiceAction).toHaveBeenCalledWith(INVOICE_ID);
    expect(document.activeElement).toBe(document.getElementById("main"));
    expect(routerPush).not.toHaveBeenCalled();
  });

  it.each(KEYS)(
    "keyboard boundary: %s on Cancel opens the question without running the action",
    async (_key, sequence) => {
      const user = userEvent.setup();
      renderRow("SENT");

      screen.getByRole("button", { name: "Cancel" }).focus();
      await user.keyboard(sequence);

      expect(cancelInvoiceAction).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Keep" }),
      );
      expect(routerPush).not.toHaveBeenCalled();
    },
  );

  it.each(KEYS)(
    "keyboard boundary: %s on Yes, cancel runs the action exactly once",
    async (_key, sequence) => {
      const user = userEvent.setup();
      renderRow("SENT");

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      screen.getByRole("button", { name: "Yes, cancel" }).focus();
      await user.keyboard(sequence);

      expect(cancelInvoiceAction).toHaveBeenCalledTimes(1);
      expect(cancelInvoiceAction).toHaveBeenCalledWith(INVOICE_ID);
      expect(document.activeElement).toBe(document.getElementById("main"));
      expect(routerPush).not.toHaveBeenCalled();
    },
  );

  it("Escape dismisses the question and restores focus to Cancel", async () => {
    const user = userEvent.setup();
    renderRow("SENT");

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Escape}");

    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancelInvoiceAction).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(cancel);
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("Keep dismisses the question and restores focus to Cancel", async () => {
    const user = userEvent.setup();
    renderRow("PARTIALLY_PAID");

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Keep" }));

    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancelInvoiceAction).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(cancel);
    expect(routerPush).not.toHaveBeenCalled();
  });
});

describe("pressing the invoice row away from its actions", () => {
  it("row boundary: a click on another cell still opens the invoice", async () => {
    const user = userEvent.setup();
    renderRow("DRAFT");

    await user.click(screen.getByText(INVOICE_ID));

    expect(routerPush).toHaveBeenCalledWith(HREF);
    expect(sendInvoiceAction).not.toHaveBeenCalled();
  });

  it.each(KEYS)(
    "row boundary: %s on the row itself still opens the invoice",
    async (_key, sequence) => {
      const user = userEvent.setup();
      renderRow("DRAFT");

      screen.getByRole("row").focus();
      await user.keyboard(sequence);

      expect(routerPush).toHaveBeenCalledWith(HREF);
      expect(sendInvoiceAction).not.toHaveBeenCalled();
    },
  );
});

/**
 * The cell's status gate, which had nothing holding it before this branch: a
 * settled or cancelled invoice offers nothing to press at all
 * (app/actions/invoice.ts refuses those transitions, so a button there could
 * only 422). Nothing in the propagation guard can move that line, and both
 * cases passed on the base commit; they are here because "no button" is the
 * other answer to where a press goes, and this is the file that renders the
 * cell inside its row.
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
