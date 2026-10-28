/**
 * What PayPal Emulator sends to /v1/notifications/simulate-event, and what it shows
 * back.
 *
 * The simulate_event schema takes webhook_id, url, event_type and
 * resource_version — nothing else. PayPal Emulator used to add resource_type, a field
 * PayPal does not define, and then threw PayPal's 202 body away in favour of
 * a canned sentence, so the Test Lab could not show what PayPal was
 * actually about to deliver.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import { simulateEventBody, simulatePayPalWebhook } from "@/lib/paypal-api";
import { WEBHOOK_EVENTS } from "@/types";
import { tempDataDir } from "../support/temp-data-dir";

// PayPal Emulator's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("simulate-event-request");

/** Bodies PayPal received, in order. */
let sent: Array<Record<string, unknown>> = [];

function stubPayPal(status: number, body: string): void {
  sent = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
    sent.push(JSON.parse(String(init.body ?? "{}")));
    return new Response(body, {
      status,
      headers: body ? { "content-type": "application/json" } : {},
    });
  });
}

beforeEach(() => {
  sent = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("simulateEventBody", () => {
  it("carries only the fields simulate_event defines", () => {
    const body = simulateEventBody("WH-1", WEBHOOK_EVENTS.CAPTURE_COMPLETED);
    expect(Object.keys(body).sort()).toEqual([
      "event_type",
      "resource_version",
      "webhook_id",
    ]);
    expect(body).not.toHaveProperty("resource_type");
  });

  it("uses the resource version each event's payload is shaped by", () => {
    expect(
      simulateEventBody("WH-1", WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED)
        .resource_version,
    ).toBe("5.0");
    expect(
      simulateEventBody("WH-1", WEBHOOK_EVENTS.SALE_COMPLETED).resource_version,
    ).toBe("1.0");
    // An event with no entry still gets a valid version, not undefined.
    expect(
      simulateEventBody("WH-1", WEBHOOK_EVENTS.DISPUTE_CREATED)
        .resource_version,
    ).toBe("2.0");
  });
});

describe("simulatePayPalWebhook", () => {
  it("sends exactly that body and returns PayPal's 202 verbatim", async () => {
    const accepted = {
      id: "WH-SIM-1",
      event_type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      resource: { id: "CAP-1", status: "COMPLETED" },
    };
    stubPayPal(202, JSON.stringify(accepted));

    const { raw } = await simulatePayPalWebhook(
      "TOKEN",
      "WH-1",
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    );

    expect(sent).toEqual([
      simulateEventBody("WH-1", WEBHOOK_EVENTS.CAPTURE_COMPLETED),
    ]);
    // What the Test Lab renders: PayPal's own answer, not a summary.
    expect(raw).toEqual(accepted);
  });

  it("falls back to the explanatory message only when the body is empty", async () => {
    stubPayPal(202, "");

    const { raw } = await simulatePayPalWebhook(
      "TOKEN",
      "WH-1",
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    );

    expect(raw).toEqual({
      message:
        "Webhook event simulated: PayPal is delivering it to your endpoint.",
    });
  });
});
