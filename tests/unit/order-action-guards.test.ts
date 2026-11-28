/**
 * Server-side enforcement for the order lifecycle Server Actions.
 *
 * The Payments UI hides the buttons on a Transaction Search reporting row,
 * and hides every money button on the sandbox target, but hiding is not
 * enforcement — these tests invoke the actions directly, the way any client
 * could. Two gates must hold BEFORE any PayPal endpoint is called:
 *
 *   - offline mode: the capture/authorization ids these actions use are
 *     derived from the order id by the emulator (`CAP-…` / `AUTH-…`), so
 *     outside offline mode they would aim a meaningless id at real PayPal;
 *   - an Orders v2 order: a reporting row's id is PayPal's transaction_id,
 *     which is not guaranteed to identify a capture.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
} from "../support/credential-profiles";

// revalidatePath needs a Next request context; the guard must reject long
// before it runs, so stub it rather than boot a server.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// No forward target: the Settle cases below emit webhooks, which must be
// recorded in-process rather than reach `fetchTrap`.
tempDataDir("guards", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
const storePromise = import("@/lib/sync-store");
const actionsPromise = import("@/app/actions/order");
const webhooksPromise = import("@/lib/webhook-store");

type Actions = Awaited<typeof actionsPromise>;

/**
 * Every exported action, reduced to the same one-argument shape so a single
 * table can drive them. Settlement takes an outcome; the rest take only an id.
 */
const ACTIONS = [
  ["captureOrderAction", (a: Actions, id: string) => a.captureOrderAction(id)],
  ["refundOrderAction", (a: Actions, id: string) => a.refundOrderAction(id)],
  [
    "settleCaptureAction",
    (a: Actions, id: string) => a.settleCaptureAction(id, "complete"),
  ],
  [
    "authorizeOrderAction",
    (a: Actions, id: string) => a.authorizeOrderAction(id),
  ],
  [
    "captureAuthorizationAction",
    (a: Actions, id: string) => a.captureAuthorizationAction(id),
  ],
  [
    "voidAuthorizationAction",
    (a: Actions, id: string) => a.voidAuthorizationAction(id),
  ],
] as const;

// Any network call means the guard failed — fail loudly, not silently. This
// traps the emulator (127.0.0.1) as much as PayPal's sandbox host:
// lib/paypal-api reaches both through fetch.
const fetchTrap = vi.fn(async () => {
  throw new Error("network call reached fetch — the guard did not fire");
});

// File-wide: the hooks below seed their rows with the trap in place, and the
// Settle cases emit webhooks, so a call from a seed, or one an earlier test
// set off, fails every refusal after it. Vitest 5 clears mock history before
// each test unless told otherwise (`clearMocks`), which would confine each
// check to its own test, so this file keeps the history (#1002).
vi.setConfig({ clearMocks: false });

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchTrap);
  const store = await storePromise;
  await store.insertPayment(
    {
      kind: "transaction",
      // PayPal Emulator's row key, then PayPal's transaction_id — the guard must refuse
      // the row whichever of the two the caller reached it by.
      id: "1TX00000GUARD0001~T0006~deadbeefdeadbeef",
      transactionId: "1TX00000GUARD0001",
      status: "COMPLETED",
      amount: 42,
      currency: "USD",
      customer: "buyer@example.com",
      createdAt: "2026-08-01T00:00:00Z",
    },
    "reporting",
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("order actions refuse a reporting transaction", () => {
  it.each(ACTIONS)("%s rejects with a clear error", async (_name, call) => {
    const actions = await actionsPromise;
    const result = await call(actions, "1TX00000GUARD0001");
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

/**
 * The input gate (#173). `refundOrderAction` used to hand its `amount`
 * straight to `toFixed(2)`, which turns NaN into the string "NaN" and a
 * negative into a negative refund body; the amount is now parsed by the
 * action itself, and an over-refund is refused against the row's own
 * remaining balance rather than left for the emulator to catch.
 */
describe("order actions refuse an amount they cannot send", () => {
  beforeAll(async () => {
    const store = await storePromise;
    await store.insertPayment(
      {
        kind: "order",
        id: "ORD-MONEY001",
        status: "PARTIALLY_REFUNDED",
        intent: "CAPTURE",
        amount: 42,
        // $40 of the $42 capture is already refunded, so $2 remains.
        refundedAmount: 40,
        currency: "USD",
        customer: "buyer@example.com",
        createdAt: "2026-08-01T00:00:00Z",
      },
      "emulator",
    );
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a negative amount", -5],
    ["zero", 0],
    ["a fraction of a cent", 1.005],
  ])("refuses %s", async (_label, amount) => {
    const actions = await actionsPromise;
    const result = await actions.refundOrderAction("ORD-MONEY001", amount);
    expect(result).toEqual({
      success: false,
      error: expect.stringMatching(/refund amount greater than zero/),
    });
    // The acceptance criterion of #173: nothing was sent.
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("refuses more than the capture still has refundable", async () => {
    const actions = await actionsPromise;
    const result = await actions.refundOrderAction("ORD-MONEY001", 2.01);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/exceeds the 2.00 USD still refundable/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("refuses an id that could not be one", async () => {
    const actions = await actionsPromise;
    const result = await actions.refundOrderAction("../../v1/oauth2/token");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a payment id/);
    // Refused before the lookup, so the message is about the id's shape
    // rather than a row that was never going to be found.
    expect(result.error).not.toMatch(/not found/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("refuses a settlement outcome that is neither", async () => {
    const actions = await actionsPromise;
    const result = await actions.settleCaptureAction(
      "ORD-MONEY001",
      // The type says otherwise; a public POST does not have to agree, and
      // falling through would have DENIED the capture.
      "settle" as "complete",
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/complete or deny/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });
});

/**
 * What Settle and Fail settlement send for an eCheck capture (#1267). An
 * order-level handler must not ship before the eCheck clears, so
 * CHECKOUT.ORDER.COMPLETED comes with the settlement, after the capture's
 * own PAYMENT.CAPTURE.COMPLETED, and never with a denial.
 */
describe("settling an eCheck capture", () => {
  async function pendingEcheck(id: string): Promise<void> {
    const store = await storePromise;
    await store.insertPayment(
      {
        kind: "order",
        id,
        status: "PENDING_SETTLEMENT",
        intent: "CAPTURE",
        amount: 10.49,
        currency: "USD",
        customer: "buyer@example.com",
        createdAt: "2026-08-01T00:00:00Z",
      },
      "emulator",
    );
  }

  async function deliveredFor(id: string) {
    const webhooks = await webhooksPromise;
    return webhooks.getEventsForResources([id], 10);
  }

  it("Settle sends PAYMENT.CAPTURE.COMPLETED, then CHECKOUT.ORDER.COMPLETED", async () => {
    await pendingEcheck("ORD-SETTLE001");
    const actions = await actionsPromise;
    const result = await actions.settleCaptureAction(
      "ORD-SETTLE001",
      "complete",
    );
    // The toast names both events, in the order they were sent.
    expect(result).toMatchObject({
      success: true,
      firedEvent: "PAYMENT.CAPTURE.COMPLETED → CHECKOUT.ORDER.COMPLETED",
    });

    // Awaited by the action, so both are stored when it returns.
    const delivered = await deliveredFor("ORD-SETTLE001");
    expect(delivered.map((event) => event.type).sort()).toEqual([
      "CHECKOUT.ORDER.COMPLETED",
      "PAYMENT.CAPTURE.COMPLETED",
    ]);
    const [captured, completed] = [
      "PAYMENT.CAPTURE.COMPLETED",
      "CHECKOUT.ORDER.COMPLETED",
    ].map((type) => delivered.find((event) => event.type === type)?.receivedAt);
    expect(String(captured) <= String(completed)).toBe(true);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("boundary: Fail settlement sends PAYMENT.CAPTURE.DENIED only", async () => {
    await pendingEcheck("ORD-SETTLE002");
    const actions = await actionsPromise;
    const result = await actions.settleCaptureAction("ORD-SETTLE002", "deny");
    expect(result).toMatchObject({
      success: true,
      firedEvent: "PAYMENT.CAPTURE.DENIED",
    });
    expect(
      (await deliveredFor("ORD-SETTLE002")).map((event) => event.type),
    ).toEqual(["PAYMENT.CAPTURE.DENIED"]);
  });
});

/**
 * The mode gate. `CAP-`/`AUTH-` ids are minted from the order id by the
 * emulator, so no action may run against a real PayPal base URL — not even
 * for a row that is unambiguously an Orders v2 order.
 */
describe("order actions refuse outside offline mode", () => {
  beforeAll(async () => {
    // A stored profile with the offline pin lifted is exactly what puts
    // PayPal Emulator in sandbox mode (lib/state-store.ts envForDataSource).
    delete process.env.PAYPAL_EMULATOR_OFFLINE;
    await restoreStoredProfile();
    // Seed the same order into the now-active profile's database, so a
    // missing mode gate would sail past requireOrder and reach fetch rather
    // than fail with a not-found. That makes "no PayPal request attempted"
    // the assertion.
    const store = await storePromise;
    await store.insertPayment(
      {
        kind: "order",
        id: "ORD-GUARD-0001",
        status: "COMPLETED",
        intent: "CAPTURE",
        amount: 42,
        currency: "USD",
        customer: "buyer@example.com",
        createdAt: "2026-08-01T00:00:00Z",
      },
      "emulator",
    );
  });

  afterAll(async () => {
    await clearStoredProfiles();
    process.env.PAYPAL_EMULATOR_OFFLINE = "1";
  });

  it.each(ACTIONS)("%s refuses in sandbox mode", async (_name, call) => {
    const actions = await actionsPromise;
    const result = await call(actions, "ORD-GUARD-0001");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/offline-only/);
    expect(result.error).toMatch(/capture and authorization ids/);
    // Refused before the token fetch and before any capture/refund/void call:
    // nothing reached fetch, so no `CAP-`/`AUTH-` id left the process.
    expect(fetchTrap).not.toHaveBeenCalled();
  });
});
