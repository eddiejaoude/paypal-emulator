/**
 * The two in-memory maps the approval flow rests on:
 * `approval-context.ts` (where a buyer is sent back to) and
 * `revise-context.ts` (the plan change awaiting consent).
 *
 * Both are ephemeral by design, which is exactly why they need unit tests:
 * an e2e test can see the redirect, but not that a refused url is kept as
 * refused rather than followed, that a context with no url at all is not
 * remembered, or that the maps are bounded so a long-running dev server
 * cannot grow one without limit.
 *
 * Pure in-memory modules — no database, no mocks.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  getApprovalContext,
  rememberApprovalContext,
} from "@/lib/emulator/approval-context";
import {
  clearPendingRevise,
  getPendingRevise,
  rememberPendingRevise,
} from "@/lib/emulator/revise-context";

/** Both stores live on globalThis so dev-server HMR keeps them. */
const globals = globalThis as unknown as {
  __paypalEmulatorApprovalContext?: Map<string, unknown>;
  __paypalEmulatorPendingRevise?: Map<string, unknown>;
};

beforeEach(() => {
  globals.__paypalEmulatorApprovalContext?.clear();
  globals.__paypalEmulatorPendingRevise?.clear();
});

describe("rememberApprovalContext / getApprovalContext", () => {
  it("keeps the return and cancel urls a create-order request supplied", () => {
    rememberApprovalContext("ORD-CTX1", {
      return_url: "https://app.example.com/thanks",
      cancel_url: "http://localhost:3000/cart",
    });
    expect(getApprovalContext("ORD-CTX1")).toEqual({
      returnUrl: "https://app.example.com/thanks",
      cancelUrl: "http://localhost:3000/cart",
    });
  });

  it("keeps one url when only one was supplied", () => {
    rememberApprovalContext("ORD-CTX2", {
      return_url: "https://app.example.com/thanks",
    });
    expect(getApprovalContext("ORD-CTX2")).toEqual({
      returnUrl: "https://app.example.com/thanks",
      cancelUrl: undefined,
    });
  });

  it.each([
    "myapp://checkout/done",
    "exp://192.168.1.20:8081/--/done",
    "com.example.app:/callback",
  ])("happy path: follows the app deep link %s (#1191)", (url) => {
    rememberApprovalContext("ORD-DEEP", { return_url: url, cancel_url: url });
    expect(getApprovalContext("ORD-DEEP")).toEqual({
      returnUrl: url,
      cancelUrl: url,
    });
  });

  it.each([
    ["javascript:alert(1)", { reason: "scheme", scheme: "javascript:" }],
    [
      "data:text/html,<script>alert(1)</script>",
      { reason: "scheme", scheme: "data:" },
    ],
    ['vbscript:msgbox("x")', { reason: "scheme", scheme: "vbscript:" }],
    ["file:///etc/passwd", { reason: "scheme", scheme: "file:" }],
    [
      "blob:http://localhost:3000/0b7e1c2a-5f2d-4c51-9a0e-1f6b1c2d3e4f",
      { reason: "scheme", scheme: "blob:" },
    ],
    ["about:blank", { reason: "scheme", scheme: "about:" }],
    [
      "filesystem:http://localhost:3000/temporary/x",
      { reason: "scheme", scheme: "filesystem:" },
    ],
    ["/relative/path", { reason: "not-absolute" }],
    ["not a url at all", { reason: "not-absolute" }],
  ])(
    "boundary: never follows %j, and records it as refused with its reason",
    (value, refusal) => {
      // A followed javascript:/data: url would be redirected to verbatim.
      rememberApprovalContext("ORD-REFUSED", {
        return_url: value,
        cancel_url: value,
      });
      const context = getApprovalContext("ORD-REFUSED");
      expect(context.returnUrl).toBeUndefined();
      expect(context.cancelUrl).toBeUndefined();
      expect(context.ignoredReturnUrl).toEqual({ value, ...refusal });
      expect(context.ignoredCancelUrl).toEqual({ value, ...refusal });
    },
  );

  it("boundary: keeps a refused value longer than 200 characters cut, with an ellipsis", () => {
    const value = `javascript:${"a".repeat(300)}`;
    rememberApprovalContext("ORD-LONG", { return_url: value });
    expect(getApprovalContext("ORD-LONG").ignoredReturnUrl).toEqual({
      value: `${value.slice(0, 200)}…`,
      reason: "scheme",
      scheme: "javascript:",
    });
  });

  it("drops a non-string url but keeps a valid sibling", () => {
    rememberApprovalContext("ORD-CTX5", {
      return_url: 42,
      cancel_url: "https://app.example.com/cancel",
    });
    expect(getApprovalContext("ORD-CTX5")).toEqual({
      returnUrl: undefined,
      cancelUrl: "https://app.example.com/cancel",
    });
  });

  it("boundary: remembers nothing at all when no url was sent", () => {
    rememberApprovalContext("ORD-CTX6", {});
    rememberApprovalContext("ORD-CTX7", undefined);
    rememberApprovalContext("ORD-CTX8", "not an object");
    // A non-string or empty value counts as not sent, not as refused.
    rememberApprovalContext("ORD-CTX14", { return_url: "", cancel_url: 42 });
    expect(globals.__paypalEmulatorApprovalContext?.size ?? 0).toBe(0);
  });

  it("takes each url from the first context that supplies a usable one (#838)", () => {
    // An order passes payment_source.paypal.experience_context first and the
    // deprecated application_context second.
    rememberApprovalContext(
      "ORD-CTX10",
      { return_url: "https://app.example.com/experience-return" },
      {
        return_url: "https://app.example.com/application-return",
        cancel_url: "https://app.example.com/application-cancel",
      },
    );
    expect(getApprovalContext("ORD-CTX10")).toEqual({
      returnUrl: "https://app.example.com/experience-return",
      cancelUrl: "https://app.example.com/application-cancel",
    });
  });

  it("follows an experience_context deep link over application_context, per url (#838)", () => {
    rememberApprovalContext(
      "ORD-CTX15",
      { return_url: "myapp://checkout/done" },
      {
        return_url: "https://app.example.com/application-return",
        cancel_url: "https://app.example.com/application-cancel",
      },
    );
    expect(getApprovalContext("ORD-CTX15")).toEqual({
      returnUrl: "myapp://checkout/done",
      cancelUrl: "https://app.example.com/application-cancel",
    });
  });

  it("boundary: an unusable experience_context url beside a valid application_context one follows the latter and records nothing as refused", () => {
    rememberApprovalContext(
      "ORD-CTX11",
      undefined,
      { return_url: "javascript:alert(1)", cancel_url: "/cart" },
      {
        return_url: "https://app.example.com/thanks",
        cancel_url: "https://app.example.com/cart",
      },
    );
    const context = getApprovalContext("ORD-CTX11");
    expect(context).toEqual({
      returnUrl: "https://app.example.com/thanks",
      cancelUrl: "https://app.example.com/cart",
    });
    expect(context.ignoredReturnUrl).toBeUndefined();
    expect(context.ignoredCancelUrl).toBeUndefined();
  });

  it("boundary: with no url to follow, keeps the first refused one in precedence order", () => {
    rememberApprovalContext(
      "ORD-CTX16",
      { return_url: "/experience" },
      { return_url: "javascript:alert(1)" },
    );
    expect(getApprovalContext("ORD-CTX16")).toEqual({
      ignoredReturnUrl: { value: "/experience", reason: "not-absolute" },
    });
  });

  it("remembers nothing when no context supplies a usable url", () => {
    rememberApprovalContext("ORD-CTX12", {}, undefined);
    rememberApprovalContext("ORD-CTX13");
    expect(globals.__paypalEmulatorApprovalContext?.size ?? 0).toBe(0);
  });

  it("returns an empty context for an order it never saw", () => {
    expect(getApprovalContext("ORD-UNKNOWN")).toEqual({});
  });

  it("overwrites the context when the same order is remembered again", () => {
    rememberApprovalContext("ORD-CTX9", {
      return_url: "https://app.example.com/first",
    });
    rememberApprovalContext("ORD-CTX9", {
      return_url: "https://app.example.com/second",
    });
    expect(getApprovalContext("ORD-CTX9").returnUrl).toBe(
      "https://app.example.com/second",
    );
  });

  it("bounds the store at 500 entries, evicting the oldest first", () => {
    for (let i = 0; i < 505; i++) {
      rememberApprovalContext(`ORD-BOUND-${i}`, {
        return_url: `https://app.example.com/${i}`,
      });
    }
    expect(globals.__paypalEmulatorApprovalContext?.size).toBe(500);
    // The first five are gone; the newest survive.
    expect(getApprovalContext("ORD-BOUND-0")).toEqual({});
    expect(getApprovalContext("ORD-BOUND-4")).toEqual({});
    expect(getApprovalContext("ORD-BOUND-5").returnUrl).toBe(
      "https://app.example.com/5",
    );
    expect(getApprovalContext("ORD-BOUND-504").returnUrl).toBe(
      "https://app.example.com/504",
    );
  });
});

describe("rememberPendingRevise / getPendingRevise / clearPendingRevise", () => {
  const revise = {
    planId: "P-UPGRADED",
    planName: "Upgraded",
    price: { amount: 59, currency: "USD" },
  };

  it("holds the requested change between /revise and buyer approval", () => {
    rememberPendingRevise("I-REV1", revise);
    expect(getPendingRevise("I-REV1")).toEqual(revise);
  });

  it("returns null when no change is pending", () => {
    expect(getPendingRevise("I-NONE")).toBeNull();
  });

  it("clears a pending change, so approving twice applies it once", () => {
    rememberPendingRevise("I-REV2", revise);
    clearPendingRevise("I-REV2");
    expect(getPendingRevise("I-REV2")).toBeNull();
  });

  it("clearing an id with nothing pending is harmless", () => {
    clearPendingRevise("I-NOTHING");
    expect(getPendingRevise("I-NOTHING")).toBeNull();
  });

  it("replaces an earlier pending change for the same subscription", () => {
    rememberPendingRevise("I-REV3", revise);
    rememberPendingRevise("I-REV3", { ...revise, planId: "P-LATEST" });
    expect(getPendingRevise("I-REV3")?.planId).toBe("P-LATEST");
  });

  it("bounds the store at 500 entries, evicting the oldest first", () => {
    for (let i = 0; i < 505; i++) {
      rememberPendingRevise(`I-BOUND-${i}`, { ...revise, planId: `P-${i}` });
    }
    expect(globals.__paypalEmulatorPendingRevise?.size).toBe(500);
    expect(getPendingRevise("I-BOUND-0")).toBeNull();
    expect(getPendingRevise("I-BOUND-4")).toBeNull();
    expect(getPendingRevise("I-BOUND-5")?.planId).toBe("P-5");
    expect(getPendingRevise("I-BOUND-504")?.planId).toBe("P-504");
  });
});
