/**
 * lib/paypal-emulator-stream.ts — the typed half of the live channel (#523).
 *
 * The contract the whole motion layer hangs off: one discriminated union on
 * the wire ("event: transfer" SSE frames) and one CustomEvent name on the
 * window ("paypal-emulator:transfer"). Both are pinned here so a rename on one side
 * cannot silently disconnect producer from consumer.
 *
 * The boundary cases are the point: a generic refresh payload must never
 * parse as a transfer, because direction exists ONLY in the typed frame —
 * a consumer that inferred one from "data: webhook" would be guessing.
 */
import { describe, expect, it } from "vitest";

import {
  asTransferEvent,
  parseTransferData,
  PAYPAL_EMULATOR_TRANSFER_EVENT,
  PAYPAL_EMULATOR_TRANSFER_SSE,
  transferFrame,
  type PayPalEmulatorTransferEvent,
} from "@/lib/paypal-emulator-stream";

describe("the wire and window names", () => {
  it("pins the SSE event name and the CustomEvent name", () => {
    expect(PAYPAL_EMULATOR_TRANSFER_SSE).toBe("transfer");
    expect(PAYPAL_EMULATOR_TRANSFER_EVENT).toBe("paypal-emulator:transfer");
  });
});

describe("transferFrame / parseTransferData round-trip", () => {
  it("serializes a full event to a named SSE frame and back", () => {
    const event: PayPalEmulatorTransferEvent = {
      kind: "api-request",
      direction: "outbound",
      outcome: "failed",
    };
    const frame = transferFrame(event);

    expect(frame.startsWith("event: transfer\n")).toBe(true);
    expect(frame.endsWith("\n\n")).toBe(true);

    const data = frame.split("\n")[1]!.replace(/^data: /, "");
    expect(parseTransferData(data)).toEqual(event);
  });

  it("round-trips an event with no outcome", () => {
    const event: PayPalEmulatorTransferEvent = {
      kind: "webhook",
      direction: "inbound",
    };
    const data = transferFrame(event)
      .split("\n")[1]!
      .replace(/^data: /, "");
    expect(parseTransferData(data)).toEqual(event);
    expect("outcome" in parseTransferData(data)!).toBe(false);
  });
});

describe("asTransferEvent", () => {
  it.each([
    { kind: "api-request", direction: "outbound" },
    { kind: "api-request", direction: "inbound", outcome: "ok" },
    { kind: "webhook", direction: "inbound" },
    { kind: "sync", direction: "inbound", outcome: "failed" },
  ])("accepts the union member %j", (event) => {
    expect(asTransferEvent(event)).toEqual(event);
  });

  it.each([
    ["not an object", "webhook"],
    ["null", null],
    ["an array", [{ kind: "sync", direction: "inbound" }]],
    ["an unknown kind", { kind: "pulse", direction: "inbound" }],
    ["no direction", { kind: "sync" }],
    ["an unknown direction", { kind: "sync", direction: "sideways" }],
    [
      "an unknown outcome",
      { kind: "sync", direction: "inbound", outcome: "partial" },
    ],
  ])("rejects %s", (_label, value) => {
    expect(asTransferEvent(value)).toBeNull();
  });

  it("keeps extra fields out of the result", () => {
    expect(
      asTransferEvent({
        kind: "webhook",
        direction: "inbound",
        note: "a generic frame is not a transfer",
      }),
    ).toEqual({ kind: "webhook", direction: "inbound" });
  });
});

describe("parseTransferData", () => {
  it("returns null for a generic refresh payload rather than guessing a direction", () => {
    // "webhook" is the old "data: webhook" refresh body. It must NOT parse:
    // the day it does, a consumer can invent a direction the wire never sent.
    expect(parseTransferData("webhook")).toBeNull();
    expect(parseTransferData("")).toBeNull();
  });

  it("returns null for malformed JSON", () => {
    expect(parseTransferData("{kind:")).toBeNull();
    expect(parseTransferData('{"kind":"api-request"')).toBeNull();
  });
});
