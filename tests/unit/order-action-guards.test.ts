/**
 * Server-side enforcement for the order lifecycle Server Actions.
 *
 * The Payments UI hides the buttons on a Transaction Search reporting row,
 * but hiding is not enforcement — these tests invoke the actions directly,
 * the way any client could. A reporting row's id is PayPal's transaction_id,
 * which is not guaranteed to identify a capture, so every action must refuse
 * it BEFORE any PayPal endpoint is called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";

// revalidatePath needs a Next request context; the guard must reject long
// before it runs, so stub it rather than boot a server.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const dir = mkdtempSync(`${tmpdir()}/studio-guards-`);
// lib/db.ts joins STUDIO_DATA_DIR onto cwd, so hand it a relative path.
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);

// Import AFTER the env var is set — lib/db resolves its path at module load.
const storePromise = import("@/lib/sync-store");
const actionsPromise = import("@/app/actions/order");

// Any network call means the guard failed — fail loudly, not silently.
const fetchTrap = vi.fn(async () => {
  throw new Error("network call reached fetch — the guard did not fire");
});

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchTrap);
  const store = await storePromise;
  await store.insertPayment({
    kind: "transaction",
    // Studio's row key, then PayPal's transaction_id — the guard must refuse
    // the row whichever of the two the caller reached it by.
    id: "1TX00000GUARD0001~T0006~deadbeefdeadbeef",
    transactionId: "1TX00000GUARD0001",
    status: "COMPLETED",
    amount: 42,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-08-01T00:00:00Z",
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("order actions refuse a reporting transaction", () => {
  const cases = [
    ["refundOrderAction", (a: Actions) => a.refundOrderAction],
    ["captureOrderAction", (a: Actions) => a.captureOrderAction],
    ["authorizeOrderAction", (a: Actions) => a.authorizeOrderAction],
    [
      "captureAuthorizationAction",
      (a: Actions) => a.captureAuthorizationAction,
    ],
    ["voidAuthorizationAction", (a: Actions) => a.voidAuthorizationAction],
  ] as const;
  type Actions = Awaited<typeof actionsPromise>;

  it.each(cases)("%s rejects with a clear error", async (_name, pick) => {
    const actions = await actionsPromise;
    const result = await pick(actions)("1TX00000GUARD0001");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Transaction Search reporting row/);
    expect(result.error).toMatch(/transaction_id/);
    // Nothing was sent to PayPal (or the emulator).
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("an unknown id is a plain not-found, not a PayPal call", async () => {
    const actions = await actionsPromise;
    const result = await actions.refundOrderAction("NO-SUCH-ROW");
    expect(result).toEqual({
      success: false,
      error: "Payment NO-SUCH-ROW not found",
    });
    expect(fetchTrap).not.toHaveBeenCalled();
  });
});
