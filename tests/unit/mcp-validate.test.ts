/**
 * Unit tests for the pure MCP argument validators + result unwrappers. These
 * are the guards that turn bad tool input and failed actions into clear,
 * agent-visible errors instead of silent wrong behaviour.
 */
import { describe, expect, it } from "vitest";
import {
  reqStr,
  reqEnum,
  reqMoney,
  optCurrency,
  optAmount,
  limitArg,
  unwrap,
  tunnelOrThrow,
  pollerOrThrow,
} from "@/lib/mcp/validate";

describe("reqStr", () => {
  it("distinguishes missing from wrong-type", () => {
    expect(() => reqStr({}, "id")).toThrow(/Missing required argument: id/);
    expect(() => reqStr({ id: 5 }, "id")).toThrow(/must be a non-empty string/);
    expect(() => reqStr({ id: "" }, "id")).toThrow(
      /must be a non-empty string/,
    );
    expect(reqStr({ id: "abc" }, "id")).toBe("abc");
  });
});

describe("reqEnum", () => {
  const allowed = ["a", "b"] as const;
  it("rejects a value outside the allowed set", () => {
    expect(() => reqEnum({ k: "c" }, "k", allowed)).toThrow(
      /Invalid k: 'c' \(expected one of a, b\)/,
    );
  });
  it("accepts an allowed value", () => {
    expect(reqEnum({ k: "b" }, "k", allowed)).toBe("b");
  });
});

describe("limitArg", () => {
  it("defaults when absent or non-finite", () => {
    expect(limitArg({})).toBe(50);
    expect(limitArg({ limit: "abc" })).toBe(50);
    expect(limitArg({ limit: NaN })).toBe(50);
  });
  it("treats 0, negatives, and sub-1 fractions as the default (never empty)", () => {
    expect(limitArg({ limit: 0 })).toBe(50);
    expect(limitArg({ limit: 0.5 })).toBe(50);
    expect(limitArg({ limit: -3 })).toBe(50);
  });
  it("floors and clamps to max", () => {
    expect(limitArg({ limit: 3.9 })).toBe(3);
    expect(limitArg({ limit: 9999 })).toBe(500);
    expect(limitArg({ limit: 9999 }, 50, 200)).toBe(200);
    expect(limitArg({ limit: "12" })).toBe(12);
  });
});

describe("optAmount (refund)", () => {
  it("returns undefined when absent — a full refund stays intentional", () => {
    expect(optAmount({}, "amount")).toBeUndefined();
    expect(optAmount({ amount: null }, "amount")).toBeUndefined();
  });
  it("throws on a present-but-invalid amount rather than defaulting to full", () => {
    expect(() => optAmount({ amount: "abc" }, "amount")).toThrow(
      /positive number/,
    );
    expect(() => optAmount({ amount: 0 }, "amount")).toThrow(/positive number/);
    expect(() => optAmount({ amount: -5 }, "amount")).toThrow(
      /positive number/,
    );
    expect(() => optAmount({ amount: true }, "amount")).toThrow(
      /positive number/,
    );
  });
  it("rejects more than 2 decimals — toFixed(2) would refund a DIFFERENT amount", () => {
    // 0.001 would serialise to "0.00" (a zero refund) and 9.999 to "10.00".
    expect(() => optAmount({ amount: 0.001 }, "amount")).toThrow(/2 decimals/);
    expect(() => optAmount({ amount: 9.999 }, "amount")).toThrow(/2 decimals/);
    expect(() => optAmount({ amount: 1e21 }, "amount")).toThrow(/2 decimals/);
  });
  it("accepts a positive 2-decimal number", () => {
    expect(optAmount({ amount: 9.99 }, "amount")).toBe(9.99);
    expect(optAmount({ amount: 5 }, "amount")).toBe(5);
  });
});

describe("reqMoney / optCurrency", () => {
  it("accepts well-formed money and rejects the rest", () => {
    expect(reqMoney({ a: "9.99" }, "a")).toBe("9.99");
    expect(() => reqMoney({ a: "0" }, "a")).toThrow();
    expect(() => reqMoney({ a: "9.999" }, "a")).toThrow();
    expect(() => reqMoney({ a: "abc" }, "a")).toThrow();
  });
  it("defaults/validates currency", () => {
    expect(optCurrency({}, "c", "USD")).toBe("USD");
    expect(optCurrency({ c: "EUR" }, "c", "USD")).toBe("EUR");
    expect(() => optCurrency({ c: "usd" }, "c", "USD")).toThrow();
    expect(() => optCurrency({ c: "US" }, "c", "USD")).toThrow();
  });
});

describe("unwrap", () => {
  it("passes a successful action result through", () => {
    const r = { success: true as const, data: 1 };
    expect(unwrap(r)).toBe(r);
  });
  it("rethrows a failed action's error so it surfaces as isError", () => {
    expect(() => unwrap({ success: false, error: "nope" })).toThrow("nope");
    expect(() => unwrap({ success: false })).toThrow("Action failed");
  });
});

describe("tunnelOrThrow / pollerOrThrow", () => {
  it("throws a tunnel hard error", () => {
    expect(() => tunnelOrThrow({ error: "boom" })).toThrow("boom");
    expect(
      tunnelOrThrow({ error: null, webhookError: null, active: true }),
    ).toEqual({ error: null, webhookError: null, active: true });
  });
  it("throws the half-failure: tunnel up but webhook registration failed", () => {
    expect(() =>
      tunnelOrThrow({ error: null, webhookError: "registration failed: 401" }),
    ).toThrow(/registration failed: 401[^]*deliveries will not arrive/);
  });
  it("throws a poll start refusal but passes a healthy state", () => {
    expect(() =>
      pollerOrThrow({ active: false, lastError: "no creds" }),
    ).toThrow("no creds");
    expect(pollerOrThrow({ active: true, lastError: null })).toEqual({
      active: true,
      lastError: null,
    });
  });
});
