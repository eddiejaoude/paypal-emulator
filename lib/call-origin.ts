import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which part of PayPal Emulator a write it sends itself comes from (#1239):
 * an MCP tool, or a dashboard action.
 *
 * Neither reaches PayPal or the emulator through the recording proxy, so
 * neither can name itself with `x-paypal-emulator-origin` the way the API
 * Explorer does (lib/proxy-headers.ts). They pass through two chokepoints
 * instead, `paypalRequest` (lib/paypal-http.ts) and the in-process handler
 * calls wrapped in `recordedEmulatorCall` (lib/api-log-record.ts), and both
 * record the origin this module answers with.
 *
 * Set ONCE, at the MCP dispatch point (lib/mcp/server.ts), around the tool's
 * handler: every Server Action a tool imports then records as `mcp` without
 * any of them knowing an agent called it. Nothing sets `dashboard`: it is the
 * default, because a Server Action the dashboard calls runs outside any
 * tool. AsyncLocalStorage rather than a module variable, so an agent's tool
 * call and a dashboard click running at the same time each keep their own
 * answer across every await. Same shape as `withDbEnv` (lib/db.ts).
 *
 * The store is kept on globalThis, the way lib/db.ts keeps its clients:
 * a dev reload re-evaluates this module, and a tool call that started under
 * the old instance must still read its origin from the new one.
 */
export type CallOrigin = "mcp" | "dashboard";

declare global {
  var __paypalEmulatorCallOrigin: AsyncLocalStorage<CallOrigin> | undefined;
}

const callOrigin = (globalThis.__paypalEmulatorCallOrigin ??=
  new AsyncLocalStorage<CallOrigin>());

/** Run fn with every recorded write inside it attributed to `origin`. */
export function withCallOrigin<T>(origin: CallOrigin, fn: () => T): T {
  return callOrigin.run(origin, fn);
}

/** The origin of the code running now: `dashboard` outside any MCP tool. */
export function currentCallOrigin(): CallOrigin {
  return callOrigin.getStore() ?? "dashboard";
}
