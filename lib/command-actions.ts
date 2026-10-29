/**
 * The command palette's Action registry.
 *
 * ⌘K offers three kinds of result: `page` (from components/layout/nav-items),
 * `record` (from /api/paypal-emulator/search), and `action` — the developer verbs that
 * otherwise live behind a button on some page. This file is the single list of
 * those verbs, each mapped to the SAME Server Action the matching MCP tool
 * calls (lib/mcp/tools.ts), so the palette and an agent drive PayPal Emulator through
 * one code path.
 *
 * Deliberately server-import-free (types only): this module is loaded by the
 * client palette AND by tests/unit/command-actions.test.ts. It holds the
 * metadata and the pure interpretation of each action's result — the palette
 * (components/layout/command-palette.tsx) keeps only the "use server" imports
 * and the one-line await per verb, so every message, link and refusal string
 * is unit-testable without a browser or a database.
 *
 * Mode-awareness is the point: journeys are offline-only (they fabricate
 * history), sync and poll-mode are online-only (there is nothing to pull
 * offline), and the rest are offered everywhere. The sandbox snapshot (#292)
 * is the exception to "everywhere": it refuses every call and every write,
 * so it is offered only the verb that leaves it.
 */

import { WEBHOOK_EVENTS } from "@/types";
import { JOURNEY_CATALOG } from "@/lib/journey-catalog";
import {
  describeSyncPartial,
  ENTER_SNAPSHOT_ACTION,
  LEAVE_SNAPSHOT_ACTION,
  SCENARIO_STOPPED,
  SNAPSHOT_LABEL,
  SYNC_FAILED,
} from "@/lib/mode-copy";
// Type-only: erased at compile time, so the "use server" modules these result
// shapes come from never reach the client bundle or the unit-test process.
import type { TunnelState } from "@/types";
import type { PollerState } from "@/lib/poller";
import type { SyncResult } from "@/app/actions/sync";
import type { SandboxResource, SandboxResult } from "@/app/actions/sandbox";
import type { JourneyRunResult } from "@/lib/emulator/journeys";
import type { CatalogApplyActionResult } from "@/app/actions/catalog";
import type { SearchItem } from "@/app/api/paypal-emulator/search/route";

/**
 * PayPal Emulator's operating mode as the palette offers verbs for it: the mode
 * /api/paypal-emulator/sync-status reports, or "snapshot" while that status says the
 * sandbox snapshot is on (#292). Only the palette needs the third value: the
 * snapshot's rows are the sandbox's, but the verbs it can run are not.
 */
export type PayPalEmulatorMode = "offline" | "sandbox" | "snapshot";

/**
 * Both API targets — the default for verbs that work in both. Not the
 * snapshot, which refuses every one of them.
 */
export const ALL_MODES: readonly PayPalEmulatorMode[] = ["offline", "sandbox"];
/** Modes where the PayPal API is reachable (tunnel, poll, sync). */
export const ONLINE_MODES: readonly PayPalEmulatorMode[] = ["sandbox"];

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
  | "enterSandboxSnapshot"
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
  modes: readonly PayPalEmulatorMode[];
  /** Arguments for parameterised verbs; omitted for no-arg actions. */
  params?: CommandActionParams;
}

/**
 * The event types PayPal Emulator's simulator can fire — a client-safe mirror of the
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
  WEBHOOK_EVENTS.ORDER_COMPLETED,
  WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
  WEBHOOK_EVENTS.SALE_COMPLETED,
  WEBHOOK_EVENTS.SALE_REFUNDED,
  WEBHOOK_EVENTS.SALE_REVERSED,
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
  WEBHOOK_EVENTS.INVOICE_CREATED,
  WEBHOOK_EVENTS.INVOICE_UPDATED,
  WEBHOOK_EVENTS.INVOICE_PAID,
  WEBHOOK_EVENTS.INVOICE_CANCELLED,
  WEBHOOK_EVENTS.PAYOUTSBATCH_PROCESSING,
  WEBHOOK_EVENTS.PAYOUTSBATCH_SUCCESS,
  WEBHOOK_EVENTS.PAYOUTSBATCH_DENIED,
  WEBHOOK_EVENTS.PAYOUTS_ITEM_SUCCEEDED,
  WEBHOOK_EVENTS.PAYOUTS_ITEM_FAILED,
  WEBHOOK_EVENTS.PAYOUTS_ITEM_UNCLAIMED,
  WEBHOOK_EVENTS.PAYOUTS_ITEM_BLOCKED,
  WEBHOOK_EVENTS.PAYOUTS_ITEM_CANCELED,
  WEBHOOK_EVENTS.VAULT_PAYMENT_TOKEN_CREATED,
  WEBHOOK_EVENTS.VAULT_PAYMENT_TOKEN_DELETED,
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
    sub: "Pull transactions, plans, and webhooks into PayPal Emulator",
    keywords: "refresh pull download",
    action: "syncAll",
    modes: ONLINE_MODES,
  },
  {
    id: "mode-sandbox",
    label: "Switch to Sandbox mode",
    sub: "Point PayPal Emulator at your sandbox credentials",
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
    id: "snapshot-enter",
    label: ENTER_SNAPSHOT_ACTION,
    sub: "Browse this sandbox app's synced data with no PayPal calls",
    keywords: "offline snapshot read-only frozen network plane",
    action: "enterSandboxSnapshot",
    modes: ["sandbox"],
  },
  {
    id: "snapshot-leave",
    label: LEAVE_SNAPSHOT_ACTION,
    sub: `Leave the ${SNAPSHOT_LABEL.toLowerCase()}. Nothing syncs`,
    keywords: "online sandbox snapshot leave exit",
    action: "switchToSandbox",
    modes: ["snapshot"],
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
  ...SIMULATABLE_EVENT_TYPES.map((eventType): CommandActionDef => ({
    id: `fire-${eventType}`,
    label: `Fire event: ${eventType}`,
    sub: "Deliver a PayPal Emulator-signed webhook to your handler",
    keywords: "simulate webhook event fire send",
    action: "sandboxFireMockWebhook",
    modes: ALL_MODES,
    params: { kind: "fireEvent", eventType },
  })),

  // ── Run a scripted journey, one entry per catalogued story (offline only) ──
  ...JOURNEY_CATALOG.map((journey): CommandActionDef => ({
    id: `journey-${journey.id}`,
    label: `Run journey: ${journey.name}`,
    sub: journey.description,
    keywords: "scenario story sequence",
    action: "runJourneyAction",
    modes: ["offline"],
    params: { kind: "journey", journeyId: journey.id },
  })),
];

/** The verbs offered in `mode`. */
export function commandActionsForMode(
  mode: PayPalEmulatorMode,
): CommandActionDef[] {
  return COMMAND_ACTION_DEFS.filter((def) => def.modes.includes(mode));
}

// ─── Interpreting what an action did ─────────────────────────────────────────

/** An in-app destination a toast can offer (structurally a ToastLink). */
export interface CommandOutcomeLink {
  href: string;
  label?: string;
}

/** The normalised verdict the palette toasts. */
export interface CommandOutcome {
  ok: boolean;
  message: string;
  link?: CommandOutcomeLink;
}

/**
 * What a Server Action handed back, tagged by result SHAPE rather than by
 * action name: the eleven verbs return only these seven shapes, so tagging by
 * shape keeps {@link commandOutcome} exhaustive without restating the action
 * union.
 */
export type CommandActionRaw =
  | { kind: "tunnel"; state: TunnelState }
  | { kind: "poller"; state: PollerState }
  | { kind: "sync"; result: SyncResult }
  | { kind: "sandbox"; result: SandboxResult }
  | { kind: "journey"; result: JourneyRunResult }
  | { kind: "catalog"; result: CatalogApplyActionResult }
  /** The action returns void — completing IS the result (loadMockData). */
  | { kind: "void" };

/** Where a fired webhook, a journey's events and a started relay all show up. */
const FEED_LINK: CommandOutcomeLink = {
  href: "/dashboard/webhooks",
  label: "View feed",
};

/**
 * What is left to say when a verb failed without words.
 *
 * Every refusal these actions can name arrives carrying its own sentence, so
 * the three fallbacks below are only ever read after a failure that stated no
 * reason. That cause is dropped from the result and logged instead, which
 * makes the terminal the only record of it (app/actions/result.ts:70-75), and
 * pointing at credentials there would send the developer back to the one
 * check the action had just passed.
 */
const MESSAGELESS_NEXT_STEP =
  "Try again, then check the terminal if it still fails.";

const MODE_SWITCH_FAILED = `PayPal Emulator could not switch to Sandbox mode, so offline data is still active. ${MESSAGELESS_NEXT_STEP}`;

/**
 * Turn a raw Server Action result into the message (and destination) the
 * palette reports.
 *
 * Every refusal string comes from the action itself — the tunnel's missing
 * binary, poll mode's "online-only", a missing credential — because only
 * the action knows why it said no. This function never invents a reason; it
 * supplies wording only for the paths that carry no message of their own.
 */
export function commandOutcome(
  def: CommandActionDef,
  raw: CommandActionRaw,
): CommandOutcome {
  switch (raw.kind) {
    case "tunnel": {
      // Stopping has nothing to fail at: the state is reset either way.
      if (def.action === "stopTunnel") {
        return { ok: true, message: "Webhook tunnel stopped." };
      }
      const { state } = raw;
      if (state.error) return { ok: false, message: state.error };
      if (state.active) {
        // Up, but PayPal refused the webhook registration: no event will
        // arrive, so this must not read as a clean success.
        return state.webhookError
          ? { ok: false, message: state.webhookError }
          : { ok: true, message: "Webhook tunnel enabled.", link: FEED_LINK };
      }
      if (state.reconnecting) {
        return { ok: true, message: "Webhook tunnel reconnecting…" };
      }
      return {
        ok: false,
        message: `PayPal Emulator could not start the webhook tunnel, so incoming PayPal events will not reach your app. ${MESSAGELESS_NEXT_STEP}`,
      };
    }
    case "poller": {
      if (def.action === "stopPollingAction") {
        return { ok: true, message: "Poll-mode relay stopped." };
      }
      const { state } = raw;
      if (state.lastError) return { ok: false, message: state.lastError };
      return state.active
        ? { ok: true, message: "Poll-mode relay started.", link: FEED_LINK }
        : {
            ok: false,
            message: `PayPal Emulator could not start poll mode, so PayPal events will not be relayed to your app. ${MESSAGELESS_NEXT_STEP}`,
          };
    }
    case "sync": {
      const { result } = raw;
      const syncing = def.action === "syncAll";
      if (!result.success) {
        return {
          ok: false,
          message:
            result.error ||
            (syncing
              ? SYNC_FAILED
              : def.id === "snapshot-enter"
                ? `PayPal Emulator could not open the ${SNAPSHOT_LABEL.toLowerCase()}. ${MESSAGELESS_NEXT_STEP}`
                : MODE_SWITCH_FAILED),
        };
      }
      // A sync that lost a data type must not read as a clean success, for
      // the same reason the tunnel case above does not: the other types
      // landed, and the gap stays invisible until a dashboard turns up empty.
      if (result.failures && result.failures.length > 0) {
        return { ok: false, message: describeSyncPartial(result.failures) };
      }
      if (syncing) return { ok: true, message: "Synced real PayPal data." };
      if (def.id === "snapshot-enter") {
        return {
          ok: true,
          message: `Opened the ${SNAPSHOT_LABEL.toLowerCase()}. PayPal Emulator makes no PayPal calls until you click ${LEAVE_SNAPSHOT_ACTION}.`,
        };
      }
      if (def.id === "snapshot-leave") {
        return {
          ok: true,
          message: "Back on PayPal's sandbox. Nothing was synced.",
        };
      }
      return { ok: true, message: "Switched to Sandbox mode." };
    }
    case "sandbox": {
      const { result } = raw;
      if (def.action === "sandboxCreateOrder") {
        if (!result.success) {
          return {
            ok: false,
            message:
              result.error ||
              "PayPal Emulator could not create the order, so nothing was added. Open Test Lab to check the request, then try again.",
          };
        }
        const orderId = result.meta?.orderId;
        return {
          ok: true,
          message: orderId ? `Order created: ${orderId}` : "Order created.",
          ...(orderId
            ? {
                link: {
                  href: `/dashboard/payments/${encodeURIComponent(orderId)}`,
                  label: "View order",
                },
              }
            : {}),
        };
      }
      const eventType =
        def.params?.kind === "fireEvent" ? def.params.eventType : "the event";
      return result.success
        ? { ok: true, message: `Fired ${eventType}.`, link: FEED_LINK }
        : {
            ok: false,
            message:
              result.error ||
              `PayPal Emulator could not fire ${eventType}, so your app may not have received it. Check the forward target in Settings and your handler, then try again.`,
          };
    }
    case "journey": {
      const { result } = raw;
      return result.success
        ? {
            ok: true,
            message: `Journey complete: ${result.steps.length} steps.`,
            link: FEED_LINK,
          }
        : { ok: false, message: result.error || SCENARIO_STOPPED };
    }
    case "catalog": {
      const { result } = raw;
      if (!result.success) {
        return {
          ok: false,
          message:
            result.error ||
            "PayPal Emulator could not apply the catalog, so this environment may still differ from the file. Review the Catalog page, then try again.",
        };
      }
      // A blocked apply resolves success:true having written nothing — that is
      // a refusal, and must never read as a reconciliation (the same rule the
      // MCP catalog_apply tool enforces).
      if (result.blocked) {
        return {
          ok: false,
          message: "Catalog apply blocked by immutable changes.",
        };
      }
      return {
        ok: true,
        message: `Catalog applied: ${result.applied?.length ?? 0} change(s).`,
        link: { href: "/dashboard/catalog", label: "View catalog" },
      };
    }
    case "void": {
      return {
        ok: true,
        message:
          def.id === "sample-reload"
            ? "Sample data reloaded."
            : "Switched to offline mode.",
      };
    }
  }
}

/**
 * Seed a fire-event with a real record, so the developer's handler can look up
 * something it already stored — the "preseeded resource" the Sandbox page's
 * picker supplies, chosen here from the search index by event family.
 *
 * Returns undefined when the index holds nothing of that family; the emulator
 * then builds a synthetic resource rather than the action failing.
 */
export function resourceForEvent(
  eventType: string,
  records: readonly SearchItem[],
): SandboxResource | undefined {
  // Subscription events describe a subscriber; everything else an order.
  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    const subscriber = records.find((r) => r.type === "subscriber");
    return subscriber ? { id: subscriber.id, type: "subscription" } : undefined;
  }
  const payment = records.find(
    (r) => r.type === "order" || r.type === "transaction",
  );
  return payment ? { id: payment.id, type: "order" } : undefined;
}
