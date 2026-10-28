/**
 * The typed half of GET /api/paypal-emulator/stream (#523), beside the generic frame
 * contract tests/unit/stream-listener-cleanup.test.ts already pins.
 *
 * Three rules worth a wire each:
 *
 *   WEBHOOK_RECEIVED  → "data: webhook" ONLY. Its producers include inbound
 *                       receipts, outbound deliveries, and verification-only
 *                       row changes, so the route cannot infer direction.
 *   REFRESH_UI        → "data: webhook" ONLY. The generic frame carries no
 *                       kind or direction.
 *   PAYPAL_EMULATOR_TRANSFER   → "event: transfer" ONLY. The producer supplies the
 *                       complete, truthful movement and outcome.
 *
 * Plus the same listener-leak property for the third subscription.
 */
import { describe, expect, it } from "vitest";

import {
  eventBus,
  REFRESH_UI,
  PAYPAL_EMULATOR_TRANSFER,
  WEBHOOK_RECEIVED,
} from "@/lib/event-bus";
import { GET } from "@/app/api/paypal-emulator/stream/route";
import { loopbackRequest } from "../support/loopback-request";

/** Connect and hand back a decoded frame reader plus the closer. */
async function connect() {
  const res = await GET(loopbackRequest("/api/paypal-emulator/stream"));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frame = async () => decoder.decode((await reader.read()).value);
  const close = () => reader.cancel();
  return { frame, close };
}

describe("typed transfer frames", () => {
  it("sends only the generic frame on WEBHOOK_RECEIVED", async () => {
    const { frame, close } = await connect();
    await frame(); // ": connected"

    eventBus.emit(WEBHOOK_RECEIVED);
    expect(await frame()).toBe("data: webhook\n\n");

    eventBus.emit(PAYPAL_EMULATOR_TRANSFER, {
      kind: "webhook",
      direction: "outbound",
      outcome: "failed",
    });
    expect(await frame()).toBe(
      'event: transfer\ndata: {"kind":"webhook","direction":"outbound","outcome":"failed"}\n\n',
    );

    await close();
  });

  it("sends only the generic frame on REFRESH_UI — direction is never inferred", async () => {
    const { frame, close } = await connect();
    await frame();

    eventBus.emit(REFRESH_UI);
    expect(await frame()).toBe("data: webhook\n\n");

    // If REFRESH_UI had produced a typed frame, it would be waiting in the
    // reader right now — so the next frame after a typed emit must be THAT
    // emit, byte for byte.
    eventBus.emit(PAYPAL_EMULATOR_TRANSFER, {
      kind: "sync",
      direction: "inbound",
      outcome: "ok",
    });
    expect(await frame()).toBe(
      'event: transfer\ndata: {"kind":"sync","direction":"inbound","outcome":"ok"}\n\n',
    );

    await close();
  });

  it("forwards a PAYPAL_EMULATOR_TRANSFER payload verbatim and refreshes nothing", async () => {
    const { frame, close } = await connect();
    await frame();

    eventBus.emit(PAYPAL_EMULATOR_TRANSFER, {
      kind: "api-request",
      direction: "outbound",
      outcome: "failed",
    });
    expect(await frame()).toBe(
      'event: transfer\ndata: {"kind":"api-request","direction":"outbound","outcome":"failed"}\n\n',
    );

    // A typed emit is not a refresh: the NEXT thing an unrelated generic
    // event produces is still just the refresh frame, with no transfer
    // sitting in between.
    eventBus.emit(REFRESH_UI);
    expect(await frame()).toBe("data: webhook\n\n");

    await close();
  });

  it("releases the transfer listener when the tab goes away", async () => {
    const before = eventBus.listenerCount(PAYPAL_EMULATOR_TRANSFER);
    const { close } = await connect();
    await close();
    expect(eventBus.listenerCount(PAYPAL_EMULATOR_TRANSFER)).toBe(before);
  });
});
