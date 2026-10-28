import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";
import { tempDataDir } from "../support/temp-data-dir";
import { specViolations } from "@/lib/emulator/openapi";
import { asObject } from "@/lib/emulator/wire";
import type * as InvoicingHandlers from "@/lib/emulator/handlers/invoicing";
import type * as PayoutsHandlers from "@/lib/emulator/handlers/payouts";
import type { Json } from "@/lib/emulator/wire";
import type { Invoice, PayoutBatch } from "@/types";

/**
 * Every request body a Server Action hands straight to an emulator handler,
 * measured against PayPal's published contract for that operation.
 *
 * A handler called in process skips the router, and the router is where the
 * vendored slice is applied (`specValidationFailure`,
 * lib/emulator/handlers/router.ts). A direct call is therefore a hole in the
 * gate's coverage by construction: `recordInvoicePaymentAction` sent
 * `amount: { value }` with no `currency_code` and no suite noticed, while the
 * same body over HTTP earned PayPal's own
 * `400 MISSING_REQUIRED_PARAMETER /amount/currency_code` (#258).
 *
 * The bodies here are the ones the actions really build: each handler module
 * is wrapped to record what it was handed and then delegates to the real
 * implementation, so the transitions, the refusals and the webhooks stay the
 * emulator's own (`tests/unit/emulator-invoicing.test.ts` and
 * `tests/unit/emulator-payouts.test.ts` own those). What this file asserts is
 * the gate's verdict on the recorded body, which is the answer a developer
 * meets the moment the same call goes over HTTP.
 *
 * The last describe closes the class rather than the instance: it reads the
 * import clauses of every `"use server"` module under app/actions, so a new
 * emulator handler reached in process fails here until it is enumerated with
 * a reason.
 */

/**
 * What the handlers were handed, in call order, and which handlers are
 * wrapped to record it. `vi.hoisted` because the mock factories below are
 * lifted above every import.
 */
const recorded = vi.hoisted(() => {
  const calls: Array<{ handler: string; args: unknown[] }> = [];
  const wrapped = new Set<string>();
  return {
    calls,
    wrapped,
    record: <A extends unknown[], R>(
      handler: string,
      real: (...args: A) => R,
    ) => {
      wrapped.add(handler);
      return (...args: A): R => {
        calls.push({ handler, args });
        return real(...args);
      };
    },
  };
});

vi.mock("@/lib/emulator/handlers/invoicing", async (importOriginal) => {
  const original = await importOriginal<typeof InvoicingHandlers>();
  return {
    ...original,
    handleRecordInvoicePayment: recorded.record(
      "handleRecordInvoicePayment",
      original.handleRecordInvoicePayment,
    ),
    handleSendInvoice: recorded.record(
      "handleSendInvoice",
      original.handleSendInvoice,
    ),
    handleCancelInvoice: recorded.record(
      "handleCancelInvoice",
      original.handleCancelInvoice,
    ),
  };
});

vi.mock("@/lib/emulator/handlers/payouts", async (importOriginal) => {
  const original = await importOriginal<typeof PayoutsHandlers>();
  return {
    ...original,
    handleCancelPayoutItem: recorded.record(
      "handleCancelPayoutItem",
      original.handleCancelPayoutItem,
    ),
  };
});

// revalidatePath needs a Next request context, and nothing here is about the
// dashboard refreshing.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

tempDataDir("action-spec-gate", { environment: "offline", credentials: false });

// Deferred, not static: the data dir above has to be in the environment before
// the actions' module graph first reads it (tests/support/temp-data-dir.ts).
const invoiceActionsPromise = import("@/app/actions/invoice");
const payoutActionsPromise = import("@/app/actions/payout");

/**
 * One invoice per assertion: a payment moves the row it lands on, so tests
 * that shared an invoice would be ordering-dependent.
 */
const USD_INVOICE = "INV2-GATE-0001";
const EUR_INVOICE = "INV2-GATE-0002";
const DRAFT_INVOICE = "INV2-GATE-0003";
const BALANCE_INVOICE = "INV2-GATE-0004";
const CANCEL_INVOICE = "INV2-GATE-0005";
const REFUSED_INVOICE = "INV2-GATE-0006";
const MISLABELLED_INVOICE = "INV2-GATE-0007";

const PAYOUT_BATCH = "PAYOUT-GATE-0001";
const PAYOUT_ITEM = "PAYOUTITEM-GATE-0001";

function invoiceRow(
  id: string,
  currency: string,
  status: Invoice["status"],
): Invoice {
  return {
    id,
    number: `INV-${id.slice(-4)}`,
    status,
    currency,
    recipient: "payer@example.com",
    items: [{ name: "Consulting", quantity: 1, unitAmount: 100 }],
    amount: 100,
    paidAmount: 0,
    payments: [],
    invoiceDate: "2026-08-01",
    dueDate: "2026-08-31",
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  };
}

/**
 * A settled batch holding one item the sender can still cancel. Only an
 * UNCLAIMED item is cancellable (`handleCancelPayoutItem`), and an item
 * reaches that status when the batch it belongs to is completed.
 */
function payoutBatchRow(): PayoutBatch {
  return {
    id: PAYOUT_BATCH,
    status: "SUCCESS",
    senderBatchId: "gate-batch-0001",
    amount: 40.49,
    currency: "USD",
    fees: 0.81,
    items: [
      {
        id: PAYOUT_ITEM,
        batchId: PAYOUT_BATCH,
        status: "UNCLAIMED",
        amount: 40.49,
        currency: "USD",
        receiver: "payee@example.com",
        recipientType: "EMAIL",
        senderItemId: "gate-item-0001",
        createdAt: "2026-08-01T00:00:00Z",
        updatedAt: "2026-08-01T00:00:00Z",
      },
    ],
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    completedAt: "2026-08-01T00:00:00Z",
  };
}

beforeAll(async () => {
  const invoices = await import("@/lib/invoice-store");
  await invoices.insertInvoice(invoiceRow(USD_INVOICE, "USD", "SENT"));
  await invoices.insertInvoice(invoiceRow(EUR_INVOICE, "EUR", "SENT"));
  await invoices.insertInvoice(invoiceRow(DRAFT_INVOICE, "USD", "DRAFT"));
  await invoices.insertInvoice(invoiceRow(BALANCE_INVOICE, "USD", "SENT"));
  await invoices.insertInvoice(invoiceRow(CANCEL_INVOICE, "USD", "SENT"));
  await invoices.insertInvoice(invoiceRow(REFUSED_INVOICE, "USD", "SENT"));
  // A currency no `money` object has room for: three characters is the whole
  // of the vendored `currency_code` schema, and `insertInvoice` checks none
  // of it.
  await invoices.insertInvoice(invoiceRow(MISLABELLED_INVOICE, "EURO", "SENT"));

  const payouts = await import("@/lib/payout-store");
  await payouts.insertPayoutBatch(payoutBatchRow());
});

/** The arguments of the last call to `handler`. */
function lastCall(handler: string): unknown[] {
  const call = recorded.calls
    .filter((entry) => entry.handler === handler)
    .at(-1);
  expect(call, `${handler} was never called`).toBeDefined();
  return call?.args ?? [];
}

/**
 * The body `handler` was last handed, as a `Json`. Read through `at()` and
 * `asObject()` rather than cast: a handler called with the id alone fails
 * here naming the index and how many arguments there were, instead of
 * measuring an empty object and calling the contract satisfied.
 */
function bodyOf(handler: string): Json {
  const body = at(lastCall(handler), 1);
  expect(body).toBeTypeOf("object");
  return asObject(body);
}

/**
 * The gate's verdict on `body` sent to `segments`, as `ISSUE field` strings.
 * Empty means PayPal's published contract for that operation is satisfied,
 * so the same request over HTTP reaches the handler instead of a 400.
 */
function verdict(segments: string[], body: Json): string[] {
  return specViolations("POST", segments, body, new URLSearchParams()).map(
    (violation) => `${violation.issue} ${violation.field ?? ""}`.trim(),
  );
}

/** The payments route for one invoice, as path segments. */
function paymentsRoute(id: string): string[] {
  return ["v2", "invoicing", "invoices", id, "payments"];
}

describe("recordInvoicePaymentAction builds a body the gate accepts", () => {
  it("omits the money object when the whole remaining balance is paid", async () => {
    const actions = await invoiceActionsPromise;
    const result = await actions.recordInvoicePaymentAction(BALANCE_INVOICE);

    expect(result.success).toBe(true);
    const body = bodyOf("handleRecordInvoicePayment");
    // No amount means "the whole balance", PayPal's own default, and needs no
    // money object at all. A currency invented for an amount nobody sent
    // would be a second bug.
    expect(body).not.toHaveProperty("amount");
    expect(verdict(paymentsRoute(BALANCE_INVOICE), body)).toEqual([]);
  });

  /** [the invoice, the currency it is denominated in] */
  const CURRENCIES: ReadonlyArray<[string, string]> = [
    [USD_INVOICE, "USD"],
    [EUR_INVOICE, "EUR"],
  ];

  it.each(CURRENCIES)(
    "carries %s's own currency (%s) beside the amount",
    async (id, currency) => {
      const actions = await invoiceActionsPromise;
      const result = await actions.recordInvoicePaymentAction(id, 25);

      expect(result.success).toBe(true);
      const body = bodyOf("handleRecordInvoicePayment");
      expect(verdict(paymentsRoute(id), body)).toEqual([]);
      // Two invoices in two currencies, one action: the currency can only be
      // coming from the row being paid, which is the only truthful source.
      expect(body.amount).toEqual({
        currency_code: currency,
        value: "25.00",
      });
    },
  );

  it("forwards a stored currency the gate refuses, rather than inventing a good one", async () => {
    const actions = await invoiceActionsPromise;
    const result = await actions.recordInvoicePaymentAction(
      MISLABELLED_INVOICE,
      25,
    );

    // In process the payment lands: the handler validates the amount, never
    // the currency. So this row is the gate's whole job in one call — the
    // action forwards what the store holds, and the same request over HTTP
    // earns a 400 naming the field, which is the answer a developer needs
    // rather than a silently corrected code.
    expect(result.success).toBe(true);
    expect(bodyOf("handleRecordInvoicePayment").amount).toEqual({
      currency_code: "EURO",
      value: "25.00",
    });
    expect(
      verdict(
        paymentsRoute(MISLABELLED_INVOICE),
        bodyOf("handleRecordInvoicePayment"),
      ),
    ).toEqual(["INVALID_STRING_LENGTH /amount/currency_code"]);
  });

  /**
   * The amounts that must never reach a handler at all. The messages are
   * `tests/unit/action-input.test.ts`'s subject; what is asserted here is
   * that no body was built to measure, which is this file's.
   */
  const REFUSED: ReadonlyArray<[string, number]> = [
    ["not a number", Number.NaN],
    ["zero", 0],
    ["a negative amount", -1],
    ["a fraction of a cent", 10.005],
    ["more than the balance still due", 100.01],
  ];

  it.each(REFUSED)("dispatches nothing for %s", async (_label, amount) => {
    const actions = await invoiceActionsPromise;
    const before = recorded.calls.length;
    // Its own invoice, untouched by every other case: 100.01 is over the
    // balance because 100.00 is what is due, not because an earlier payment
    // moved the row.
    const result = await actions.recordInvoicePaymentAction(
      REFUSED_INVOICE,
      amount,
    );

    expect(result.success).toBe(false);
    expect(recorded.calls.length).toBe(before);
  });

  it("invents no currency for an invoice that is not there", async () => {
    const actions = await invoiceActionsPromise;
    const result = await actions.recordInvoicePaymentAction(
      "INV2-GATE-NONE",
      25,
    );

    // The 404 is the handler's to answer, so the call is dispatched: what
    // must not happen is a money object built around a currency nobody knows.
    expect(result.success).toBe(false);
    const body = bodyOf("handleRecordInvoicePayment");
    expect(body).not.toHaveProperty("amount");
    expect(verdict(paymentsRoute("INV2-GATE-NONE"), body)).toEqual([]);
  });
});

describe("the actions whose handler call carries no body", () => {
  it("sends a draft with nothing for the gate to refuse", async () => {
    const actions = await invoiceActionsPromise;
    const result = await actions.sendInvoiceAction(DRAFT_INVOICE);

    expect(result.success).toBe(true);
    // The handler takes the id and nothing else, so the same call over HTTP
    // carries an empty body.
    expect(lastCall("handleSendInvoice")).toEqual([DRAFT_INVOICE]);
    expect(
      verdict(["v2", "invoicing", "invoices", DRAFT_INVOICE, "send"], {}),
    ).toEqual([]);
  });

  it("cancels a sent invoice with nothing for the gate to refuse", async () => {
    const actions = await invoiceActionsPromise;
    const result = await actions.cancelInvoiceAction(CANCEL_INVOICE);

    expect(result.success).toBe(true);
    expect(lastCall("handleCancelInvoice")).toEqual([CANCEL_INVOICE]);
    expect(
      verdict(["v2", "invoicing", "invoices", CANCEL_INVOICE, "cancel"], {}),
    ).toEqual([]);
  });

  it("cancels a payout item with nothing for the gate to refuse", async () => {
    const actions = await payoutActionsPromise;
    const result = await actions.cancelPayoutItemAction(PAYOUT_ITEM);

    expect(result.success).toBe(true);
    expect(lastCall("handleCancelPayoutItem")).toEqual([PAYOUT_ITEM]);
    expect(
      verdict(["v1", "payments", "payouts-item", PAYOUT_ITEM, "cancel"], {}),
    ).toEqual([]);
  });
});

const ACTIONS_DIR = "app/actions";

/**
 * Why an emulator handler import inside a Server Action is not an unmeasured
 * request body.
 *
 * - `ROUTED`: it reaches the emulator through `handleEmulatorRequest`, which
 *   runs the gate before it dispatches, so the body is measured by
 *   construction.
 * - `MEASURED`: it answers in process, skipping the router, so its body is
 *   recorded and measured above.
 * - `NO_REQUEST`: it takes and returns PayPal Emulator's own types and builds no
 *   request body at all, so PayPal publishes no operation to measure it
 *   against. `openDisputeForOrder` opens a simulated dispute from an `Order`
 *   and a `DisputeReason`; the payouts entries derive a fee, an outcome, a
 *   webhook resource or an error name from a stored row.
 */
type HandlerImportReason = "ROUTED" | "MEASURED" | "NO_REQUEST";

/**
 * Every value a Server Action imports from an emulator handler module.
 *
 * The class is "a handler reached in process", not "an identifier spelled
 * `handleX`": `openDisputeForOrder` belongs to it under the first definition
 * and hides from the second, and so would a future `recordSomething` export.
 * So the guard reads the import clauses, and every binding has to be named
 * here with the reason its body is covered.
 */
const HANDLER_IMPORTS: ReadonlyArray<[string, string, HandlerImportReason]> = [
  ["app/actions/approval.ts", "handleEmulatorRequest", "ROUTED"],
  ["app/actions/dispute.ts", "handleEmulatorRequest", "ROUTED"],
  ["app/actions/dispute.ts", "openDisputeForOrder", "NO_REQUEST"],
  ["app/actions/invoice.ts", "handleCancelInvoice", "MEASURED"],
  ["app/actions/invoice.ts", "handleRecordInvoicePayment", "MEASURED"],
  ["app/actions/invoice.ts", "handleSendInvoice", "MEASURED"],
  ["app/actions/payout.ts", "deniesPayoutBatch", "NO_REQUEST"],
  ["app/actions/payout.ts", "handleCancelPayoutItem", "MEASURED"],
  ["app/actions/payout.ts", "payoutBatchFee", "NO_REQUEST"],
  ["app/actions/payout.ts", "payoutBatchResource", "NO_REQUEST"],
  ["app/actions/payout.ts", "payoutItemOutcomeFor", "NO_REQUEST"],
  ["app/actions/payout.ts", "payoutItemResource", "NO_REQUEST"],
  ["app/actions/payout.ts", "PAYOUT_ITEM_ERRORS", "NO_REQUEST"],
  ["app/actions/payout.ts", "PAYOUT_ITEM_EVENTS", "NO_REQUEST"],
  ["app/actions/subscription.ts", "handleEmulatorRequest", "ROUTED"],
  ["app/actions/vault.ts", "handleEmulatorRequest", "ROUTED"],
];

describe("the Server Actions that reach an emulator handler", () => {
  /** `import { a, b as c } from "@/lib/emulator/handlers…";` */
  const NAMED_IMPORT =
    /import\s+(type\s+)?\{([^}]*)\}\s+from\s+"(@\/lib\/emulator\/handlers[^"]*)";/g;

  /**
   * Every way a module names a handler module: the clause above, and also a
   * namespace import, a default import and a dynamic `import("…")`, which
   * bypass the gate exactly the same way.
   */
  const REACHES_HANDLERS =
    /\b(?:from|import)\s*\(?\s*"(@\/lib\/emulator\/handlers[^"]*)"/g;

  /** The `"use server"` modules under app/actions, with their source. */
  function serverActionModules(): Array<{ path: string; source: string }> {
    return (
      readdirSync(ACTIONS_DIR)
        .filter((name) => name.endsWith(".ts"))
        .map((name) => ({
          path: join(ACTIONS_DIR, name),
          source: readFileSync(join(ACTIONS_DIR, name), "utf8"),
        }))
        // Only "use server" modules: every export in one is a public endpoint.
        .filter(({ source }) => /^\s*["']use server["'];/m.test(source))
    );
  }

  /** The exported names a module imports from a handler module. */
  function handlerImports(source: string): string[] {
    const names: string[] = [];
    for (const match of source.matchAll(NAMED_IMPORT)) {
      // Group 1 is the optional `type` keyword, so it is read as a presence
      // check; groups 2 and 3 always participate. A type-only import pulls
      // in no runtime handler.
      if (match[1] !== undefined) continue;
      for (const raw of at(match, 2).split(",")) {
        const name = raw.trim().replace(/^type\s+/, "");
        // `handleThing as thing` — the EXPORTED name is what identifies the
        // handler, whatever the action chose to call it locally.
        if (name) names.push(at(name.split(/\s+as\s+/), 0));
      }
    }
    return names;
  }

  it("import exactly the values enumerated above", () => {
    const found = serverActionModules().flatMap(({ path, source }) =>
      handlerImports(source).map((name) => `${path} ${name}`),
    );

    expect(found.sort()).toEqual(
      HANDLER_IMPORTS.map(([file, name]) => `${file} ${name}`).sort(),
    );
  });

  it("reads every reference to a handler module, whatever its shape", () => {
    for (const { path, source } of serverActionModules()) {
      const referenced = [...source.matchAll(REACHES_HANDLERS)].map((match) =>
        at(match, 1),
      );
      const read = [...source.matchAll(NAMED_IMPORT)].map((match) =>
        at(match, 3),
      );
      expect(
        read,
        `${path} names ${referenced.join(", ") || "(no handler module)"}, ` +
          `and the clause scan read ${read.length} of those. A namespace ` +
          `import, a default import or a dynamic import reaches the handlers ` +
          `the same way, so it has to be enumerated too`,
      ).toEqual(referenced);
    }
  });

  it("records the body of every handler answered in process", async () => {
    // The wrapping happens when the mocked modules load, which the two
    // deferred imports are what triggers.
    await invoiceActionsPromise;
    await payoutActionsPromise;

    expect([...recorded.wrapped].sort()).toEqual(
      HANDLER_IMPORTS.filter(([, , reason]) => reason === "MEASURED")
        .map(([, name]) => name)
        .sort(),
    );
  });

  it("finds the imports it is checking", () => {
    // A scan that stopped matching would make the assertions above pass
    // vacuously, which is how a guard quietly stops guarding.
    const paths = serverActionModules().map(({ path }) => path);
    expect(paths).toContain(join(ACTIONS_DIR, "invoice.ts"));
    expect(
      handlerImports(readFileSync(join(ACTIONS_DIR, "invoice.ts"), "utf8")),
    ).toContain("handleRecordInvoicePayment");
  });
});
