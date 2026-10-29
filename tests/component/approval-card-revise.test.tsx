/**
 * `components/approval/approval-card`, the plan-change (revise) approval.
 *
 * The two prices on this card are different facts (#890). The current line is
 * the subscriber's price, which reads "Price unknown" when PayPal has not
 * stated it (#881). The target line is the new plan's price, and a plan whose
 * REGULAR cycle states none (tiered or volume) has no fixed price: that is
 * the plan's shape, not something PayPal Emulator failed to learn, so it says
 * "No fixed price" in the same words as the plan card and the Change plan
 * picker. Neither line is ever 0.00 of a currency PayPal never named.
 *
 * The stores are mocked: what is under test is the wording for each price,
 * not the reads that produce them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import type * as EnvModule from "@/lib/env";
import type { Money } from "@/lib/money";
import type { Subscriber } from "@/types";
import { ApprovalCard } from "@/components/approval/approval-card";
import {
  clearPendingRevise,
  rememberPendingRevise,
} from "@/lib/emulator/revise-context";

const h = vi.hoisted(() => ({ subscriber: null as unknown }));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof EnvModule>()),
  isOffline: async () => true,
}));

vi.mock("@/lib/sync-store", () => ({
  getSubscriberById: async () => h.subscriber,
  getSyncedPlans: async () => [],
  getOrderById: async () => null,
}));

vi.mock("@/lib/vault-store", () => ({
  getVaultTokenById: async () => null,
}));

const SUBSCRIPTION_ID = "I-REVISE-CARD1";

/** Render the card for an ACTIVE subscriber with a plan change pending. */
async function renderRevise(current: Money | null, target: Money | null) {
  const subscriber: Subscriber = {
    id: SUBSCRIPTION_ID,
    planId: "P-CURRENT",
    planName: "Current plan",
    email: "buyer@test.example.com",
    status: "ACTIVE",
    nextBillingDate: "2026-11-01T00:00:00Z",
    price: current,
    createdAt: "2026-10-01T00:00:00Z",
  };
  h.subscriber = subscriber;
  rememberPendingRevise(SUBSCRIPTION_ID, {
    planId: "P-TARGET",
    planName: "Tiered plan",
    price: target,
  });
  const { container } = render(
    await ApprovalCard({ token: SUBSCRIPTION_ID, titleAs: "h1" }),
  );
  return container.textContent ?? "";
}

afterEach(() => clearPendingRevise(SUBSCRIPTION_ID));

describe("ApprovalCard, plan change", () => {
  it("says a target plan with no fixed price has none, not that it is unknown", async () => {
    const text = await renderRevise({ amount: 12.5, currency: "GBP" }, null);

    expect(text).toContain("Change plan with");
    expect(text).toContain("£12.50/period");
    expect(text).toContain("No fixed price");
    expect(text).not.toContain("Price unknown");
    expect(text).not.toMatch(/0\.00/);
  });

  it("keeps Price unknown for a subscriber whose price PayPal has not stated", async () => {
    const text = await renderRevise(null, null);

    expect(text).toContain("Price unknown");
    expect(text).toContain("No fixed price");
  });

  it("shows the target plan's fixed price in its own currency", async () => {
    const text = await renderRevise(null, { amount: 20, currency: "EUR" });

    expect(text).toContain("€20.00/period");
    expect(text).not.toContain("No fixed price");
  });
});
