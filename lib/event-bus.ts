import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import type { PayPalEmulatorTransferEvent } from "@/lib/paypal-emulator-stream";

export const WEBHOOK_RECEIVED = "webhook:received";
export const REFRESH_UI = "ui:refresh";

/**
 * How many refresh-worthy changes this server process has announced, and
 * which process it is. See `liveVersion()`.
 */
interface LiveVersion {
  boot: string;
  changes: number;
}

// Survive Next.js hot-module reloads in development — store on global so the
// same instance is reused when modules are re-evaluated. In one server
// process it also gives every route handler and page ONE bus and ONE live
// version, whichever bundle imported this file first.
//
// The proxy reading the same version is true today, not promised. Next
// 16.4.2 says proxy "is meant to be invoked separately of your render code
// ... you should not attempt relying on shared modules or globals"
// (node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/
// proxy.md:19). It holds because the proxy runs on the Node.js runtime by
// default (same page, line 255) and next-server.js loads it with a plain
// `require` and calls it in process (node_modules/next/dist/server/
// next-server.js:1105 and :1217). If a Next upgrade or a deployment ever runs
// the proxy apart from the app, it gets its own global and its own boot id,
// so every stamped version differs from the stream's: each connect then
// sends one extra refresh, and a change is still never missed (#1067).
const g = global as typeof global & {
  __paypalEmulatorEventBus?: EventEmitter;
  __paypalEmulatorLiveVersion?: LiveVersion;
};

if (!g.__paypalEmulatorEventBus) {
  g.__paypalEmulatorEventBus = new EventEmitter();
  g.__paypalEmulatorEventBus.setMaxListeners(50); // one per connected browser tab
}

export const eventBus = g.__paypalEmulatorEventBus;

if (!g.__paypalEmulatorLiveVersion) {
  const fresh: LiveVersion = { boot: randomUUID(), changes: 0 };
  const bump = (): void => {
    fresh.changes += 1;
  };
  // Counted on the bus itself, so every producer that announces a change is
  // counted without knowing this exists. Exactly the two events that send a
  // tab the refresh frame: a transfer pulse changes nothing a page renders.
  eventBus.on(WEBHOOK_RECEIVED, bump);
  eventBus.on(REFRESH_UI, bump);
  g.__paypalEmulatorLiveVersion = fresh;
}

const live = g.__paypalEmulatorLiveVersion;

/**
 * The version of what this server process has told its tabs to re-read: it
 * moves on every WEBHOOK_RECEIVED and REFRESH_UI, and the boot id makes a
 * restarted server a different version even at the same count (#1067).
 *
 * A tab's stream connects AFTER the page it belongs to was rendered, so an
 * ingest that lands in between announces itself to nobody and the open page
 * never shows it. The proxy stamps this on the request before anything
 * renders (`LIVE_VERSION_HEADER`), the layout hands it to the header, and
 * the stream route compares it on connect: different means the page may be
 * missing something, and the stream sends the refresh frame it missed.
 * Opaque: compared for equality only, never ordered.
 */
export function liveVersion(): string {
  return `${live.boot}.${live.changes}`;
}

/** The request header the proxy stamps `liveVersion()` on (#1067). */
export const LIVE_VERSION_HEADER = "x-paypal-emulator-live-version";

/**
 * Typed data movement for the transfer pulses (#523). Unlike REFRESH_UI —
 * which only means "something changed, re-read" — a PAYPAL_EMULATOR_TRANSFER payload
 * names the kind, direction and outcome, so the stream route can forward it
 * to the browser as an "event: transfer" frame. Server-side channel for the
 * same vocabulary lib/paypal-emulator-stream.ts defines client-side.
 */
export const PAYPAL_EMULATOR_TRANSFER = "paypal-emulator:transfer";

export function emitTransfer(event: PayPalEmulatorTransferEvent): void {
  eventBus.emit(PAYPAL_EMULATOR_TRANSFER, event);
}
