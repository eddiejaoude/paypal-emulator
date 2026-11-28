/**
 * The Server Action input gate (lib/action-input.ts), and the actions that
 * apply it.
 *
 * A Server Action is a public POST endpoint, so every one of these validators
 * is reachable by anything that can reach PayPal Emulator — which is why the tables
 * below spend most of their rows on what must be REFUSED. The two halves:
 *
 *   1. The validators, exhaustively, one table per rule. Each table carries
 *      the shapes PayPal Emulator itself mints (lib/sample-ids.ts, the emulator's
 *      `ORD-`/`CAP-`/`INV2-`/`PP-D-` ids) so a rule can never tighten far
 *      enough to refuse PayPal Emulator's own data.
 *   2. The actions, refusing at the boundary — no token minted, no request
 *      built, nothing reaching `fetch`. That is the guarantee #173 asks for:
 *      no server action reaches paypal-api.ts with an amount it did not parse
 *      itself.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  isEmail,
  isEnumToken,
  isPayPalId,
  isTrackedEventType,
  MAX_DISPUTE_TEXT,
  MAX_NAME,
  parseMoney,
  parseOptionalText,
  parseText,
} from "@/lib/action-input";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import {
  SAMPLE_CAPTURES,
  SAMPLE_DISPUTES,
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_ITEMS,
  SAMPLE_PLANS,
  SAMPLE_SUBSCRIBERS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";
import { WEBHOOK_EVENTS } from "@/types";
import type * as DisputeActions from "@/app/actions/dispute";
import type * as InvoiceActions from "@/app/actions/invoice";
import type * as SandboxActions from "@/app/actions/sandbox";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// ─── The validators ──────────────────────────────────────────────────────────

describe("parseMoney", () => {
  /** [input, the string that would go on the wire] */
  const ACCEPTED: ReadonlyArray<[string | number, string]> = [
    ["10.00", "10.00"],
    // Normalised, so a form's "10" and a component's 10 are one body.
    ["10", "10.00"],
    [10, "10.00"],
    ["10.5", "10.50"],
    ["0.01", "0.01"],
    [0.01, "0.01"],
    // The largest amount a double still holds to the cent.
    ["9999999999999.99", "9999999999999.99"],
    // Whitespace around a pasted amount is the developer's clipboard, not
    // their intent.
    ["  25.00  ", "25.00"],
    // A total the client added up: float error inside a hundredth of a cent
    // is the same amount, not a sub-cent one.
    [10.1 + 20.2, "30.30"],
  ];

  it.each(ACCEPTED)("parses %o as %s", (input, expected) => {
    expect(parseMoney(input)).toBe(expected);
  });

  const REFUSED: ReadonlyArray<[string, unknown]> = [
    ["NaN — the bug #173 is named after", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["a negative number", -5],
    ["a negative string", "-5.00"],
    ["zero", 0],
    ["zero as a string", "0.00"],
    ["a fraction of a cent", 10.005],
    ["three decimals", "10.005"],
    ["free text", "abc"],
    ["an empty string", ""],
    ["whitespace", "   "],
    ["exponent notation", "1e21"],
    // (1e21).toFixed(2) is "1e+21" — a body PayPal cannot read as a number.
    ["a number past toFixed's range", 1e21],
    ["a leading dot", ".5"],
    ["a trailing dot", "9."],
    ["a thousands separator", "1,000.00"],
    ["a currency symbol", "$10.00"],
    ["one digit past cent-exact precision", "99999999999999.99"],
    ["more digits than PayPal's field holds", "12345678901234567890"],
    ["undefined", undefined],
    ["null", null],
    ["an object", { value: "10.00" }],
    ["an array", ["10.00"]],
    ["a boolean", true],
  ];

  it.each(REFUSED)("refuses %s", (_label, input) => {
    expect(parseMoney(input)).toBeNull();
  });
});

describe("isPayPalId", () => {
  /**
   * PayPal Emulator's own ids first — a rule that refused one of these would break
   * the dashboard rather than protect it — then the shapes real PayPal mints.
   */
  const ACCEPTED = [
    SAMPLE_ORDERS.chenCaptured,
    SAMPLE_CAPTURES.chenCaptured,
    SAMPLE_DISPUTES.needsResponse,
    SAMPLE_INVOICES.partiallyPaid,
    SAMPLE_PAYOUT_ITEMS.unclaimed,
    SAMPLE_PLANS.proMonthly,
    SAMPLE_SUBSCRIBERS.chen,
    // The emulator's derived ids (lib/emulator/wire.ts) and a journey
    // subscription, which carry prefixes real PayPal never mints.
    `AUTH-${SAMPLE_ORDERS.chenCaptured.slice(4)}`,
    `REF-${SAMPLE_ORDERS.chenCaptured.slice(4)}-0-1000`,
    "I-JRNY7Q2M",
    "WH-MOCK-EP-4KJ2M9XQ7T",
    // Real PayPal shapes: the ODR reference on the sample transaction, a
    // capture id, a webhook id, an invoice id, and a dispute id with the
    // underscore its own spec allows (`^[0-9A-Z_]+$`).
    SAMPLE_TRANSACTIONS.referencedOrder,
    "3C679366HH908993F",
    "WH-2WR32451HC0233532-67976317FL4543714",
    "INV2-Z56S-5LLA-Q52L-CPZ5",
    "PP-D-4227",
    "PP_D_4227",
  ];

  it.each(ACCEPTED)("accepts %s", (id) => {
    expect(isPayPalId(id)).toBe(true);
  });

  const REFUSED: ReadonlyArray<[string, unknown]> = [
    ["an empty string", ""],
    ["one character", "A"],
    ["a path traversal", "../../etc/passwd"],
    ["a second path segment", "ORD-1234/capture"],
    ["a leading slash", "/v2/checkout/orders"],
    ["a dot", "ORD.1234"],
    ["a space", "ORD 1234"],
    ["a query string", "ORD-1234?x=1"],
    ["a fragment", "ORD-1234#x"],
    ["percent-encoding", "ORD%2F1234"],
    ["a leading hyphen", "-ORD-1234"],
    ["a newline", "ORD-1234\ncapture"],
    ["an absolute URL", "https://api-m.sandbox.paypal.com/v2"],
    ["one character past the 64-character cap", "A".repeat(65)],
    ["undefined", undefined],
    ["null", null],
    ["a number", 1234],
    ["an object", { id: "ORD-1234" }],
  ];

  it.each(REFUSED)("refuses %s", (_label, id) => {
    expect(isPayPalId(id)).toBe(false);
  });

  it("can additionally require the prefix a derivation needs", () => {
    // `captureIdFor` only means something for an ORD- id (lib/emulator/wire).
    expect(isPayPalId(SAMPLE_ORDERS.chenCaptured, "ORD-")).toBe(true);
    expect(isPayPalId(SAMPLE_CAPTURES.chenCaptured, "ORD-")).toBe(false);
    // The shape still has to hold — a prefix is not a licence.
    expect(isPayPalId("ORD-../ESCAPE", "ORD-")).toBe(false);
  });
});

describe("isTrackedEventType", () => {
  it("accepts every type PayPal Emulator subscribes an endpoint to", () => {
    expect(TRACKED_EVENT_TYPES.length).toBeGreaterThan(0);
    for (const type of TRACKED_EVENT_TYPES) {
      expect(isTrackedEventType(type)).toBe(true);
    }
  });

  it.each([
    // PayPal's catch-all is a SUBSCRIPTION, not an event that can be fired.
    "*",
    "PAYMENT.CAPTURE.INVENTED",
    "payment.capture.completed",
    "PAYMENT.CAPTURE.COMPLETED ",
    "",
  ])("refuses %o", (type) => {
    expect(isTrackedEventType(type)).toBe(false);
  });

  it.each([undefined, null, 1, {}])("refuses %o", (value) => {
    expect(isTrackedEventType(value)).toBe(false);
  });
});

describe("isEnumToken", () => {
  it.each([
    "PROOF_OF_FULFILLMENT",
    "REFUND",
    "REFUND_WITH_RETURN",
    "REPLACEMENT_WITHOUT_REFUND",
    "T0006",
  ])("accepts %s", (token) => {
    expect(isEnumToken(token)).toBe(true);
  });

  it.each([
    "proof_of_fulfillment",
    "PROOF OF FULFILLMENT",
    "PROOF-OF-FULFILLMENT",
    "1REFUND",
    "R",
    "",
    "REFUND;DROP",
    "../REFUND",
  ])("refuses %o", (token) => {
    expect(isEnumToken(token)).toBe(false);
  });

  it.each([undefined, null, 7])("refuses %o", (value) => {
    expect(isEnumToken(value)).toBe(false);
  });
});

describe("isEmail", () => {
  it.each([
    "sb-buyer@personal.example.com",
    "buyer+tag@example.co.uk",
    "a@b.co",
  ])("accepts %s", (email) => {
    expect(isEmail(email)).toBe(true);
  });

  it.each([
    "not-an-email",
    "@example.com",
    "buyer@",
    "buyer@example",
    "buyer @example.com",
    "buyer@exam ple.com",
    "buyer@@example.com",
    "",
  ])("refuses %o", (email) => {
    expect(isEmail(email)).toBe(false);
  });

  it("refuses an address past PayPal's 254-character field", () => {
    expect(isEmail(`${"a".repeat(250)}@example.com`)).toBe(false);
  });

  it.each([undefined, null, {}])("refuses %o", (value) => {
    expect(isEmail(value)).toBe(false);
  });
});

describe("parseText", () => {
  it("returns the trimmed text", () => {
    expect(parseText("  a note  ", MAX_DISPUTE_TEXT)).toBe("a note");
    expect(
      parseText("x".repeat(MAX_DISPUTE_TEXT), MAX_DISPUTE_TEXT),
    ).toHaveLength(MAX_DISPUTE_TEXT);
  });

  it.each([
    ["an empty string", ""],
    ["whitespace only", " \n\t "],
    ["one character past the cap", "x".repeat(MAX_DISPUTE_TEXT + 1)],
    ["a number", 42],
    ["undefined", undefined],
    ["null", null],
  ])("refuses %s", (_label, value) => {
    expect(parseText(value, MAX_DISPUTE_TEXT)).toBeNull();
  });

  it("measures the length AFTER trimming", () => {
    // Otherwise a paste with a trailing newline would be refused for being
    // one character too long.
    expect(parseText(` ${"x".repeat(MAX_NAME)} `, MAX_NAME)).toHaveLength(
      MAX_NAME,
    );
  });
});

describe("parseOptionalText", () => {
  it("reads absent, empty and blank as absent", () => {
    // The dashboard's optional fields submit "", which is not a refusal.
    for (const value of [undefined, null, "", "   "]) {
      expect(parseOptionalText(value, MAX_DISPUTE_TEXT)).toBeUndefined();
    }
  });

  it("returns the trimmed text when there is some", () => {
    expect(parseOptionalText("  OTHER ", MAX_DISPUTE_TEXT)).toBe("OTHER");
  });

  it("reports present-but-unusable as null, distinctly from absent", () => {
    expect(
      parseOptionalText("x".repeat(MAX_DISPUTE_TEXT + 1), MAX_DISPUTE_TEXT),
    ).toBeNull();
    expect(parseOptionalText(42, MAX_DISPUTE_TEXT)).toBeNull();
  });
});

// ─── The actions that apply it ───────────────────────────────────────────────
//
// Offline, with no credentials: the mode gate is satisfied, so a refusal here
// is the INPUT gate and nothing else. Every assertion pairs the message with
// an untouched fetch trap, because "returns an error" and "sent nothing" are
// two different guarantees and #173 asks for both.

tempDataDir("action-input", { environment: "offline", credentials: false });

const fetchTrap = vi.fn(async () => {
  throw new Error("network call reached fetch — the input gate did not fire");
});

// The trap is file-wide: beforeAll stubs fetch before it loads the action
// modules, so a call made while they load, or one an earlier test set off,
// fails every check after it. Vitest 5 clears mock history before each test
// unless told otherwise (`clearMocks`), which would confine each check to its
// own test, so this file keeps the history (#1002).
vi.setConfig({ clearMocks: false });

let dispute: typeof DisputeActions;
let invoice: typeof InvoiceActions;
let sandbox: typeof SandboxActions;

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchTrap);
  // Imported here, not at the top, so tempDataDir above has already set
  // PAYPAL_EMULATOR_DATA_DIR before these modules first read it. Belt and braces
  // since #285: lib/db and lib/state-store resolve the dir per use. Every
  // action test in the suite defers its imports the same way.
  dispute = await import("@/app/actions/dispute");
  invoice = await import("@/app/actions/invoice");
  sandbox = await import("@/app/actions/sandbox");
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("sandboxCreateOrder refuses what it cannot parse", () => {
  it("refuses a non-numeric amount without minting a token", async () => {
    const result = await sandbox.sandboxCreateOrder("abc", "USD", "CAPTURE");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/amount greater than zero/);
    // The refusal names the endpoint it did NOT call, and carries no request
    // body — there was no request.
    expect(result.endpoint).toBe("/v2/checkout/orders");
    expect(result.requestBody).toBeUndefined();
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it.each(["-1.00", "0", "10.005", "1e21", ""])(
    "refuses the amount %o",
    async (amount) => {
      const result = await sandbox.sandboxCreateOrder(amount, "USD", "CAPTURE");
      expect(result.success).toBe(false);
      expect(fetchTrap).not.toHaveBeenCalled();
    },
  );

  it("refuses a currency that is not an ISO-4217 code", async () => {
    const result = await sandbox.sandboxCreateOrder("10.00", "usd", "CAPTURE");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ISO-4217/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("refuses an intent outside the two Orders v2 has", async () => {
    const result = await sandbox.sandboxCreateOrder(
      "10.00",
      "USD",
      // The type says otherwise; a public POST does not have to agree.
      "SETTLE" as "CAPTURE",
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/CAPTURE or AUTHORIZE/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });
});

describe("the sandbox actions refuse an id that is not one", () => {
  const ID_ACTIONS = [
    [
      "sandboxCaptureOrder",
      (id: string) => sandbox.sandboxCaptureOrder(id),
      "/v2/checkout/orders/{id}/capture",
    ],
    [
      "sandboxAuthorizeOrder",
      (id: string) => sandbox.sandboxAuthorizeOrder(id),
      "/v2/checkout/orders/{id}/authorize",
    ],
    [
      "sandboxCaptureAuthorization",
      (id: string) => sandbox.sandboxCaptureAuthorization(id),
      "/v2/payments/authorizations/{id}/capture",
    ],
    [
      "sandboxVoidAuthorization",
      (id: string) => sandbox.sandboxVoidAuthorization(id),
      "/v2/payments/authorizations/{id}/void",
    ],
  ] as const;

  it.each(ID_ACTIONS)("%s refuses a traversal", async (_n, call, endpoint) => {
    const result = await call("../../v1/oauth2/token");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a PayPal id/);
    // The template, not the value: the id that failed the check is exactly
    // the value that must not be pasted into a path.
    expect(result.endpoint).toBe(endpoint);
    expect(fetchTrap).not.toHaveBeenCalled();
  });
});

describe("the webhook simulators refuse an event type they cannot fire", () => {
  it("sandboxSimulateWebhook refuses an unknown type", async () => {
    const result = await sandbox.sandboxSimulateWebhook(
      "WH-2WR32451HC0233532-67976317FL4543714",
      "PAYMENT.CAPTURE.INVENTED",
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Unknown event type/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("sandboxSimulateWebhook refuses an endpoint id that is not one", async () => {
    const result = await sandbox.sandboxSimulateWebhook(
      "../webhooks",
      "PAYMENT.CAPTURE.COMPLETED",
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a PayPal id/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });
});

/**
 * `sandboxFireMockWebhook` needs a forward URL before it looks at anything
 * else (there is nowhere to deliver without one), so the argument checks are
 * exercised with one configured, and the delivery itself against a stubbed
 * endpoint — which is also the only path in this file that is SUPPOSED to
 * reach fetch.
 */
describe("sandboxFireMockWebhook", () => {
  const FORWARD_URL = "http://127.0.0.1:59999/hooks";

  it("says there is nowhere to deliver with no forward target, and where to set one", async () => {
    const result = await sandbox.sandboxFireMockWebhook(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/No forward target is set/);
    expect(result.error).toMatch(/forward target in Settings/);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  describe("with a forward URL configured", () => {
    beforeAll(() => {
      process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
    });

    afterAll(() => {
      delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
    });

    it("refuses an event type it does not track", async () => {
      const result = await sandbox.sandboxFireMockWebhook(
        "PAYMENT.CAPTURE.INVENTED",
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Unknown event type/);
      expect(result.endpoint).toBe(FORWARD_URL);
      expect(fetchTrap).not.toHaveBeenCalled();
    });

    it("refuses a delivery mode lib/forward.ts does not implement", async () => {
      const result = await sandbox.sandboxFireMockWebhook(
        WEBHOOK_EVENTS.CAPTURE_COMPLETED,
        undefined,
        { mode: "sideways" as "normal" },
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Unknown delivery mode/);
      expect(fetchTrap).not.toHaveBeenCalled();
    });

    it("refuses a second event type it does not track", async () => {
      const result = await sandbox.sandboxFireMockWebhook(
        WEBHOOK_EVENTS.CAPTURE_COMPLETED,
        undefined,
        { mode: "out-of-order", secondEventType: "PAYMENT.CAPTURE.INVENTED" },
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Second event/);
      expect(fetchTrap).not.toHaveBeenCalled();
    });

    it("delivers a tracked event to the forward URL", async () => {
      // The one test that WANTS a delivery: a sink standing in for the
      // developer's handler, so the accepted path is exercised beside every
      // refusal above.
      const sink = vi.fn(async () => new Response(null, { status: 200 }));
      vi.stubGlobal("fetch", sink);
      try {
        const result = await sandbox.sandboxFireMockWebhook(
          WEBHOOK_EVENTS.CAPTURE_COMPLETED,
        );
        expect(result.success).toBe(true);
        expect(result.endpoint).toBe(FORWARD_URL);
        expect(sink).toHaveBeenCalledTimes(1);
      } finally {
        vi.stubGlobal("fetch", fetchTrap);
      }
    });
  });
});

describe("recordInvoicePaymentAction refuses what it cannot parse", () => {
  /** A sent invoice for $100, nothing paid yet. */
  const INVOICE_ID = "INV2-INPUT-0001";

  beforeAll(async () => {
    const store = await import("@/lib/invoice-store");
    await store.insertInvoice({
      id: INVOICE_ID,
      number: "INV-INPUT-0001",
      status: "SENT",
      currency: "USD",
      recipient: "payer@example.com",
      items: [{ name: "Consulting", quantity: 1, unitAmount: 100 }],
      amount: 100,
      paidAmount: 0,
      payments: [],
      invoiceDate: "2026-08-01",
      dueDate: "2026-08-31",
      createdAt: "2026-08-01T00:00:00Z",
      updatedAt: "2026-08-01T00:00:00Z",
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 10.005])(
    "refuses the amount %o before the handler sees it",
    async (amount) => {
      const result = await invoice.recordInvoicePaymentAction(
        INVOICE_ID,
        amount,
      );
      expect(result).toEqual({
        success: false,
        error: expect.stringMatching(/payment amount greater than zero/),
      });
    },
  );

  it("refuses an invoice id that is not one", async () => {
    const result = await invoice.recordInvoicePaymentAction("../invoices");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not an invoice id/);
  });

  it("refuses more than the balance still due, and records what is due", async () => {
    const over = await invoice.recordInvoicePaymentAction(INVOICE_ID, 100.01);
    expect(over.success).toBe(false);
    expect(over.error).toMatch(/exceeds the 100.00 USD still due/);

    // A payment inside the balance goes through, and the ceiling moves with
    // it — the check reads the row, not the request.
    const part = await invoice.recordInvoicePaymentAction(INVOICE_ID, 40);
    expect(part.success).toBe(true);
    expect(part.firedEvent).toBe(WEBHOOK_EVENTS.INVOICE_PAID);

    const overAgain = await invoice.recordInvoicePaymentAction(INVOICE_ID, 61);
    expect(overAgain.success).toBe(false);
    expect(overAgain.error).toMatch(/exceeds the 60.00 USD still due/);

    // No amount at all still means "the whole remaining balance", which is
    // the case that must NOT be caught by the new checks.
    const rest = await invoice.recordInvoicePaymentAction(INVOICE_ID);
    expect(rest.success).toBe(true);
    expect(rest.href).toBe(`/dashboard/invoices/${INVOICE_ID}`);
  });

  it("sends a draft and cancels a sent invoice, ids intact", async () => {
    const store = await import("@/lib/invoice-store");
    for (const [id, status] of [
      ["INV2-INPUT-0002", "DRAFT"],
      ["INV2-INPUT-0003", "SENT"],
    ] as const) {
      await store.insertInvoice({
        id,
        number: `INV-${id.slice(-4)}`,
        status,
        currency: "USD",
        recipient: "payer@example.com",
        items: [{ name: "Consulting", quantity: 1, unitAmount: 10 }],
        amount: 10,
        paidAmount: 0,
        payments: [],
        invoiceDate: "2026-08-01",
        dueDate: "2026-08-31",
        createdAt: "2026-08-01T00:00:00Z",
        updatedAt: "2026-08-01T00:00:00Z",
      });
    }

    // PayPal has no "invoice sent" webhook, so there is no firedEvent here.
    const sent = await invoice.sendInvoiceAction("INV2-INPUT-0002");
    expect(sent).toEqual({
      success: true,
      href: "/dashboard/invoices/INV2-INPUT-0002",
      hrefLabel: "View invoice",
    });

    const cancelled = await invoice.cancelInvoiceAction("INV2-INPUT-0003");
    expect(cancelled.success).toBe(true);
    expect(cancelled.firedEvent).toBe(WEBHOOK_EVENTS.INVOICE_CANCELLED);
  });
});

describe("the dispute actions refuse free text they cannot send", () => {
  const DISPUTE_ID = SAMPLE_DISPUTES.needsResponse;
  const TOO_LONG = "x".repeat(MAX_DISPUTE_TEXT + 1);

  const TEXT_ACTIONS = [
    [
      "sendDisputeMessage",
      (text: string) => dispute.sendDisputeMessage(DISPUTE_ID, text),
    ],
    [
      "escalateDispute",
      (text: string) => dispute.escalateDispute(DISPUTE_ID, text),
    ],
    [
      "makeDisputeOffer",
      (text: string) =>
        dispute.makeDisputeOffer(DISPUTE_ID, {
          note: text,
          offerType: "REFUND",
          amount: "5.00",
        }),
    ],
  ] as const;

  it.each(TEXT_ACTIONS)("%s refuses an empty note", async (_n, call) => {
    const result = await call("   ");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/between 1 and 2000 characters/);
  });

  it.each(TEXT_ACTIONS)("%s refuses 2001 characters", async (_n, call) => {
    const result = await call(TOO_LONG);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/between 1 and 2000 characters/);
  });

  it("makeDisputeOffer refuses an amount it cannot parse", async () => {
    const result = await dispute.makeDisputeOffer(DISPUTE_ID, {
      note: "Partial refund offered",
      offerType: "REFUND",
      amount: "abc",
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/offer amount greater than zero/);
  });

  it("provideDisputeEvidence refuses an evidence type that is free text", async () => {
    const result = await dispute.provideDisputeEvidence(DISPUTE_ID, {
      evidenceType: "proof of fulfilment; drop table",
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a PayPal enum value/);
  });

  it("provideDisputeEvidence refuses an over-long tracking number", async () => {
    const result = await dispute.provideDisputeEvidence(DISPUTE_ID, {
      evidenceType: "PROOF_OF_FULFILLMENT",
      trackingNumber: "1".repeat(65),
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/tracking number/);
  });

  it("adjudicateDispute refuses an outcome that is neither favour", async () => {
    const result = await dispute.adjudicateDispute(
      DISPUTE_ID,
      "MY_FAVOR" as "BUYER_FAVOR",
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/BUYER_FAVOR or SELLER_FAVOR/);
  });

  it("simulateDispute refuses an order id that is not one", async () => {
    const result = await dispute.simulateDispute(
      "../orders",
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not an id/);
  });
});
