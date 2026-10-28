/**
 * The SSE endpoint (app/api/paypal-emulator/stream/route.ts) attaches two eventBus
 * listeners per connected browser tab, and the bus caps at 50 — one listener
 * pair leaked per reload is a "MaxListenersExceededWarning" and then a
 * dashboard that silently stops refreshing itself.
 *
 * So the invariant worth pinning is not "cancel() removes them" but "the bus
 * is back where it started" after a connection has come and gone, whatever
 * path ended it.
 */
import { describe, expect, it, vi } from "vitest";

import { eventBus, REFRESH_UI, WEBHOOK_RECEIVED } from "@/lib/event-bus";
import { GET } from "@/app/api/paypal-emulator/stream/route";
import { loopbackRequest } from "../support/loopback-request";

/** Listener totals across both events the route subscribes to. */
function busListeners(): number {
  return (
    eventBus.listenerCount(WEBHOOK_RECEIVED) +
    eventBus.listenerCount(REFRESH_UI)
  );
}

/** Connect, read the ": connected" frame, then vanish like a closed tab. */
async function connectThenDisconnect(): Promise<void> {
  const res = await GET(loopbackRequest("/api/paypal-emulator/stream"));
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
}

describe("SSE stream listener cleanup", () => {
  it("leaves the event bus exactly as it found it", async () => {
    const before = busListeners();

    await connectThenDisconnect();

    expect(busListeners()).toBe(before);
  });

  it("releases the keep-alive interval too", async () => {
    // A leaked 15s interval keeps the Node event loop alive for a tab that
    // closed minutes ago.
    vi.useFakeTimers();
    try {
      await connectThenDisconnect();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays flat across 100 connect/disconnect cycles", async () => {
    const before = busListeners();

    // Well past the bus's 50-listener ceiling: a leak of even one pair per
    // cycle would land at 200 here, and Node would have warned long before.
    for (let i = 0; i < 100; i++) await connectThenDisconnect();

    expect(busListeners()).toBe(before);
  });

  it("still pushes a frame to a stream that is open", async () => {
    // The other half of the contract: cleanup must not be so eager that a
    // live connection stops receiving events.
    const res = await GET(loopbackRequest("/api/paypal-emulator/stream"));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    expect(decoder.decode((await reader.read()).value)).toBe(": connected\n\n");

    eventBus.emit(WEBHOOK_RECEIVED);
    expect(decoder.decode((await reader.read()).value)).toBe(
      "data: webhook\n\n",
    );

    await reader.cancel();
  });
});
