import { EventEmitter } from "node:events";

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
