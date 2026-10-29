/**
 * `lib/approval-redirect.ts`: the query the offline approval page appends on
 * its return and cancel redirects (#1191).
 *
 * Pure module: no mocks.
 */
import { describe, expect, it } from "vitest";
import { approvalRedirectUrl } from "@/lib/approval-redirect";

describe("approvalRedirectUrl", () => {
  it.each(["approved", "cancelled"] as const)(
    "happy path: a subscription %s returns subscription_id, ba_token and token",
    (outcome) => {
      expect(
        approvalRedirectUrl(
          "https://app.example.com/billing/done",
          "I-EXAMPLE00001",
          outcome,
        ),
      ).toBe(
        "https://app.example.com/billing/done?subscription_id=I-EXAMPLE00001&ba_token=BA-EXAMPLE00001&token=EC-EXAMPLE00001",
      );
    },
  );

  it("happy path: an approved order keeps token and PayerID=MOCKPAYER123", () => {
    expect(
      approvalRedirectUrl(
        "https://app.example.com/thanks",
        "ORD-7K2P",
        "approved",
      ),
    ).toBe(
      "https://app.example.com/thanks?token=ORD-7K2P&PayerID=MOCKPAYER123",
    );
  });

  it("boundary: a cancelled order carries token only, no PayerID", () => {
    expect(
      approvalRedirectUrl(
        "https://app.example.com/cart",
        "ORD-7K2P",
        "cancelled",
      ),
    ).toBe("https://app.example.com/cart?token=ORD-7K2P");
  });

  it("boundary: a base that already has a query is joined with &", () => {
    expect(
      approvalRedirectUrl(
        "http://localhost:2999/approve?cancelled=1",
        "I-EXAMPLE00001",
        "cancelled",
      ),
    ).toBe(
      "http://localhost:2999/approve?cancelled=1&subscription_id=I-EXAMPLE00001&ba_token=BA-EXAMPLE00001&token=EC-EXAMPLE00001",
    );
    expect(
      approvalRedirectUrl(
        "https://app.example.com/r?from=cart",
        "ORD-1",
        "approved",
      ),
    ).toBe(
      "https://app.example.com/r?from=cart&token=ORD-1&PayerID=MOCKPAYER123",
    );
  });

  it("boundary: a custom-scheme base gets the same query", () => {
    expect(
      approvalRedirectUrl(
        "myapp://checkout/done",
        "I-EXAMPLE00001",
        "approved",
      ),
    ).toBe(
      "myapp://checkout/done?subscription_id=I-EXAMPLE00001&ba_token=BA-EXAMPLE00001&token=EC-EXAMPLE00001",
    );
  });
});
