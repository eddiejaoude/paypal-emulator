/**
 * `components/approval/real-approval-card` — what a real buyer-approval return
 * is told when no payment row was written.
 *
 * There are two such answers and they are not the same news. PayPal may have
 * no such order (a wrong id, another account's), or PayPal may have described
 * the order and carried no money in that representation, which is what a
 * create answers unless the app asked for the full representation: Studio will
 * not invent a currency, so nothing is stored (lib/order-mapping.ts). While
 * the sync reported both as `null` the card said "was not found at PayPal" for
 * both, which is a false statement about a real order on the one surface a
 * developer reads while debugging their own checkout.
 *
 * The sync is mocked: what is under test is which of the three outcomes the
 * card names, not the PayPal read that decides it.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ApprovedOrderSync } from "@/lib/approval-sync";
import { RealApprovalCard } from "@/components/approval/real-approval-card";
import { tempDataDir } from "../support/temp-data-dir";

// Studio's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("real-approval-card");

const h = vi.hoisted(() => ({ order: null as unknown }));

vi.mock("@/lib/approval-sync", () => ({
  syncApprovedOrder: async () => h.order,
  syncApprovedSubscription: async () => null,
}));

/** Render the order half of the card for one sync outcome. */
async function renderOrderReturn(sync: ApprovedOrderSync) {
  h.order = sync;
  return render(
    await RealApprovalCard({
      ret: { kind: "real-order", id: "O-RETURN-1", cancelled: false },
    }),
  );
}

describe("RealApprovalCard, order return", () => {
  it("does not call an order PayPal described missing", async () => {
    const { container } = await renderOrderReturn({ kind: "no-amount" });
    const text = container.textContent ?? "";

    expect(text).not.toMatch(/not found/i);
    // What happened, and the next step that makes the row appear.
    expect(text).toMatch(/no amount/i);
    expect(text).toMatch(/capture or authorize the order/i);
    expect(screen.getByText("O-RETURN-1")).toBeTruthy();
  });

  it("calls the order missing only when PayPal has no such order", async () => {
    const { container } = await renderOrderReturn({ kind: "not-found" });

    expect(container.textContent ?? "").toMatch(/not found at PayPal/i);
  });

  it("shows the stored amount when the order was written", async () => {
    await renderOrderReturn({
      kind: "stored",
      order: {
        kind: "order",
        id: "O-RETURN-1",
        status: "APPROVED",
        amount: 42.5,
        currency: "GBP",
        customer: "buyer@example.com",
        createdAt: "2026-02-01T09:00:00Z",
        intent: "CAPTURE",
      },
    });

    expect(screen.getByText("£42.50")).toBeTruthy();
  });
});
