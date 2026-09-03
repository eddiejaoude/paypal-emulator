/**
 * Server-side enforcement for the order lifecycle Server Actions.
 *
 * The Payments UI hides the buttons on a Transaction Search reporting row and
 * the page only renders at all offline, but hiding is not enforcement — these
 * tests invoke the actions directly, the way any client could. Two gates must
 * hold BEFORE any PayPal endpoint is called:
 *
 *   - offline mode: the capture/authorization ids these actions use are
 *     derived from the order id by the emulator (`CAP-…` / `AUTH-…`), so
 *     outside offline mode they would aim a meaningless id at real PayPal;
 *   - an Orders v2 order: a reporting row's id is PayPal's transaction_id,
 *     which is not guaranteed to identify a capture.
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
// No credentials → offline.db, which is the only mode these actions serve.
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

// Import AFTER the env var is set — lib/db resolves its path at module load.
const storePromise = import("@/lib/sync-store");
const actionsPromise = import("@/app/actions/order");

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
// traps the emulator (127.0.0.1) as much as api-m.paypal.com: lib/paypal-api
// reaches both through fetch.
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
 * The mode gate. `CAP-`/`AUTH-` ids are minted from the order id by the
 * emulator, so no action may run against a real PayPal base URL — not even
 * for a row that is unambiguously an Orders v2 order.
 */
describe("order actions refuse outside offline mode", () => {
  const saved = {
    env: process.env.PAYPAL_ENVIRONMENT,
    id: process.env.PAYPAL_CLIENT_ID,
    secret: process.env.PAYPAL_CLIENT_SECRET,
  };

  beforeAll(async () => {
    // Credentials + a non-offline environment is exactly what puts Studio in
    // sandbox mode (lib/state-store.ts envForDataSource).
    process.env.PAYPAL_ENVIRONMENT = "sandbox";
    process.env.PAYPAL_CLIENT_ID = "test-client-id";
    process.env.PAYPAL_CLIENT_SECRET = "test-secret";
    // Seed the same order into the now-active sandbox.db, so a missing mode
    // gate would sail past requireOrder and reach fetch rather than fail with
    // a not-found. That makes "no PayPal request attempted" the assertion.
    const store = await storePromise;
    await store.insertPayment({
      kind: "order",
      id: "ORD-GUARD-0001",
      status: "COMPLETED",
      intent: "CAPTURE",
      amount: 42,
      currency: "USD",
      customer: "buyer@example.com",
      createdAt: "2026-08-01T00:00:00Z",
    });
  });

  afterAll(() => {
    process.env.PAYPAL_ENVIRONMENT = saved.env;
    if (saved.id === undefined) delete process.env.PAYPAL_CLIENT_ID;
    else process.env.PAYPAL_CLIENT_ID = saved.id;
    if (saved.secret === undefined) delete process.env.PAYPAL_CLIENT_SECRET;
    else process.env.PAYPAL_CLIENT_SECRET = saved.secret;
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
