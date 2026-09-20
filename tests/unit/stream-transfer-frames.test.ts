/**
 * The typed half of GET /api/studio/stream (#523), beside the generic frame
 * contract tests/unit/stream-listener-cleanup.test.ts already pins.
 *
 * Three rules worth a wire each:
 *
 *   WEBHOOK_RECEIVED  → "data: webhook" AND "event: transfer" — a received
 *                       webhook is definitionally an inbound webhook, so the
 *                       route may type it
 *   REFRESH_UI        → "data: webhook" ONLY — the generic frame carries no
 *                       kind or direction and the route must not invent one
 *   STUDIO_TRANSFER   → "event: transfer" ONLY — a typed emit is a motion
 *                       signal, not a refresh
 *
 * …plus the same listener-leak property for the third subscription.
 */
import { describe, expect, it } from "vitest";

import {
  eventBus,
  REFRESH_UI,
  STUDIO_TRANSFER,
  WEBHOOK_RECEIVED,
} from "@/lib/event-bus";
import { GET } from "@/app/api/studio/stream/route";

/** Connect and hand back a decoded frame reader plus the closer. */
async function connect() {
  const res = await GET();
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frame = async () => decoder.decode((await reader.read()).value);
  const close = () => reader.cancel();
  return { frame, close };
}

describe("typed transfer frames", () => {
  it("sends the generic frame AND a typed webhook frame on WEBHOOK_RECEIVED", async () => {
    const { frame, close } = await connect();
    await frame(); // ": connected"

    eventBus.emit(WEBHOOK_RECEIVED);
    expect(await frame()).toBe("data: webhook\n\n");
    expect(await frame()).toBe(
      'event: transfer\ndata: {"kind":"webhook","direction":"inbound"}\n\n',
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
    eventBus.emit(STUDIO_TRANSFER, {
      kind: "sync",
      direction: "inbound",
      outcome: "ok",
    });
    expect(await frame()).toBe(
      'event: transfer\ndata: {"kind":"sync","direction":"inbound","outcome":"ok"}\n\n',
    );

    await close();
  });

  it("forwards a STUDIO_TRANSFER payload verbatim and refreshes nothing", async () => {
    const { frame, close } = await connect();
    await frame();

    eventBus.emit(STUDIO_TRANSFER, {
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
    const before = eventBus.listenerCount(STUDIO_TRANSFER);
    const { close } = await connect();
    await close();
    expect(eventBus.listenerCount(STUDIO_TRANSFER)).toBe(before);
  });
});
