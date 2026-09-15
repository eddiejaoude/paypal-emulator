import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { specViolations } from "@/lib/emulator/openapi";
import type * as InvoicingHandlers from "@/lib/emulator/handlers/invoicing";
import type { Json } from "@/lib/emulator/wire";
import type { Invoice } from "@/types";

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
 * The bodies here are the ones the actions really build: the handler module is
 * wrapped to record what it was handed and then delegates to the real
 * implementation, so the transitions, the refusals and the webhooks stay the
 * emulator's own (`tests/unit/emulator-invoicing.test.ts` owns those). What
 * this file asserts is the gate's verdict on the recorded body, which is the
 * answer a developer meets the moment the same call goes over HTTP.
 *
 * The last describe closes the class rather than the instance: a new direct
 * handler call anywhere in app/actions fails here until its body is measured.
 */

/**
 * What the invoicing handlers were handed, in call order. `vi.hoisted`
 * because the mock factory below is lifted above every import.
 */
const recorded = vi.hoisted(() => ({
  calls: [] as Array<{ handler: string; args: unknown[] }>,
}));

vi.mock("@/lib/emulator/handlers/invoicing", async (importOriginal) => {
  const original = await importOriginal<typeof InvoicingHandlers>();
  const record =
    <A extends unknown[], R>(handler: string, real: (...args: A) => R) =>
    (...args: A): R => {
      recorded.calls.push({ handler, args });
      return real(...args);
    };
  return {
    ...original,
    handleRecordInvoicePayment: record(
      "handleRecordInvoicePayment",
      original.handleRecordInvoicePayment,
    ),
    handleSendInvoice: record("handleSendInvoice", original.handleSendInvoice),
    handleCancelInvoice: record(
      "handleCancelInvoice",
      original.handleCancelInvoice,
    ),
  };
});

// revalidatePath needs a Next request context, and nothing here is about the
// dashboard refreshing.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

tempDataDir("action-spec-gate", { environment: "offline", credentials: false });

// Deferred, not static: the data dir above has to be in the environment before
// the action's module graph first reads it (tests/support/temp-data-dir.ts).
const actionsPromise = import("@/app/actions/invoice");

/**
 * One invoice per assertion: a payment moves the row it lands on, so tests
 * that shared an invoice would be ordering-dependent.
 */
const USD_INVOICE = "INV2-GATE-0001";
const EUR_INVOICE = "INV2-GATE-0002";
const DRAFT_INVOICE = "INV2-GATE-0003";
const BALANCE_INVOICE = "INV2-GATE-0004";
const CANCEL_INVOICE = "INV2-GATE-0005";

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

beforeAll(async () => {
  const store = await import("@/lib/invoice-store");
  await store.insertInvoice(invoiceRow(USD_INVOICE, "USD", "SENT"));
  await store.insertInvoice(invoiceRow(EUR_INVOICE, "EUR", "SENT"));
  await store.insertInvoice(invoiceRow(DRAFT_INVOICE, "USD", "DRAFT"));
  await store.insertInvoice(invoiceRow(BALANCE_INVOICE, "USD", "SENT"));
  await store.insertInvoice(invoiceRow(CANCEL_INVOICE, "USD", "SENT"));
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
 * The gate's verdict on `body` sent to `segments`, as `ISSUE field` strings.
 * Empty means PayPal's published contract for that operation is satisfied,
 * so the same request over HTTP reaches the handler instead of a 400.
 */
function verdict(segments: string[], body: Json): string[] {
  return specViolations("POST", segments, body, new URLSearchParams()).map(
    (violation) => `${violation.issue} ${violation.field ?? ""}`.trim(),
  );
}

describe("recordInvoicePaymentAction builds a body the gate accepts", () => {
  it("omits the money object when the whole remaining balance is paid", async () => {
    const actions = await actionsPromise;
    const result = await actions.recordInvoicePaymentAction(BALANCE_INVOICE);

    expect(result.success).toBe(true);
    const [, body] = lastCall("handleRecordInvoicePayment");
    // No amount means "the whole balance", PayPal's own default, and needs no
    // money object at all. A currency invented for an amount nobody sent
    // would be a second bug.
    expect(body).not.toHaveProperty("amount");
    expect(
      verdict(
        ["v2", "invoicing", "invoices", BALANCE_INVOICE, "payments"],
        body as Json,
      ),
    ).toEqual([]);
  });

  /** [the invoice, the currency it is denominated in] */
  const CURRENCIES: ReadonlyArray<[string, string]> = [
    [USD_INVOICE, "USD"],
    [EUR_INVOICE, "EUR"],
  ];

  it.each(CURRENCIES)(
    "carries %s's own currency (%s) beside the amount",
    async (id, currency) => {
      const actions = await actionsPromise;
      const result = await actions.recordInvoicePaymentAction(id, 25);

      expect(result.success).toBe(true);
      const [, body] = lastCall("handleRecordInvoicePayment");
      expect(
        verdict(["v2", "invoicing", "invoices", id, "payments"], body as Json),
      ).toEqual([]);
      // Two invoices in two currencies, one action: the currency can only be
      // coming from the row being paid, which is the only truthful source.
      expect((body as Json).amount).toEqual({
        currency_code: currency,
        value: "25.00",
      });
    },
  );

  /** The amounts that must never reach a handler at all. */
  const REFUSED: ReadonlyArray<[string, number]> = [
    ["not a number", Number.NaN],
    ["zero", 0],
    ["a negative amount", -1],
    ["a fraction of a cent", 10.005],
    ["more than the balance still due", 100.01],
  ];

  it.each(REFUSED)("dispatches nothing for %s", async (_label, amount) => {
    const actions = await actionsPromise;
    const before = recorded.calls.length;
    const result = await actions.recordInvoicePaymentAction(
      EUR_INVOICE,
      amount,
    );

    expect(result.success).toBe(false);
    expect(recorded.calls.length).toBe(before);
  });

  it("invents no currency for an invoice that is not there", async () => {
    const actions = await actionsPromise;
    const result = await actions.recordInvoicePaymentAction(
      "INV2-GATE-NONE",
      25,
    );

    // The 404 is the handler's to answer, so the call is dispatched: what
    // must not happen is a money object built around a currency nobody knows.
    expect(result.success).toBe(false);
    const [, body] = lastCall("handleRecordInvoicePayment");
    expect(body).not.toHaveProperty("amount");
    expect(
      verdict(
        ["v2", "invoicing", "invoices", "INV2-GATE-NONE", "payments"],
        body as Json,
      ),
    ).toEqual([]);
  });
});

describe("the invoicing actions that send no body", () => {
  it("sends a draft with nothing for the gate to refuse", async () => {
    const actions = await actionsPromise;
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
    const actions = await actionsPromise;
    const result = await actions.cancelInvoiceAction(CANCEL_INVOICE);

    expect(result.success).toBe(true);
    expect(lastCall("handleCancelInvoice")).toEqual([CANCEL_INVOICE]);
    expect(
      verdict(["v2", "invoicing", "invoices", CANCEL_INVOICE, "cancel"], {}),
    ).toEqual([]);
  });

  it("cancels a payout item with nothing for the gate to refuse", () => {
    // `cancelPayoutItemAction` reaches `handleCancelPayoutItem(itemId)` the
    // same way: one argument, so an empty body on PayPal's own route.
    expect(
      verdict(["v1", "payments", "payouts-item", "PAYOUTITEM-1", "cancel"], {}),
    ).toEqual([]);
  });
});

/**
 * The call sites above are the whole class as of #258. Everything else in
 * app/actions reaches the emulator through `handleEmulatorRequest`, which runs
 * the gate before it dispatches, so those bodies are checked by construction.
 */
const GATE_BYPASSES: ReadonlyArray<[string, string]> = [
  ["app/actions/invoice.ts", "handleSendInvoice"],
  ["app/actions/invoice.ts", "handleRecordInvoicePayment"],
  ["app/actions/invoice.ts", "handleCancelInvoice"],
  ["app/actions/payout.ts", "handleCancelPayoutItem"],
];

describe("the set of Server Actions that bypass the gate", () => {
  /** `handleThing(` at a call site, which `handleThing,` in an import is not. */
  const HANDLER_CALL = /\bhandle([A-Z]\w*)\s*\(/g;

  it("is exactly the set measured above", () => {
    const found = new Set<string>();
    for (const file of readdirSync("app/actions").filter((name) =>
      name.endsWith(".ts"),
    )) {
      const path = join("app/actions", file);
      const source = readFileSync(path, "utf8");
      // Only "use server" modules: every export in one is a public endpoint.
      if (!/^\s*["']use server["'];/m.test(source)) continue;
      for (const match of source.matchAll(HANDLER_CALL)) {
        const name = `handle${match[1]}`;
        // The router IS the gate, so reaching the emulator through it is the
        // safe way and not a bypass.
        if (name === "handleEmulatorRequest") continue;
        found.add(`${path} ${name}`);
      }
    }

    expect([...found].sort()).toEqual(
      GATE_BYPASSES.map(([file, handler]) => `${file} ${handler}`).sort(),
    );
  });

  it("finds the call sites it is checking", () => {
    // A scan that stopped matching would make the assertion above pass
    // vacuously, which is how a guard quietly stops guarding.
    expect(
      readFileSync("app/actions/invoice.ts", "utf8").match(HANDLER_CALL),
    ).not.toBeNull();
  });
});
