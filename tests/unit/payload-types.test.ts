import { describe, expect, it } from "vitest";
import { SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import {
  eventInterfaceName,
  eventPayloadTypes,
  fixtureFileName,
  jsonToTypescript,
} from "@/lib/payload-types";

describe("eventInterfaceName", () => {
  it("PascalCases dotted PayPal event types and appends Event", () => {
    expect(eventInterfaceName("PAYMENT.CAPTURE.COMPLETED")).toBe(
      "PaymentCaptureCompletedEvent",
    );
    // PayPal hyphenates some segments; each hyphen starts a new word.
    expect(eventInterfaceName("CHECKOUT.PAYMENT-APPROVAL.REVERSED")).toBe(
      "CheckoutPaymentApprovalReversedEvent",
    );
  });

  it("falls back to WebhookEvent for unknown/empty types", () => {
    expect(eventInterfaceName("")).toBe("WebhookEvent");
    expect(eventInterfaceName("UNKNOWN")).toBe("WebhookEvent");
  });
});

describe("jsonToTypescript", () => {
  it("renders primitives, nesting, and arrays", () => {
    const out = jsonToTypescript("Sample", {
      id: "abc",
      amount: 1.5,
      live: false,
      note: null,
      resource: { id: "xyz" },
      tags: ["a", "b"],
    });
    expect(out).toContain("export interface Sample {");
    expect(out).toContain("  id: string;");
    expect(out).toContain("  amount: number;");
    expect(out).toContain("  live: boolean;");
    expect(out).toContain("  note: null;");
    expect(out).toContain("  resource: Resource;");
    expect(out).toContain("  tags: string[];");
    expect(out).toContain("export interface Resource {");
  });

  it("dedupes identical object shapes into one interface (money objects)", () => {
    const out = jsonToTypescript("Sample", {
      amount: { currency_code: "USD", value: "10.00" },
      fee: { currency_code: "USD", value: "0.64" },
    });
    // One interface, referenced twice — not Amount + Fee twins
    expect(out).toContain("  amount: Amount;");
    expect(out).toContain("  fee: Amount;");
    expect(out.match(/export interface/g)).toHaveLength(2); // Sample + Amount
  });

  it("gives same-named but different-shaped objects distinct names", () => {
    const out = jsonToTypescript("Sample", {
      a: { amount: { value: "1" } },
      b: { amount: { value: "1", currency_code: "USD" } },
    });
    expect(out).toContain("Amount");
    expect(out).toContain("Amount2");
  });

  it("merges array element shapes, marking partial fields optional", () => {
    const out = jsonToTypescript("Sample", {
      links: [
        { href: "https://x", rel: "self" },
        { href: "https://y", rel: "approve", method: "GET" },
      ],
    });
    expect(out).toContain("  links: Link[];"); // singularized element name
    expect(out).toContain("  href: string;");
    expect(out).toContain("  method?: string;"); // only on one element
  });

  it("handles empty and mixed arrays", () => {
    const out = jsonToTypescript("Sample", {
      empty: [],
      mixed: [1, "two"],
    });
    expect(out).toContain("  empty: unknown[];");
    expect(out).toContain("  mixed: (number | string)[];");
  });

  it("quotes keys that are not valid identifiers", () => {
    const out = jsonToTypescript("Sample", {
      "paypal-debug-id": "abc",
      valid_key: 1,
    });
    expect(out).toContain(`  "paypal-debug-id": string;`);
    expect(out).toContain("  valid_key: number;");
  });

  it("unions null with a concrete type when both are observed", () => {
    const out = jsonToTypescript("Sample", {
      items: [{ note: null }, { note: "hi" }],
    });
    expect(out).toContain("  note: null | string;");
  });

  it("renders a type alias for non-object roots", () => {
    expect(jsonToTypescript("Ids", ["a", "b"])).toContain(
      "export type Ids = string[];",
    );
  });

  it("produces valid declarations for a realistic PayPal envelope", () => {
    const out = jsonToTypescript("PaymentCaptureCompletedEvent", {
      id: "WH-58D329510W468432D-8HN650336L201105X",
      event_version: "1.0",
      create_time: "2026-08-21T10:00:00.000Z",
      resource_type: "capture",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "3C679366HH908993F",
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "10.99" },
        seller_receivable_breakdown: {
          gross_amount: { currency_code: "USD", value: "10.99" },
          paypal_fee: { currency_code: "USD", value: "0.64" },
          net_amount: { currency_code: "USD", value: "10.35" },
        },
        supplementary_data: {
          related_ids: { order_id: SAMPLE_TRANSACTIONS.referencedOrder },
        },
        links: [
          {
            href: "https://api.sandbox.paypal.com/v2/payments/captures/3C",
            rel: "self",
            method: "GET",
          },
        ],
      },
    });
    expect(out).toContain("export interface PaymentCaptureCompletedEvent {");
    expect(out).toContain("  resource: Resource;");
    // The three money objects collapse into ONE shared interface
    expect(out).toContain("  gross_amount: Amount;");
    expect(out).toContain("  paypal_fee: Amount;");
    expect(out).toContain("  net_amount: Amount;");
    expect(out).toContain("export interface RelatedIds {");
    expect(out).toContain("  links: Link[];");
  });
});

describe("eventPayloadTypes", () => {
  it("prepends a provenance header naming the event type", () => {
    const out = eventPayloadTypes("PAYMENT.CAPTURE.COMPLETED", { id: "x" });
    expect(out).toMatch(/^\/\/ Generated by PayPal Emulator/);
    expect(out).toContain("PAYMENT.CAPTURE.COMPLETED delivery");
    expect(out).toContain("export interface PaymentCaptureCompletedEvent {");
  });
});

describe("fixtureFileName", () => {
  it("combines event type and id into a safe filename", () => {
    expect(fixtureFileName("PAYMENT.CAPTURE.COMPLETED", "WH-MOCK-001")).toBe(
      "PAYMENT.CAPTURE.COMPLETED-WH-MOCK-001.json",
    );
  });

  it("sanitizes unsafe characters", () => {
    expect(fixtureFileName("A/B C", "id:1")).toBe("A-B-C-id-1.json");
  });
});
