/**
 * Invoicing v2 — the lifecycle and the response shapes PayPal documents.
 *
 * Driven through `handleEmulatorRequest` exactly as an HTTP client reaches it,
 * against a real SQLite file with the real store underneath, because the
 * things worth pinning here are stateful: a draft cannot be paid, a payment
 * cannot exceed the balance, and the paid total has to agree with the
 * payments list it was derived from.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as InvoiceStoreModule from "@/lib/invoice-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { at } from "../support/at";

tempDataDir("invoicing", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let store: typeof InvoiceStoreModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/invoice-store");
  const auth: typeof AuthModule = await import("@/lib/emulator/auth");
  token = auth.issueToken().accessToken;
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  query = new URLSearchParams(),
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(method, segments, payload, query, {
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

function rels(res: EmulatorResponse): string[] {
  return ((body(res).links ?? []) as Array<{ rel: string }>).map((l) => l.rel);
}

/** A minimal valid create body — the one every case starts from. */
function createBody(overrides: Record<string, unknown> = {}) {
  return {
    detail: { currency_code: "USD" },
    primary_recipients: [
      { billing_info: { email_address: "client@example.com" } },
    ],
    items: [
      {
        name: "Support plan",
        quantity: "2",
        unit_amount: { currency_code: "USD", value: "240.00" },
      },
    ],
    ...overrides,
  };
}

async function draft(overrides: Record<string, unknown> = {}): Promise<string> {
  const created = await call(
    "POST",
    ["v2", "invoicing", "invoices"],
    createBody(overrides),
  );
  expect(created.status).toBe(201);
  return String(body(created).id);
}

describe("POST /v2/invoicing/invoices", () => {
  it("creates a DRAFT with the documented shape and a send link", async () => {
    const created = await call(
      "POST",
      ["v2", "invoicing", "invoices"],
      createBody(),
    );
    expect(created.status).toBe(201);
    const invoice = body(created);

    expect(String(invoice.id)).toMatch(/^INV2-/);
    expect(invoice.status).toBe("DRAFT");
    // The number is a SEPARATE identifier from the id, as in production.
    const detail = invoice.detail as Record<string, unknown>;
    expect(String(detail.invoice_number)).toMatch(/^INV-\d{4}$/);
    expect(detail.currency_code).toBe("USD");
    expect(detail.payment_term).toMatchObject({
      term_type: "DUE_ON_DATE_SPECIFIED",
    });
    // The total is derived from quantity × unit amount, not taken on trust.
    expect(invoice.amount).toMatchObject({
      currency_code: "USD",
      value: "480.00",
      breakdown: { item_total: { value: "480.00" } },
    });
    expect(invoice.due_amount).toEqual({
      currency_code: "USD",
      value: "480.00",
    });
    // A draft can only be sent — no record-payment, no cancel.
    expect(rels(created)).toEqual(["self", "send"]);
  });

  it("refuses an invoice with no detail, and nothing the document does not", async () => {
    // `invoice` requires exactly one field, so this is all the vendored
    // slice has to say about `{}` (#227) — and it says it before the
    // handler runs. Measured the same at sandbox (PR #259).
    const empty = await call("POST", ["v2", "invoicing", "invoices"], {});
    expect(empty.status).toBe(400);
    expect(body(empty).name).toBe("INVALID_REQUEST");
    expect(
      (body(empty).details as Array<{ field: string; issue: string }>).map(
        (d) => [d.field, d.issue],
      ),
    ).toEqual([["/detail", "MISSING_REQUIRED_PARAMETER"]]);

    // With a `detail` present, the currency it requires is the gate's too.
    const noCurrency = await call("POST", ["v2", "invoicing", "invoices"], {
      detail: {},
    });
    expect(
      (body(noCurrency).details as Array<{ field: string; issue: string }>).map(
        (d) => [d.field, d.issue],
      ),
    ).toEqual([["/detail/currency_code", "MISSING_REQUIRED_PARAMETER"]]);
  });

  it("takes no items, nobody to bill and a lower-case currency, as sandbox does", async () => {
    // All three are 201 at sandbox (PR #259, credentialed) and were
    // PayPal Emulator-only refusals until #265: `item_list` and
    // `recipient_info_list` are `minItems: 0`, and `currency_code` is
    // `minLength: 3, maxLength: 3` with no case.
    for (const payload of [
      { detail: { currency_code: "USD" } },
      { detail: { currency_code: "USD" }, items: [], primary_recipients: [] },
    ]) {
      const bare = await call("POST", ["v2", "invoicing", "invoices"], payload);
      expect(bare.status, JSON.stringify(payload)).toBe(201);
      const invoice = body(bare);
      expect(invoice.status).toBe("DRAFT");
      expect(invoice.items).toEqual([]);
      expect(invoice.amount).toMatchObject({ value: "0.00" });
      // Nobody was named, so nobody is echoed back.
      expect(invoice).not.toHaveProperty("primary_recipients");
      expect((await store.getInvoiceById(String(invoice.id)))?.recipient).toBe(
        "",
      );
    }

    const lower = await call(
      "POST",
      ["v2", "invoicing", "invoices"],
      createBody({ detail: { currency_code: "usd" } }),
    );
    expect(lower.status).toBe(201);
  });

  it("still refuses a currency code that is not three letters, and a named recipient with no address", async () => {
    // The boundary of #265's relaxation. Only the CASE was measured, so a
    // three-character code with a digit or a blank in it is refused as
    // before, and so is a recipient who is there but has no address.
    for (const code of ["U5D", "   "]) {
      const refused = await call(
        "POST",
        ["v2", "invoicing", "invoices"],
        createBody({ detail: { currency_code: code } }),
      );
      expect(refused.status, JSON.stringify(code)).toBe(400);
      expect(
        body(refused).details as Array<{ field: string; issue: string }>,
        JSON.stringify(code),
      ).toMatchObject([
        { field: "/detail/currency_code", issue: "INVALID_PARAMETER_SYNTAX" },
      ]);
    }

    const noAddress = await call(
      "POST",
      ["v2", "invoicing", "invoices"],
      createBody({ primary_recipients: [{ billing_info: {} }] }),
    );
    expect(noAddress.status).toBe(400);
    expect(body(noAddress).details).toMatchObject([
      {
        field: "/primary_recipients/0/billing_info/email_address",
        issue: "MISSING_REQUIRED_PARAMETER",
      },
    ]);
  });

  it("takes a blank item name and stores it as a space, but not an absent one", async () => {
    // `item.name` is `pattern: ^[\S\s]*$` with `minLength: 0`, and sandbox
    // agrees with the document: `""` and `"   "` are 201 there, stored as
    // `" "` (PR #259, credentialed). PayPal Emulator refused both until #265.
    for (const blank of ["", "   "]) {
      const taken = await call("POST", ["v2", "invoicing", "invoices"], {
        ...createBody(),
        items: [
          {
            name: blank,
            quantity: "1",
            unit_amount: { currency_code: "USD", value: "1.00" },
          },
        ],
      });
      expect(taken.status, JSON.stringify(blank)).toBe(201);
      expect(
        at(body(taken).items as Array<{ name: string }>, 0).name,
        JSON.stringify(blank),
      ).toBe(" ");
    }

    // `item` requires `name`, so an ABSENT one is still the gate's refusal:
    // the control that keeps "takes a blank name" from meaning "takes any
    // item at all".
    const absent = await call("POST", ["v2", "invoicing", "invoices"], {
      ...createBody(),
      items: [
        {
          quantity: "1",
          unit_amount: { currency_code: "USD", value: "1.00" },
        },
      ],
    });
    expect(absent.status).toBe(400);
    expect(body(absent).details).toMatchObject([
      { field: "/items/0/name", issue: "MISSING_REQUIRED_PARAMETER" },
    ]);
  });

  it("enforces the document's quantity pattern, and keeps the forms sandbox takes", async () => {
    // `item.quantity` is the handler's whole contract: the vendored slice
    // hands the property over (`handlerOwned` in scripts/vendor-openapi.mjs)
    // because the document types it `string` and sandbox answers 201 to
    // `quantity: 2`, storing it as `"2"` (PR #259, credentialed). The type
    // took the document's `pattern: \d+(.\d{1,5})?$` with it, so the handler
    // applies that pattern itself (#266): `"abc"` is
    // `/items/0/quantity INVALID_PARAMETER_SYNTAX` at sandbox and was a 201
    // here.
    //
    // Which rule owns which row, because two rules look at this field.
    // `""` and `"   "` never reach the pattern: `matches` goes through
    // `conforms`, which returns null for a blank (lib/emulator/validate.ts),
    // so those two are `required()`'s answer and predate #266. Sandbox does
    // refuse both, under a prose issue this vocabulary has no name for, so
    // the refusal is measured and only the name asserted here is PayPal Emulator's.
    //
    // Of the nine rows the restored pattern owns, three are measured and
    // say so; the other six record what the pattern answers rather than
    // what sandbox answers, and two of those six pass for a mechanical
    // reason rather than because anything blessed the value: the document's
    // pattern is unanchored at the start, so `\d+` is free to match digits
    // anywhere up to the end.
    const cases: Array<{
      label: string;
      quantity: unknown;
      issue: string | null;
    }> = [
      { label: "a JSON number (measured: 201)", quantity: 2, issue: null },
      { label: "a numeric string (measured: 201)", quantity: "2", issue: null },
      { label: "five decimal places", quantity: "2.50000", issue: null },
      { label: "zero", quantity: "0", issue: null },
      {
        // Passes for the same reason as the six-decimal row below: the
        // pattern is unanchored at the start and carries no `-`, so `\d+`
        // matches the `5`. The document's prose does put the range at
        // -1000000 to 1000000, but this row is not what enforces that, and
        // `itemsFrom` clamps the stored quantity with `Math.max(..., 0)`, so
        // the 201 stores `0`. Accepted here means the status and nothing
        // more.
        label: "negative, which the unanchored start cannot refuse",
        quantity: "-5",
        issue: null,
      },
      {
        label: "six decimals, which the document's own pattern cannot refuse",
        quantity: "1.234567",
        issue: null,
      },
      {
        label: "letters (measured: 400 INVALID_PARAMETER_SYNTAX)",
        quantity: "abc",
        issue: "INVALID_PARAMETER_SYNTAX",
      },
      {
        label: "a trailing unit",
        quantity: "2 units",
        issue: "INVALID_PARAMETER_SYNTAX",
      },
      { label: "a boolean", quantity: true, issue: "INVALID_PARAMETER_SYNTAX" },
      { label: "empty", quantity: "", issue: "MISSING_REQUIRED_PARAMETER" },
      {
        label: "whitespace",
        quantity: "   ",
        issue: "MISSING_REQUIRED_PARAMETER",
      },
    ];

    for (const { label, quantity, issue } of cases) {
      const res = await call("POST", ["v2", "invoicing", "invoices"], {
        ...createBody(),
        items: [
          {
            name: "Support plan",
            quantity,
            unit_amount: { currency_code: "USD", value: "1.00" },
          },
        ],
      });
      if (issue === null) {
        expect(res.status, label).toBe(201);
        continue;
      }
      expect(res.status, label).toBe(400);
      expect(body(res).name, label).toBe("INVALID_REQUEST");
      expect(
        body(res).details as Array<{ field: string; issue: string }>,
        label,
      ).toMatchObject([{ field: "/items/0/quantity", issue }]);
    }

    // An ABSENT quantity: this row guards the ANSWER, not whose rule it is.
    // Both surfaces give the same one — `item.required` in the vendored
    // slice lists `quantity`, and `required()` in the handler treats
    // `undefined` as blank (`isBlank`, lib/emulator/validate.ts) — so the
    // row would still pass if either went away, and it cannot tell them
    // apart. It is here because the answer is the contract: an item with no
    // quantity is `/items/0/quantity MISSING_REQUIRED_PARAMETER`, and #266
    // put a second rule on this field without moving that.
    const absent = await call("POST", ["v2", "invoicing", "invoices"], {
      ...createBody(),
      items: [
        {
          name: "Support plan",
          unit_amount: { currency_code: "USD", value: "1.00" },
        },
      ],
    });
    expect(absent.status).toBe(400);
    expect(
      body(absent).details as Array<{ field: string; issue: string }>,
    ).toMatchObject([
      { field: "/items/0/quantity", issue: "MISSING_REQUIRED_PARAMETER" },
    ]);
  });

  it("hands out the next number, and honours one the caller chose", async () => {
    const generated = await call("POST", [
      "v2",
      "invoicing",
      "generate-next-invoice-number",
    ]);
    expect(generated.status).toBe(200);
    const next = String(body(generated).invoice_number);
    expect(next).toMatch(/^INV-\d{4}$/);

    const id = await draft({
      detail: { currency_code: "USD", invoice_number: "PO-42" },
    });
    const read = await call("GET", ["v2", "invoicing", "invoices", id]);
    expect((body(read).detail as Record<string, unknown>).invoice_number).toBe(
      "PO-42",
    );
  });
});

describe("the invoice lifecycle", () => {
  it("sends, part-pays, then fully pays — and keeps the totals honest", async () => {
    const id = await draft();

    // Send answers with a single LINK object, not the invoice.
    const sent = await call("POST", [
      "v2",
      "invoicing",
      "invoices",
      id,
      "send",
    ]);
    expect(sent.status).toBe(200);
    expect(body(sent)).toMatchObject({ rel: "self", method: "GET" });
    expect(String(body(sent).href)).toContain(`/v2/invoicing/invoices/${id}`);

    // A sent invoice offers payment and cancellation instead of send.
    const afterSend = await call("GET", ["v2", "invoicing", "invoices", id]);
    expect(body(afterSend).status).toBe("SENT");
    expect(rels(afterSend)).toEqual(["self", "record-payment", "cancel"]);

    // Record payment answers with a payment REFERENCE, not the invoice.
    const partial = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "payments"],
      {
        method: "BANK_TRANSFER",
        amount: { currency_code: "USD", value: "200.00" },
      },
    );
    expect(partial.status).toBe(200);
    expect(Object.keys(body(partial))).toEqual(["payment_id"]);

    const partlyPaid = await call("GET", ["v2", "invoicing", "invoices", id]);
    expect(body(partlyPaid).status).toBe("PARTIALLY_PAID");
    expect(body(partlyPaid).due_amount).toEqual({
      currency_code: "USD",
      value: "280.00",
    });
    const payments = body(partlyPaid).payments as {
      paid_amount: { value: string };
      transactions: Array<Record<string, unknown>>;
    };
    expect(payments.paid_amount.value).toBe("200.00");
    expect(payments.transactions).toHaveLength(1);
    expect(payments.transactions[0]).toMatchObject({
      type: "EXTERNAL",
      method: "BANK_TRANSFER",
      amount: { value: "200.00" },
    });

    // No amount means "the rest of it", exactly as documented.
    const rest = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "payments"],
      {
        method: "PAYPAL",
        type: "PAYPAL",
      },
    );
    expect(rest.status).toBe(200);

    const paid = await call("GET", ["v2", "invoicing", "invoices", id]);
    expect(body(paid).status).toBe("PAID");
    expect(body(paid).due_amount).toEqual({
      currency_code: "USD",
      value: "0.00",
    });
    // Settled: no action links left.
    expect(rels(paid)).toEqual(["self"]);
    // The stored total agrees with the payments it was derived from.
    const row = await store.getInvoiceById(id);
    expect(row?.paidAmount).toBe(480);
    expect(row?.payments.reduce((sum, p) => sum + p.amount, 0)).toBe(480);
  });

  it("refuses a payment bigger than the balance still due", async () => {
    const id = await draft();
    await call("POST", ["v2", "invoicing", "invoices", id, "send"]);

    const over = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "payments"],
      { method: "CASH", amount: { currency_code: "USD", value: "600.00" } },
    );
    expect(over.status).toBe(422);
    expect(
      at((over.body as { details: Array<{ issue: string }> }).details, 0).issue,
    ).toBe("PAYMENT_EXCEEDS_DUE_AMOUNT");
    // Nothing was recorded.
    expect((await store.getInvoiceById(id))?.paidAmount).toBe(0);
  });

  // The payment amount is the one OPTIONAL money value in the emulator —
  // omitted means "the whole balance is paid", which PayPal documents — so
  // the two ends of that rule are pinned together. The blank moved with #228:
  // it used to fall through a blank-skipping `matches` to `Number("") === 0`
  // and answer a business 422 INVALID_PAYMENT_AMOUNT; a present value that is
  // not a money value is a 400 now, before the invoice is ever consulted.
  //
  // `currency_code` beside it is #227's: `money` requires both of its fields,
  // so an `amount` carrying only a `value` is refused by the vendored slice.
  it("takes an omitted amount as the whole balance, and refuses a blank one", async () => {
    const id = await draft();
    await call("POST", ["v2", "invoicing", "invoices", id, "send"]);

    const blank = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "payments"],
      { method: "CASH", amount: { currency_code: "USD", value: "" } },
    );
    expect(blank.status).toBe(400);
    expect(body(blank).details).toMatchObject([
      { field: "/amount/value", issue: "INVALID_PARAMETER_SYNTAX" },
    ]);

    const noCurrency = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "payments"],
      { method: "CASH", amount: { value: "10.00" } },
    );
    expect(noCurrency.status).toBe(400);
    expect(body(noCurrency).details).toMatchObject([
      { field: "/amount/currency_code", issue: "MISSING_REQUIRED_PARAMETER" },
    ]);
    // Refused before the invoice was touched.
    expect((await store.getInvoiceById(id))?.paidAmount).toBe(0);

    const whole = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "payments"],
      { method: "CASH" },
    );
    expect(whole.status).toBe(200);
    const row = await store.getInvoiceById(id);
    expect(row?.status).toBe("PAID");
    expect(row?.paidAmount).toBe(480);
  });

  it("refuses to pay or cancel a draft, and to send a sent invoice", async () => {
    const id = await draft();

    const payDraft = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "payments"],
      { method: "CASH" },
    );
    expect(payDraft.status).toBe(422);
    const cancelDraft = await call("POST", [
      "v2",
      "invoicing",
      "invoices",
      id,
      "cancel",
    ]);
    expect(cancelDraft.status).toBe(422);

    await call("POST", ["v2", "invoicing", "invoices", id, "send"]);
    const sendAgain = await call("POST", [
      "v2",
      "invoicing",
      "invoices",
      id,
      "send",
    ]);
    expect(sendAgain.status).toBe(422);
  });

  it("cancels a sent invoice with 204 and no body", async () => {
    const id = await draft();
    await call("POST", ["v2", "invoicing", "invoices", id, "send"]);

    const cancelled = await call("POST", [
      "v2",
      "invoicing",
      "invoices",
      id,
      "cancel",
    ]);
    expect(cancelled.status).toBe(204);
    expect(cancelled.body).toBeNull();

    const read = await call("GET", ["v2", "invoicing", "invoices", id]);
    expect(body(read).status).toBe("CANCELLED");
    expect(rels(read)).toEqual(["self"]);
    // The audit metadata records WHEN it was cancelled.
    const detail = body(read).detail as { metadata: Record<string, unknown> };
    expect(detail.metadata.cancel_time).toBeTruthy();
  });

  it("updates a DRAFT only, and re-derives its total", async () => {
    const id = await draft();
    const updated = await call(
      "PUT",
      ["v2", "invoicing", "invoices", id],
      createBody({
        items: [
          {
            name: "Support plan",
            quantity: "1",
            unit_amount: { currency_code: "USD", value: "99.50" },
          },
        ],
      }),
    );
    expect(updated.status).toBe(200);
    expect(body(updated).amount).toMatchObject({ value: "99.50" });

    await call("POST", ["v2", "invoicing", "invoices", id, "send"]);
    const afterSend = await call(
      "PUT",
      ["v2", "invoicing", "invoices", id],
      createBody(),
    );
    expect(afterSend.status).toBe(422);
  });

  it("replaces the recipient whole on an update, down to nobody", async () => {
    const id = await draft({
      primary_recipients: [
        {
          billing_info: {
            email_address: "client@example.com",
            name: { full_name: "Client Ltd" },
          },
        },
      ],
    });
    expect((await store.getInvoiceById(id))?.recipientName).toBe("Client Ltd");

    // A PUT that names nobody leaves nobody: no address, and no name left
    // over from the draft it replaced, on the wire or on the row.
    const cleared = await call("PUT", ["v2", "invoicing", "invoices", id], {
      detail: { currency_code: "USD" },
    });
    expect(cleared.status).toBe(200);
    expect(body(cleared)).not.toHaveProperty("primary_recipients");
    const row = await store.getInvoiceById(id);
    expect(row?.recipient).toBe("");
    expect(row?.recipientName).toBeUndefined();
  });
});

describe("GET /v2/invoicing/invoices", () => {
  it("pages, and reports the totals only when they are asked for", async () => {
    const plain = await call("GET", ["v2", "invoicing", "invoices"]);
    expect(plain.status).toBe(200);
    expect(body(plain).total_items).toBeUndefined();
    expect(Array.isArray(body(plain).items)).toBe(true);

    const counted = await call(
      "GET",
      ["v2", "invoicing", "invoices"],
      {},
      new URLSearchParams({ total_required: "true", page_size: "1" }),
    );
    const listed = body(counted);
    expect((listed.items as unknown[]).length).toBe(1);
    expect(Number(listed.total_items)).toBeGreaterThan(1);
    expect(Number(listed.total_pages)).toBe(Number(listed.total_items));
  });
});

describe("POST /v2/invoicing/invoices/{id}/generate-qr-code", () => {
  it("validates the documented config, then answers PNG bytes", async () => {
    const id = await draft();

    const badWidth = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "generate-qr-code"],
      { width: 20 },
    );
    expect(badWidth.status).toBe(400);
    expect(
      at((badWidth.body as { details: Array<{ field: string }> }).details, 0)
        .field,
    ).toBe("/width");

    const code = await call(
      "POST",
      ["v2", "invoicing", "invoices", id, "generate-qr-code"],
      { width: 300, height: 300, action: "pay" },
    );
    // A real image, as production answers. What the code CONTAINS, and that
    // a decoder can read it back, is pinned in tests/unit/invoice-qr.test.ts.
    expect(code.status).toBe(200);
    expect(code.headers?.["content-type"]).toBe("image/png");
    expect(code.body).toBeInstanceOf(Uint8Array);
  });

  it("404s every endpoint for an invoice that does not exist", async () => {
    for (const [method, segments] of [
      ["GET", ["v2", "invoicing", "invoices", "INV2-NOPE"]],
      ["POST", ["v2", "invoicing", "invoices", "INV2-NOPE", "send"]],
      ["POST", ["v2", "invoicing", "invoices", "INV2-NOPE", "cancel"]],
      ["POST", ["v2", "invoicing", "invoices", "INV2-NOPE", "payments"]],
    ] as Array<[string, string[]]>) {
      const missing = await call(method, segments, { method: "CASH" });
      expect(missing.status, segments.join("/")).toBe(404);
    }
  });
});
