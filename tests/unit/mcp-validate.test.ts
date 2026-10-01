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
  rejectUnknownArgs,
  MONEY_RE,
} from "@/lib/mcp/validate";
import { CURRENCY_CODE } from "@/lib/money";

describe("shared patterns", () => {
  it("is the one money regex both money validators enforce", () => {
    // reqMoney (string arg) and optAmount (number arg) must agree on shape,
    // because they're advertised with the same `pattern` in the tool schemas.
    for (const good of ["1", "9.9", "9.99", "1000000.05"]) {
      expect(MONEY_RE.test(good)).toBe(true);
      expect(reqMoney({ a: good }, "a")).toBe(good);
      expect(optAmount({ a: Number(good) }, "a")).toBe(Number(good));
    }
    for (const bad of ["9.999", "abc", "-1", "1e21", ".5", "9."]) {
      expect(MONEY_RE.test(bad)).toBe(false);
      expect(() => reqMoney({ a: bad }, "a")).toThrow();
    }
  });

  it("is the one currency regex optCurrency enforces", () => {
    expect(CURRENCY_CODE.test("USD")).toBe(true);
    expect(CURRENCY_CODE.test("usd")).toBe(false);
    expect(CURRENCY_CODE.test("US")).toBe(false);
    expect(optCurrency({ c: "GBP" }, "c", "USD")).toBe("GBP");
  });
});

describe("rejectUnknownArgs", () => {
  const strict = {
    type: "object",
    properties: { orderId: { type: "string" }, amount: { type: "number" } },
    additionalProperties: false,
  };

  it("accepts declared arguments and an empty call", () => {
    expect(() => rejectUnknownArgs({}, strict)).not.toThrow();
    expect(() =>
      rejectUnknownArgs({ orderId: "O-1", amount: 1 }, strict),
    ).not.toThrow();
  });

  it("rejects a typo instead of silently dropping it", () => {
    // The dangerous case: `amonut` dropped would make a partial refund full.
    expect(() =>
      rejectUnknownArgs({ orderId: "O-1", amonut: 1 }, strict),
    ).toThrow(/Unknown argument: amonut/);
  });

  it("names every unknown key and what the tool does accept", () => {
    let message = "";
    try {
      rejectUnknownArgs({ a: 1, b: 2 }, strict);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/Unknown arguments: a, b/);
    expect(message).toContain("orderId, amount");
  });

  it("says so when the tool takes no arguments at all", () => {
    const noArgs = {
      type: "object",
      properties: {},
      additionalProperties: false,
    };
    expect(() => rejectUnknownArgs({ limit: 5 }, noArgs)).toThrow(
      /no arguments/,
    );
  });

  it("stays quiet for a schema that never promised the constraint", () => {
    // Only schemas advertising additionalProperties:false are enforced — the
    // enforcement follows what tools/list said, never more.
    const open = { type: "object", properties: { a: { type: "string" } } };
    expect(() => rejectUnknownArgs({ b: 1 }, open)).not.toThrow();
  });

  it("ignores inherited object keys, so a plain schema isn't fooled", () => {
    expect(() => rejectUnknownArgs({ toString: 1 }, strict)).toThrow(
      /Unknown argument: toString/,
    );
  });
});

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
  });
  // Boundary: the failure the agent can read nothing out of. Both shapes
  // used to reach a bare two-word message (#426), and the empty string got
  // through the `??` altogether.
  it.each([
    ["no error field at all", { success: false }],
    ["an empty error string", { success: false, error: "" }],
  ])("names a next step when a failure carries %s", (_label, result) => {
    expect(() => unwrap(result)).toThrow(
      /The Studio action failed and reported no reason\. .*call this tool again\./,
    );
  });
});

describe("tunnelOrThrow / pollerOrThrow", () => {
  it("throws a tunnel hard error", () => {
    expect(() => tunnelOrThrow({ error: "boom" })).toThrow("boom");
    expect(
      tunnelOrThrow({ error: null, webhookError: null, active: true }),
    ).toEqual({ error: null, webhookError: null, active: true });
  });
  it("raises the half-failure verbatim rather than appending its own tail", () => {
    // `webhookRegistrationFailure` (lib/tunnel.ts) already says what the
    // failure affected and what to do next, so an exact match is the
    // contract: this used to append a second "deliveries will not arrive"
    // clause of its own, which is the duplication #431 removed.
    const webhookError =
      "PayPal would not register this tunnel's webhook: 401. No events " +
      "will reach Studio until one is registered: stop and start the tunnel " +
      "to try again.";

    expect(() => tunnelOrThrow({ error: null, webhookError })).toThrow(
      new Error(webhookError),
    );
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
