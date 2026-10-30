/**
 * The words PayPal Emulator uses for its two API targets, and for the controls that
 * move between them. ONE definition each, because the sidebar, the header
 * chips, the data-source strip, the Server Actions that refuse a switch and
 * the docs all render the same sentences. A sentence that more than one
 * surface prints and that belongs to no single one of them lives here too:
 * see DEV_SERVER_NEXT_STEP.
 *
 * Client-safe on purpose — no `server-only` fence, nothing from
 * `process.env` — so a Client Component and a Server Action share them.
 *
 * The IDENTIFIERS are untouched: `offline` / `sandbox` are still the mode
 * strings, `mock` / `real` the persisted data source. This module is the
 * presentation layer for those values and nothing else.
 */

import type { SyncDataType, SyncTypeFailure } from "@/lib/sync-data-types";

/**
 * PayPal Emulator's two operating modes. Defined here rather than in lib/env.ts, which
 * is `server-only` and so cannot be the shared home; env.ts re-exports it.
 *
 *   offline — every PayPal call is answered by the built-in emulator.
 *   sandbox — calls go to PayPal's sandbox as the active credential profile.
 *
 * There is no third mode: live intent is refused at boot (lib/env-flags.ts).
 */
export type PayPalEmulatorMode = "offline" | "sandbox";

/** The mode, as the developer reads it. */
export const MODE_LABEL: Record<PayPalEmulatorMode, string> = {
  offline: "Local emulator",
  sandbox: "PayPal sandbox",
};

/** What the sidebar control IS — the question it answers, not its value. */
export const MODE_CONTROL_LABEL = "API target";

/** Where that control lives, for a sentence that has to send someone to it. */
export const MODE_CONTROL_LOCATION = `the ${MODE_CONTROL_LABEL} control in the sidebar`;

/** What the header's credential control IS, as its own visible label. */
export const SANDBOX_APP_LABEL = "Sandbox app";

/** The sync menu's emulator action: it LEAVES the emulator and then syncs. */
export const SWITCH_AND_SYNC_ACTION = "Switch to PayPal sandbox & sync";

/** The sync menu's action while PayPal Emulator is already on the sandbox. */
export const SYNC_SANDBOX_ACTION = "Sync sandbox data";

/** The sync menu's action when there is nothing but the emulator to refresh. */
export const RELOAD_SAMPLES_ACTION = "Reload samples";

/**
 * The sync menu's action that ends the access token PayPal keeps handing
 * this sandbox app and mints a new one (#1024). Named in the Transaction
 * Search refusal (lib/paypal-api.ts), so the sentence and the button it
 * points at cannot disagree.
 */
export const MINT_TOKEN_ACTION = "Mint a new token";

/**
 * The sync menu's words for the states it can be in. The header chip shows
 * one of these, or else `fmtRelativeTime` of the newest sync
 * (lib/format.ts). Its panel reuses two of them for the same meaning:
 * `syncing` on the sync-all button while the run is in flight, and `offline`
 * as each row's source line on the emulator. Named here so
 * e2e/support/sync-chip.ts finds the chip by the words it renders rather
 * than by its own copy of them (#995).
 */
export const SYNC_STATE_LABEL = {
  syncing: "Syncing…",
  offline: "Sample data",
  snapshot: "Snapshot",
  never: "Sync",
} as const;

/**
 * The pin, stated with the thing that has to change. Shared by the sidebar's
 * locked control, the sandbox menu, the sync menu, Settings, Health and
 * `switchToSandbox`'s refusal, so none of them can offer a click that the pin
 * would refuse.
 *
 * Its length is a layout budget, not only wording: one more wrapped line in
 * the sidebar's API target card pushes the rail's Accounts link out of the
 * nav's visible area (so Next stops prefetching it), and one more in the
 * phone's sandbox menu lets "Add sandbox app" scroll the page behind it.
 * e2e/a11y.spec.ts and e2e/mobile-shell.spec.ts fail when it grows past that.
 */
export const OFFLINE_PIN_HINT =
  "PAYPAL_EMULATOR_OFFLINE=1 pins the local emulator; unset it and restart " +
  "for PayPal's sandbox.";

/** What a stored profile is FOR while the emulator is answering. */
export const PROFILE_IDLE_HINT =
  "PayPal Emulator is using the local emulator, so this app is not in use. Your " +
  "choice is saved for PayPal sandbox mode.";

// ─── Sandbox snapshot (#292) ──────────────────────────────────────────────────

/**
 * The third state, as the developer reads it: the active sandbox app's
 * last-synced data, shown with no network calls. Not a third `PayPalEmulatorMode`:
 * the rows, the file and every reader are the sandbox's, and only the calls
 * and writes differ, so the mode stays "sandbox" and this names the state.
 */
export const SNAPSHOT_LABEL = "Sandbox snapshot";

/** The sync menu's way in. */
export const ENTER_SNAPSHOT_ACTION = "Browse offline snapshot";

/** The one action that leaves the snapshot. It never syncs. */
export const LEAVE_SNAPSHOT_ACTION = "Go back online";

/**
 * What a refused action reads in the snapshot. `what` is the thing the
 * developer pressed, as a sentence subject ("Syncing", "Capturing an
 * order"), so every refusal names the state, says why, and gives the one way
 * out, whichever surface raised it.
 */
export function snapshotRefusal(what: string): string {
  return (
    `${what} is off in the ${SNAPSHOT_LABEL.toLowerCase()}: PayPal Emulator is ` +
    `showing your last-synced sandbox data and makes no PayPal calls and no ` +
    `changes to it. Click ${LEAVE_SNAPSHOT_ACTION} first.`
  );
}

/**
 * What a tick means, and what it does not: a RECORD of a past exchange, not a
 * live connection. PayPal Emulator holds no session with PayPal between calls.
 */
export const VERIFIED_MEANING =
  "PayPal accepted these credentials when they were last tested. It is a " +
  "record of that test, not a live connection.";

// ─── Emulator-only invoices ───────────────────────────────────────────────────

/**
 * Why an invoice write is refused outside the emulator. Invoices exist only in
 * `offline.db`: PayPal Emulator's sync does not mirror PayPal's Invoicing API, so a
 * write anywhere else would put an invoice the developer never created at
 * PayPal into the sandbox app's own file. Shared by the Invoices page's
 * Server Actions (app/actions/invoice.ts) and the MCP `create_invoice` tool
 * (lib/mcp/tools.ts), the one invoice write that reaches the emulator
 * without going through those actions (#668).
 */
export const INVOICE_OFFLINE_ONLY =
  "Invoice actions are offline-only: they drive the local emulator, whose " +
  "invoices exist only in the offline database. Manage real invoices from " +
  "your PayPal account.";

// ─── PayPal Emulator's own origin ──────────────────────────────────────────────────────

/**
 * The only next step there is when PayPal Emulator's OWN origin does not answer: the
 * developer reading it is the person who can start their dev server again.
 * One string because three different hops have the same answer, and a second
 * copy of it is how the sentences drift apart (#414, #444): a replay and an
 * Explorer send (app/actions/result.ts), and a Test Lab scenario's own steps,
 * which dial the recording proxy from the server (lib/emulator/journeys.ts).
 *
 * It lives HERE rather than beside those callers because
 * lib/emulator/journeys.ts is not an app module: importing the sentence from
 * `@/app/actions/result` reversed the direction every other lib module keeps
 * and dragged `next/headers` into the emulator (#451 review). This file is
 * already the shared home for a sentence more than one surface prints.
 */
export const DEV_SERVER_NEXT_STEP =
  "Check that the dev server is still running and send again.";

/**
 * The next step after an approval names an order or subscription that is
 * not there: the approval page (app/actions/approval.ts, beside the
 * handler's "Order <id> not found") and the MCP `cancel_approval` tool
 * (lib/emulator/handlers/approve.ts) both append it, as the approval card's
 * own not-found copy does (components/approval/approval-card.tsx), so a
 * reader is told what to do as well as what happened (#495, #1185 review).
 */
export const APPROVAL_NOT_FOUND_NEXT_STEP =
  "It may have been removed by a data reset: create it again and open its approve link.";

/**
 * The path PayPal Emulator's MCP endpoint answers on (app/api/mcp/route.ts). Shared by
 * the toolbar toggle, which shows it under the browser's origin, and the
 * startup wiring block (lib/startup-wiring.ts), which prints it under
 * PayPal Emulator's, so the two cannot name different endpoints.
 */
export const MCP_PATH = "/api/mcp";

/**
 * The command that registers PayPal Emulator's MCP endpoint with Claude Code,
 * for the endpoint URL `mcpUrl`. Shared by the toolbar popover, which builds
 * it under the browser's origin, and the startup wiring block, which prints
 * it under PayPal Emulator's, so the copied and the printed command are one
 * string.
 */
export function mcpConnectCommand(mcpUrl: string): string {
  return `claude mcp add --transport http paypal-emulator ${mcpUrl}`;
}

/**
 * Why the toolbar offers no way to turn MCP off: PAYPAL_EMULATOR_MCP=1 holds
 * it on (lib/mcp/enabled.ts), stated with the thing that has to change, as
 * OFFLINE_PIN_HINT states the offline pin.
 */
export const MCP_PIN_HINT =
  "PAYPAL_EMULATOR_MCP=1 keeps the MCP endpoint on; unset it and restart to " +
  "turn it off.";

// ─── Webhook forward target ───────────────────────────────────────────────────

/**
 * What the Settings control that sets the webhook forward target IS, as its
 * own visible heading (#1015). Every sentence that sends a developer to set
 * the target names this control, not a file to edit: the target used to be
 * environment-only, and the header chip, Health, handler coverage and the
 * Test Lab all said to set PAYPAL_EMULATOR_FORWARD_URL in .env while linking to a
 * read-only row.
 */
export const FORWARD_TARGET_LABEL = "Forward target";

/** Where that control lives, for a sentence that has to send someone to it. */
export const FORWARD_TARGET_LOCATION =
  "the forward target in Settings, under Webhooks & sync";

/** The link every "nowhere to deliver" surface offers, as its visible label. */
export const SET_FORWARD_TARGET_ACTION = "Set the forward target";

/**
 * Where a link to that control lands: the tab that mounts it, and the section
 * on that tab. `?tab=` because Settings mounts one tab's sections at a time
 * (app/dashboard/settings/tabs.ts); the fragment because the control is the
 * second section on that tab, and a link that promises the control should
 * land on it.
 */
export const FORWARD_TARGET_HREF =
  "/dashboard/settings?tab=webhooks#forward-target";

/** The next step every "nowhere to deliver" refusal ends with. */
export const SET_FORWARD_TARGET_NEXT_STEP = `Set your handler's URL as ${FORWARD_TARGET_LOCATION}.`;

/**
 * The `endpoint` the fire action names when it refuses for want of a forward
 * target: the one refusal that names no URL, and the one Connect's fire
 * control answers by moving focus to its forward target field (#1248).
 */
export const NO_FORWARD_TARGET_ENDPOINT = "forward target";

/**
 * Where a link to "add a sandbox app" lands: the Settings section that holds
 * the "Add sandbox app" button and the stored profiles. The header's "+"
 * opens a sheet with no address of its own, so this is the add control a
 * link can land on. The first-session card, the Sandboxes empty state (#1053)
 * and Health's credential fix links all send someone here.
 */
export const ADD_SANDBOX_APP_HREF =
  "/dashboard/settings?tab=sandbox#sandbox-profiles";

/**
 * Why the Settings field is locked while PAYPAL_EMULATOR_FORWARD_URL is set: shown
 * beside the disabled field, and returned by the Server Action that refuses
 * a save in that state, so the reason a developer reads is the same either
 * way (the PAYPAL_EMULATOR_OFFLINE=1 lock on the API target is the precedent).
 */
export const FORWARD_TARGET_ENV_LOCKED =
  "PAYPAL_EMULATOR_FORWARD_URL in PayPal Emulator's environment sets the forward target, and it takes precedence over this field. Unset it and restart PayPal Emulator to set the target here.";

/**
 * What the locked field adds when a target saved in Settings is waiting
 * behind PAYPAL_EMULATOR_FORWARD_URL: it takes over deliveries again the moment the
 * variable is unset, and nothing else on screen would say so.
 */
export function shadowedTargetNotice(url: string): string {
  return `A target saved here earlier, ${url}, applies again once it is unset.`;
}

// ─── Test Lab scenarios ───────────────────────────────────────────────────────

/**
 * What the Test Lab reads when a scenario stopped and the throw carried no
 * words of its own: a non-Error value, or an `Error` with an empty message.
 * "Journey failed" named what failed and gave no next step, and it used the
 * codebase's word rather than the reader's: the panel, the catalog and the
 * MCP tool all call these scenarios (#431).
 *
 * Here rather than beside the runner because TWO surfaces print it and they
 * are in different layers: `lib/emulator/journeys.ts` writes it into the run
 * result, and `components/dashboard/test-lab/journeys-panel.tsx` needs the
 * same sentence for the optional-field fallback its toast still guards. A
 * second copy there had already drifted from this one by a clause (#495
 * review, 4046468054), which is the whole argument for this file.
 *
 * It cannot come from `thrownMessage` (app/actions/result.ts) for the reason
 * recorded above `DEV_SERVER_NEXT_STEP`: a lib module importing
 * `@/app/actions/result` reverses the direction every other lib module keeps.
 */
export const SCENARIO_STOPPED =
  "PayPal Emulator could not finish that scenario. Run it again, and check the step " +
  "list on the card for how far it got.";

// ─── Sync failures ────────────────────────────────────────────────────────────

/**
 * The next step after a sync that failed. The credentials are the one thing
 * the developer controls here: a sync reaches PayPal with the selected
 * profile's pair, and a rejected or missing pair is how most runs stop.
 *
 * One string because three surfaces say it: the header's sync indicator, the
 * Sync History row a run writes (app/actions/sync.ts, through
 * `thrownMessage`), and the notice below.
 */
export const SYNC_NEXT_STEP =
  "Check the selected sandbox app's credentials in Settings, then sync again.";

/**
 * The sentence a failed run gets when it arrived without one of its own.
 * Rare, because every refusal and every PayPal error carries a message, and
 * the bare "Sync failed" this replaces was the half-message #431 closed: it
 * named what failed and gave no next step, and two callers took it by
 * default (components/layout/header/tunnel-toggle.tsx).
 */
export const SYNC_FAILED = `PayPal Emulator could not finish the sync. ${SYNC_NEXT_STEP}`;

/**
 * What a sync that joined a run already in progress says. Its result is that
 * run's result, which is why it reports success or failure like any other,
 * and this sentence is how it says it did not start one of its own.
 */
export const SYNC_JOINED_NOTICE =
  "A sync for this sandbox app was already running, so this one waited " +
  "for it and shows its result.";

// ─── Partial syncs ────────────────────────────────────────────────────────────

/** The types, listed: "transactions and plans". */
function namedTypes(types: readonly SyncDataType[]): string {
  const names = [...types];
  const last = names.pop() ?? "";
  return names.length > 0 ? `${names.join(", ")} and ${last}` : last;
}

/** The failed types, listed: "transactions and plans". */
function namedSyncTypes(failures: readonly SyncTypeFailure[]): string {
  return namedTypes(failures.map((f) => f.type));
}

/**
 * Sentences, joined into one message, each ended with a full stop unless it
 * already ends in terminal punctuation. The last one is left as it came.
 *
 * A failure's message is often a whole sentence already: `logRefusal`
 * (lib/paypal-http.ts) ends every PayPal refusal with "…under reference
 * abcd1234.", and a blind `. ` after it printed two full stops (#1066).
 */
function joinSentences(sentences: readonly string[]): string {
  return sentences
    .map((sentence, i) =>
      i === sentences.length - 1 || /[.!?]$/.test(sentence)
        ? sentence
        : `${sentence}.`,
    )
    .join(" ");
}

/**
 * Which types a sync run lost, and why.
 *
 * The types are named as the sync API names them (`webhook_endpoints`, not
 * "Webhook endpoints") because those are the values the per-type sync, the
 * MCP `sync` tool's enum and the Sync History counts take: the sentence names
 * exactly what a developer would retry.
 *
 * When every failed type reported the same thing the message is given once.
 * That is the ordinary shape of a failure — PayPal unreachable, a rejected
 * token — and the same sentence four times over reads as four bugs.
 */
export function describeSyncFailures(
  failures: readonly SyncTypeFailure[],
): string {
  const distinct = new Set(failures.map((f) => f.error));
  const shared = distinct.size === 1 ? failures[0]?.error : undefined;
  return shared
    ? `${namedSyncTypes(failures)} did not sync: ${shared}`
    : joinSentences(failures.map((f) => `${f.type} did not sync: ${f.error}`));
}

/**
 * A run that landed some types and lost others.
 *
 * Both halves have to be said. The rows that DID land are already on screen,
 * so a message naming only the failure reads as "nothing synced" and sends a
 * developer looking for data that is right there; a message naming only the
 * success hides a data type that is now stale by hours.
 */
export function describeSyncPartial(
  failures: readonly SyncTypeFailure[],
): string {
  return joinSentences([
    describeSyncFailures(failures),
    "Every other data type was updated: retry the failed ones from the sync menu.",
  ]);
}

/**
 * What this sandbox app's database does and does not hold yet.
 *
 * The alert strip above every dashboard page used to say "nothing synced
 * yet" whenever the TRANSACTIONS type had never landed, which is the
 * condition that decides whether Payments, Customers and Activity have
 * anything to show. That was reported as wrong, and it was: after a run that
 * lost transactions and landed the other three (a 403 from Transaction
 * Search is the ordinary way in), plans and webhook endpoints ARE synced and
 * on screen, so a strip claiming otherwise contradicts the sync menu two
 * hundred pixels above it.
 *
 * Types are named as the sync API names them, the same convention
 * {@link describeSyncFailures} follows: those are the values the per-type
 * Sync buttons, the MCP tool's enum and the Sync History counts take, so the
 * sentence names exactly what a developer would retry.
 */
export function describeSyncCoverage(
  synced: readonly SyncDataType[],
  missing: readonly SyncDataType[],
): string {
  if (synced.length === 0) {
    return "This app's database is empty, so the pages below have nothing to show.";
  }
  // Opens with the subject rather than with a type name: the strip puts this
  // straight after a bold headline, and "plans, webhook_endpoints and ..." as
  // the first words of a sentence reads as a fragment.
  return (
    `PayPal Emulator has synced ${namedTypes(synced)}, but not ` +
    `${namedTypes(missing)}, so Payments, Customers and Activity have ` +
    "nothing to show."
  );
}

/**
 * What a finished full sync has left to say, or null when everything landed.
 *
 * One reading of a sync result, shared by the surfaces that only need a
 * string: a partial run is neither silent nor a failure, and every surface
 * that treated `success: true` as "say nothing" would drop the report of the
 * type that broke. `fallback` defaults to {@link SYNC_FAILED} and is only
 * passed by a caller whose surface needs different words.
 */
export function syncFailureNotice(
  result: {
    success: boolean;
    error?: string;
    failures?: readonly SyncTypeFailure[];
  },
  fallback = SYNC_FAILED,
): string | null {
  // `||`, not `??`: a failure carrying `error: ""` is a failure that said
  // nothing, and passing it on renders a notice with nothing in it (#431).
  if (!result.success) return result.error || fallback;
  return result.failures && result.failures.length > 0
    ? describeSyncPartial(result.failures)
    : null;
}
