/**
 * What the money, dispute and time-travel Server Actions REPORT — the half
 * of #101 the toast can only render if the action hands it over.
 *
 * The toast link exists so that "Order captured — PAYMENT.CAPTURE.COMPLETED
 * sent" is one click from the row it captured. That click is only ever built
 * from an id the action itself owns, so the guarantee under test is per
 * action: the destination it returns resolves to the resource it just
 * touched, and a refusal returns none at all (a link offered for something
 * that did not happen is worse than no link).
 *
 * Everything runs in-process against a real SQLite file in a temp dir, the
 * harness from emulator-money-path.test.ts. The dispute and subscription
 * actions reach the emulator through `handleEmulatorRequest` and need
 * nothing else. The order actions go out through lib/paypal-api, which in
 * offline mode dials the emulator over HTTP — that hop is stubbed here,
 * because the subject is what the action returns to the UI, not how the
 * request travelled. The emulator's own behaviour behind that hop is covered
 * by emulator-money-path.test.ts and by e2e/payment-actions.spec.ts, which
 * drives the same actions through a browser.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as DisputeActionsModule from "@/app/actions/dispute";
import type * as DisputeStoreModule from "@/lib/dispute-store";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as OrderActionsModule from "@/app/actions/order";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";

// revalidatePath needs a Next request context these actions never have here.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The one seam: offline, lib/paypal-api POSTs to the emulator's HTTP route,
// and no server is listening in a unit run. The emulator's state changes that
// normally follow are applied explicitly where a test depends on them.
vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: async () => "unit-test-token",
  capturePayPalOrder: vi.fn(async () => ({})),
  refundCaptureById: vi.fn(async () => ({})),
  authorizePayPalOrder: vi.fn(async () => ({})),
  captureAuthorizationById: vi.fn(async () => ({})),
  voidAuthorizationById: vi.fn(async () => ({})),
}));

const dir = mkdtempSync(`${tmpdir()}/studio-toast-links-`);
process.env.STUDIO_DATA_DIR = dir;
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;
// No forward target: emitWebhook records into the feed in-process.
delete process.env.STUDIO_FORWARD_URL;

// Deferred imports, not static ones: lib/db resolves its SQLite path at
// module load, so nothing that reaches the store may be evaluated before
// STUDIO_DATA_DIR above is in place. Same reason as
// emulator-money-path.test.ts and offline-seed-preserves-events.test.ts.
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let auth: typeof AuthModule;
let orders: typeof OrderActionsModule;
let disputes: typeof DisputeActionsModule;
let disputeStore: typeof DisputeStoreModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  auth = await import("@/lib/emulator/auth");
  orders = await import("@/app/actions/order");
  disputes = await import("@/app/actions/dispute");
  disputeStore = await import("@/lib/dispute-store");
  token = auth.issueToken().accessToken;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  query = new URLSearchParams(),
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(method, segments, payload, query, {
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
}

/** The `id` an emulator 201 carries, narrowed rather than asserted. */
function idOf(res: EmulatorResponse): string {
  const body = res.body;
  if (body && typeof body === "object" && "id" in body) {
    const id = body.id;
    if (typeof id === "string") return id;
  }
  throw new Error(`emulator response carried no id: ${JSON.stringify(body)}`);
}

/** create → approve, in the emulator, exactly as a client would. */
async function approvedOrder(value: string): Promise<string> {
  const created = await call("POST", ["v2", "checkout", "orders"], {
    intent: "CAPTURE",
    purchase_units: [{ amount: { currency_code: "USD", value } }],
  });
  expect(created.status).toBe(201);
  const id = idOf(created);
  expect(
    (await call("GET", ["approve"], {}, new URLSearchParams({ token: id })))
      .status,
  ).toBe(200);
  return id;
}

describe("order actions report the row they touched", () => {
  it("capture links to the payment's own page", async () => {
    const id = await approvedOrder("41.00");

    const result = await orders.captureOrderAction(id);

    expect(result.success).toBe(true);
    expect(result.href).toBe(`/dashboard/payments/${id}`);
    expect(result.hrefLabel).toBe("View payment");
  });

  it("refund links to the same row it refunded", async () => {
    const id = await approvedOrder("42.00");
    // The emulator applies this when the capture goes through it; refunding
    // needs the row to be COMPLETED.
    await store.setPaymentStatus(id, "COMPLETED");

    const result = await orders.refundOrderAction(id);

    expect(result.success).toBe(true);
    expect(result.href).toBe(`/dashboard/payments/${id}`);
  });

  it("authorize and void report the row, through the shared runner", async () => {
    const id = await approvedOrder("43.00");

    expect((await orders.authorizeOrderAction(id)).href).toBe(
      `/dashboard/payments/${id}`,
    );
    expect((await orders.voidAuthorizationAction(id)).href).toBe(
      `/dashboard/payments/${id}`,
    );
  });

  it("settling an eCheck capture reports the row it settled", async () => {
    const id = await approvedOrder("44.00");
    await store.setPaymentStatus(id, "PENDING_SETTLEMENT");

    const result = await orders.settleCaptureAction(id, "complete");

    expect(result.success).toBe(true);
    expect(result.href).toBe(`/dashboard/payments/${id}`);
  });

  it("offers no link when the action refused", async () => {
    const missing = await orders.captureOrderAction("ORD-NOTHERE");

    expect(missing.success).toBe(false);
    expect(missing.href).toBeUndefined();
    expect(missing.hrefLabel).toBeUndefined();
  });

  it("offers no link when the row is not an Orders v2 order", async () => {
    // A Transaction Search reporting row: its id is a transaction_id, and
    // the actions refuse it outright — so there is nothing to link to.
    const result = await orders.captureOrderAction("7AB12345CD6789012");

    expect(result.success).toBe(false);
    expect(result.href).toBeUndefined();
  });
});

describe("dispute resolutions report the payment they moved money on", () => {
  /** A captured order that disputes itself: the emulator's .79 amounts do. */
  async function disputedCapture(
    value: string,
  ): Promise<{ orderId: string; disputeId: string }> {
    const orderId = await approvedOrder(value);
    expect(
      (await call("POST", ["v2", "checkout", "orders", orderId, "capture"]))
        .status,
    ).toBe(201);

    let disputeId = "";
    await expect
      .poll(async () => {
        const open = await disputeStore.getDisputes();
        disputeId = open.find((d) => d.orderId === orderId)?.id ?? "";
        return disputeId;
      })
      .not.toBe("");
    return { orderId, disputeId };
  }

  it("accept-claim links to the refunded payment", async () => {
    const { orderId, disputeId } = await disputedCapture("45.79");

    const result = await disputes.acceptClaim(disputeId);

    expect(result.success).toBe(true);
    // The client only knows the dispute id; the row comes from the stored
    // dispute, so a UI that never learned the order id still gets the link.
    expect(result.href).toBe(`/dashboard/payments/${orderId}`);
    expect(result.hrefLabel).toBe("View payment");
  });

  it("adjudication links to the payment it settled", async () => {
    const { orderId, disputeId } = await disputedCapture("46.79");

    const result = await disputes.adjudicateDispute(disputeId, "SELLER_FAVOR");

    expect(result.success).toBe(true);
    expect(result.href).toBe(`/dashboard/payments/${orderId}`);
  });

  it("offers no link for a dispute that does not exist", async () => {
    const result = await disputes.acceptClaim("PP-D-NOTHERE");

    expect(result.success).toBe(false);
    expect(result.href).toBeUndefined();
  });
});
