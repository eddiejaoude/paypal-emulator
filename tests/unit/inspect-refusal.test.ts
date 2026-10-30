/**
 * The object inspector refuses an id that is not shaped like one before it
 * asks any store about it (#1223): a path segment such as `../x`, a value
 * longer than any id, and the empty id.
 *
 * Every module the resolver reads from is replaced by vitest's automock, so
 * a lookup the refusal let through shows up as a call on the mock.
 */
import { describe, expect, it, vi } from "vitest";
import { inspectId } from "@/lib/inspect";
import * as apiLogs from "@/lib/api-log-store";
import * as disputes from "@/lib/dispute-store";
import * as payments from "@/lib/emulator/handlers/payments";
import * as env from "@/lib/env";
import * as invoices from "@/lib/invoice-store";
import * as paypal from "@/lib/paypal";
import * as payouts from "@/lib/payout-store";
import * as webhooks from "@/lib/webhook-store";

vi.mock("@/lib/api-log-store");
vi.mock("@/lib/dispute-store");
vi.mock("@/lib/emulator/handlers/payments");
vi.mock("@/lib/env");
vi.mock("@/lib/invoice-store");
vi.mock("@/lib/paypal");
vi.mock("@/lib/payout-store");
vi.mock("@/lib/webhook-store");

const LOOKUPS = [
  apiLogs.resourceKindsForId,
  apiLogs.getApiLogPage,
  disputes.getDisputeById,
  payments.handleGetCapture,
  env.isOffline,
  invoices.getInvoiceById,
  paypal.getPayment,
  paypal.getSubscriber,
  paypal.countPaymentsForTransactionId,
  payouts.getPayoutBatchById,
  payouts.getPayoutItemById,
  webhooks.findEventSummaryById,
];

describe("inspectId refuses without a lookup", () => {
  for (const [name, id] of [
    ["a path that climbs", "../x"],
    ["an encoded slash", "a%2Fb"],
    ["a 129-character id", "A".repeat(129)],
    ["the empty id", ""],
    ["an id with a space", "ORD 1"],
  ] as const) {
    it(name, async () => {
      expect(await inspectId(id)).toEqual({ kind: "refused" });
      for (const lookup of LOOKUPS) {
        expect(vi.mocked(lookup)).not.toHaveBeenCalled();
      }
    });
  }

  it("boundary: a 128-character id is looked up", async () => {
    vi.mocked(apiLogs.resourceKindsForId).mockResolvedValue([]);
    vi.mocked(apiLogs.getApiLogPage).mockResolvedValue({ logs: [], total: 0 });
    vi.mocked(env.isOffline).mockResolvedValue(false);
    const result = await inspectId("A".repeat(128));
    expect(result).toEqual({ kind: "none", mentions: [], mentionTotal: 0 });
    expect(vi.mocked(paypal.getPayment)).toHaveBeenCalledWith("A".repeat(128));
  });
});
