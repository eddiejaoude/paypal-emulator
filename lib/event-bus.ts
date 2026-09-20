import { EventEmitter } from "node:events";

import type { StudioTransferEvent } from "@/lib/studio-stream";

// Survive Next.js hot-module reloads in development — store on global so the
// same instance is reused when modules are re-evaluated.
const g = global as typeof global & { __studioEventBus?: EventEmitter };

if (!g.__studioEventBus) {
  g.__studioEventBus = new EventEmitter();
  g.__studioEventBus.setMaxListeners(50); // one per connected browser tab
}

export const eventBus = g.__studioEventBus;

export const WEBHOOK_RECEIVED = "webhook:received";
export const REFRESH_UI = "ui:refresh";

/**
 * Typed data movement for the transfer pulses (#523). Unlike REFRESH_UI —
 * which only means "something changed, re-read" — a STUDIO_TRANSFER payload
 * names the kind, direction and outcome, so the stream route can forward it
 * to the browser as an "event: transfer" frame. Server-side channel for the
 * same vocabulary lib/studio-stream.ts defines client-side.
 */
export const STUDIO_TRANSFER = "studio:transfer";

export function emitTransfer(event: StudioTransferEvent): void {
  eventBus.emit(STUDIO_TRANSFER, event);
}
