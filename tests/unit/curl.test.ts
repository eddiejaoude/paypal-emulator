import { describe, expect, it } from "vitest";
import { buildCurlCommand } from "@/lib/curl";

describe("buildCurlCommand", () => {
  it("renders a GET without -X or --data", () => {
    const cmd = buildCurlCommand({
      method: "GET",
      url: "http://localhost:2999/api/paypal/v1/billing/plans?page=1",
      headers: { accept: "application/json" },
    });
    expect(cmd).toContain(
      "curl 'http://localhost:2999/api/paypal/v1/billing/plans?page=1'",
    );
    expect(cmd).not.toContain("-X");
    expect(cmd).not.toContain("--data");
    expect(cmd).toContain("-H 'accept: application/json'");
  });

  it("renders a POST with method, headers, and body", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/v2/checkout/orders",
      headers: {
        "content-type": "application/json",
        "paypal-request-id": "abc-123",
      },
      body: '{"intent":"CAPTURE"}',
    });
    expect(cmd).toContain("curl -X POST");
    expect(cmd).toContain("-H 'content-type: application/json'");
    expect(cmd).toContain("-H 'paypal-request-id: abc-123'");
    expect(cmd).toContain(`--data '{"intent":"CAPTURE"}'`);
    // multi-line with continuations
    expect(cmd).toContain(" \\\n  ");
  });

  it("swaps the redacted Authorization value for a shell variable", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/v2/checkout/orders",
      headers: { authorization: "Bearer ••••••••" },
    });
    expect(cmd).toContain("-H 'Authorization: Bearer $PAYPAL_ACCESS_TOKEN'");
    expect(cmd).not.toContain("••");
  });

  it("keeps the Basic scheme when that was redacted", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/v1/oauth2/token",
      headers: { authorization: "Basic ••••••••" },
      body: "grant_type=client_credentials",
    });
    expect(cmd).toContain("-H 'Authorization: Basic $PAYPAL_ACCESS_TOKEN'");
  });

  it("shell-escapes single quotes in bodies", () => {
    const cmd = buildCurlCommand({
      method: "POST",
      url: "http://localhost:2999/api/paypal/x",
      headers: {},
      body: `{"note":"it's fine"}`,
    });
    expect(cmd).toContain(`--data '{"note":"it'\\''s fine"}'`);
  });

  it("skips empty header values", () => {
    const cmd = buildCurlCommand({
      method: "GET",
      url: "http://localhost:2999/api/paypal/x",
      headers: { accept: "" },
    });
    expect(cmd).not.toContain("accept");
  });
});
