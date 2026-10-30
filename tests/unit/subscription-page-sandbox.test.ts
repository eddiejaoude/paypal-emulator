/**
 * The subscription page's Resource JSON and Transactions pointed at PayPal's
 * sandbox (#1218): the page must never call PayPal to draw itself, so it
 * shows the newest answer the recording proxy stored for the same call, or
 * an empty state when none was recorded.
 *
 * `fetch` throws for the whole file, so any network call fails the test that
 * made it. Real SQLite in a temp dir with one stored credential profile,
 * which is what puts PayPal Emulator on the sandbox target.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as ApiLogStoreModule from "@/lib/api-log-store";
import type * as EnvModule from "@/lib/env";
import type * as ResourceModule from "@/lib/subscription-resource";
import type * as ResourceJsonModule from "@/lib/resource-json";

tempDataDir("subscription-page-sandbox", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});
delete process.env.PAYPAL_EMULATOR_PAYPAL_API_BASE;

let logs: typeof ApiLogStoreModule;
let env: typeof EnvModule;
let resource: typeof ResourceModule;
let reads: typeof ResourceJsonModule;
const network = vi.fn(() => {
  throw new Error("the subscription page must not call the network");
});

const ID = "I-SANDBOX-READ";

beforeAll(async () => {
  // Deferred so PAYPAL_EMULATOR_DATA_DIR is set before any of these first
  // reads it, the pattern tests/support/temp-data-dir.ts documents.
  logs = await import("@/lib/api-log-store");
  env = await import("@/lib/env");
  resource = await import("@/lib/subscription-resource");
  reads = await import("@/lib/resource-json");
  vi.stubGlobal("fetch", network);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** One recorded call, as the proxy stores it. */
function record(
  id: string,
  path: string,
  status: number,
  body: unknown,
  createdAt: string,
  origin?: "explorer",
) {
  return logs.addApiLog({
    id,
    method: "GET",
    path,
    status,
    durationMs: 10,
    target: "sandbox",
    requestHeaders: {},
    requestBody: "",
    responseBody: JSON.stringify(body),
    createdAt,
    ...(origin ? { origin } : {}),
  });
}

describe("on the sandbox target", () => {
  it("is not offline, so nothing below is the emulator's answer", async () => {
    expect(await env.isOffline()).toBe(false);
  });

  it("shows empty states, not errors, when no read is recorded, and calls nothing", async () => {
    expect(
      await reads.getResourceJson(reads.RESOURCE_READS.subscription, ID),
    ).toEqual({
      source: { kind: "none" },
      text: null,
    });
    expect(await resource.getSubscriptionTransactions(ID)).toEqual({
      source: { kind: "none" },
      rows: [],
    });
    expect(network).not.toHaveBeenCalled();
  });

  it("shows the newest successful recorded read of the subscription itself", async () => {
    await record(
      "req-old",
      `/v1/billing/subscriptions/${ID}`,
      200,
      { id: ID, status: "APPROVAL_PENDING" },
      "2026-05-01T10:00:00.000Z",
    );
    await record(
      "req-new",
      `/v1/billing/subscriptions/${ID}?fields=plan`,
      200,
      { id: ID, status: "ACTIVE" },
      "2026-05-02T10:00:00.000Z",
    );
    // Newer, but none is the subscription as the app received it: a 404 is
    // an error object, a read the API Explorer sent is PayPal Emulator's
    // and not the app's, and the transactions list is a different resource
    // under the same id.
    await record(
      "req-explorer",
      `/v1/billing/subscriptions/${ID}`,
      200,
      { id: ID, status: "SUSPENDED" },
      "2026-05-02T12:00:00.000Z",
      "explorer",
    );
    await record(
      "req-404",
      `/v1/billing/subscriptions/${ID}`,
      404,
      { name: "RESOURCE_NOT_FOUND" },
      "2026-05-03T10:00:00.000Z",
    );
    await record(
      "req-transactions",
      `/v1/billing/subscriptions/${ID}/transactions?start_time=2026-01-01T00:00:00Z&end_time=2026-12-31T00:00:00Z`,
      200,
      {
        transactions: [
          {
            id: "SALE-SANDBOX-1",
            status: "COMPLETED",
            time: "2026-05-01T10:00:00Z",
            amount_with_breakdown: {
              gross_amount: { value: "29.00", currency_code: "USD" },
              fee_amount: { value: "1.14", currency_code: "USD" },
              net_amount: { value: "27.86", currency_code: "USD" },
            },
          },
        ],
      },
      "2026-05-04T10:00:00.000Z",
    );

    const json = await reads.getResourceJson(
      reads.RESOURCE_READS.subscription,
      ID,
    );
    expect(json.source).toEqual({
      kind: "recorded",
      logId: "req-new",
      recordedAt: "2026-05-02T10:00:00.000Z",
    });
    expect(JSON.parse(json.text ?? "null")).toEqual({
      id: ID,
      status: "ACTIVE",
    });

    const transactions = await resource.getSubscriptionTransactions(ID);
    expect(transactions.source).toEqual({
      kind: "recorded",
      logId: "req-transactions",
      recordedAt: "2026-05-04T10:00:00.000Z",
    });
    expect(transactions.rows).toEqual([
      {
        id: "SALE-SANDBOX-1",
        status: "COMPLETED",
        time: "2026-05-01T10:00:00Z",
        gross: { amount: 29, currency: "USD" },
        fee: { amount: 1.14, currency: "USD" },
        net: { amount: 27.86, currency: "USD" },
      },
    ]);
    expect(network).not.toHaveBeenCalled();
  });
});
