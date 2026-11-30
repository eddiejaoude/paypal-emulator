/**
 * What "Copy as test" in the webhook payload drawer copies (#1201): a Vitest
 * test that sends one delivery's payload to the developer's handler, signed
 * by the PayPal Emulator showing it, and asserts the handler answers 2xx.
 *
 * The signing goes through the test helper (`@paypal-emulator/test`,
 * packages/test), whose `signWebhook` asks this PayPal Emulator for the
 * headers it puts on a delivery. So the test proves what the drawer cannot:
 * that the handler accepts this exact event when its signature is real, the
 * way it verifies a delivery PayPal Emulator forwards.
 *
 * Client-safe on purpose: the drawer renders on both sides, and this is a
 * string builder with no imports.
 */

/**
 * The handler a snippet posts to when PayPal Emulator has not delivered the
 * event anywhere yet: the address the docs use for an app on its default
 * port (lib/env.ts `getForwardUrl`).
 */
export const DEFAULT_HANDLER_URL = "http://localhost:3000/api/webhooks/paypal";

/**
 * The test, as TypeScript source.
 *
 * `payload` is serialized here, indented, as the object the test signs with
 * `JSON.stringify`: compact JSON in the payload's own key order, which is
 * what PayPal Emulator itself delivers. Every value that came from the
 * delivery reaches the source as a JSON string literal, so a quote or a
 * backslash in it cannot end the string early.
 */
export function webhookTestSnippet(input: {
  eventType: string;
  payload: unknown;
  /** The origin this PayPal Emulator answers on, such as http://localhost:2999. */
  paypalEmulatorOrigin: string;
  /** Where the newest delivery attempt went, or null when none was made. */
  handlerUrl: string | null;
}): string {
  const title = `accepts a signed ${input.eventType} delivery`;
  return [
    'import { expect, test } from "vitest";',
    'import { connect } from "@paypal-emulator/test";',
    "",
    "// Copied from PayPal Emulator's webhook payload drawer.",
    `const event = ${JSON.stringify(input.payload, null, 2)};`,
    "",
    `test(${JSON.stringify(title)}, async () => {`,
    `  const paypalEmulator = connect(${JSON.stringify(input.paypalEmulatorOrigin)});`,
    "  const body = JSON.stringify(event);",
    "  const headers = await paypalEmulator.signWebhook(body);",
    `  const response = await fetch(${JSON.stringify(input.handlerUrl ?? DEFAULT_HANDLER_URL)}, {`,
    '    method: "POST",',
    "    headers,",
    "    body,",
    "  });",
    "  expect(response.status).toBeGreaterThanOrEqual(200);",
    "  expect(response.status).toBeLessThan(300);",
    "});",
    "",
  ].join("\n");
}
