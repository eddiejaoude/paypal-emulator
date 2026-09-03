/**
 * The command palette's Action registry.
 *
 * ⌘K offers three kinds of result: `page` (from components/layout/nav-items),
 * `record` (from /api/studio/search), and `action` — the developer verbs that
 * otherwise live behind a button on some page. This file is the single list of
 * those verbs, each mapped to the SAME Server Action the matching MCP tool
 * calls (lib/mcp/tools.ts), so the palette and an agent drive Studio through
 * one code path.
 *
 * Deliberately server-import-free: this module is loaded by the client palette
 * AND by tests/unit/command-actions.test.ts, so it holds only metadata. The
 * palette (components/layout/command-palette.tsx) owns the wiring that turns an
 * `action` name + `params` into the real Server Action call — keeping the
 * "use server" imports where React can bind them, and this registry importable
 * in plain Node.
 *
 * Mode-awareness is the point: journeys are offline-only (they fabricate
 * history), sync and poll-mode are online-only (there is nothing to pull
 * offline), and the rest are offered everywhere — in live the Server Actions
 * themselves refuse writes unless STUDIO_ALLOW_LIVE is set (lib/env.ts
 * assertLiveMutationAllowed), so the palette never has to encode that gate.
 */

import { WEBHOOK_EVENTS } from "@/types";
import { JOURNEY_CATALOG } from "@/lib/journey-catalog";

/** Studio's operating mode, as reported by /api/studio/sync-status. */
export type StudioMode = "offline" | "sandbox" | "live";

/** Every mode — the default for verbs that work in all three. */
export const ALL_MODES: readonly StudioMode[] = ["offline", "sandbox", "live"];
/** Modes where a live PayPal API is reachable (tunnel, poll, sync). */
export const ONLINE_MODES: readonly StudioMode[] = ["sandbox", "live"];

/**
 * The Server Actions the palette may invoke, by name.
 *
 * Every name here is asserted to be a real `app/actions` export by
 * tests/unit/command-actions.test.ts (the same @action-style source check the
 * e2e coverage gate uses), so a removed or renamed action fails CI rather than
 * pointing the palette at nothing. The palette's own dispatch is exhaustive
 * over this union, so a new name here is a compile error until it is wired.
 */
export type CommandActionName =
  | "startTunnel"
  | "stopTunnel"
  | "startPollingAction"
  | "stopPollingAction"
  | "syncAll"
  | "switchToSandbox"
  | "loadMockData"
  | "sandboxCreateOrder"
  | "sandboxFireMockWebhook"
  | "runJourneyAction"
  | "applyCatalogAction";

/**
 * Structured arguments for the parameterised verbs, so the palette can call a
 * one-arg action without parsing the label back apart. A discriminated union
 * keeps each shape's fields required.
 */
export type CommandActionParams =
  | { kind: "fireEvent"; eventType: string }
  | { kind: "journey"; journeyId: string }
  | {
      kind: "createOrder";
      amount: string;
      currency: string;
      intent: "CAPTURE" | "AUTHORIZE";
    };

export interface CommandActionDef {
  /** Stable id, used as the palette's React key and result option id. */
  id: string;
  /** What the developer types to find it and what the row shows. */
  label: string;
  /** One line under the label. */
  sub: string;
  /** Extra words the fuzzy match should catch (never rendered). */
  keywords?: string;
  /** The Server Action this verb runs. */
  action: CommandActionName;
  /** Modes the verb is offered in. */
  modes: readonly StudioMode[];
  /** Arguments for parameterised verbs; omitted for no-arg actions. */
  params?: CommandActionParams;
}

/**
 * The event types Studio's simulator can fire — a client-safe mirror of the
 * `simulatable: true` rows in lib/coverage's TRACKED_EVENTS. That catalogue is
 * server-only (it reads the webhook store), so it cannot be imported here;
 * tests/unit/command-actions.test.ts imports it and asserts this list matches,
 * so the mirror can never drift.
 */
export const SIMULATABLE_EVENT_TYPES: readonly string[] = [
  WEBHOOK_EVENTS.CAPTURE_COMPLETED,
  WEBHOOK_EVENTS.CAPTURE_DENIED,
  WEBHOOK_EVENTS.CAPTURE_DECLINED,
  WEBHOOK_EVENTS.CAPTURE_REFUNDED,
  WEBHOOK_EVENTS.CAPTURE_PENDING,
  WEBHOOK_EVENTS.ORDER_APPROVED,
  WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
  WEBHOOK_EVENTS.SALE_COMPLETED,
  WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
  WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
  WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
  WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
  WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED,
  WEBHOOK_EVENTS.AUTHORIZATION_CREATED,
  WEBHOOK_EVENTS.AUTHORIZATION_VOIDED,
  WEBHOOK_EVENTS.DISPUTE_CREATED,
  WEBHOOK_EVENTS.DISPUTE_UPDATED,
  WEBHOOK_EVENTS.DISPUTE_RESOLVED,
];

/** The default order the "Create order" verb creates — a small, sensible preset. */
const CREATE_ORDER_PRESET = {
  amount: "10.00",
  currency: "USD",
  intent: "CAPTURE",
} as const;

/**
 * The fixed verbs, plus the parameterised families expanded once each:
 * "Fire event: <type>" for every simulatable event, and "Run journey: <name>"
 * for every catalogued journey.
 */
export const COMMAND_ACTION_DEFS: readonly CommandActionDef[] = [
  // ── Webhook relay ─────────────────────────────────────────────────────────
  {
    id: "tunnel-start",
    label: "Enable webhook tunnel",
    sub: "Cloudflare Quick Tunnel, auto-registered with PayPal",
    keywords: "cloudflare relay connect deliveries",
    action: "startTunnel",
    modes: ALL_MODES,
  },
  {
    id: "tunnel-stop",
    label: "Stop webhook tunnel",
    sub: "Kill the tunnel and remove its PayPal webhook",
    keywords: "cloudflare relay disconnect",
    action: "stopTunnel",
    modes: ALL_MODES,
  },
  {
    id: "poll-start",
    label: "Start poll-mode relay",
    sub: "Pull new events from PayPal on an interval (no tunnel)",
    keywords: "poller webhook relay",
    action: "startPollingAction",
    modes: ONLINE_MODES,
  },
  {
    id: "poll-stop",
    label: "Stop poll-mode relay",
    sub: "Stop polling PayPal for events",
    keywords: "poller webhook relay",
    action: "stopPollingAction",
    modes: ONLINE_MODES,
  },

  // ── Sync & mode ───────────────────────────────────────────────────────────
  {
    id: "sync-all",
    label: "Sync real PayPal data",
    sub: "Pull transactions, plans, and webhooks into Studio",
    keywords: "refresh pull download",
    action: "syncAll",
    modes: ONLINE_MODES,
  },
  {
    id: "mode-sandbox",
    label: "Switch to Sandbox mode",
    sub: "Point Studio at your sandbox credentials",
    keywords: "environment connect online",
    action: "switchToSandbox",
    modes: ["offline"],
  },
  {
    id: "mode-offline",
    label: "Switch to offline mode",
    sub: "Use the built-in emulator and sample dataset",
    keywords: "environment emulator mock",
    action: "loadMockData",
    modes: ONLINE_MODES,
  },
  {
    id: "sample-reload",
    label: "Reload sample data",
    sub: "Reseed the offline emulator's sample dataset",
    keywords: "seed samples reset mock",
    action: "loadMockData",
    modes: ["offline"],
  },

  // ── Sandbox mutations ─────────────────────────────────────────────────────
  {
    id: "create-order",
    label: `Create order (${CREATE_ORDER_PRESET.currency} ${CREATE_ORDER_PRESET.amount}, capture)`,
    sub: "POST /v2/checkout/orders against the current mode",
    keywords: "checkout new payment",
    action: "sandboxCreateOrder",
    modes: ALL_MODES,
    params: { kind: "createOrder", ...CREATE_ORDER_PRESET },
  },
  {
    id: "catalog-apply",
    label: "Apply catalog",
    sub: "Reconcile products and plans to paypal.catalog.ts",
    keywords: "catalog reconcile products plans",
    action: "applyCatalogAction",
    modes: ["offline", "sandbox"],
  },

  // ── Fire a simulated event, one entry per simulatable type ─────────────────
  ...SIMULATABLE_EVENT_TYPES.map(
    (eventType): CommandActionDef => ({
      id: `fire-${eventType}`,
      label: `Fire event: ${eventType}`,
      sub: "Deliver a Studio-signed webhook to your handler",
      keywords: "simulate webhook event fire send",
      action: "sandboxFireMockWebhook",
      modes: ALL_MODES,
      params: { kind: "fireEvent", eventType },
    }),
  ),

  // ── Run a scripted journey, one entry per catalogued story (offline only) ──
  ...JOURNEY_CATALOG.map(
    (journey): CommandActionDef => ({
      id: `journey-${journey.id}`,
      label: `Run journey: ${journey.name}`,
      sub: journey.description,
      keywords: "scenario story sequence",
      action: "runJourneyAction",
      modes: ["offline"],
      params: { kind: "journey", journeyId: journey.id },
    }),
  ),
];

/** The verbs offered in `mode`. */
export function commandActionsForMode(mode: StudioMode): CommandActionDef[] {
  return COMMAND_ACTION_DEFS.filter((def) => def.modes.includes(mode));
}
