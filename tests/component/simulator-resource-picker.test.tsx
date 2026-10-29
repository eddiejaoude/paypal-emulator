/**
 * `components/dashboard/test-lab/simulator-panel`: the order the webhook
 * simulator embeds, as the picker names it (#1003).
 *
 * An order PayPal Emulator observed before a payer approved it stores `customer: ""`
 * (lib/order-mapping.ts orderFromDetail), and the option used to print that
 * field, leaving an empty segment between two separators. It reads the label
 * the Payments list uses now (`customerLabelFor`): the payer's name, else
 * their email, else `unknown`. The payload keeps the raw field, which is
 * what a handler would look the customer up by.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { sandboxFireMockWebhook } from "@/app/actions/sandbox";
import { WebhookSection } from "@/components/dashboard/test-lab/simulator-panel";
import { paymentFireResource } from "@/lib/fire-resource";
import type { Order } from "@/types";

// A Server Action module: the picker never calls it until Fire is pressed.
vi.mock("@/app/actions/sandbox", () => ({
  sandboxFireMockWebhook: vi.fn(),
}));

function order(id: string, payer: Pick<Order, "customer" | "customerName">) {
  return {
    kind: "order",
    intent: "CAPTURE",
    id,
    status: "COMPLETED",
    amount: 42,
    currency: "USD",
    createdAt: "2026-08-01T09:00:00.000Z",
    ...payer,
  } satisfies Order;
}

/** The order the picker offers, and so selects, for a one-row PayPal Emulator. */
function offeredOption(): HTMLOptionElement {
  const picker = screen.getByRole("combobox", { name: /^Order/ });
  return within(picker).getByRole("option", { selected: true });
}

function renderPicker(payments: Order[]) {
  render(
    <WebhookSection
      events={[{ value: "PAYMENT.CAPTURE.COMPLETED" }]}
      forwardUrl="http://127.0.0.1:1/hook"
      payments={payments}
      subscribers={[]}
      report={() => {}}
    />,
  );
}

describe("the simulator's order picker", () => {
  it.each([
    {
      case: "a payer with a name and an email",
      row: order("ORD-PICK-0000NAMED", {
        customer: "ada@example.com",
        customerName: "Ada Lovelace",
      }),
      label: "Ada Lovelace",
    },
    {
      case: "a payer with only an email",
      row: order("ORD-PICK-0000EMAIL", { customer: "grace@example.com" }),
      label: "grace@example.com",
    },
    {
      case: "boundary, no payer at all (seen before approval)",
      row: order("ORD-PICK-000NOBODY", { customer: "" }),
      label: "unknown",
    },
  ])("names $case as $label", ({ row, label }) => {
    renderPicker([row]);

    expect(offeredOption().textContent).toBe(
      `…${row.id.slice(-10)}  ·  ${label}  ·  USD 42.00`,
    );
  });

  it("boundary, a label past 28 characters is cut with an ellipsis", () => {
    const row = order("ORD-PICK-0000LONG1", {
      customer: "a.very.long.mailbox.name@example.com",
    });
    renderPicker([row]);

    expect(offeredOption().textContent).toBe(
      `…${row.id.slice(-10)}  ·  a.very.long.mailbox.name@exa…  ·  USD 42.00`,
    );
  });

  it("fires the picked order as the resource the fire control route builds (#1263)", async () => {
    const row = order("ORD-PICK-00PAYLOAD", {
      customer: "ada@example.com",
      customerName: "Ada Lovelace",
    });
    renderPicker([row]);

    fireEvent.click(screen.getByRole("button", { name: "Send mock event" }));

    await vi.waitFor(() => expect(sandboxFireMockWebhook).toHaveBeenCalled());
    const sent = vi.mocked(sandboxFireMockWebhook).mock.calls[0]?.[1];
    // Written out, so a change to either builder fails here rather than
    // moving the picker and the route together.
    expect(sent).toEqual({
      id: row.id,
      type: "order",
      intent: "CAPTURE",
      amount: 42,
      currency: "USD",
      customer: "ada@example.com",
      status: "COMPLETED",
    });
    expect(sent).toEqual(paymentFireResource(row));
  });
});
