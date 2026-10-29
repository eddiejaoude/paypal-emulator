/**
 * `lib/approval-redirect.ts`: the query the offline approval page appends on
 * its return and cancel redirects, and the trust boundary deciding which
 * return_url / cancel_url values it navigates to at all (#1191).
 *
 * The scheme list is a security boundary: a followed `javascript:` URL runs
 * in PayPal Emulator's origin. So every refused scheme is pinned, with the
 * spellings the WHATWG parser normalizes (case, surrounding spaces, an
 * embedded tab), beside the custom app schemes that must be followed.
 *
 * Pure module: no mocks.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_REFUSED_URL_LENGTH,
  approvalRedirectUrl,
  classifyReturnUrl,
  ignoredReturnUrl,
} from "@/lib/approval-redirect";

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

describe("classifyReturnUrl", () => {
  it.each([
    ["https://app.example.com/thanks", "https:"],
    ["http://localhost:3000/cart", "http:"],
    ["myapp://checkout/done", "myapp:"],
    ["exp://192.168.1.20:8081/--/done", "exp:"],
    ["com.example.app:/callback", "com.example.app:"],
  ])("happy path: follows %s, scheme %s", (value, scheme) => {
    expect(classifyReturnUrl(value)).toEqual({ ok: value, scheme });
  });

  it.each([
    ["javascript:alert(1)", "javascript:"],
    ["data:text/html,<script>alert(1)</script>", "data:"],
    ['vbscript:msgbox("x")', "vbscript:"],
    ["file:///etc/passwd", "file:"],
    [
      "blob:http://localhost:3000/0b7e1c2a-5f2d-4c51-9a0e-1f6b1c2d3e4f",
      "blob:",
    ],
    ["about:blank", "about:"],
    ["filesystem:http://localhost:3000/temporary/x", "filesystem:"],
    // The parser lowercases the scheme and drops surrounding spaces and any
    // tab or newline, exactly as the browser's navigation does.
    ["JavaScript:alert(1)", "javascript:"],
    ["  javascript:alert(1)", "javascript:"],
    ["java\tscript:alert(1)", "javascript:"],
  ])("boundary: refuses %j for its scheme", (value, scheme) => {
    expect(classifyReturnUrl(value)).toEqual({
      ignored: value,
      reason: "scheme",
      scheme,
    });
  });

  it.each(["/relative/path", "not a url at all", "checkout/done", "   "])(
    "boundary: refuses %j as not absolute",
    (value) => {
      expect(classifyReturnUrl(value)).toEqual({
        ignored: value,
        reason: "not-absolute",
      });
    },
  );

  it.each([undefined, null, 42, {}, ""])(
    "boundary: records nothing for %j, which counts as not sent",
    (value) => {
      expect(classifyReturnUrl(value)).toBeUndefined();
    },
  );
});

describe("ignoredReturnUrl", () => {
  it("happy path: keeps a short refused value whole", () => {
    expect(
      ignoredReturnUrl({ ignored: "/done", reason: "not-absolute" }),
    ).toEqual({ value: "/done", reason: "not-absolute" });
  });

  it("boundary: keeps exactly 200 characters whole and cuts 201 with an ellipsis", () => {
    const exact = `javascript:${"a".repeat(MAX_REFUSED_URL_LENGTH - 11)}`;
    expect(exact).toHaveLength(200);
    expect(
      ignoredReturnUrl({
        ignored: exact,
        reason: "scheme",
        scheme: "javascript:",
      }).value,
    ).toBe(exact);

    const long = `${exact}b`;
    expect(
      ignoredReturnUrl({
        ignored: long,
        reason: "scheme",
        scheme: "javascript:",
      }),
    ).toEqual({ value: `${exact}…`, reason: "scheme", scheme: "javascript:" });
  });

  it("boundary: cuts by code point, so an emoji at the limit is never split", () => {
    const value = `${"x".repeat(199)}😀😀`;
    expect(
      ignoredReturnUrl({ ignored: value, reason: "not-absolute" }).value,
    ).toBe(`${"x".repeat(199)}😀…`);
  });
});
