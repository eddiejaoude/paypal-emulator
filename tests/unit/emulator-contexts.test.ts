/**
 * The two in-memory maps the approval flow rests on:
 * `approval-context.ts` (where a buyer is sent back to) and
 * `revise-context.ts` (the plan change awaiting consent).
 *
 * Both are ephemeral by design, which is exactly why they need unit tests:
 * an e2e test can see the redirect, but not that only http(s) urls are ever
 * stored, that a context with neither url is not remembered at all, or that
 * the maps are bounded so a long-running dev server cannot grow one without
 * limit.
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

  it("refuses to store anything that is not an http(s) url", () => {
    // A stored javascript:/data: url would be redirected to verbatim.
    rememberApprovalContext("ORD-CTX3", {
      return_url: "javascript:alert(1)",
      cancel_url: "data:text/html,<script>alert(1)</script>",
    });
    expect(getApprovalContext("ORD-CTX3")).toEqual({});

    rememberApprovalContext("ORD-CTX4", {
      return_url: "/relative/path",
      cancel_url: "not a url at all",
    });
    expect(getApprovalContext("ORD-CTX4")).toEqual({});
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

  it("remembers nothing at all when neither url is usable", () => {
    rememberApprovalContext("ORD-CTX6", {});
    rememberApprovalContext("ORD-CTX7", undefined);
    rememberApprovalContext("ORD-CTX8", "not an object");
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

  it("falls through a context whose url is unusable or that is not an object", () => {
    rememberApprovalContext(
      "ORD-CTX11",
      undefined,
      { return_url: "javascript:alert(1)", cancel_url: 42 },
      {
        return_url: "https://app.example.com/thanks",
        cancel_url: "https://app.example.com/cart",
      },
    );
    expect(getApprovalContext("ORD-CTX11")).toEqual({
      returnUrl: "https://app.example.com/thanks",
      cancelUrl: "https://app.example.com/cart",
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
