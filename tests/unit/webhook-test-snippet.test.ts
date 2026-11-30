/**
 * "Copy as test" in the webhook payload drawer (lib/webhook-test-snippet.ts,
 * #1201): the Vitest test it copies.
 *
 * What a developer pastes has to run as it is, so the snippet is held to
 * TypeScript's own parser, and to the three things that make it this
 * delivery's test: its payload, the PayPal Emulator that signs it, and the
 * handler it is sent to.
 */
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HANDLER_URL,
  webhookTestSnippet,
} from "@/lib/webhook-test-snippet";

const payload = {
  id: "WH-MOCK-1793290323000-ulx2v",
  event_type: "PAYMENT.CAPTURE.COMPLETED",
  resource: { id: "CAP-1", amount: { currency_code: "USD", value: "48.00" } },
};

/** The parser's complaints about `source` as a TypeScript module: none is valid. */
function syntaxErrors(source: string): string[] {
  const { diagnostics = [] } = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext },
  });
  return diagnostics.map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  );
}

/** The value the snippet's `event` constant holds, read back from its source. */
function embeddedEvent(snippet: string): unknown {
  const match = /^const event = ([\s\S]*?);$/m.exec(snippet);
  return JSON.parse(match?.[1] ?? "null");
}

describe("webhookTestSnippet", () => {
  it("is a Vitest test that signs this payload with this PayPal Emulator and posts it to the handler", () => {
    const snippet = webhookTestSnippet({
      eventType: "PAYMENT.CAPTURE.COMPLETED",
      payload,
      paypalEmulatorOrigin: "http://localhost:2999",
      handlerUrl: "http://localhost:3000/api/paypal/webhook",
    });
    expect(syntaxErrors(snippet)).toEqual([]);
    expect(embeddedEvent(snippet)).toEqual(payload);
    expect(snippet).toContain(
      'import { connect } from "@paypal-emulator/test";',
    );
    expect(snippet).toContain(
      'const paypalEmulator = connect("http://localhost:2999");',
    );
    expect(snippet).toContain("await paypalEmulator.signWebhook(body);");
    expect(snippet).toContain(
      'await fetch("http://localhost:3000/api/paypal/webhook", {',
    );
    expect(snippet).toContain(
      'test("accepts a signed PAYMENT.CAPTURE.COMPLETED delivery", async () => {',
    );
    // Asserts a 2xx, whichever one the handler answers with.
    expect(snippet).toContain("toBeGreaterThanOrEqual(200)");
    expect(snippet).toContain("toBeLessThan(300)");
  });

  it("posts to the docs' handler address when the delivery was never forwarded", () => {
    const snippet = webhookTestSnippet({
      eventType: "PAYMENT.CAPTURE.COMPLETED",
      payload,
      paypalEmulatorOrigin: "http://127.0.0.1:2999",
      handlerUrl: null,
    });
    expect(snippet).toContain(`await fetch("${DEFAULT_HANDLER_URL}", {`);
  });

  it("keeps quotes, backslashes and line breaks from the delivery inside their strings", () => {
    const hostile = {
      ...payload,
      summary: 'a "quoted" \\ summary\n});\nprocess.exit(1);//',
    };
    const snippet = webhookTestSnippet({
      eventType: 'CUSTOM.EVENT"); process.exit(1); ("',
      payload: hostile,
      paypalEmulatorOrigin: "http://localhost:2999",
      handlerUrl: 'http://localhost:3000/hooks"); process.exit(1); ("',
    });
    expect(syntaxErrors(snippet)).toEqual([]);
    expect(embeddedEvent(snippet)).toEqual(hostile);
    // One statement that exits, nowhere: every one above stayed a string.
    expect(snippet).not.toMatch(/^\s*process\.exit/m);
  });
});
