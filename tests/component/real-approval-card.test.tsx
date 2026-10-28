/**
 * `components/approval/real-approval-card` — what a real buyer-approval return
 * is told when no payment row was written.
 *
 * There are two such answers and they are not the same news. PayPal may have
 * no such order (a wrong id, another account's), or PayPal may have described
 * the order and carried no money in that representation, which is what a
 * create answers unless the app asked for the full representation: PayPal Emulator will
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
import type * as StateStoreModule from "@/lib/state-store";
import { RealApprovalCard } from "@/components/approval/real-approval-card";
import { LEAVE_SNAPSHOT_ACTION, SYNC_SANDBOX_ACTION } from "@/lib/mode-copy";
import { tempDataDir } from "../support/temp-data-dir";

// PayPal Emulator's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("real-approval-card");

const h = vi.hoisted(() => ({
  order: null as unknown,
  snapshot: false,
  syncCalls: { n: 0 },
}));

vi.mock("@/lib/approval-sync", () => ({
  syncApprovedOrder: async () => {
    h.syncCalls.n++;
    return h.order;
  },
  syncApprovedSubscription: async () => {
    h.syncCalls.n++;
    return null;
  },
}));

vi.mock("@/lib/state-store", async (importOriginal) => ({
  ...(await importOriginal<typeof StateStoreModule>()),
  sandboxSnapshotActive: () => h.snapshot,
}));

/** Render the order half of the card for one sync outcome. */
async function renderOrderReturn(sync: ApprovedOrderSync) {
  h.order = sync;
  h.snapshot = false;
  h.syncCalls.n = 0;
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

describe("RealApprovalCard in the sandbox snapshot", () => {
  // #292: the buyer approved at PayPal, and the snapshot neither fetches the
  // resource nor writes it. This page has no Go back online control, so the
  // card says where that control is and what then shows the resource.
  it.each([
    { kind: "real-order", id: "O-SNAP-1", noun: "order" },
    { kind: "real-subscription", id: "I-SNAP-1", noun: "subscription" },
  ] as const)(
    "a $noun approval is at PayPal and syncs after leaving",
    async ({ kind, id, noun }) => {
      h.snapshot = true;
      h.syncCalls.n = 0;

      const { container } = render(
        await RealApprovalCard({ ret: { kind, id, cancelled: false } }),
      );
      const text = container.textContent ?? "";

      expect(text).toMatch(/Approved at PayPal/);
      expect(text).toContain(`this ${noun} is not on your dashboard yet`);
      expect(text).toContain(
        `click ${LEAVE_SNAPSHOT_ACTION}, then ${SYNC_SANDBOX_ACTION}`,
      );
      expect(
        screen.getByRole("link", { name: "dashboard" }).getAttribute("href"),
      ).toBe("/dashboard");
      expect(screen.getByText(id)).toBeTruthy();
      expect(h.syncCalls.n).toBe(0);
    },
  );

  it("a cancel landing is still the cancelled card", async () => {
    // Boundary: a cancel reads nothing from PayPal, so the snapshot changes
    // nothing about it.
    h.snapshot = true;
    const { container } = render(
      await RealApprovalCard({
        ret: { kind: "real-order", id: "O-SNAP-2", cancelled: true },
      }),
    );
    expect(container.textContent ?? "").toMatch(/Checkout cancelled/);
    expect(container.textContent ?? "").not.toMatch(/Approved at PayPal/);
  });
});

describe("RealApprovalCard titles", () => {
  // #670: the card is the whole of /approve on a PayPal return, so its title
  // is that page's one <h1>, in every outcome, including the ones that wrote
  // nothing.
  const stored: ApprovedOrderSync = {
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
  };
  // `sync` is the order sync's answer, so only the rows that reach
  // syncApprovedOrder carry one. A subscription return reads the
  // subscription mock, which always answers not found; a cancel and a
  // snapshot return before any sync.
  it.each<{
    outcome: string;
    ret: Parameters<typeof RealApprovalCard>[0]["ret"];
    sync?: ApprovedOrderSync;
    snapshot: boolean;
    title: string;
  }>([
    {
      outcome: "approved order",
      ret: { kind: "real-order", id: "O-RETURN-1", cancelled: false },
      sync: stored,
      snapshot: false,
      title: "Payment approved at PayPal",
    },
    {
      outcome: "order PayPal does not have",
      ret: { kind: "real-order", id: "O-RETURN-1", cancelled: false },
      sync: { kind: "not-found" },
      snapshot: false,
      title: "Order not found",
    },
    {
      outcome: "order with no amount",
      ret: { kind: "real-order", id: "O-RETURN-1", cancelled: false },
      sync: { kind: "no-amount" },
      snapshot: false,
      title: "No amount reported for this order",
    },
    {
      outcome: "subscription PayPal does not have",
      ret: { kind: "real-subscription", id: "I-RETURN-1", cancelled: false },
      snapshot: false,
      title: "Subscription not found",
    },
    {
      outcome: "cancelled order",
      ret: { kind: "real-order", id: "O-RETURN-1", cancelled: true },
      snapshot: false,
      title: "Checkout cancelled",
    },
    {
      outcome: "cancel landing with no id",
      ret: { kind: "real-cancelled" },
      snapshot: false,
      title: "Checkout cancelled",
    },
    {
      outcome: "approval in the snapshot",
      ret: { kind: "real-order", id: "O-SNAP-1", cancelled: false },
      snapshot: true,
      title: "Approved at PayPal, not shown in PayPal Emulator yet",
    },
  ])(
    "a $outcome has exactly one h1, its title",
    async ({ ret, sync, snapshot, title }) => {
      h.order = sync ?? null;
      h.snapshot = snapshot;
      render(await RealApprovalCard({ ret }));

      const headings = screen.getAllByRole("heading", { level: 1 });
      expect(headings.map((el) => el.textContent)).toEqual([title]);
    },
  );
});
