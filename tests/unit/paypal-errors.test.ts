import { describe, expect, it } from "vitest";
import { explainPayPalError } from "@/lib/paypal-errors";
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
      "AUTHORIZATION_ALREADY_CAPTURED",
      "AUTHORIZATION_VOIDED",
      "CAPTURE_FULLY_REFUNDED",
      "DISPUTE_ALREADY_RESOLVED",
      "INSTRUMENT_DECLINED",
      "INVALID_PARAMETER_SYNTAX",
      "INVALID_RESOURCE_ID",
      "MISSING_REQUIRED_PARAMETER",
      "ORDER_ALREADY_AUTHORIZED",
      "ORDER_ALREADY_CAPTURED",
      "ORDER_NOT_APPROVED",
      "PREVIOUSLY_CAPTURED",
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
