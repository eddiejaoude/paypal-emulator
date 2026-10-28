/**
 * `components/dashboard/simulate-dispute`: the order the Disputes page's
 * "Simulate a dispute" picker offers, as it names it (#1090).
 *
 * The option used to print the raw `customer` field, so a payer's name, which
 * the Payments list shows, never appeared here, and an order PayPal Emulator observed
 * before a payer approved it (`customer: ""`, lib/order-mapping.ts) would have
 * left an empty segment between two separators. It reads the label the
 * Payments list uses now (`customerLabelFor`): the payer's name, else their
 * email, else `unknown`. What the form submits is still the order id alone.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { simulateDispute } from "@/app/actions/dispute";
import { SimulateDisputeForm } from "@/components/dashboard/simulate-dispute";
import type { CompletedOrderChoice } from "@/lib/sync-store";

// A Server Action module: the form calls it only when submitted.
vi.mock("@/app/actions/dispute", () => ({
  simulateDispute: vi.fn(async () => ({ success: true })),
}));

function choice(
  id: string,
  payer: Pick<CompletedOrderChoice, "customer" | "customerName">,
): CompletedOrderChoice {
  return { id, amount: 42, currency: "USD", ...payer };
}

function picker(): HTMLSelectElement {
  return screen.getByRole("combobox", { name: "Captured payment" });
}

describe("the dispute simulator's order picker", () => {
  it.each([
    {
      case: "a payer with a name and an email",
      row: choice("ORD-NAMED1", {
        customer: "ada@example.com",
        customerName: "Ada Lovelace",
      }),
      label: "Ada Lovelace",
    },
    {
      case: "a payer with only an email",
      row: choice("ORD-EMAIL1", { customer: "grace@example.com" }),
      label: "grace@example.com",
    },
    {
      case: "boundary, an empty name falls back to the email",
      row: choice("ORD-EMPTYN", {
        customer: "grace@example.com",
        customerName: "",
      }),
      label: "grace@example.com",
    },
    {
      case: "boundary, no payer at all (seen before approval)",
      row: choice("ORD-NOBODY", { customer: "" }),
      label: "unknown",
    },
  ])("names $case as $label", ({ row, label }) => {
    render(<SimulateDisputeForm orders={[row]} />);

    const option = within(picker()).getByRole("option", { selected: true });
    expect(option.textContent).toBe(`${row.id} · ${label} · $42.00`);
  });

  it("submits the order id, never the label, for an order with no payer", async () => {
    const user = userEvent.setup();
    render(
      <SimulateDisputeForm
        orders={[
          choice("ORD-NAMED1", {
            customer: "ada@example.com",
            customerName: "Ada Lovelace",
          }),
          choice("ORD-NOBODY", { customer: "" }),
        ]}
      />,
    );

    await user.selectOptions(picker(), "ORD-NOBODY · unknown · $42.00");
    await user.click(screen.getByRole("button", { name: "Open dispute" }));

    expect(vi.mocked(simulateDispute)).toHaveBeenCalledWith(
      "ORD-NOBODY",
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    );
  });
});
