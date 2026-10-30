/**
 * The MCP tool catalogue — one entry per PayPal Emulator capability an agent can drive.
 *
 * Every handler is a thin wrapper over the SAME functions the dashboard uses:
 * reads go through lib/paypal (the local mirror + sample fallback), and
 * mutations/relay/mode go through the Server Actions in app/actions. So the MCP
 * and the UI operate on one shared runtime and one mode — whatever the dashboard
 * shows, the agent sees, and vice versa (see app/docs/mcp).
 *
 * Handlers import their dependencies lazily (`await import`) so that merely
 * loading this registry — to advertise tools/list — pulls in no Next.js server
 * internals or database code. That keeps the protocol layer unit-testable and
 * the route lean; the heavy modules load only when a tool is actually called.
 * An eslint rule (eslint.config.mjs) enforces the lazy convention.
 *
 * Failures surface honestly: PayPal Emulator's actions resolve with {success:false} on
 * error, so every mutating handler routes the result through `unwrap` (or the
 * tunnel/poller equivalents) to turn a failed action into an isError result.
 *
 * Safety: nothing here can escalate PayPal Emulator into sandbox it isn't already
 * configured for. `set_mode`/`sync` need a stored sandbox profile, and both
 * are refused server-side without one (app/actions/sync.ts) with the same
 * message a browser gets.
 * Production PayPal is not reachable by any tool call: a process configured
 * for it never starts (lib/env-flags.ts assertNoLiveIntent).
 */

import type { McpTool } from "@/lib/mcp/server";
import type { StoredPayment } from "@/types";
import { SYNC_DATA_TYPES } from "@/lib/sync-data-types";
import {
  RESET_BACKUPS_KEPT,
  RESET_CATEGORIES,
  RESET_KEEPS,
  RESET_SEEDS,
} from "@/lib/data-reset";
import {
  reqStr,
  reqEnum,
  reqMoney,
  optCurrency,
  optAmount,
  limitArg,
  unwrap,
  tunnelOrThrow,
  pollerOrThrow,
  MONEY_RE,
} from "@/lib/mcp/validate";
import { CURRENCY_CODE } from "@/lib/money";
import { DELIVERY_MODE_NAMES, FIRE_RESOURCE_TYPES } from "@/lib/mock-fire";

// ─── Schema helpers ────────────────────────────────────────────────────────────
//
// Every constraint advertised here is one the tools/call path actually
// enforces: `additionalProperties: false` via rejectUnknownArgs (lib/mcp/
// server), and the per-argument bounds/patterns via lib/mcp/validate. An
// advertised constraint the server ignores is worse than none — the agent
// builds its call from this schema and trusts it.

const NO_ARGS: Record<string, unknown> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

function object(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

/** `limit` as limitArg reads it: below 1 or absent → 50, above max → clamped. */
const limitProp = (max = 500) => ({
  limit: {
    type: "number",
    minimum: 1,
    maximum: max,
    default: 50,
    description: `Maximum rows to return (default 50, max ${max}).`,
  },
});

/**
 * Build a tool that takes a single id argument. The arg name is written once
 * (schema + required + reqStr), and the action result is unwrapped.
 */
function idTool(
  name: string,
  description: string,
  argKey: string,
  run: (id: string) => Promise<{ success: boolean; error?: string }>,
): McpTool {
  return {
    name,
    description,
    inputSchema: object({ [argKey]: { type: "string" } }, [argKey]),
    handler: async (args) => unwrap(await run(reqStr(args, argKey))),
  };
}

/**
 * What an agent is told when the emulator refused and its body carried no
 * reason.
 *
 * The refusal it normally carries is PayPal's own, and the only path that
 * reaches this is `create_invoice`, so the refusal is whatever
 * `handleCreateInvoice` can raise: `validate(invoiceBodyDetails(body))` at
 * lib/emulator/handlers/invoicing.ts:294, which answers 422 with a detail on
 * `/detail/currency_code`, `/items`, `/primary_recipients` or
 * `/primary_recipients/0/billing_info/email_address` (:209-241).
 * `errorBodyMessage` quotes that detail ahead of this sentence, and this
 * sentence is only what is left when the body carried none.
 *
 * Round 1 (4046468046) reworded the sentence for the create path and left
 * this comment citing INVOICE_NOT_SENDABLE, which is `handleSendInvoice`'s
 * (invoicing.ts:474-478) and reaches an agent through `unwrap`, never here
 * (#495 review, 4046799932).
 */
const EMULATOR_REFUSED =
  "The local emulator refused to create that invoice and gave no reason. " +
  "Check the amount and the recipient, then call again.";

/**
 * The body of an emulator response, or its error as a thrown Error.
 *
 * A tool that drives an emulator handler directly (rather than a Server
 * Action) gets a PayPal-shaped response, not an ActionResult, and an agent
 * must not read a 422 refusal as a success, so the refusal is raised with
 * PayPal's own wording.
 *
 * The read was this file's own copy of the same four-line chain six other
 * call sites had, and it was the last one still on `??`, which passed an
 * empty `description` through and raised an Error with nothing in it (#431).
 */
async function emulatorResult(response: {
  status: number;
  body: unknown;
}): Promise<unknown> {
  if (response.status < 400) return response.body;
  // Lazy, like every other dependency in this file: the tool registry has to
  // load without a database or a Next server (the allowlist in
  // eslint.config.mjs), and a refusal is the only path that reads this.
  const { errorBodyMessage } = await import("@/lib/paypal-errors");
  throw new Error(errorBodyMessage(response.body, EMULATOR_REFUSED));
}

/**
 * What every buyer-approval tool answers outside offline mode. Approval is
 * the buyer's step at PayPal (the create response's `approve` or
 * `payer-action` link, then a redirect to `return_url`), and in sandbox the
 * buyer is a real sandbox personal account no tool can sign in as:
 * https://developer.paypal.com/docs/api/orders/v2/#orders_create
 */
const SANDBOX_APPROVAL_REFUSAL =
  "Approval in sandbox mode is the buyer's step: open the approve link from " +
  "the create response in a browser and log in as a sandbox personal account.";

/**
 * The mode gate the three approval tools share, run before anything is read
 * or changed: the sandbox snapshot's own refusal first (the snapshot is a
 * sandbox state, so it would otherwise read as the sandbox refusal), then
 * the sandbox refusal. `what` is the snapshot sentence's subject.
 */
async function refuseApprovalOutsideOffline(what: string): Promise<void> {
  const { sandboxSnapshotActive } = await import("@/lib/state-store");
  if (sandboxSnapshotActive()) {
    const { snapshotRefusal } = await import("@/lib/mode-copy");
    throw new Error(snapshotRefusal(what));
  }
  const { isOffline } = await import("@/lib/env");
  if (!(await isOffline())) throw new Error(SANDBOX_APPROVAL_REFUSAL);
}

/**
 * `approve_order` and `approve_subscription`: the buyer's approval, through
 * the approval page's own Server Action (app/actions/approval.ts), so the
 * page and the agent run one code path and get one return query. The two
 * tools differ in the id they take: an `I-` id is a subscription, the test
 * the approve handler routes on, and the wrong kind is refused before
 * anything runs, naming the tool that takes it.
 */
function approvalTool(
  name: string,
  description: string,
  argKey: "orderId" | "subscriptionId",
): McpTool {
  const wantsSubscription = argKey === "subscriptionId";
  return {
    name,
    description,
    inputSchema: object({ [argKey]: { type: "string" } }, [argKey]),
    handler: async (args) => {
      const id = reqStr(args, argKey);
      if (id.startsWith("I-") !== wantsSubscription) {
        throw new Error(
          wantsSubscription
            ? "subscriptionId is an order id: call approve_order."
            : "orderId is a subscription id: call approve_subscription.",
        );
      }
      await refuseApprovalOutsideOffline(
        wantsSubscription ? "Approving a subscription" : "Approving an order",
      );
      const { approveOrderAction } = await import("@/app/actions/approval");
      const result = unwrap(await approveOrderAction(id));
      return {
        message: result.message ?? null,
        // What the buyer's browser is sent to next, with PayPal's return
        // query (lib/approval-redirect.ts); null when the create named none.
        returnUrl: result.returnUrl ?? null,
        ...(result.ignoredReturnUrl
          ? { ignoredReturnUrl: result.ignoredReturnUrl }
          : {}),
      };
    },
  };
}

// ─── Registry ──────────────────────────────────────────────────────────────────

export const TOOLS: McpTool[] = [
  // ── Status & reads ──────────────────────────────────────────────────────────
  {
    name: "get_status",
    description:
      "PayPal Emulator's current mode (offline/sandbox), whether it is showing the " +
      "sandbox snapshot (the active sandbox app's last-synced data with every " +
      "PayPal call and every write refused), which sandbox profile it is " +
      "authenticating as, the webhook forward URL, and whether the tunnel or " +
      "poller is running. Call this first to understand what data reads will " +
      "reflect.",
    inputSchema: NO_ARGS,
    handler: async () => {
      const env = await import("@/lib/env");
      const { listProfileSummaries } =
        await import("@/lib/credential-profiles");
      const { getTunnelState } = await import("@/lib/tunnel");
      const { getPollerState } = await import("@/lib/poller");
      const { sandboxSnapshotActive } = await import("@/lib/state-store");
      const mode = await env.getMode();
      const profiles = await listProfileSummaries();
      const active = profiles.find((p) => p.active) ?? null;
      const tunnel = getTunnelState();
      const poller = getPollerState();
      return {
        mode,
        offline: mode === "offline",
        // The sandbox snapshot (#292): mode stays "sandbox" because the rows
        // are the sandbox's, and this says every mutating tool will refuse.
        snapshot: sandboxSnapshotActive(),
        // The active profile's LABEL, not an environment value: "which
        // sandbox app am I acting as" is the question an agent actually has,
        // and two sandbox apps are indistinguishable from the mode alone.
        // null means nothing is stored — the state every sandbox-only tool
        // refuses on, so an agent can see the refusal coming.
        profileCount: profiles.length,
        activeProfile: active
          ? { label: active.label, appId: active.appId }
          : null,
        forwardUrl: env.getForwardUrl() || null,
        tunnel: {
          active: tunnel.active,
          url: tunnel.url,
          // Half-failed states must be visible: tunnel up with webhook
          // registration failed (or mid-reconnect) means deliveries are NOT
          // flowing even though active is true.
          webhookError: tunnel.webhookError,
          reconnecting: tunnel.reconnecting,
        },
        polling: { active: poller.active, lastError: poller.lastError },
      };
    },
  },
  {
    name: "list_payments",
    description:
      "List payments from PayPal Emulator's local mirror, newest first. Each row is " +
      'tagged `kind`: "order" is an Orders v2 resource and carries a real ' +
      '`intent`; "transaction" is a Transaction Search reporting record, ' +
      "which has NO intent (its link to another PayPal resource, when PayPal " +
      "reports one, is paypalReferenceId + paypalReferenceType). " +
      "PROVENANCE: `source` records where PayPal Emulator got the row. `reporting` " +
      "is PayPal's own Transaction Search, and `emulator` is the offline " +
      "emulator standing in for it; `proxy` and `orders_api` are payments " +
      "PayPal Emulator observed itself, ahead of PayPal publishing them. Only the " +
      "first two are counted in the revenue and payment totals the other " +
      "tools report, so an observed row shows up here but not in " +
      "`get_dashboard_stats`. " +
      "IDS: `id` is PAYPAL EMULATOR's row key. It addresses one row in this mirror " +
      "and is not a PayPal id, so never send it to a PayPal API. A " +
      "transaction's PayPal id is `transactionId` (PayPal's transaction_id, " +
      "not necessarily a capture id); an order's PayPal id is its `id`. " +
      "PayPal documents that a transaction ID is not unique in the reporting " +
      "system, so several rows can share one. `eventCode` " +
      "(transaction_event_code) is what tells them apart. " +
      "Offline (or before a sync) these are the sample dataset; after a sync " +
      "they are your real sandbox transactions. Run `sync` first for " +
      "authoritative sandbox data.",
    inputSchema: object(limitProp()),
    // Annotated StoredPayment[], not left to inference: the description above
    // advertises `source`, and the row goes to the wire whole (asText in
    // lib/mcp/server JSON-stringifies whatever a handler returns). The
    // annotation is what makes a projection that drops provenance a type
    // error here rather than a silently missing field an agent then reads as
    // "reported".
    handler: async (args): Promise<StoredPayment[]> => {
      const { listPayments } = await import("@/lib/paypal");
      return listPayments(limitArg(args));
    },
  },
  {
    name: "list_subscriptions",
    description:
      "List subscribers from PayPal Emulator's local store. On sandbox, a subscriber " +
      "only appears after its BILLING.SUBSCRIPTION.* webhook has been received " +
      "(PayPal has no list-all endpoint). Start the tunnel or poller to catch them. " +
      "`status` is one of PayPal's documented subscription statuses " +
      "(APPROVAL_PENDING, APPROVED, ACTIVE, SUSPENDED, CANCELLED, EXPIRED), or " +
      "UNKNOWN when PayPal reported a status this build does not document. " +
      "UNKNOWN is never a stand-in for one of the six. " +
      "`price` is `{ amount, currency }`, or null when nothing PayPal sent " +
      "states it (no payment yet, and no plan price PayPal Emulator could read). " +
      "Null is not zero: leave it out of any total.",
    inputSchema: object(limitProp()),
    handler: async (args) => {
      const { listSubscribers } = await import("@/lib/paypal");
      return listSubscribers(limitArg(args));
    },
  },
  {
    name: "list_plans",
    description:
      "List billing plans from PayPal Emulator's local mirror. " +
      "`price` is `{ amount, currency }`, or null when the plan's REGULAR " +
      "billing cycle states no fixed price (a tiered or volume plan, or no " +
      "pricing scheme). Null is not zero: leave it out of any total.",
    inputSchema: object(limitProp()),
    handler: async (args) => {
      const { listPlans } = await import("@/lib/paypal");
      return listPlans(limitArg(args));
    },
  },
  {
    name: "list_webhook_events",
    description:
      "List webhook events PayPal Emulator has received (via tunnel/poller), newest " +
      "first: what your handler was actually delivered. Each event carries " +
      "four independent states: `status` (DELIVERED / FAILED / BLOCKED: " +
      "PayPal Emulator refused to forward it / PENDING: no forward target), " +
      "`verification` (verified | paypal-emulator-signed | polled | failed | " +
      "verification-pending | unverified), `origin` (tunnel | local | " +
      "unknown), and `processed` (true, false, or null when the event " +
      "predates PayPal Emulator tracking it: null means unknown, not 'no'). A false " +
      "`processed` may carry `processedReason` (body-not-json | no-resource " +
      "| no-subscription-id | no-price | unsupported-event-type | failed; failed " +
      "means the server log has the error under the event id). " +
      "`handlerVerification` is what PayPal Emulator saw your handler do " +
      "about the signature: `{ state, at, reason }` with state verified | " +
      "failed (its verify-webhook-signature call) | self-verified (it " +
      "fetched the signing certificate while the delivery was in flight), " +
      "or null when nothing was seen; `reason` is set only on a failed the " +
      "emulator could explain (see the x-paypal-emulator-verification-reason " +
      "codes in the webhooks docs).",
    inputSchema: object(limitProp(200)),
    handler: async (args) => {
      const { listWebhookEventsWithPayloads } = await import("@/lib/paypal");
      return listWebhookEventsWithPayloads(limitArg(args, 50, 200));
    },
  },
  {
    name: "list_webhook_endpoints",
    description:
      "List the webhook endpoints registered with the PayPal app (id + URL + " +
      "subscribed event types). The id feeds `simulate_webhook`.",
    inputSchema: NO_ARGS,
    handler: async () => {
      const { listWebhookEndpoints } = await import("@/lib/paypal");
      return listWebhookEndpoints();
    },
  },
  {
    name: "get_health",
    description:
      "Run PayPal Emulator's integration health checks against the current mode " +
      "(sandbox profile, API reachability, webhook endpoints, forward target).",
    inputSchema: NO_ARGS,
    handler: async () => {
      const { getHealthChecks } = await import("@/lib/paypal");
      return getHealthChecks();
    },
  },
  {
    name: "get_dashboard_stats",
    description:
      "Headline stats: revenue by currency, completed payments, active " +
      "subscriptions, and webhook handler acceptance over the recent real " +
      "deliveries your handler answered (`rate` null when none was: seeded " +
      "samples never count). `noAnswer` counts forwards nothing answered at " +
      "all, never as rejections.",
    inputSchema: NO_ARGS,
    handler: async () => {
      const { getDashboardStats } = await import("@/lib/paypal");
      return getDashboardStats();
    },
  },
  {
    name: "get_diagnostics",
    description:
      "The redacted diagnostic bundle, the same object the Settings page " +
      "previews and exports: PayPal Emulator's version and mode, presence flags for " +
      "every environment variable it reads (never a value), the last 20 sync " +
      "runs, the health checks, 50 API requests (method/path/status/duration/" +
      "debugId) and 50 webhook deliveries (verification/origin/forward " +
      "outcome/attempts), plus row counts per table. Allow-listed at the " +
      "source: no bodies, no headers, no credentials, no payer identity.",
    inputSchema: NO_ARGS,
    handler: async () => {
      const { collectDiagnostics } = await import("@/lib/diagnostics");
      return collectDiagnostics();
    },
  },

  // ── Sync & mode ─────────────────────────────────────────────────────────────
  {
    name: "sync",
    description:
      "Pull real PayPal data into PayPal Emulator's local mirror so reads reflect real " +
      "sandbox state. If PayPal Emulator is parked offline but a sandbox profile is " +
      "stored, this LEAVES offline mode and calls the real PayPal API. Pass " +
      "exitOffline:true to confirm. With PAYPAL_EMULATOR_OFFLINE=1 it just reseeds the " +
      "sample data; with no stored sandbox profile it refuses. Omit `type` " +
      "to sync everything, or pass one of " +
      "transactions | plans | webhook_endpoints | webhook_events. A full sync " +
      "attempts each type independently: a result carrying `failures` synced " +
      "everything except the types named there, so retry only those. One " +
      "sync runs per sandbox app at a time: a call arriving while one that " +
      "covers it is running waits for it and returns its result with " +
      "`joined: true`; any other overlapping call waits for the running one " +
      "to finish, then runs.",
    inputSchema: object({
      type: {
        type: "string",
        enum: [...SYNC_DATA_TYPES],
        description: "Optional single data type to sync; omit to sync all.",
      },
      exitOffline: {
        type: "boolean",
        description:
          "Confirm leaving offline mode to hit real PayPal (required when " +
          "PayPal Emulator is parked offline with a sandbox profile stored).",
      },
    }),
    handler: async (args) => {
      const sync = await import("@/app/actions/sync");
      const { pinnedOfflineByEnv } = await import("@/lib/env-flags");
      const { getDataSource, hasStoredCredentials } =
        await import("@/lib/state-store");

      // Refuse a surprise exit from offline-by-choice: a sandbox profile is
      // stored, offline is a choice rather than an operator pin, PayPal Emulator is
      // parked on the sample data, and the agent didn't opt in. With no
      // profile there is nothing to exit TO, so the action's own refusal
      // (the shared add-a-sandbox message) is the honest answer instead of
      // a confirmation prompt for a call that cannot succeed.
      const offlineByChoice =
        hasStoredCredentials() &&
        !pinnedOfflineByEnv() &&
        (await getDataSource()) === "mock";
      if (offlineByChoice && args.exitOffline !== true) {
        throw new Error(
          "PayPal Emulator is parked in offline mode. Syncing will leave offline and " +
            "call the real PayPal API. Pass exitOffline:true to confirm.",
        );
      }

      if (args.type !== undefined) {
        const type = reqEnum(args, "type", SYNC_DATA_TYPES);
        return unwrap(await sync.syncDataType(type, "manual"));
      }
      return unwrap(await sync.syncAll("manual"));
    },
  },
  {
    name: "set_mode",
    description:
      "Switch PayPal Emulator between 'offline' (built-in emulator + samples) and " +
      "'sandbox' (a stored sandbox profile's credentials). Non-destructive. " +
      "Switching to sandbox needs at least one saved sandbox profile: " +
      "without one it refuses and tells you to add a sandbox. PayPal Emulator has no " +
      "production mode.",
    inputSchema: object(
      {
        mode: {
          type: "string",
          enum: ["offline", "sandbox"],
          description: "Target mode.",
        },
      },
      ["mode"],
    ),
    handler: async (args) => {
      const mode = reqEnum(args, "mode", ["offline", "sandbox"] as const);
      const sync = await import("@/app/actions/sync");
      if (mode === "offline") {
        await sync.loadMockData();
        return { success: true, mode: "offline" };
      }
      return unwrap(await sync.switchToSandbox());
    },
  },
  {
    name: "reset_data",
    description:
      "Delete the current environment's data (the one get_status " +
      `names): ${Object.values(RESET_CATEGORIES).join(", ")}. It keeps ` +
      `${RESET_KEEPS.join(", ")}. Before deleting, it writes a backup copy ` +
      "of the environment's database as a .bak file in the data directory " +
      `and keeps the ${RESET_BACKUPS_KEPT} newest. Offline, seed 'samples' ` +
      "(the default) reloads the sample dataset and 'none' leaves the store " +
      "empty until the next plain reset or Reload samples; a sandbox reset " +
      "never seeds. Refused while the sandbox snapshot is showing. Same " +
      "report as POST /api/paypal-emulator/reset.",
    inputSchema: object({
      seed: {
        type: "string",
        enum: [...RESET_SEEDS],
        description:
          "What an offline store holds afterwards: 'samples' (default) or 'none'.",
      },
    }),
    handler: async (args) => {
      const seed =
        args.seed === undefined
          ? undefined
          : reqEnum(args, "seed", RESET_SEEDS);
      const { resetAllData } = await import("@/app/actions/reset");
      return unwrap(await resetAllData({ seed }));
    },
  },

  // ── Webhook relay (tunnel / poller) ─────────────────────────────────────────
  {
    name: "start_tunnel",
    description:
      "Start the Cloudflare Quick Tunnel and auto-register its webhook with " +
      "PayPal, so real deliveries reach your handler. Needs the cloudflared " +
      "binary (npm run tunnel:install). Stops poll mode if running.",
    inputSchema: NO_ARGS,
    handler: async () =>
      tunnelOrThrow(await (await import("@/app/actions/tunnel")).startTunnel()),
  },
  {
    name: "stop_tunnel",
    description: "Stop the tunnel and remove its registered PayPal webhook.",
    inputSchema: NO_ARGS,
    handler: async () => (await import("@/app/actions/tunnel")).stopTunnel(),
  },
  {
    name: "start_polling",
    description:
      "Start poll-mode webhook relay (no tunnel): PayPal Emulator pulls new events from " +
      "PayPal every few seconds and forwards them. Stops the tunnel if running.",
    inputSchema: NO_ARGS,
    handler: async () =>
      pollerOrThrow(
        await (await import("@/app/actions/poller")).startPollingAction(),
      ),
  },
  {
    name: "stop_polling",
    description: "Stop poll-mode webhook relay.",
    inputSchema: NO_ARGS,
    handler: async () =>
      (await import("@/app/actions/poller")).stopPollingAction(),
  },

  // ── Sandbox mutations (Orders v2) ───────────────────────────────────────────
  {
    name: "create_order",
    description:
      "Create an order (POST /v2/checkout/orders) against the current mode: " +
      "the emulator offline, real sandbox when connected.",
    inputSchema: object(
      {
        amount: {
          type: "string",
          // reqMoney also rejects a zero total, which `pattern` alone can't
          // express — hence the "> 0" in the description.
          pattern: MONEY_RE.source,
          description:
            'Order amount as a string, e.g. "9.99". Greater than 0, at most ' +
            "2 decimals.",
        },
        currency: {
          type: "string",
          pattern: CURRENCY_CODE.source,
          default: "USD",
          description: "3-letter upper-case ISO currency (default USD).",
        },
        intent: {
          type: "string",
          enum: ["CAPTURE", "AUTHORIZE"],
          default: "CAPTURE",
          description: "Payment intent (default CAPTURE).",
        },
      },
      ["amount"],
    ),
    handler: async (args) => {
      const { sandboxCreateOrder } = await import("@/app/actions/sandbox");
      const amount = reqMoney(args, "amount");
      const currency = optCurrency(args, "currency", "USD");
      const intent =
        args.intent === undefined
          ? "CAPTURE"
          : reqEnum(args, "intent", ["CAPTURE", "AUTHORIZE"] as const);
      return unwrap(await sandboxCreateOrder(amount, currency, intent));
    },
  },
  idTool(
    "capture_order",
    "Capture an approved CAPTURE-intent order.",
    "orderId",
    async (id) =>
      (await import("@/app/actions/sandbox")).sandboxCaptureOrder(id),
  ),
  approvalTool(
    "approve_order",
    "Offline only. Stand in for the buyer approving an order at PayPal, so " +
      "capture_order or authorize_order works next. Returns the emulator's " +
      "message and `returnUrl`: the order's return_url with ?token=<id>&" +
      "PayerID=MOCKPAYER123 appended, the redirect your app's return handler " +
      "receives (null when the create named no return_url). An already " +
      "approved or completed order changes nothing and says so. In sandbox " +
      "mode a real buyer approves at the order's approve link instead.",
    "orderId",
  ),
  approvalTool(
    "approve_subscription",
    "Offline only. Stand in for the buyer approving a subscription (I-…): " +
      "it becomes ACTIVE and BILLING.SUBSCRIPTION.ACTIVATED fires, or it " +
      "parks in APPROVED with no webhook when its start_time is in the " +
      "future. Also approves a pending plan change (revise). Returns the " +
      "emulator's message and `returnUrl`: the return_url with " +
      "subscription_id, ba_token and token appended, or null.",
    "subscriptionId",
  ),
  {
    name: "cancel_approval",
    description:
      "Offline only, and changes nothing. Stand in for the buyer clicking " +
      "Cancel at checkout for an order or a subscription (I-…) that awaits " +
      "approval: returns `{ changed: false, status, cancelUrl, message }`, " +
      "where `status` is what the Orders or Subscriptions API reports " +
      "(CREATED or PAYER_ACTION_REQUIRED for an unapproved order), and " +
      "`cancelUrl` is the create's cancel_url with PayPal's query " +
      "appended (?token=<id> for an order), the redirect your app's cancel " +
      "handler receives, or null when none was sent. PayPal Emulator never " +
      "requests that URL. Refused when nothing awaits approval.",
    inputSchema: object(
      {
        token: {
          type: "string",
          description: "The order id, or the subscription id (I-…).",
        },
      },
      ["token"],
    ),
    handler: async (args) => {
      const token = reqStr(args, "token");
      await refuseApprovalOutsideOffline("Canceling an approval");
      const { cancelApproval } =
        await import("@/lib/emulator/handlers/approve");
      const result = await cancelApproval(token);
      if (!result.ok) throw new Error(result.error);
      return result.answer;
    },
  },
  idTool(
    "authorize_order",
    "Authorize an approved AUTHORIZE-intent order (reserve funds).",
    "orderId",
    async (id) =>
      (await import("@/app/actions/sandbox")).sandboxAuthorizeOrder(id),
  ),
  idTool(
    "capture_authorization",
    "Capture a previously-created authorization (move the funds).",
    "authorizationId",
    async (id) =>
      (await import("@/app/actions/sandbox")).sandboxCaptureAuthorization(id),
  ),
  idTool(
    "void_authorization",
    "Void an authorization (release the reserved funds).",
    "authorizationId",
    async (id) =>
      (await import("@/app/actions/sandbox")).sandboxVoidAuthorization(id),
  ),
  {
    name: "refund_order",
    description:
      "Offline only. Refunds a captured payment in the local emulator, fully " +
      "or (with `amount`) partially. Pass the Orders v2 id of an order " +
      "already in PayPal Emulator's store. The capture id is derived from the order " +
      "id by the emulator, so this never runs against real PayPal; refund a " +
      "real payment from your PayPal account. A Transaction Search reporting " +
      "row is refused too: it has no order lifecycle to advance, and its " +
      "transactionId is not necessarily a capture id.",
    inputSchema: object(
      {
        orderId: { type: "string" },
        amount: {
          type: "number",
          // optAmount rejects 0 and negatives outright — a refund of nothing
          // is a mistake, not a full refund.
          exclusiveMinimum: 0,
          description:
            "Partial refund amount, greater than 0 with at most 2 decimals; " +
            "omit for a full refund.",
        },
      },
      ["orderId"],
    ),
    handler: async (args) => {
      const { refundOrderAction } = await import("@/app/actions/order");
      // Present-but-invalid amount must NOT silently become a full refund.
      const amount = optAmount(args, "amount");
      return unwrap(await refundOrderAction(reqStr(args, "orderId"), amount));
    },
  },

  // ── Sandbox mutations (Subscriptions v1) ────────────────────────────────────
  {
    name: "create_subscription",
    description:
      "Create a subscription against an existing plan (POST " +
      "/v1/billing/subscriptions).",
    inputSchema: object(
      {
        planId: { type: "string" },
        email: {
          type: "string",
          format: "email",
          description: "Subscriber email address.",
        },
        givenName: { type: "string" },
        surname: { type: "string" },
      },
      ["planId", "email", "givenName", "surname"],
    ),
    handler: async (args) => {
      const { sandboxCreateSubscription } =
        await import("@/app/actions/sandbox");
      return unwrap(
        await sandboxCreateSubscription(
          reqStr(args, "planId"),
          reqStr(args, "email"),
          reqStr(args, "givenName"),
          reqStr(args, "surname"),
        ),
      );
    },
  },
  {
    name: "subscription_action",
    description:
      "Change a subscription's lifecycle: suspend | cancel | activate " +
      "(reactivate a suspended one). PayPal's status guards apply: suspend " +
      "needs ACTIVE, activate needs SUSPENDED, cancel accepts " +
      "APPROVAL_PENDING / APPROVED / ACTIVE / SUSPENDED, and CANCELLED or " +
      "EXPIRED accept nothing (422 SUBSCRIPTION_STATUS_INVALID).",
    inputSchema: object(
      {
        subscriptionId: { type: "string" },
        action: { type: "string", enum: ["suspend", "cancel", "activate"] },
      },
      ["subscriptionId", "action"],
    ),
    handler: async (args) => {
      const id = reqStr(args, "subscriptionId");
      const action = reqEnum(args, "action", [
        "suspend",
        "cancel",
        "activate",
      ] as const);
      const subs = await import("@/app/actions/subscription");
      const run =
        action === "suspend"
          ? subs.suspendSubscriber
          : action === "cancel"
            ? subs.cancelSubscriber
            : subs.reactivateSubscriber;
      return unwrap(await run(id));
    },
  },

  // ── Webhook simulation ──────────────────────────────────────────────────────
  {
    name: "simulate_webhook",
    description:
      "Sandbox only. Ask PayPal to deliver a simulated webhook event to a " +
      "registered endpoint (POST /v1/notifications/simulate-event). Get a " +
      "`webhookId` from `list_webhook_endpoints`. Offline, use `fire_mock_webhook`.",
    inputSchema: object(
      {
        webhookId: { type: "string" },
        eventType: {
          type: "string",
          description: "e.g. PAYMENT.CAPTURE.COMPLETED",
        },
      },
      ["webhookId", "eventType"],
    ),
    handler: async (args) => {
      const { sandboxSimulateWebhook } = await import("@/app/actions/sandbox");
      return unwrap(
        await sandboxSimulateWebhook(
          reqStr(args, "webhookId"),
          reqStr(args, "eventType"),
        ),
      );
    },
  },
  {
    name: "fire_mock_webhook",
    description:
      "Deliver a PayPal Emulator-signed webhook event straight to the forward target " +
      "(set in PayPal Emulator's Settings, or by PAYPAL_EMULATOR_FORWARD_URL): no tunnel, no " +
      "PayPal account. Works offline. Needs a forward target set. Optional " +
      "`resource` names a stored order or subscription by id: the payload " +
      "carries its amount, currency and customer, and its stored state moves " +
      "as the event says. Optional `delivery` makes it arrive the way PayPal " +
      "sometimes does (twice, out of order, late) or as a fault case. Same " +
      "path as POST /api/paypal-emulator/webhooks/fire.",
    inputSchema: object(
      {
        eventType: {
          type: "string",
          description: "e.g. PAYMENT.CAPTURE.COMPLETED",
        },
        resource: {
          type: "object",
          properties: {
            id: { type: "string", description: "e.g. an order id" },
            type: { type: "string", enum: [...FIRE_RESOURCE_TYPES] },
          },
          required: ["id", "type"],
          additionalProperties: false,
        },
        delivery: {
          type: "object",
          properties: {
            mode: { type: "string", enum: DELIVERY_MODE_NAMES },
            secondEventType: {
              type: "string",
              description:
                "out-of-order only: the event that happened second and is delivered first.",
            },
            delaySeconds: {
              type: "number",
              description: "delayed only: seconds to hold the delivery back.",
            },
            timeoutSeconds: {
              type: "number",
              description:
                "receiver-timeout only: seconds to wait for your app's answer.",
            },
          },
          required: ["mode"],
          additionalProperties: false,
        },
      },
      ["eventType"],
    ),
    handler: async (args) => {
      const { parseFireRequest, resolveFireResource } =
        await import("@/lib/webhook-fire");
      const parsed = parseFireRequest(args);
      if (!parsed.ok) throw new Error(parsed.message);
      const { eventType, resource, delivery } = parsed.request;
      const { sandboxFireMockWebhook } = await import("@/app/actions/sandbox");
      return unwrap(
        await sandboxFireMockWebhook(
          eventType,
          resource ? await resolveFireResource(resource) : undefined,
          delivery,
        ),
      );
    },
  },

  // ── Invoicing v2 ────────────────────────────────────────────────────────────
  {
    name: "list_invoices",
    description:
      "List invoices from PayPal Emulator's emulated Invoicing v2 store, newest " +
      "first. Each row carries its PayPal `id` (INV2-…), the merchant-facing " +
      "`number`, the `status` (DRAFT | SENT | PARTIALLY_PAID | PAID | " +
      "CANCELLED), the total, and how much has been paid. Read " +
      "`amount - paidAmount` for what is still owed. Offline only: PayPal Emulator " +
      "does not mirror PayPal's Invoicing API.",
    inputSchema: object(limitProp()),
    handler: async (args) => {
      const { getInvoices } = await import("@/lib/invoice-store");
      return getInvoices(limitArg(args));
    },
  },
  {
    name: "create_invoice",
    description:
      "Create a DRAFT invoice against the emulator (POST " +
      "/v2/invoicing/invoices) and fire INVOICING.INVOICE.CREATED. A draft " +
      "is not billed to anybody until `send_invoice`. Offline only.",
    inputSchema: object(
      {
        recipientEmail: {
          type: "string",
          format: "email",
          description: "Who the invoice is billed to.",
        },
        itemName: { type: "string", description: "The single line item." },
        amount: {
          type: "string",
          pattern: MONEY_RE.source,
          description:
            'Unit amount as a string, e.g. "480.00". Greater than 0, at ' +
            "most 2 decimals.",
        },
        currency: {
          type: "string",
          pattern: CURRENCY_CODE.source,
          default: "USD",
          description: "3-letter upper-case ISO currency (default USD).",
        },
      },
      ["recipientEmail", "itemName", "amount"],
    ),
    handler: async (args) => {
      // The one tool that drives an emulator handler for a WRITE without a
      // Server Action in between, so the invoice actions' gates have to be
      // asked here: the handler writes through whichever database is
      // current, and outside the emulator that is the sandbox app's own file.
      // The snapshot's refusal (#292) first, because it names the one way
      // out of that state; then the actions' offline-only refusal (#668),
      // because PayPal Emulator's sync does not mirror PayPal's Invoicing API and an
      // emulator draft in that file is an invoice PayPal never held.
      const { sandboxSnapshotActive } = await import("@/lib/state-store");
      if (sandboxSnapshotActive()) {
        const { snapshotRefusal } = await import("@/lib/mode-copy");
        throw new Error(snapshotRefusal("Creating an invoice"));
      }
      const { isOffline } = await import("@/lib/env");
      if (!(await isOffline())) {
        const { INVOICE_OFFLINE_ONLY } = await import("@/lib/mode-copy");
        throw new Error(INVOICE_OFFLINE_ONLY);
      }
      const { handleCreateInvoice } =
        await import("@/lib/emulator/handlers/invoicing");
      const { recordedEmulatorCall } = await import("@/lib/api-log-record");
      const amount = reqMoney(args, "amount");
      const currency = optCurrency(args, "currency", "USD");
      const draft = {
        detail: { currency_code: currency },
        primary_recipients: [
          { billing_info: { email_address: reqStr(args, "recipientEmail") } },
        ],
        items: [
          {
            name: reqStr(args, "itemName"),
            quantity: "1",
            unit_amount: { currency_code: currency, value: amount },
          },
        ],
      };
      // Recorded as the POST it stands in for, as an MCP tool's call
      // (lib/call-origin.ts): no Server Action and no HTTP in between, so
      // this is the one place the write passes through (#1239).
      return emulatorResult(
        await recordedEmulatorCall(
          { method: "POST", path: "/v2/invoicing/invoices", body: draft },
          () => handleCreateInvoice(draft),
        ),
      );
    },
  },
  idTool(
    "send_invoice",
    "Send a DRAFT invoice to its recipient (DRAFT → SENT). Offline only.",
    "invoiceId",
    async (id) => (await import("@/app/actions/invoice")).sendInvoiceAction(id),
  ),
  idTool(
    "pay_invoice",
    "Record the whole remaining balance of a sent invoice as paid " +
      "(→ PAID) and fire INVOICING.INVOICE.PAID. Offline only.",
    "invoiceId",
    async (id) =>
      (await import("@/app/actions/invoice")).recordInvoicePaymentAction(id),
  ),
  idTool(
    "cancel_invoice",
    "Cancel a sent invoice (→ CANCELLED) and fire " +
      "INVOICING.INVOICE.CANCELLED. Offline only.",
    "invoiceId",
    async (id) =>
      (await import("@/app/actions/invoice")).cancelInvoiceAction(id),
  ),

  // ── Payouts v1 ──────────────────────────────────────────────────────────────
  {
    name: "list_payouts",
    description:
      "List emulated payout batches, newest first, each with its items. A " +
      "batch `status` is PENDING | PROCESSING | SUCCESS | DENIED; an item's " +
      "is PENDING | SUCCESS | FAILED | BLOCKED | UNCLAIMED | RETURNED. A " +
      "SUCCESS batch can still hold failed or unclaimed items. Read the " +
      "items, never the batch status alone. Offline only.",
    inputSchema: object(limitProp()),
    handler: async (args) => {
      const { getPayoutBatches } = await import("@/lib/payout-store");
      return getPayoutBatches(limitArg(args));
    },
  },
  idTool(
    "process_payout_batch",
    "Advance a PENDING payout batch to PROCESSING, or to DENIED when a " +
      "magic amount (.19) says PayPal's checks refuse it. Fires the matching " +
      "PAYMENT.PAYOUTSBATCH.* event. Offline only.",
    "batchId",
    async (id) =>
      (await import("@/app/actions/payout")).processPayoutBatchAction(id),
  ),
  idTool(
    "complete_payout_batch",
    "Settle every item of a PROCESSING batch: each item's own outcome is " +
      "selected by its amount and fires its own PAYMENT.PAYOUTS-ITEM.* event. " +
      "Then close the batch with PAYMENT.PAYOUTSBATCH.SUCCESS. Offline only.",
    "batchId",
    async (id) =>
      (await import("@/app/actions/payout")).completePayoutBatchAction(id),
  ),
  idTool(
    "cancel_payout_item",
    "Cancel an UNCLAIMED payout item; it becomes RETURNED and the money " +
      "comes back to you. Offline only.",
    "payoutItemId",
    async (id) =>
      (await import("@/app/actions/payout")).cancelPayoutItemAction(id),
  ),

  // ── Catalog-as-code ─────────────────────────────────────────────────────────
  {
    name: "catalog_status",
    description:
      "Dry-run the committed paypal.catalog.ts against the current environment: " +
      "what would change, whether there's drift, and whether anything is blocked.",
    inputSchema: NO_ARGS,
    handler: async () => {
      const { planCatalog } = await import("@/lib/catalog/apply");
      const { summarizeDiff } = await import("@/lib/catalog/present");
      const { mode, diff } = await planCatalog();
      // Same projection the /api/catalog route answers with, so an agent and
      // the CLI read identical fields.
      return { mode, ...summarizeDiff(diff) };
    },
  },
  {
    name: "catalog_apply",
    description:
      "Reconcile the current environment to the committed catalog (create/update " +
      "products and plans). Immutable changes are refused, not forced.",
    inputSchema: NO_ARGS,
    handler: async () => {
      const result = unwrap(
        await (await import("@/app/actions/catalog")).applyCatalogAction(),
      );
      // A blocked apply resolves success:true with nothing written — that is
      // a refusal, not a reconciliation, and must not read as success.
      if (result.blocked) {
        throw new Error(
          "Catalog apply refused: blocked by immutable changes. Nothing " +
            "was written. Run catalog_status to see what is blocked.",
        );
      }
      return result;
    },
  },
];
