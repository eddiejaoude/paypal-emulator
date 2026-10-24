import { describe, expect, it } from "vitest";
import {
  catalogExplanation,
  errorBodyMessage,
  explainPayPalError,
  linksSandboxStatus,
} from "@/lib/paypal-errors";
import { at } from "../support/at";

const body = (obj: unknown) => JSON.stringify(obj);

describe("explainPayPalError", () => {
  it("returns nothing for successful responses", () => {
    expect(explainPayPalError(200, body({ id: "x" }))).toEqual([]);
    expect(explainPayPalError(204, "")).toEqual([]);
  });

  it("explains details[].issue codes (the emulator's 422 shape)", () => {
    const out = explainPayPalError(
      422,
      body({
        name: "UNPROCESSABLE_ENTITY",
        details: [{ issue: "INSTRUMENT_DECLINED", description: "declined" }],
        debug_id: "mock-1",
      }),
    );
    expect(out).toHaveLength(1);
    expect(at(out, 0).code).toBe("INSTRUMENT_DECLINED");
    expect(at(out, 0).meaning).toMatch(/funding source/);
    expect(at(out, 0).fix).toMatch(/Restart the approval/);
    expect(at(out, 0).docsUrl).toMatch(/^https:\/\/developer\.paypal\.com\//);
  });

  it("explains top-level names when no detail matches", () => {
    const out = explainPayPalError(
      404,
      body({ name: "RESOURCE_NOT_FOUND", message: "Order X not found" }),
    );
    expect(at(out, 0).code).toBe("RESOURCE_NOT_FOUND");
    expect(at(out, 0).cause).toMatch(/environment/);
  });

  it("explains OAuth's error shape", () => {
    const out = explainPayPalError(
      401,
      body({
        error: "invalid_client",
        error_description: "Client Authentication failed",
      }),
    );
    expect(at(out, 0).code).toBe("invalid_client");
    expect(at(out, 0).fix).toMatch(/Apps & Credentials/);
  });

  it("dedupes repeated codes and explains multiple distinct issues", () => {
    const out = explainPayPalError(
      422,
      body({
        name: "UNPROCESSABLE_ENTITY",
        details: [
          { issue: "ORDER_NOT_APPROVED" },
          { issue: "ORDER_NOT_APPROVED" },
          { issue: "ACTION_DOES_NOT_MATCH_INTENT" },
        ],
      }),
    );
    expect(out.map((e) => e.code)).toEqual([
      "ORDER_NOT_APPROVED",
      "ACTION_DOES_NOT_MATCH_INTENT",
    ]);
  });

  it("falls back to an HTTP-status explanation for unknown codes", () => {
    const out = explainPayPalError(
      422,
      body({ name: "SOMETHING_BRAND_NEW", details: [{ issue: "NEVER_SEEN" }] }),
    );
    expect(out).toHaveLength(1);
    expect(at(out, 0).code).toBe("HTTP 422");
    expect(at(out, 0).fix).toMatch(/details\[\]\.issue/);
  });

  it("falls back cleanly for non-JSON bodies and 5xx", () => {
    const html = explainPayPalError(502, "<html>Bad Gateway</html>");
    expect(at(html, 0).code).toBe("HTTP 502");
    expect(at(html, 0).fix).toMatch(/PayPal-Request-Id/);
  });

  it("explains status 0 as a network failure (proxy never got a response)", () => {
    const out = explainPayPalError(0, "fetch failed");
    expect(at(out, 0).code).toBe("NO_RESPONSE");
    expect(at(out, 0).cause).toMatch(/emulator isn't running/);
  });

  it("covers every business-validation code the emulator can emit", () => {
    const emulatorIssues = [
      "ACTION_DOES_NOT_MATCH_INTENT",
      "AUTH_CAPTURE_CURRENCY_MISMATCH",
      "AUTHORIZATION_ALREADY_CAPTURED",
      "AUTHORIZATION_DENIED",
      "AUTHORIZATION_VOIDED",
      "CAPTURE_FULLY_REFUNDED",
      "DECIMAL_PRECISION",
      "DECIMALS_NOT_SUPPORTED",
      "DISPUTE_ALREADY_RESOLVED",
      "INSTRUMENT_DECLINED",
      "INVALID_PARAMETER_SYNTAX",
      "INVALID_RESOURCE_ID",
      "MAX_CAPTURE_AMOUNT_EXCEEDED",
      "MISSING_REQUIRED_PARAMETER",
      "ORDER_ALREADY_AUTHORIZED",
      "ORDER_ALREADY_CAPTURED",
      "ORDER_NOT_APPROVED",
      "PREVIOUSLY_CAPTURED",
      "REFUND_CAPTURE_CURRENCY_MISMATCH",
      "SUBSCRIPTION_STATUS_INVALID",
    ];
    for (const issue of emulatorIssues) {
      const out = explainPayPalError(422, body({ details: [{ issue }] }));
      expect(at(out, 0).code, issue).toBe(issue);
      expect(at(out, 0).meaning.length, issue).toBeGreaterThan(10);
      expect(at(out, 0).cause.length, issue).toBeGreaterThan(10);
      expect(at(out, 0).fix.length, issue).toBeGreaterThan(10);
    }
    // ...and the two named errors the failure simulator produces
    for (const name of ["RATE_LIMIT_REACHED", "INTERNAL_SERVICE_ERROR"]) {
      const out = explainPayPalError(
        name === "RATE_LIMIT_REACHED" ? 429 : 500,
        body({ name }),
      );
      expect(at(out, 0).code, name).toBe(name);
    }
  });
});

/**
 * The catalog is an object literal, so a bare index found Object's own
 * members: an issue named "constructor" came back as `{ code: "constructor" }`
 * with no meaning, cause or fix, and the inbox trusted it as an explanation
 * (#719).
 */
describe("catalogExplanation", () => {
  const INHERITED = ["constructor", "toString", "__proto__", "hasOwnProperty"];

  it("explains a code the catalog holds", () => {
    expect(catalogExplanation("INSTRUMENT_DECLINED")?.code).toBe(
      "INSTRUMENT_DECLINED",
    );
  });

  it.each(INHERITED)(
    "boundary: %s, a key every object inherits, has no explanation",
    (code) => {
      expect(catalogExplanation(code)).toBeUndefined();
    },
  );

  it.each(INHERITED)(
    "boundary: an issue named %s falls back to the HTTP status",
    (issue) => {
      const out = explainPayPalError(422, body({ details: [{ issue }] }));
      expect(out.map((e) => e.code)).toEqual(["HTTP 422"]);
    },
  );
});

/**
 * The other register: the ONE sentence a surface quotes when the call was
 * answered and the answer said no (#431).
 *
 * Seven call sites had their own copy of this read before it was extracted,
 * and they had drifted: two looked at `message` only, one was still on `??`.
 * The rows below are the narrowing branches, not the wording: every caller's
 * own refusal sentence is asserted through the real action in
 * tests/unit/action-failure-copy.test.ts, because the plausible bug there is
 * a call site handing over its neighbor's sentence.
 */
describe("errorBodyMessage", () => {
  const REFUSAL =
    "Studio's emulator refused that action and gave no reason. Reload the " +
    "page, then try again.";

  it("happy path: the detail's description wins over the envelope message", () => {
    // PayPal's envelope `message` is its generic sentence for the whole class
    // of refusal; `details[0].description` is the rule that actually refused,
    // and quoting the generic one tells a developer nothing new.
    expect(
      errorBodyMessage(
        {
          name: "UNPROCESSABLE_ENTITY",
          message: "The requested action could not be performed.",
          details: [
            {
              issue: "PAYOUT_ITEM_NOT_CANCELLABLE",
              description: "not unclaimed",
            },
          ],
        },
        REFUSAL,
      ),
    ).toBe("not unclaimed");
  });

  it("happy path: the envelope message is quoted when there is no detail", () => {
    // The legacy v1 envelope: `details` present and EMPTY, the code in
    // `name` (lib/emulator/wire.ts `legacyRefusal`).
    expect(
      errorBodyMessage(
        {
          name: "INVALID_RESOURCE_ID",
          message: "Resource id is invalid",
          details: [],
        },
        REFUSAL,
      ),
    ).toBe("Resource id is invalid");
  });

  it.each([
    [
      "an empty description falls through to the message, where `??` passed it on",
      { message: "Resource id is invalid", details: [{ description: "" }] },
      "Resource id is invalid",
    ],
    [
      "an empty description AND an empty message reach the refusal",
      { message: "", details: [{ description: "" }] },
      REFUSAL,
    ],
    ["an empty message alone reaches the refusal", { message: "" }, REFUSAL],
    [
      "an empty details array falls through to the message",
      { message: "m", details: [] },
      "m",
    ],
    ["no body at all", undefined, REFUSAL],
    ["a null body", null, REFUSAL],
    ["a body that is not an object", "502 Bad Gateway", REFUSAL],
    ["a body that is an array", [{ description: "d" }], REFUSAL],
    [
      "a `details` that is not an array",
      { message: "m", details: { description: "d" } },
      "m",
    ],
    ["a detail that is not an object", { message: "m", details: ["d"] }, "m"],
    [
      "a description that is not a string",
      { message: "m", details: [{ description: 7 }] },
      "m",
    ],
    ["a message that is not a string", { message: 7 }, REFUSAL],
  ])("boundary: %s", (_label, body, expected) => {
    expect(errorBodyMessage(body, REFUSAL)).toBe(expected);
  });
});

describe("linksSandboxStatus (#1033)", () => {
  it.each([
    ["sandbox", 0],
    ["sandbox", 500],
    ["sandbox", 502],
    ["sandbox", 503],
    ["sandbox", 599],
  ])(
    "links PayPal's status page for a %s call answered %i",
    (target, status) => {
      expect(linksSandboxStatus(target, status)).toBe(true);
    },
  );

  it.each([
    ["sandbox", 499, "one below the 5xx range"],
    ["sandbox", 429, "a rate limit, which is the caller's to back off"],
    ["sandbox", 422, "a business refusal"],
    ["sandbox", 403, "a scope refusal"],
    ["sandbox", 200, "a success"],
    ["sandbox", Number.NaN, "a status that is not a number"],
    ["emulator", 500, "the emulator's own 5xx (a .59 amount)"],
    ["emulator", 0, "a stopped Studio"],
    ["cassette", 503, "a replayed recording"],
    ["", 503, "no target recorded"],
  ])("boundary: no link for a %s call answered %d: %s", (target, status) => {
    expect(linksSandboxStatus(target, status)).toBe(false);
  });
});
