/**
 * The CSP violation report endpoint and the line it logs (#870).
 *
 * The browser posts a report whenever the policy proxy.ts sets refuses
 * something, and the developer reads it in the terminal running PayPal
 * Emulator. The line says what was refused, on which page and by which
 * directive, and nothing a payload controls beyond that: no script sample,
 * no query string, no control characters that could forge a second line.
 *
 * @route /api/paypal-emulator/csp-report
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { POST } from "@/app/api/paypal-emulator/csp-report/route";
import { describeCspReport } from "@/lib/csp-report";

/** The `report-uri` body Chromium sends for an inline script it refused. */
function chromiumReport(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    "csp-report": {
      "document-uri":
        "http://localhost:2999/dashboard/webhooks?event=WH-SECRET-ID",
      referrer: "http://localhost:2999/dashboard",
      "violated-directive": "script-src-elem",
      "effective-directive": "script-src-elem",
      "original-policy": "default-src 'self'",
      disposition: "enforce",
      "blocked-uri": "inline",
      "line-number": 12,
      "source-file": "http://localhost:2999/dashboard/webhooks",
      "status-code": 200,
      "script-sample": "window.stealCredentials()",
      ...overrides,
    },
  });
}

describe("describeCspReport", () => {
  it("names what was refused, where, and by which directive", () => {
    expect(describeCspReport(chromiumReport())).toBe(
      "[paypal-emulator] CSP: the browser refused an inline script or " +
        "handler on /dashboard/webhooks (script-src-elem).",
    );
  });

  it("says 'would have refused' for a report-only policy", () => {
    expect(describeCspReport(chromiumReport({ disposition: "report" }))).toBe(
      "[paypal-emulator] CSP: the browser would have refused an inline " +
        "script or handler on /dashboard/webhooks (script-src-elem).",
    );
  });

  it("leaves out the script sample and the page's query string", () => {
    const line = describeCspReport(chromiumReport()) ?? "";
    expect(line).not.toContain("stealCredentials");
    expect(line).not.toContain("WH-SECRET-ID");
  });

  it.each([
    ["eval", "a call to eval"],
    ["https://evil.example/x.js?token=abc", "https://evil.example/x.js"],
    ["data", "data"],
    ["", "a resource"],
  ])("describes blocked-uri %j as %j", (blockedUri, described) => {
    expect(
      describeCspReport(chromiumReport({ "blocked-uri": blockedUri })),
    ).toContain(` ${described} on `);
  });

  it("falls back to violated-directive, then to a placeholder", () => {
    expect(
      describeCspReport(chromiumReport({ "effective-directive": undefined })),
    ).toContain("(script-src-elem)");
    expect(
      describeCspReport(
        chromiumReport({
          "effective-directive": 7,
          "violated-directive": undefined,
        }),
      ),
    ).toContain("(an unnamed directive)");
  });

  it("names an unparseable page rather than echoing it", () => {
    expect(
      describeCspReport(chromiumReport({ "document-uri": "about:blank" })),
    ).toContain(" on an unknown page ");
    expect(
      describeCspReport(chromiumReport({ "document-uri": "not a url" })),
    ).toContain(" on an unknown page ");
  });

  it("cannot forge a second log line, and stays short", () => {
    const line =
      describeCspReport(
        chromiumReport({
          "effective-directive": `script-src\n[paypal-emulator] forged${"x".repeat(500)}`,
        }),
      ) ?? "";
    expect(line).not.toMatch(/[\r\n]/);
    expect(line.length).toBeLessThan(400);
  });

  it.each([
    ["an empty body", ""],
    ["not JSON", "<script>"],
    ["JSON null", "null"],
    ["an array", "[]"],
    ["no csp-report key", JSON.stringify({ report: {} })],
    ["a csp-report that is a string", JSON.stringify({ "csp-report": "x" })],
  ])("returns null for %s", (_name, body) => {
    expect(describeCspReport(body)).toBeNull();
  });
});

describe("POST /api/paypal-emulator/csp-report", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function reportRequest(
    body: string,
    headers: Record<string, string> = {},
  ): NextRequest {
    return new NextRequest(
      "http://localhost:2999/api/paypal-emulator/csp-report",
      {
        method: "POST",
        headers: {
          host: "localhost:2999",
          origin: "http://localhost:2999",
          "content-type": "application/csp-report",
          ...headers,
        },
        body,
      },
    );
  }

  it("logs one line for a report from the page and answers 204", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await POST(reportRequest(chromiumReport()));
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "[paypal-emulator] CSP: the browser refused an inline script or " +
        "handler on /dashboard/webhooks (script-src-elem).",
    );
  });

  it("logs nothing for a body that is not a report", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await POST(reportRequest("hello"));
    expect(res.status).toBe(204);
    expect(warn).not.toHaveBeenCalled();
  });

  it("refuses a body over 16 KiB without logging it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await POST(
      reportRequest(chromiumReport({ padding: "x".repeat(16 * 1024) })),
    );
    expect(res.status).toBe(413);
    // The app's one error envelope, as every other refusal under app/api.
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
      message: expect.stringContaining("16384 bytes"),
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("refuses a report posted by another origin", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await POST(
      reportRequest(chromiumReport(), { origin: "https://evil.example" }),
    );
    expect(res.status).toBe(403);
    expect(warn).not.toHaveBeenCalled();
  });
});
