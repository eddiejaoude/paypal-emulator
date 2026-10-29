/**
 * The dashboard actions that drive an emulator handler in-process, with no
 * HTTP in between, each record one API Requests row (#1239): the path the
 * HTTP route would have matched, `target: "emulator"`, and the dashboard as
 * the sender. The same action called from inside an MCP tool records as
 * `mcp`, which is the whole point of setting the origin once at dispatch.
 *
 * The handlers are stubbed to answer success: what is under test is the
 * wiring at each call site (which path, which body, which origin), not the
 * emulator's state machines, which their own suites cover. The rows land in
 * a real SQLite file in a temp dir, read back through the real store.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as InvoicingModule from "@/lib/emulator/handlers/invoicing";
import type * as PayoutsModule from "@/lib/emulator/handlers/payouts";
import type * as PayoutStoreModule from "@/lib/payout-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const answers = vi.hoisted(() => ({
  ok: async (): Promise<EmulatorResponse> => ({ status: 200, body: {} }),
}));

vi.mock("@/lib/emulator/handlers", async (importOriginal) => ({
  ...(await importOriginal<typeof HandlersModule>()),
  // The success each caller reads: 204 for a vault delete and a subscription
  // lifecycle move, 200 for a revise and every dispute action.
  handleEmulatorRequest: vi.fn(
    async (method: string, segments: string[]): Promise<EmulatorResponse> => {
      const lifecycle =
        segments.includes("subscriptions") && segments.at(-1) !== "revise";
      return {
        status: method === "DELETE" || lifecycle ? 204 : 200,
        body: {},
      };
    },
  ),
}));
vi.mock("@/lib/emulator/handlers/invoicing", async (importOriginal) => ({
  ...(await importOriginal<typeof InvoicingModule>()),
  handleSendInvoice: vi.fn(answers.ok),
  handleRecordInvoicePayment: vi.fn(answers.ok),
  handleCancelInvoice: vi.fn(answers.ok),
}));
vi.mock("@/lib/emulator/handlers/payouts", async (importOriginal) => ({
  ...(await importOriginal<typeof PayoutsModule>()),
  handleCancelPayoutItem: vi.fn(answers.ok),
}));
vi.mock("@/lib/payout-store", async (importOriginal) => ({
  ...(await importOriginal<typeof PayoutStoreModule>()),
  getPayoutItemById: vi.fn(async () => ({ batchId: "BATCH-1" })),
}));

tempDataDir("action-call-recording", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

beforeEach(async () => {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.batch(
    ["DELETE FROM api_logs", "DELETE FROM api_log_resources"],
    "write",
  );
});

/** Every row recorded so far, as [method, path, target, origin, body]. */
async function rows(): Promise<string[][]> {
  const { getApiLogs } = await import("@/lib/api-log-store");
  return (await getApiLogs(20)).map((log) => [
    log.method,
    log.path,
    log.target,
    log.origin ?? "app",
    log.requestBody,
  ]);
}

const cases: [string, () => Promise<{ success: boolean }>, string[]][] = [
  [
    "a dispute accept-claim",
    async () => (await import("@/app/actions/dispute")).acceptClaim("PP-D-1"),
    ["POST", "/v1/customer/disputes/PP-D-1/accept-claim", ""],
  ],
  [
    "a dispute adjudication",
    async () =>
      (await import("@/app/actions/dispute")).adjudicateDispute(
        "PP-D-2",
        "BUYER_FAVOR",
      ),
    [
      "POST",
      "/v1/customer/disputes/PP-D-2/adjudicate",
      JSON.stringify({ adjudication_outcome: "BUYER_FAVOR" }),
    ],
  ],
  [
    "a dispute message",
    async () =>
      (await import("@/app/actions/dispute")).sendDisputeMessage(
        "PP-D-3",
        "We shipped it.",
      ),
    [
      "POST",
      "/v1/customer/disputes/PP-D-3/send-message",
      JSON.stringify({ message: "We shipped it." }),
    ],
  ],
  [
    "a vault token delete",
    async () =>
      (await import("@/app/actions/vault")).deletePaymentTokenAction("TOKEN-1"),
    ["DELETE", "/v3/vault/payment-tokens/TOKEN-1", ""],
  ],
  [
    "an invoice send",
    async () =>
      (await import("@/app/actions/invoice")).sendInvoiceAction("INV2-1"),
    ["POST", "/v2/invoicing/invoices/INV2-1/send", ""],
  ],
  [
    "an invoice payment",
    async () =>
      (await import("@/app/actions/invoice")).recordInvoicePaymentAction(
        "INV2-2",
      ),
    [
      "POST",
      "/v2/invoicing/invoices/INV2-2/payments",
      JSON.stringify({ type: "EXTERNAL", method: "BANK_TRANSFER" }),
    ],
  ],
  [
    "an invoice cancel",
    async () =>
      (await import("@/app/actions/invoice")).cancelInvoiceAction("INV2-3"),
    ["POST", "/v2/invoicing/invoices/INV2-3/cancel", ""],
  ],
  [
    "a payout item cancel",
    async () =>
      (await import("@/app/actions/payout")).cancelPayoutItemAction("ITEM-1"),
    ["POST", "/v1/payments/payouts-item/ITEM-1/cancel", ""],
  ],
  [
    "a subscription cancel",
    async () =>
      (await import("@/app/actions/subscription")).cancelSubscriber("I-SUB1"),
    [
      "POST",
      "/v1/billing/subscriptions/I-SUB1/cancel",
      JSON.stringify({ reason: "Cancelled from PayPal Emulator" }),
    ],
  ],
  [
    "a subscription revise",
    async () =>
      (await import("@/app/actions/subscription")).reviseSubscriber(
        "I-SUB2",
        "P-PLAN",
      ),
    [
      "POST",
      "/v1/billing/subscriptions/I-SUB2/revise",
      JSON.stringify({ plan_id: "P-PLAN" }),
    ],
  ],
];

describe("dashboard actions that call the emulator in-process", () => {
  it.each(cases)(
    "%s records one row on the route it stands in for, as the dashboard's",
    async (_label, run, [method, path, body]) => {
      const result = await run();
      expect(result.success).toBe(true);
      expect(await rows()).toEqual([
        [method ?? "", path ?? "", "emulator", "dashboard", body ?? ""],
      ]);
    },
  );

  it("records the same action as an MCP tool's inside one", async () => {
    const { withCallOrigin } = await import("@/lib/call-origin");
    const { cancelSubscriber } = await import("@/app/actions/subscription");
    const result = await withCallOrigin("mcp", () =>
      cancelSubscriber("I-SUB-MCP"),
    );
    expect(result.success).toBe(true);
    expect(await rows()).toEqual([
      [
        "POST",
        "/v1/billing/subscriptions/I-SUB-MCP/cancel",
        "emulator",
        "mcp",
        JSON.stringify({ reason: "Cancelled from PayPal Emulator" }),
      ],
    ]);
  });

  it("records nothing for an action refused before it reached the emulator", async () => {
    const { acceptClaim } = await import("@/app/actions/dispute");
    const result = await acceptClaim("not an id/");
    expect(result.success).toBe(false);
    expect(await rows()).toEqual([]);
  });
});
