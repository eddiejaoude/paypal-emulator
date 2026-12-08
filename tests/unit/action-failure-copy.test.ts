/**
 * What a Server Action tells the reader when the failure carries no sentence
 * of its own (#426).
 *
 * Two boundaries, and neither is reachable from a browser, because both need
 * the emulator or the store to misbehave:
 *
 *   1. The work inside the action's `try` throws something with no message:
 *      a non-Error value, or an `Error` whose message is empty. That used to
 *      return the bare two words #415 removed from the client hook, or
 *      `error: ""`, which `useServerAction` passes through `??` and renders
 *      as a failure card with nothing in it.
 *   2. The emulator ANSWERS, with a non-success status and a body carrying
 *      neither `details[0].description` nor `message` (or carrying an empty
 *      one), so the explainers have nothing of PayPal's own to quote.
 *
 * ONE ROW PER CALL SITE, not per file and not per string. The phrase is the
 * only thing that differs between call sites, and the plausible bug is a call
 * site pointed at the wrong one: a per-file row would pass on a neighbor's
 * copy, and a test that called `failThrown` directly would prove nothing
 * about any call site at all. Each row therefore drives the real action, with
 * the one dependency its `try` block reaches first made to throw.
 *
 * What is NOT repeated per row: the conditions that live in the helper rather
 * than at the call site. An `Error` with an empty message, the precedence of
 * a real message over the fallback, and the log of the dropped value are one
 * test each, through a real call site, because nineteen more rows would
 * re-prove one `if`.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { MockInstance } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as ApprovalActions from "@/app/actions/approval";
import type * as DisputeActions from "@/app/actions/dispute";
import type * as EmulatorEvents from "@/lib/emulator/events";
import type * as EmulatorSales from "@/lib/emulator/sales";
import type * as Forward from "@/lib/forward";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as InvoiceActions from "@/app/actions/invoice";
import type * as InvoicingHandlers from "@/lib/emulator/handlers/invoicing";
import type * as OrderActions from "@/app/actions/order";
import type * as PayoutActions from "@/app/actions/payout";
import type * as PayoutHandlers from "@/lib/emulator/handlers/payouts";
import type * as PayoutStore from "@/lib/payout-store";
import type * as PayPalApi from "@/lib/paypal-api";
import type * as SandboxActions from "@/app/actions/sandbox";
import type * as SubscriptionActions from "@/app/actions/subscription";
import type * as SyncStore from "@/lib/sync-store";
import type * as VaultActions from "@/app/actions/vault";
import type * as WebhookActions from "@/app/actions/webhook";

// revalidatePath needs a Next request context; every path here fails before
// the refresh, or is stubbed out of reaching it.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// The seams: the dependency each action's `try` block reaches first, kept
// real except in the row that makes it throw. Spread rather than replaced, so
// every other import from the same module stays the genuine one.
vi.mock("@/lib/emulator/handlers", async (importOriginal) => {
  const actual = await importOriginal<typeof HandlersModule>();
  return {
    ...actual,
    handleEmulatorRequest: vi.fn(actual.handleEmulatorRequest),
    openDisputeForOrder: vi.fn(actual.openDisputeForOrder),
  };
});
vi.mock("@/lib/emulator/handlers/invoicing", async (importOriginal) => {
  const actual = await importOriginal<typeof InvoicingHandlers>();
  return {
    ...actual,
    handleSendInvoice: vi.fn(actual.handleSendInvoice),
    handleCreateInvoice: vi.fn(actual.handleCreateInvoice),
  };
});
vi.mock("@/lib/emulator/handlers/payouts", async (importOriginal) => {
  const actual = await importOriginal<typeof PayoutHandlers>();
  return {
    ...actual,
    handleCancelPayoutItem: vi.fn(actual.handleCancelPayoutItem),
  };
});
vi.mock("@/lib/payout-store", async (importOriginal) => {
  const actual = await importOriginal<typeof PayoutStore>();
  return { ...actual, updatePayoutBatch: vi.fn(actual.updatePayoutBatch) };
});
vi.mock("@/lib/sync-store", async (importOriginal) => {
  const actual = await importOriginal<typeof SyncStore>();
  return {
    ...actual,
    setPaymentStatus: vi.fn(actual.setPaymentStatus),
    updateSubscriberStatus: vi.fn(actual.updateSubscriberStatus),
  };
});
// `deliverWebhookBatch` is the one seam in this file that is not a throw: it
// RESOLVES with an outcome whose `status` is null, which is what "the
// developer's app did not answer" looks like to a Server Action. It lives
// here rather than in `@/lib/forward`, which only owns the single-delivery
// client and the timeout (#495 review, 4046799921).
vi.mock("@/lib/emulator/events", async (importOriginal) => {
  const actual = await importOriginal<typeof EmulatorEvents>();
  return {
    ...actual,
    emitWebhook: vi.fn(actual.emitWebhook),
    deliverWebhookBatch: vi.fn(actual.deliverWebhookBatch),
  };
});
vi.mock("@/lib/emulator/sales", async (importOriginal) => {
  const actual = await importOriginal<typeof EmulatorSales>();
  return { ...actual, lastRecordedSale: vi.fn(actual.lastRecordedSale) };
});
// The order actions reach the emulator over HTTP through lib/paypal-api, and
// no server listens in a unit run. The token mint is the first call inside
// `run`'s try, which is the seam three of those rows use.
vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: vi.fn(async () => "unit-test-token"),
  capturePayPalOrder: vi.fn(async () => ({})),
  refundCaptureById: vi.fn(async () => ({})),
  authorizePayPalOrder: vi.fn(async () => ({})),
  captureAuthorizationById: vi.fn(async () => ({})),
  voidAuthorizationById: vi.fn(async () => ({})),
  // The webhook-management and API Explorer actions mint the same token
  // first, so the calls below never run in these rows: they exist because a
  // replaced module has to carry every export its importers name.
  createPayPalWebhookEndpoint: vi.fn(async () => ({})),
  updatePayPalWebhookEndpoint: vi.fn(async () => ({})),
  deletePayPalWebhookEndpoint: vi.fn(async () => undefined),
  createPayPalOrder: vi.fn(async () => ({})),
  createPayPalSubscription: vi.fn(async () => ({})),
  simulatePayPalWebhook: vi.fn(async () => ({})),
  simulateEventBody: vi.fn(() => ({})),
}));

tempDataDir("failure-copy", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let events: typeof EmulatorEvents;
let handlers: typeof HandlersModule;
let invoicing: typeof InvoicingHandlers;
let payoutHandlers: typeof PayoutHandlers;
let payoutStore: typeof PayoutStore;
let paypalApi: typeof PayPalApi;
let sales: typeof EmulatorSales;
let forward: typeof Forward;
let dispute: typeof DisputeActions;
let invoice: typeof InvoiceActions;
let order: typeof OrderActions;
let payout: typeof PayoutActions;
let subscription: typeof SubscriptionActions;
let vault: typeof VaultActions;
let approval: typeof ApprovalActions;
let sandbox: typeof SandboxActions;
let webhook: typeof WebhookActions;
let store: typeof SyncStore;
let logged: MockInstance<typeof console.error>;

const ORDER_ID = "ORD-COPY0001";
const SETTLE_ID = "ORD-COPY0002";
const DISPUTED_ID = "ORD-COPY0003";
const BATCH_ID = "PB-COPY0001";
const PROCESSING_BATCH_ID = "PB-COPY0002";
const ITEM_ID = "PAYOUTITEM-COPY01";
const SUB_ACTIVE = "I-COPYACTIVE01";
const SUB_APPROVED = "I-COPYAPPROVED";
const SUB_TRIAL = "I-COPYTRIAL001";

/** A subscriber row, with only the fields a seeded one needs to differ in. */
function subscriber(
  id: string,
  status: "ACTIVE" | "APPROVED",
  trialEndsAt?: string,
): Parameters<typeof SyncStore.upsertSubscriber>[0] {
  return {
    id,
    planId: "P-COPY00001",
    planName: "Pro Monthly",
    email: "subscriber@example.com",
    status,
    nextBillingDate: "2026-09-01",
    price: { amount: 29, currency: "USD" },
    createdAt: "2026-08-01T00:00:00Z",
    ...(trialEndsAt ? { trialEndsAt } : {}),
  };
}

// Imported here rather than statically: `tempDataDir` above has to point
// PAYPAL_EMULATOR_DATA_DIR at the throwaway directory before anything under test
// reads it, which is the harness every store-backed unit file uses.
beforeAll(async () => {
  events = await import("@/lib/emulator/events");
  handlers = await import("@/lib/emulator/handlers");
  invoicing = await import("@/lib/emulator/handlers/invoicing");
  payoutHandlers = await import("@/lib/emulator/handlers/payouts");
  payoutStore = await import("@/lib/payout-store");
  paypalApi = await import("@/lib/paypal-api");
  sales = await import("@/lib/emulator/sales");
  forward = await import("@/lib/forward");
  dispute = await import("@/app/actions/dispute");
  invoice = await import("@/app/actions/invoice");
  order = await import("@/app/actions/order");
  payout = await import("@/app/actions/payout");
  subscription = await import("@/app/actions/subscription");
  vault = await import("@/app/actions/vault");
  approval = await import("@/app/actions/approval");
  sandbox = await import("@/app/actions/sandbox");
  webhook = await import("@/app/actions/webhook");
  store = await import("@/lib/sync-store");

  // Every action reads its row before reaching its seam, so each row here
  // exists to get the guards out of the way and leave the thrown value as
  // the only thing the action meets.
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
  // Settlement checks the row's own status INSIDE its try, so its seam is
  // only reachable for an eCheck capture that is still waiting to clear.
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
  // Only a captured payment can be disputed.
  await store.insertPayment(
    {
      kind: "order",
      id: DISPUTED_ID,
      status: "COMPLETED",
      intent: "CAPTURE",
      amount: 18,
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
  // A batch mid-flight for the completion step, carrying the one item the
  // item-cancel action needs to find. UNCLAIMED, so completion's own loop
  // skips it and neither action writes anything before its seam.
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
  // The time-travel simulations each demand a particular status: billing ones
  // an ACTIVE subscription, the start-date one an APPROVED subscription, and
  // the trial one a trial that is running.
  await store.upsertSubscriber(subscriber(SUB_ACTIVE, "ACTIVE"));
  await store.upsertSubscriber(subscriber(SUB_APPROVED, "APPROVED"));
  await store.upsertSubscriber(subscriber(SUB_TRIAL, "ACTIVE", "2026-09-15"));

  // The dropped cause is logged rather than returned, so the terminal is the
  // only record of it: kept quiet here, and asserted below.
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllMocks();
});

/** A failed action result, narrowed to the two fields the reader sees. */
type Failure = { success: boolean; error?: string };

/** Make this row's seam throw `thrown` on its next call. */
type BreakSeam = (thrown: unknown) => void;

const throwOnce =
  (mock: MockInstance<(...args: never[]) => unknown>): BreakSeam =>
  (thrown) => {
    mock.mockImplementationOnce(() => {
      throw thrown;
    });
  };

/**
 * Every `failThrown` call site in the branch whose seam is not the emulator's
 * request handler, as "break its seam, then press its button". The second
 * element is the phrase that call site passes, and the sentence the reader
 * gets is asserted from it in full. The handler's own call sites are
 * HANDLER_SITES below: a throw out of the handler is a fault, and answered as
 * one (#1164).
 */
const CALL_SITES: readonly (readonly [
  string,
  string,
  BreakSeam,
  () => Promise<Failure>,
])[] = [
  [
    "invoice actions",
    "update that invoice",
    (thrown) => throwOnce(vi.mocked(invoicing.handleSendInvoice))(thrown),
    () => invoice.sendInvoiceAction("INV2-COPY-0001"),
  ],
  [
    "payout processing",
    "process that payout batch",
    (thrown) => throwOnce(vi.mocked(payoutStore.updatePayoutBatch))(thrown),
    () => payout.processPayoutBatchAction(BATCH_ID),
  ],
  [
    "payout completion",
    "complete that payout batch",
    (thrown) => throwOnce(vi.mocked(payoutStore.updatePayoutBatch))(thrown),
    () => payout.completePayoutBatchAction(PROCESSING_BATCH_ID),
  ],
  [
    "payout item cancel",
    "cancel that payout item",
    (thrown) =>
      throwOnce(vi.mocked(payoutHandlers.handleCancelPayoutItem))(thrown),
    () => payout.cancelPayoutItemAction(ITEM_ID),
  ],
  [
    "order capture",
    "update that payment",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () => order.captureOrderAction(ORDER_ID),
  ],
  [
    "order refund",
    "refund that payment",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () => order.refundOrderAction(ORDER_ID),
  ],
  [
    "order settlement",
    "settle that capture",
    (thrown) => throwOnce(vi.mocked(store.setPaymentStatus))(thrown),
    () => order.settleCaptureAction(SETTLE_ID, "complete"),
  ],
  [
    "subscription renewal",
    "renew that subscription",
    (thrown) => throwOnce(vi.mocked(store.updateSubscriberStatus))(thrown),
    () => subscription.fireRenewal(SUB_ACTIVE),
  ],
  [
    "subscription billing advance",
    "advance that subscription's billing",
    (thrown) => throwOnce(vi.mocked(store.updateSubscriberStatus))(thrown),
    () => subscription.advanceSubscriptionTo(SUB_ACTIVE, "2026-10-15"),
  ],
  [
    "subscription trial end",
    "end that subscription's trial",
    (thrown) => throwOnce(vi.mocked(store.updateSubscriberStatus))(thrown),
    () => subscription.endTrialNow(SUB_TRIAL),
  ],
  [
    "subscription failed payment",
    "fail that subscription's next payment",
    (thrown) => throwOnce(vi.mocked(store.updateSubscriberStatus))(thrown),
    () => subscription.failNextPayment(SUB_ACTIVE),
  ],
  [
    "subscription billing start",
    "start billing that subscription",
    (thrown) => throwOnce(vi.mocked(store.updateSubscriberStatus))(thrown),
    () => subscription.startBillingNow(SUB_APPROVED),
  ],
  [
    "subscription expiry",
    "expire that subscription's term",
    (thrown) => throwOnce(vi.mocked(store.updateSubscriberStatus))(thrown),
    () => subscription.expireSubscription(SUB_ACTIVE),
  ],
  [
    "subscription payment refund",
    "refund that subscription's last payment",
    (thrown) => {
      recordedSaleOnce();
      throwOnce(vi.mocked(events.emitWebhook))(thrown);
    },
    () => subscription.refundLastPayment(SUB_ACTIVE),
  ],
  [
    "subscription payment reversal",
    "reverse that subscription's last payment",
    (thrown) => {
      recordedSaleOnce();
      throwOnce(vi.mocked(events.emitWebhook))(thrown);
    },
    () => subscription.reverseLastPaymentByPayPal(SUB_ACTIVE),
  ],
  [
    "dispute simulation",
    "open that dispute",
    (thrown) => throwOnce(vi.mocked(handlers.openDisputeForOrder))(thrown),
    () =>
      dispute.simulateDispute(
        DISPUTED_ID,
        "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      ),
  ],
  [
    "webhook endpoint create",
    "register that webhook endpoint",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () => webhook.createWebhookEndpoint("https://example.test/hooks"),
  ],
  [
    "webhook endpoint event edit",
    "update that endpoint's event types",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () =>
      webhook.updateWebhookEndpointEvents("WH-COPY0001", [
        "PAYMENT.CAPTURE.COMPLETED",
      ]),
  ],
  [
    "webhook endpoint delete",
    "delete that webhook endpoint",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () => webhook.deleteWebhookEndpoint("WH-COPY0001"),
  ],
];

/**
 * Every call site that runs the emulator's request handler through
 * `handlerAnswer`, as "make the handler throw, then press its button". A
 * handler phrases its refusals as answers and throws only on a fault, such as
 * a store read under write contention (#869), so whatever it throws is
 * answered with the surface's sentence and a reference, never its own
 * message (#1164).
 */
const HANDLER_SITES: readonly (readonly [
  string,
  string,
  () => Promise<Failure>,
])[] = [
  [
    "order approval",
    "approve that",
    () => approval.approveOrderAction("EC-COPY0001"),
  ],
  [
    "vault delete",
    "forget that payment method",
    () => vault.deletePaymentTokenAction("8kk8451t"),
  ],
  [
    "subscription lifecycle",
    "run that subscription action",
    () => subscription.suspendSubscriber(SUB_ACTIVE),
  ],
  [
    "subscription plan change",
    "change that subscription's plan",
    () => subscription.reviseSubscriber(SUB_ACTIVE, "P-COPY00002"),
  ],
  [
    "subscription approval",
    "approve that subscription",
    () => subscription.approveSubscriber(SUB_APPROVED),
  ],
];

/**
 * A payment for the reversal actions to act on. Answered from the mock rather
 * than seeded: the sale is read from recorded webhook DELIVERIES, so seeding
 * one means firing a renewal first, and that would put the run's outcome
 * behind a second action's success. The read is before the try either way, so
 * it is the row's state, not the code under test.
 */
function recordedSaleOnce(): void {
  vi.mocked(sales.lastRecordedSale).mockImplementationOnce(async () => ({
    saleId: "SALE-COPY0001",
    amount: 29,
    currency: "USD",
    time: "2026-08-01T00:00:00Z",
    refunded: 0,
  }));
}

/** The whole sentence a call site's phrase produces. */
function sentenceFor(surface: string): string {
  return `PayPal Emulator could not ${surface}. Reload the page to see what changed, then try again.`;
}

describe("a throw with no message in it names the surface that failed", () => {
  it.each(CALL_SITES)(
    "%s: boundary, a non-Error throw still answers with a whole sentence",
    async (_site, surface, breakSeam, act) => {
      breakSeam("the store exploded");

      const result = await act();

      // The whole sentence, and nothing else in the result: the next step is
      // the half #426 says was missing, so asserting only the prefix would
      // pass on a sentence that stopped after naming the surface.
      expect(result).toEqual({ success: false, error: sentenceFor(surface) });
      expect(result.error).not.toMatch(/[—–]/);
    },
  );

  it("boundary: an Error with an empty message is no message at all", async () => {
    // Before this branch the empty string came back as `error: ""`, and
    // useServerAction passes a returned error through `??`, so the reader got
    // a failure card with nothing in it.
    vi.mocked(invoicing.handleSendInvoice).mockImplementationOnce(() => {
      throw new Error("");
    });

    const result = await invoice.sendInvoiceAction("INV2-COPY-0001");

    expect(result).toEqual({
      success: false,
      error: sentenceFor("update that invoice"),
    });
  });

  it("happy path: a real Error.message wins over the fallback", async () => {
    vi.mocked(invoicing.handleSendInvoice).mockImplementationOnce(() => {
      throw new Error("INVOICE_NOT_SENDABLE: the invoice is not a draft");
    });

    const result = await invoice.sendInvoiceAction("INV2-COPY-0001");

    expect(result).toEqual({
      success: false,
      error: "INVOICE_NOT_SENDABLE: the invoice is not a draft",
    });
  });

  it("logs the thrown value it could not report", async () => {
    vi.mocked(invoicing.handleSendInvoice).mockImplementationOnce(() => {
      throw "the store exploded";
    });

    await invoice.sendInvoiceAction("INV2-COPY-0001");

    // Two audiences: the reader got one sentence, the terminal keeps the
    // value, which is the only surviving record of what was thrown.
    expect(logged).toHaveBeenCalledWith(
      "%s",
      expect.stringContaining("update that invoice"),
      "the store exploded",
    );
  });
});

/** The reference a handler-fault sentence ends on, or null. */
function referenceIn(error: string | undefined): string | null {
  return /under reference ([0-9a-f]{8})\.$/.exec(error ?? "")?.[1] ?? null;
}

describe("a throw out of the emulator handler is a fault, not the reader's message", () => {
  it.each(HANDLER_SITES)(
    "%s: a store fault reads as a sentence, a next step and a reference",
    async (_site, surface, act) => {
      const cause = new Error("SQLITE_BUSY: database is locked");
      // Rejected, as a real handler's store read rejects (#869).
      vi.mocked(handlers.handleEmulatorRequest).mockRejectedValueOnce(cause);

      const result = await act();

      const reference = referenceIn(result.error);
      expect(reference).not.toBeNull();
      expect(result).toEqual({
        success: false,
        error:
          `PayPal Emulator could not ${surface}. Reload the page to see what ` +
          `changed, then try again. What went wrong is in the terminal running ` +
          `PayPal Emulator, under reference ${String(reference)}.`,
      });
      expect(result.error).not.toMatch(/SQLITE|locked|[—–]/);
      // Logged once, under the reference the reader was given, with the
      // cause itself, which is the only record of what was thrown.
      expect(logged).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledWith(
        "%s",
        expect.stringContaining(
          `reference ${String(reference)}: could not ${surface}`,
        ),
        cause,
      );
    },
  );

  it("boundary: a handler throw with no message is still a fault with a reference", async () => {
    vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(() => {
      throw "the store exploded";
    });

    const result = await vault.deletePaymentTokenAction("8kk8451t");

    expect(referenceIn(result.error)).not.toBeNull();
    expect(logged).toHaveBeenCalledWith(
      "%s",
      expect.stringContaining("forget that payment method"),
      "the store exploded",
    );
  });

  it("boundary: two faults get two references", async () => {
    vi.mocked(handlers.handleEmulatorRequest)
      .mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"))
      .mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));

    const first = referenceIn(
      (await subscription.approveSubscriber(SUB_APPROVED)).error,
    );
    const second = referenceIn(
      (await subscription.approveSubscriber(SUB_APPROVED)).error,
    );

    expect(first).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it("happy path: a refusal the handler answered keeps its own words", async () => {
    // Answered, not thrown: the handler's phrased refusal is the reader's
    // message, exactly as before.
    vi.mocked(handlers.handleEmulatorRequest).mockResolvedValueOnce({
      status: 422,
      body: {
        name: "UNPROCESSABLE_ENTITY",
        details: [
          {
            issue: "SUBSCRIPTION_STATUS_INVALID",
            description: "Subscription is not awaiting approval.",
          },
        ],
      },
    });

    expect(await subscription.approveSubscriber(SUB_APPROVED)).toEqual({
      success: false,
      error: "Subscription is not awaiting approval.",
    });
    expect(logged).not.toHaveBeenCalled();
  });
});

/**
 * The call sites whose container is NOT an `ActionResult`. The API Explorer's
 * response console shows the endpoint and the request body beside the error,
 * so these take the SENTENCE from `thrownMessage` and keep their own fields
 * rather than returning `fail()` (#431).
 *
 * Each row asserts both halves. Reading the sentence alone would pass on a
 * migration that dropped `endpoint`, which is what the console renders the
 * failure under: without it the panel has a message and nothing to attach it
 * to.
 */
const CONSOLE_SITES: readonly (readonly [
  string,
  string,
  BreakSeam,
  () => Promise<SandboxActions.SandboxResult>,
])[] = [
  [
    "Explorer order create",
    "create that order",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () => sandbox.sandboxCreateOrder("10.00", "USD", "CAPTURE"),
  ],
  [
    // The one shared by capture, authorize, capture-authorization and void:
    // the phrase is the argument, which is why each of those four passes its
    // own rather than having the endpoint path stand in for it.
    "Explorer order capture",
    "capture that order",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () => sandbox.sandboxCaptureOrder("ORD-COPY0004"),
  ],
  [
    "Explorer subscription create",
    "create that subscription",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () =>
      sandbox.sandboxCreateSubscription(
        "P-5ML4271244454362WXNWU5NQ",
        "buyer@example.com",
        "Ada",
        "Lovelace",
      ),
  ],
  [
    "Explorer event simulation",
    "ask PayPal to simulate that event",
    (thrown) => throwOnce(vi.mocked(paypalApi.getPayPalToken))(thrown),
    () =>
      sandbox.sandboxSimulateWebhook(
        "WH-COPY0001",
        "PAYMENT.CAPTURE.COMPLETED",
      ),
  ],
];

describe("a throw with no message in it keeps the console's own fields", () => {
  it.each(CONSOLE_SITES)(
    "%s: boundary, a non-Error throw answers with a whole sentence",
    async (_site, surface, breakSeam, act) => {
      breakSeam("the token mint exploded");

      const result = await act();

      expect(result.success).toBe(false);
      expect(result.error).toBe(sentenceFor(surface));
      expect(result.error).not.toMatch(/[—–]/);
      // The half a `fail()` cannot carry, and the reason these call sites
      // take the sentence rather than the result.
      expect(result.endpoint).toBeTruthy();
      expect(result.method).toBe("POST");
    },
  );

  it("boundary: the recovered HTTP status stays absent for PayPal Emulator's own sentence", async () => {
    // `statusFromError` reads "(422)" out of the API client's own wording so
    // the console can tell a business refusal apart. PayPal Emulator's sentence has no
    // status in it, and inventing one would badge the failure as PayPal's.
    throwOnce(vi.mocked(paypalApi.getPayPalToken))("the token mint exploded");

    const result = await sandbox.sandboxCaptureOrder("ORD-COPY0004");

    expect(result.statusCode).toBeUndefined();
  });
});

/**
 * The third shape, and the only one in this branch that is not a throw at
 * all: `deliverWebhookBatch` resolved, and the outcome says the developer's
 * app never answered (`status: null`).
 *
 * Its own describe rather than a `CONSOLE_SITES` row, because those rows
 * break a seam by throwing and this seam RESOLVES. It is also the one string
 * whose SHAPE the #495 round 1 remediation changed rather than its wording:
 * PayPal Emulator's sentence used to stand behind a `||` that `lib/forward.ts` always
 * won, so it was unreachable in the case it was written for. Both halves are
 * asserted here, because "leads" and "keeps the transport's words" are two
 * claims and a single case could only ever prove one (#495 review,
 * 4046799921).
 */
describe("a delivery the developer's app never answered", () => {
  const FORWARD_URL = "http://127.0.0.1:65535/hook";
  const PAYPAL_EMULATOR_SENTENCE =
    "Your app did not answer that delivery. Check that it is running at " +
    "your forward target, then send again.";
  /** The fields a `DeliveryOutcome` carries whatever happened. */
  const ATTEMPT = {
    latencyMs: 5_000,
    eventId: "WH-COPY-DELIVERY",
    targetUrl: FORWARD_URL,
  };

  beforeEach(() => {
    // `getForwardUrl` reads `process.env` per call (lib/env.ts:232), and this
    // file's harness deletes the variable on purpose, so the one test that
    // needs a target sets it and puts it back.
    process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
  });

  afterEach(() => {
    delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
  });

  it("leads with PayPal Emulator's sentence and keeps the transport's own words", async () => {
    // The real timeout string, built the way lib/forward.ts:106 builds it, so
    // this case cannot pin a number the constant no longer produces.
    const transport = `Request timed out after ${forward.FORWARD_TIMEOUT_MS / 1000}s`;
    // `mockResolvedValue`, not `...Once`: with a forward target configured,
    // the lifecycle transition's own `emitWebhook` delivers too, so a
    // one-shot stub is consumed before the action's own call reaches it and
    // the real fetch answers "fetch failed" instead.
    vi.mocked(events.deliverWebhookBatch).mockResolvedValue([
      { ...ATTEMPT, ok: false, status: null, error: transport },
    ]);

    const result = await sandbox.sandboxFireMockWebhook(
      "PAYMENT.CAPTURE.COMPLETED",
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      `${PAYPAL_EMULATOR_SENTENCE} The transport reported: ${transport}.`,
    );
    // The half that was unreachable: PayPal Emulator's sentence is FIRST, so a reader
    // who stops at the first full stop still has the next step.
    expect(result.error?.startsWith(PAYPAL_EMULATOR_SENTENCE)).toBe(true);
    expect(result.error).not.toMatch(/[—–]/);
    // What a `fail()` could not have carried, and what the console renders
    // the failure under.
    expect(result.endpoint).toBe(FORWARD_URL);
    expect(result.method).toBe("POST");
  });

  it("boundary: an outcome with no error at all is still a whole sentence", async () => {
    // No dangling "The transport reported: ." clause, which is what a
    // half-applied append looks like on screen.
    vi.mocked(events.deliverWebhookBatch).mockResolvedValue([
      { ...ATTEMPT, ok: false, status: null },
    ]);

    const result = await sandbox.sandboxFireMockWebhook(
      "PAYMENT.CAPTURE.COMPLETED",
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe(PAYPAL_EMULATOR_SENTENCE);
  });
});

/**
 * The other shape: the emulator answered, and the answer said no without
 * saying why. Worded as a refusal rather than as a failed attempt, because
 * the call was made and it was answered.
 */
const EXPLAINERS: readonly (readonly [
  string,
  string,
  (body: unknown) => void,
  () => Promise<Failure>,
  /**
   * A body PayPal itself phrased, and the message it must produce.
   *
   * The read itself is now ONE helper (`errorBodyMessage`,
   * lib/paypal-errors.ts) and its narrowing branches are covered once, in
   * tests/unit/paypal-errors.test.ts. What stays per row is the pair a call
   * site owns: the refusal sentence it hands over, and that PayPal's own
   * wording still wins over it. A call site handing its neighbor's sentence
   * is the bug this table catches, and one shared case could not see it
   * (#431 finding 3 was the duplication of the read).
   */
  unknown,
  string,
])[] = [
  [
    "buyer approval",
    "The local emulator refused that approval and gave no reason. Reload " +
      "the page to see whether it was already approved, then try again.",
    (body) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(
        async () => ({ status: 500, body }),
      );
    },
    () => approval.approveOrderAction("EC-COPY0001"),
    // This copy read `message` only before #431: a `details` row would have
    // asserted a field it never looked at, and now proves the migration.
    {
      message: "The requested action could not be performed.",
      details: [{ description: "ORDER_ALREADY_APPROVED: already approved" }],
    },
    "ORDER_ALREADY_APPROVED: already approved",
  ],
  [
    "dispute actions",
    "The local emulator refused that dispute action and gave no reason. " +
      "Reload the page to see whether the dispute moved, then try again.",
    (body) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(
        async () => ({ status: 500, body }),
      );
    },
    () => dispute.acceptClaim("PP-D-COPY01"),
    {
      message: "The requested action could not be performed.",
      details: [{ description: "RESOURCE_NOT_ELIGIBLE: already final" }],
    },
    "RESOURCE_NOT_ELIGIBLE: already final",
  ],
  [
    "subscription actions",
    "The local emulator refused that subscription action and gave no reason. " +
      "Reload the page to see the subscription's status, then try again.",
    (body) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(
        async () => ({ status: 500, body }),
      );
    },
    () => subscription.suspendSubscriber(SUB_ACTIVE),
    {
      message: "The requested action could not be performed.",
      details: [{ description: "RESOURCE_NOT_ELIGIBLE: already final" }],
    },
    "RESOURCE_NOT_ELIGIBLE: already final",
  ],
  [
    "invoice actions",
    "The local emulator refused that invoice action and gave no reason. " +
      "Reload the page to see the invoice's status, then try again.",
    (body) => {
      vi.mocked(invoicing.handleSendInvoice).mockImplementationOnce(
        async () => ({ status: 422, body }),
      );
    },
    () => invoice.sendInvoiceAction("INV2-COPY-0001"),
    {
      message: "The requested action could not be performed.",
      details: [{ description: "INVOICE_NOT_SENDABLE: not a draft" }],
    },
    "INVOICE_NOT_SENDABLE: not a draft",
  ],
  [
    "vault delete",
    "The local emulator refused to forget that payment method and gave no " +
      "reason. Reload the page to see whether it went, then try again.",
    (body) => {
      vi.mocked(handlers.handleEmulatorRequest).mockImplementationOnce(
        async () => ({ status: 500, body }),
      );
    },
    () => vault.deletePaymentTokenAction("8kk8451t"),
    // No `details` here: this copy reads `message` only, so a row that sent
    // a description would assert a field the code never looks at.
    { message: "PAYMENT_TOKEN_IN_USE: a subscription still charges it" },
    "PAYMENT_TOKEN_IN_USE: a subscription still charges it",
  ],
  [
    "payout item cancel",
    "The local emulator refused to cancel that payout item and gave no " +
      "reason. Reload the page to see the item's status, then try again.",
    (body) => {
      vi.mocked(payoutHandlers.handleCancelPayoutItem).mockImplementationOnce(
        async () => ({ status: 422, body }),
      );
    },
    () => payout.cancelPayoutItemAction(ITEM_ID),
    {
      message: "The requested action could not be performed.",
      details: [{ description: "PAYOUT_ITEM_NOT_CANCELLABLE: not unclaimed" }],
    },
    "PAYOUT_ITEM_NOT_CANCELLABLE: not unclaimed",
  ],
];

describe("an emulator refusal with no reason in it names the surface", () => {
  it.each(EXPLAINERS)(
    "%s: boundary, the error body carries neither description nor message",
    async (_site, sentence, refuseWith, act) => {
      refuseWith({});

      const result = await act();

      expect(result).toEqual({ success: false, error: sentence });
      expect(result.error).not.toMatch(/[—–]/);
    },
  );

  it.each(EXPLAINERS)(
    "%s: boundary, an EMPTY description and message are no reason either",
    async (_site, sentence, refuseWith, act) => {
      // `??` let these through and the toast rendered nothing, which is the
      // same hole the thrown shape had.
      refuseWith({ message: "", details: [{ description: "" }] });

      const result = await act();

      expect(result).toEqual({ success: false, error: sentence });
    },
  );

  it.each(EXPLAINERS)(
    "%s: happy path, the message PayPal phrased wins over the fallback",
    async (_site, sentence, refuseWith, act, quoted, expected) => {
      refuseWith(quoted);

      const result = await act();

      expect(result).toEqual({ success: false, error: expected });
      expect(result.error).not.toBe(sentence);
    },
  );
});

/**
 * The seventh call site of `errorBodyMessage`, and the only one whose reader
 * is an agent rather than a person: `create_invoice` in the MCP tool
 * registry.
 *
 * Two things are under test and neither is the wording alone. The registry
 * has to load with no database and no Next server, which is why
 * `eslint.config.mjs` bans static `@/` imports in lib/mcp/tools.ts and why
 * `emulatorResult` became `async` and resolves the explainer with
 * `await import` on the refusal path only. So this case proves the lazy
 * import RESOLVES where it actually runs, as well as proving the sentence
 * (#495 review, 4046799948).
 */
describe("the MCP tool bridge's refusal", () => {
  it("boundary: a 422 with nothing in its body still names a next step", async () => {
    const { TOOLS } = await import("@/lib/mcp/tools");
    const tool = TOOLS.find((candidate) => candidate.name === "create_invoice");
    expect(tool).toBeDefined();

    vi.mocked(invoicing.handleCreateInvoice).mockResolvedValueOnce({
      status: 422,
      body: {},
    });

    // An agent must not read a refusal as a success, so this REJECTS rather
    // than returning a result, and the sentence is the Error's message.
    await expect(
      tool?.handler({
        recipientEmail: "buyer@example.com",
        itemName: "Consulting",
        amount: "480.00",
      }),
    ).rejects.toThrow(
      "The local emulator refused to create that invoice and gave no reason. " +
        "Check the amount and the recipient, then call again.",
    );
  });
});
