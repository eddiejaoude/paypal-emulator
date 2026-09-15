/**
 * What a Server Action tells the reader when the failure carries no sentence
 * of its own (#426).
 *
 * These are the two boundaries the copy is only ever read at, and neither is
 * reachable from the UI or from e2e, because both need the emulator or the
 * store to misbehave:
 *
 *   1. The work inside the action's `try` throws something with no message:
 *      a non-Error value (a string, a rejected `undefined`), or an `Error`
 *      whose message is empty. That used to return the bare two words #415
 *      removed from the client hook, or `error: ""` — a failure card with
 *      nothing in it.
 *   2. The emulator ANSWERS, with a non-success status and a body carrying
 *      neither `details[0].description` nor `message`, so the dispute and
 *      subscription explainers have nothing of PayPal's own to quote.
 *
 * The contract asserted is the house copy rule rather than one exact string:
 * the sentence names the surface the developer was on, gives a next step, and
 * carries no dash. Precedence is asserted beside it in both directions,
 * because a message the emulator or PayPal already phrased must never be
 * replaced by the fallback.
 *
 * One action per family drives it, table-driven: all five thrown-value
 * fallbacks funnel through `failThrown` (app/actions/result.ts), so a second
 * action per file would re-cover the same helper rather than a new rule.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as DisputeActions from "@/app/actions/dispute";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as InvoiceActions from "@/app/actions/invoice";
import type * as InvoicingHandlers from "@/lib/emulator/handlers/invoicing";
import type * as OrderActions from "@/app/actions/order";
import type * as PayoutActions from "@/app/actions/payout";
import type * as PayoutStore from "@/lib/payout-store";
import type * as PayoutHandlers from "@/lib/emulator/handlers/payouts";
import type * as PayPalApi from "@/lib/paypal-api";
import type * as SubscriptionActions from "@/app/actions/subscription";
import type * as SyncStore from "@/lib/sync-store";
import type * as VaultActions from "@/app/actions/vault";

// revalidatePath needs a Next request context; every path here fails before
// the refresh, or is stubbed out of reaching it.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// One seam per family: the dependency its `try` block calls first, kept real
// except in the test that makes it throw. Spread rather than replaced, so the
// actions' other imports from the same module stay the genuine ones.
vi.mock("@/lib/emulator/handlers", async (importOriginal) => {
  const actual = await importOriginal<typeof HandlersModule>();
  return {
    ...actual,
    handleEmulatorRequest: vi.fn(actual.handleEmulatorRequest),
  };
});
vi.mock("@/lib/emulator/handlers/invoicing", async (importOriginal) => {
  const actual = await importOriginal<typeof InvoicingHandlers>();
  return { ...actual, handleSendInvoice: vi.fn(actual.handleSendInvoice) };
});
vi.mock("@/lib/payout-store", async (importOriginal) => {
  const actual = await importOriginal<typeof PayoutStore>();
  return { ...actual, updatePayoutBatch: vi.fn(actual.updatePayoutBatch) };
});
vi.mock("@/lib/emulator/handlers/payouts", async (importOriginal) => {
  const actual = await importOriginal<typeof PayoutHandlers>();
  return {
    ...actual,
    handleCancelPayoutItem: vi.fn(actual.handleCancelPayoutItem),
  };
});
vi.mock("@/lib/sync-store", async (importOriginal) => {
  const actual = await importOriginal<typeof SyncStore>();
  return { ...actual, setPaymentStatus: vi.fn(actual.setPaymentStatus) };
});
// The order actions reach the emulator over HTTP through lib/paypal-api, and
// no server listens in a unit run. The token mint is the first call inside
// `run`'s try, which is what the thrown-value tests break.
vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: vi.fn(async () => "unit-test-token"),
  capturePayPalOrder: vi.fn(async () => ({})),
  refundCaptureById: vi.fn(async () => ({})),
  authorizePayPalOrder: vi.fn(async () => ({})),
  captureAuthorizationById: vi.fn(async () => ({})),
  voidAuthorizationById: vi.fn(async () => ({})),
}));

tempDataDir("failure-copy", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let invoicing: typeof InvoicingHandlers;
let payoutStore: typeof PayoutStore;
let payoutHandlers: typeof PayoutHandlers;
let paypalApi: typeof PayPalApi;
let dispute: typeof DisputeActions;
let invoice: typeof InvoiceActions;
let order: typeof OrderActions;
let payout: typeof PayoutActions;
let subscription: typeof SubscriptionActions;
let vault: typeof VaultActions;
let store: typeof SyncStore;
let logged: MockInstance<typeof console.error>;

const ORDER_ID = "ORD-COPY0001";
const SETTLE_ID = "ORD-COPY0002";
const BATCH_ID = "PB-COPY0001";
const PROCESSING_BATCH_ID = "PB-COPY0002";
const ITEM_ID = "PAYOUTITEM-COPY01";

// Imported here rather than statically: `tempDataDir` above has to point
// STUDIO_DATA_DIR at the throwaway directory before anything under test
// reads it, which is the harness every store-backed unit file uses.
beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  invoicing = await import("@/lib/emulator/handlers/invoicing");
  payoutStore = await import("@/lib/payout-store");
  payoutHandlers = await import("@/lib/emulator/handlers/payouts");
  paypalApi = await import("@/lib/paypal-api");
  dispute = await import("@/app/actions/dispute");
  invoice = await import("@/app/actions/invoice");
  order = await import("@/app/actions/order");
  payout = await import("@/app/actions/payout");
  subscription = await import("@/app/actions/subscription");
  vault = await import("@/app/actions/vault");
  store = await import("@/lib/sync-store");

  // The order and payout actions each read their row before the seam, so the
  // guard passes and the thrown value is what the action meets.
  await store.insertPayment(
    {
      kind: "order",
      id: ORDER_ID,
      status: "APPROVED",
      intent: "CAPTURE",
      amount: 42,
      currency: "USD",
      customer: "buyer@example.com",
      createdAt: "2026-08-01T00:00:00Z",
    },
    "emulator",
  );
  await payoutStore.insertPayoutBatch({
    id: BATCH_ID,
    status: "PENDING",
    senderBatchId: "copy-0001",
    amount: 0,
    currency: "USD",
    fees: 0,
    items: [],
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  });
  // Settlement checks the row's own status INSIDE its try, so its seam has to
  // be reachable: an eCheck capture waiting to clear, and the store write
  // that lands the outcome.
  await store.insertPayment(
    {
      kind: "order",
      id: SETTLE_ID,
      status: "PENDING_SETTLEMENT",
      intent: "CAPTURE",
      amount: 24,
      currency: "USD",
      customer: "buyer@example.com",
      createdAt: "2026-08-01T00:00:00Z",
    },
    "emulator",
  );
  // A batch mid-flight, for the completion step, carrying the one item the
  // item-cancel action needs to find. The item is UNCLAIMED, so completion's
  // own loop skips it and both actions reach their seam without either
  // writing anything first.
  await payoutStore.insertPayoutBatch({
    id: PROCESSING_BATCH_ID,
    status: "PROCESSING",
    senderBatchId: "copy-0002",
    amount: 5,
    currency: "USD",
    fees: 0,
    items: [
      {
        id: ITEM_ID,
        batchId: PROCESSING_BATCH_ID,
        status: "UNCLAIMED",
        amount: 5,
        currency: "USD",
        receiver: "payee@example.com",
        recipientType: "EMAIL",
        senderItemId: "copy-item-0001",
        createdAt: "2026-08-01T00:00:00Z",
        updatedAt: "2026-08-01T00:00:00Z",
      },
    ],
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  });

  // The dropped cause is logged rather than returned, so the terminal is the
  // only record of it: kept quiet here, and asserted below.
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllMocks();
});

/** A failed action result, narrowed to the two fields the reader sees. */
type Failure = { success: boolean; error?: string };

/**
 * One family, reduced to "break its seam, then press its button".
 * `surface` is the phrase the sentence must name; `thrown` is whatever the
 * seam should throw on this call.
 */
const FAMILIES = [
  [
    "invoice",
    "update that invoice",
    (thrown: unknown) => {
      vi.mocked(invoicing.handleSendInvoice).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> => invoice.sendInvoiceAction("INV2-COPY-0001"),
  ],
  [
    "vault",
    "forget that payment method",
    (thrown: unknown) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> => vault.deletePaymentTokenAction("8kk8451t"),
  ],
  [
    "payout processing",
    "process that payout batch",
    (thrown: unknown) => {
      vi.mocked(payoutStore.updatePayoutBatch).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> => payout.processPayoutBatchAction(BATCH_ID),
  ],
  [
    "order capture",
    "update that payment",
    (thrown: unknown) => {
      vi.mocked(paypalApi.getPayPalToken).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> => order.captureOrderAction(ORDER_ID),
  ],
  [
    "subscription",
    "run that subscription action",
    (thrown: unknown) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> => subscription.suspendSubscriber("I-COPY00001"),
  ],
  [
    "order refund",
    "refund that payment",
    (thrown: unknown) => {
      vi.mocked(paypalApi.getPayPalToken).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> => order.refundOrderAction(ORDER_ID),
  ],
  [
    "order settlement",
    "settle that capture",
    (thrown: unknown) => {
      vi.mocked(store.setPaymentStatus).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> => order.settleCaptureAction(SETTLE_ID, "complete"),
  ],
  [
    "payout completion",
    "complete that payout batch",
    (thrown: unknown) => {
      vi.mocked(payoutStore.updatePayoutBatch).mockImplementationOnce(() => {
        throw thrown;
      });
    },
    (): Promise<Failure> =>
      payout.completePayoutBatchAction(PROCESSING_BATCH_ID),
  ],
  [
    "payout item cancel",
    "cancel that payout item",
    (thrown: unknown) => {
      vi.mocked(payoutHandlers.handleCancelPayoutItem).mockImplementationOnce(
        () => {
          throw thrown;
        },
      );
    },
    (): Promise<Failure> => payout.cancelPayoutItemAction(ITEM_ID),
  ],
] as const;

/**
 * The house copy rule, as an assertion: what failed, and what to do next,
 * with no dash of any kind in a string a developer reads.
 */
function expectSentence(error: string | undefined, surface: string): void {
  expect(error).toContain(`Studio could not ${surface}.`);
  expect(error).toMatch(/try again\.$/);
  expect(error).not.toMatch(/[—–]/);
}

describe("a throw that carries no message still names the surface", () => {
  it.each(FAMILIES)(
    "%s: boundary, the work throws a non-Error value",
    async (_family, surface, breakSeam, act) => {
      breakSeam("the store exploded");

      const result = await act();

      expect(result.success).toBe(false);
      expectSentence(result.error, surface);
    },
  );

  it.each(FAMILIES)(
    "%s: boundary, the work throws an Error with an empty message",
    async (_family, surface, breakSeam, act) => {
      // This used to return `error: ""`, which renders as a failure card with
      // no sentence in it at all.
      breakSeam(new Error(""));

      const result = await act();

      expect(result.success).toBe(false);
      expectSentence(result.error, surface);
    },
  );

  it.each(FAMILIES)(
    "%s: happy path, a real Error.message wins over the fallback",
    async (_family, surface, breakSeam, act) => {
      breakSeam(new Error("INVOICE_NOT_SENDABLE: the invoice is not a draft"));

      const result = await act();

      expect(result).toEqual({
        success: false,
        error: "INVOICE_NOT_SENDABLE: the invoice is not a draft",
      });
      expect(result.error).not.toContain(`Studio could not ${surface}`);
    },
  );

  it("logs the thrown value it could not report", async () => {
    vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(() => {
      throw "the store exploded";
    });

    await vault.deletePaymentTokenAction("8kk8451t");

    // Two audiences: the reader got one sentence, the terminal keeps the
    // value, which is the only surviving record of what was thrown.
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("forget that payment method"),
      "the store exploded",
    );
  });
});

/**
 * The other shape: the emulator answered, and the answer said no without
 * saying why. Worded as a refusal rather than as a failed attempt, because
 * the call was made and it was answered.
 */
const EXPLAINERS = [
  [
    "dispute",
    /Studio's emulator refused that dispute action and gave no reason\./,
    (): Promise<Failure> => dispute.acceptClaim("PP-D-COPY01"),
  ],
  [
    "subscription",
    /Studio's emulator refused that subscription action and gave no reason\./,
    (): Promise<Failure> => subscription.suspendSubscriber("I-COPY00001"),
  ],
] as const;

describe("an emulator refusal with no reason in it still names the surface", () => {
  it.each(EXPLAINERS)(
    "%s: boundary, the error body carries neither description nor message",
    async (_family, sentence, act) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(
        async () => ({ status: 500, body: {} }),
      );

      const result = await act();

      expect(result.success).toBe(false);
      expect(result.error).toMatch(sentence);
      expect(result.error).toMatch(/try again\.$/);
      expect(result.error).not.toMatch(/[—–]/);
    },
  );

  it.each(EXPLAINERS)(
    "%s: happy path, PayPal's own description wins over the fallback",
    async (_family, sentence, act) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(
        async () => ({
          status: 422,
          body: {
            message: "The requested action could not be performed.",
            details: [{ description: "RESOURCE_NOT_ELIGIBLE: already final" }],
          },
        }),
      );

      const result = await act();

      expect(result).toEqual({
        success: false,
        error: "RESOURCE_NOT_ELIGIBLE: already final",
      });
      expect(result.error).not.toMatch(sentence);
    },
  );
});
