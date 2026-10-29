/**
 * What a PayPal error body says, in two registers.
 *
 *   1. `explainPayPalError` — the inline explainer shown in the API Requests
 *      inspector under any failed request. The catalog covers every error the
 *      emulator emits plus the identifiers developers hit most against real
 *      PayPal, and matching walks the places PayPal puts IDENTIFIERS:
 *      `details[].issue` (the specific business error), the top-level `name`,
 *      and OAuth's `error`. It falls back to an HTTP-status explanation when
 *      the body carries nothing recognizable, so a failed request always gets
 *      SOME explanation.
 *   2. `errorBodyMessage` — the one sentence an action, a tool or a panel
 *      quotes when the call was ANSWERED and the answer said no. Same body,
 *      but it walks the places PayPal puts PROSE: `details[0].description`
 *      and the top-level `message`.
 *
 * Both live here because both answer "what does this error body say", and a
 * reader looking for either arrives at the same file. `errorBodyMessage` is
 * here rather than beside its first caller because its callers are no longer
 * one layer: six Server Actions, the MCP tool bridge (lib/mcp/tools.ts), and
 * anything that later renders a refusal. A lib module may not import
 * `@/app/actions/result` — that reverses the direction every other lib module
 * keeps and drags `next/headers` into modules that have no request (#451
 * review, recorded at lib/mode-copy.ts:86-91) — so an app-layer home would
 * have walled the tool bridge out of the extraction and left copy seven
 * standing.
 *
 * It also holds the one rule for spotting a call to the deprecated Payments
 * v1 API by its path (`isLegacyPaymentsV1Path`, #1032), because the
 * explainer, the emulator's own 404 and the API Requests chip all ask it, and
 * three copies of a path rule would disagree about `payouts` sooner or later.
 *
 * And the one rule for reading PayPal's correlation id off an answer
 * (`paypalDebugId`, #852): the header first, the error envelope second. The
 * HTTP client's PayPalApiError, the emulator route's header, the contract
 * suite's exchanges and the API Requests row (`debugIdFrom` in
 * lib/api-log-record.ts, which parses the stored raw text only when the
 * header is missing and then asks `bodyDebugId`) all go through it, so none
 * of them disagrees about an empty header or an empty `debug_id`.
 *
 * Client-safe and dependency-free: the only import is a TYPE, erased at
 * compile time, and this module renders in a client component.
 */

import type { UnprocessableDetail } from "@/lib/emulator/wire";
import { MINT_TOKEN_ACTION } from "@/lib/mode-copy";
import type { CredentialKind } from "@/lib/setup-credentials";

export interface ErrorExplanation {
  /** What matched: an issue, a name, an HTTP status, or the API a path is in. */
  code: string;
  /** What the error actually means. */
  meaning: string;
  /** The likely cause in practice. */
  cause: string;
  /** What to do about it. */
  fix: string;
  docsUrl?: string;
}

type CatalogEntry = Omit<ErrorExplanation, "code">;

/** PayPal's reference for every REST error shape and status. */
export const RESPONSES_DOCS =
  "https://developer.paypal.com/api/rest/responses/";
const ORDERS_DOCS = "https://developer.paypal.com/docs/api/orders/v2/";
const SUBSCRIPTIONS_DOCS =
  "https://developer.paypal.com/docs/api/subscriptions/v1/";
const AUTH_DOCS = "https://developer.paypal.com/api/rest/authentication/";
const FUNDING_FAILURE_DOCS =
  "https://developer.paypal.com/docs/checkout/standard/customize/handle-funding-failures/";

/**
 * PayPal's Payments v1 to v2 upgrade guide, which maps every v1 call to its
 * Orders v2 or Payments v2 replacement: where a legacy Payments v1 call is
 * sent, whichever surface spotted it (#1032).
 */
export const PAYMENTS_V1_UPGRADE_GUIDE =
  "https://developer.paypal.com/api/rest/integration/payments-api/v1-v2-migration";

/**
 * PayPal's own status page for the sandbox: where a call that got no answer,
 * or a 5xx, sends the developer, because that is the network's or PayPal's
 * side and nothing in PayPal Emulator or the stored credentials can fix it. Here, in
 * this client-safe leaf, so a client component and the HTTP client can link
 * it without pulling in the module that renders Health (#1023, #1033).
 */
export const PAYPAL_SANDBOX_STATUS_URL =
  "https://www.paypal-status.com/product/sandbox";

/**
 * The JSON feed behind that page: PayPal's components and their status per
 * environment. NOT a published API, so it can change without notice, and it
 * is read only when the developer presses "Check PayPal status"
 * (lib/paypal-status.ts, #1192); nothing fetches it otherwise.
 */
export const PAYPAL_STATUS_FEED_URL =
  "https://www.paypal-status.com/api/v1/components";

/**
 * Whether a status says PayPal's side failed rather than the request: no
 * answer at all (0, how a call that got no response is recorded) or a 5xx.
 * The one rule the API Requests inspector, the error inbox and the sync
 * popovers point at the status page by, so no two of them disagree about
 * what a sandbox outage looks like (#1033).
 */
export function isPayPalSideStatus(status: number): boolean {
  return status === 0 || status >= 500;
}

/**
 * Whether a recorded call's failure links PayPal's sandbox status page: it
 * went to the sandbox, and PayPal did not answer or answered with a 5xx.
 * Never for the emulator or a cassette: a `.59` magic-amount 500 and a
 * status 0 from a stopped PayPal Emulator are local, and PayPal's page cannot
 * explain them. A link only: nothing fetches the page, so it adds no row to
 * what leaves the machine (SECURITY.md).
 */
export function linksSandboxStatus(target: string, status: number): boolean {
  return target === "sandbox" && isPayPalSideStatus(status);
}

/**
 * PayPal's correlation id for one answer, or null when it carried none.
 *
 * The `Paypal-Debug-Id` response header first: PayPal returns it on API
 * answers, successes included, and it is the id its own support tooling
 * looks up ("the `debug_id` or `correlation_id` from the response header",
 * https://developer.paypal.com/api/rest/integration/orders-api/troubleshooting/).
 * The error envelope's `debug_id` second, so an answer whose header was
 * dropped on the way still names its id; a success carries no `debug_id`
 * field, so a success without the header has none. The emulator sends both
 * on an error, and they agree (app/api/mock/[...path]/route.ts, respond).
 * Empty strings count as absent, so nothing quotes a blank id.
 */
export function paypalDebugId(
  headers: Headers | Record<string, string>,
  body: unknown,
): string | null {
  const header =
    headers instanceof Headers
      ? headers.get("paypal-debug-id")
      : headers["paypal-debug-id"];
  return header || bodyDebugId(body);
}

/**
 * The `debug_id` a PayPal error envelope carries, or null when the body has
 * none (a success, an OAuth error, a non-JSON body). The emulator's route
 * reads it off the body it built, so its `Paypal-Debug-Id` header and log
 * line quote the id the caller was handed.
 */
export function bodyDebugId(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  if (!("debug_id" in body)) return null;
  return typeof body.debug_id === "string" && body.debug_id !== ""
    ? body.debug_id
    : null;
}

/**
 * The two entries that appear in both tables below, named so each is written
 * once and read as a value — the tables themselves are keyed by identifiers
 * PayPal sends, so a lookup in them can always miss.
 */
const RATE_LIMIT_REACHED: CatalogEntry = {
  meaning: "Too many requests: PayPal is throttling this app.",
  cause: "Request bursts, tight retry loops, or polling without backoff.",
  fix: "Honor the Retry-After header, back off exponentially, and KEEP the same PayPal-Request-Id on the retry so it can't double-create. (The local emulator simulates this with amounts ending in .29.)",
  docsUrl: RESPONSES_DOCS,
};

const NO_RESPONSE: CatalogEntry = {
  meaning: "The request never reached its target: no HTTP response at all.",
  cause:
    "Offline: the emulator isn't running (is PayPal Emulator up?). Online: no network route to PayPal, or a proxy/firewall in the way.",
  fix: "Check PayPal Emulator is running and the machine can reach the target, then retry.",
};

/** Specific identifiers: details[].issue, top-level name, or OAuth error. */
const CATALOG: Record<string, CatalogEntry> = {
  // ── Orders v2 lifecycle ────────────────────────────────────────────────────
  INSTRUMENT_DECLINED: {
    meaning:
      "The buyer's funding source (card, balance, or bank) declined the payment.",
    cause:
      "Insufficient funds, card restrictions, or a risk decline. In the local emulator: any amount ending in .19.",
    fix: "Restart the approval so the buyer can pick another funding source, then capture again. Never blind-retry the same instrument. This is the documented recoverable decline.",
    docsUrl: FUNDING_FAILURE_DOCS,
  },
  ORDER_NOT_APPROVED: {
    meaning:
      "Capture or authorize was called before the buyer approved the order.",
    cause:
      "Skipping the approval step, or racing capture before onApprove fired.",
    fix: "Send the buyer to the order's approve link and only capture afterwards. Offline, open the approve link: scripts approve instantly, browsers get the approval page.",
    docsUrl: ORDERS_DOCS,
  },
  ORDER_ALREADY_CAPTURED: {
    meaning: "This order's payment has already been captured.",
    cause:
      "A retried capture without a PayPal-Request-Id, or a double-firing capture handler.",
    fix: "If your records show the capture, treat this as success. Send a PayPal-Request-Id on POSTs so a retry answers the first capture's outcome, showing the order as it stands now, instead of this error.",
    docsUrl: ORDERS_DOCS,
  },
  ORDER_ALREADY_AUTHORIZED: {
    meaning: "This order already has an authorization.",
    cause:
      "Authorize called on an order that already has an authorization: called twice, or called after a card AUTHORIZE create, which authorizes in the create call.",
    fix: "Use the existing authorization id: capture or void it.",
    docsUrl: ORDERS_DOCS,
  },
  AUTHORIZATION_ALREADY_CAPTURED: {
    meaning: "This authorization's funds were already captured.",
    cause:
      "A capture after a final one (final_capture true), or after the captures reached the authorized amount, or a duplicate capture.",
    fix: "Treat as success if your records show the capture; refund by capture id if you need the money back.",
    docsUrl: ORDERS_DOCS,
  },
  AUTHORIZATION_VOIDED: {
    meaning: "This authorization was voided: the reserved funds were released.",
    cause: "Capturing after a void, or double-voiding.",
    fix: "A voided authorization is terminal. Create a new order and authorization if you still need to charge.",
    docsUrl: ORDERS_DOCS,
  },
  AUTHORIZATION_DENIED: {
    meaning:
      "The card processor denied this authorization, so no funds are reserved.",
    cause:
      "Capturing an authorization whose status is DENIED, which a card AUTHORIZE create answers when the processor refuses the card.",
    fix: "Check the authorization's status and processor_response before capturing. Ask the buyer for another card and create a new order.",
    docsUrl: ORDERS_DOCS,
  },
  MAX_CAPTURE_AMOUNT_EXCEEDED: {
    meaning:
      "The captures on this authorization would sum to more than its overage limit allows.",
    cause:
      "A capture amount that takes the running total past 115% of the authorized amount, PayPal's default limit, or no amount after a partial capture, which asks for the full authorized amount again.",
    fix: "Capture at most 115% of the authorized amount minus what was already captured, and send an amount on every capture after the first.",
    docsUrl: ORDERS_DOCS,
  },
  AUTH_CAPTURE_CURRENCY_MISMATCH: {
    meaning: "The capture is in a different currency from the authorization.",
    cause:
      "The capture's amount.currency_code is not the authorization's, for example EUR on a USD authorization.",
    fix: "Send the authorization's own currency_code, or omit amount to capture the full authorized amount.",
    docsUrl: ORDERS_DOCS,
  },
  PREVIOUSLY_CAPTURED: {
    meaning: "You tried to void an authorization that was already captured.",
    cause: "Void and capture raced, or the wrong authorization id was voided.",
    fix: "Once captured, the money moved. Refund the capture instead of voiding.",
    docsUrl: ORDERS_DOCS,
  },
  REFUND_AMOUNT_EXCEEDED: {
    meaning:
      "The refund is larger than what remains refundable on this capture.",
    cause:
      "Refunding the full amount after partial refunds already claimed part of it, or a double-fired refund.",
    fix: "Refund at most capture amount minus what was already refunded. The error text states the remaining balance.",
    docsUrl: ORDERS_DOCS,
  },
  REFUND_CAPTURE_CURRENCY_MISMATCH: {
    meaning: "The refund is in a different currency from the capture.",
    cause:
      "The refund's amount.currency_code is not the capture's, for example EUR on a USD capture.",
    fix: "Send the capture's own currency_code, or omit amount to refund the remaining balance.",
    docsUrl: ORDERS_DOCS,
  },
  CAPTURE_STATUS_NOT_COMPLETED: {
    meaning: "The capture hasn't settled yet, so it can't be refunded.",
    cause:
      "An eCheck/bank-funded capture is still PENDING (in PayPal Emulator: the .49 magic amount before you click Settle).",
    fix: "Wait for PAYMENT.CAPTURE.COMPLETED (offline: the row's Settle button), then refund.",
    docsUrl: ORDERS_DOCS,
  },
  CANNOT_BE_ZERO_OR_NEGATIVE: {
    meaning: "The amount must be greater than zero.",
    cause: "A zero, negative, or unparsable amount value.",
    fix: "Send a positive amount with at most two decimal places.",
    docsUrl: RESPONSES_DOCS,
  },
  DECIMAL_PRECISION: {
    meaning: "The amount carries more decimal places than the currency allows.",
    cause:
      'A value with three or more decimal places ("12.345") on an order total, a breakdown part, an item price, a refund amount or an authorization capture amount.',
    fix: 'Round to two decimal places before sending ("12.35").',
    docsUrl: RESPONSES_DOCS,
  },
  DECIMALS_NOT_SUPPORTED: {
    meaning: "The amount has decimal places its currency does not take.",
    cause:
      'A fraction on HUF, JPY or TWD, which take whole amounts only ("12.3" yen), on an order amount, a refund amount or an authorization capture amount. On an order or an authorization capture, three decimal places ending in zero on any other currency ("12.340") too; a refund answers DECIMAL_PRECISION to that.',
    fix: 'Send HUF, JPY and TWD amounts as whole numbers ("12"), and every other currency with at most two decimal places ("12.34").',
    docsUrl: "https://developer.paypal.com/api/rest/reference/currency-codes/",
  },
  INVALID_PARAMETER_VALUE: {
    meaning: "A parameter's value is not acceptable.",
    cause:
      "A reference that doesn't exist (e.g. an unknown plan_id on revise) or a value outside the allowed set.",
    fix: "The description names the parameter. Verify the id/value exists in this environment.",
    docsUrl: RESPONSES_DOCS,
  },
  MISSING_REQUIRED_PARAMETER: {
    meaning: "A field the endpoint requires was not sent.",
    cause:
      "An incomplete request body, e.g. creating an order without intent or purchase_units, or suspending a subscription without a reason.",
    fix: "The details entry names the field. Send it; every required field must be present even when it looks optional in your SDK's types.",
    docsUrl: RESPONSES_DOCS,
  },
  // Every example in `cause` is a measured sandbox refusal with this issue
  // (credentialed, 2026-10-02, #663): `amount.value: "1,00"` on
  // POST /v2/checkout/orders, `plan_id: "123"` on POST
  // /v1/billing/subscriptions, and `items[].quantity: "abc"` on Invoicing v2
  // (#266). A JSON number in a string field is NOT one: sandbox reads it as
  // its text (`description: 123` stored "123", `amount.value: 10` was a 201,
  // #313), and `plan_id: 123` fails only because "123" is not a plan id.
  // Two causes this used to name are not this issue at sandbox on Orders v2:
  // "12.345" is a different one (422 DECIMAL_PRECISION) and "usd" is
  // accepted (201, read back "USD"). The emulator now matches sandbox on
  // both, so neither lands here on either side: since #748 it answers
  // "12.345" with 422 DECIMAL_PRECISION (that card), and since #741 it
  // answers "usd" 201 and reads the code back upper-cased
  // (`CURRENCY_CODE_ANY_CASE` in lib/money.ts). An array or object where a
  // string belongs is not this issue on either side any more: sandbox
  // answers MALFORMED_REQUEST_JSON in a 400 INVALID_REQUEST, and since #662
  // so does the emulator (`bodyVerdict` in lib/emulator/openapi/schema.ts
  // refuses it before the walker runs), so it lands on the INVALID_REQUEST
  // card below. The one exception is the capture refund: its 400
  // VALIDATION_ERROR (`deserializerRefusal` in lib/emulator/openapi/index.ts)
  // names nothing this catalog has, so it gets the 400 status fallback.
  INVALID_PARAMETER_SYNTAX: {
    meaning: "A field was sent, but not in the format PayPal accepts.",
    cause:
      'The value\'s text breaks the field\'s format: an amount written with a comma ("1,00"), an id that is not in PayPal\'s shape (plan_id "123"), or a quantity with letters in it ("abc"). A number sent where a string is declared is read as its text, so the type alone does not cause this.',
    fix: 'The details entry names the field and echoes the value PayPal read. Write amounts as plain decimals with a dot ("25.00"), and send ids exactly as PayPal returned them.',
    docsUrl: RESPONSES_DOCS,
  },
  CAPTURE_FULLY_REFUNDED: {
    meaning: "This capture has already been fully refunded.",
    cause: "A duplicate refund request.",
    fix: "Nothing left to refund. Treat as success if your records show the refund.",
    docsUrl: ORDERS_DOCS,
  },
  ACTION_DOES_NOT_MATCH_INTENT: {
    meaning: "The call doesn't match the order's intent.",
    cause:
      "Capturing an AUTHORIZE order directly, or authorizing a CAPTURE order.",
    fix: "AUTHORIZE orders: authorize first, then capture the authorization. CAPTURE orders: capture the order directly.",
    docsUrl: ORDERS_DOCS,
  },
  DUPLICATE_INVOICE_ID: {
    meaning: "A payment with this invoice_id already exists.",
    cause:
      "Reusing an invoice_id: PayPal enforces them as an idempotency guard against double-charging.",
    fix: "If this is a retry, look up the original payment. If it's a new sale, use a fresh invoice_id.",
    docsUrl: ORDERS_DOCS,
  },
  PAYER_ACTION_REQUIRED: {
    meaning: "The buyer must complete an extra step (e.g. 3-D Secure) first.",
    cause:
      "Capture attempted before a required authentication challenge finished.",
    fix: "Redirect the buyer to the payer-action link in the response's links array, then resume after they return.",
    docsUrl: ORDERS_DOCS,
  },
  // ── Account / risk declines ────────────────────────────────────────────────
  TRANSACTION_REFUSED: {
    meaning: "PayPal refused the transaction.",
    cause: "Risk rules, account limitations, or a receiver-side restriction.",
    fix: "Not retryable as-is. Check both accounts' status; in sandbox, try a different test buyer account.",
    docsUrl: RESPONSES_DOCS,
  },
  PAYEE_ACCOUNT_RESTRICTED: {
    meaning: "The merchant (payee) account can't receive payments right now.",
    cause: "The receiving account is limited, unconfirmed, or restricted.",
    fix: "Resolve the limitation in the PayPal account (or use a different sandbox business account). Nothing in your code fixes this.",
    docsUrl: RESPONSES_DOCS,
  },
  PAYEE_ACCOUNT_LOCKED_OR_CLOSED: {
    meaning: "The merchant account is locked or closed.",
    cause: "The receiving account was closed or locked by PayPal.",
    fix: "Contact PayPal about the account; use a different sandbox business account meanwhile.",
    docsUrl: RESPONSES_DOCS,
  },
  MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED: {
    meaning: "The buyer failed payment too many times on this order.",
    cause: "Repeated declines against the same order/approval session.",
    fix: "Create a fresh order and restart checkout.",
    docsUrl: ORDERS_DOCS,
  },
  COMPLIANCE_VIOLATION: {
    meaning: "The transaction violates a compliance rule.",
    cause:
      "Regulatory restrictions, often country/currency combinations or restricted goods.",
    fix: "Not retryable. Review the payer/payee countries and currency; contact PayPal if unexpected.",
    docsUrl: RESPONSES_DOCS,
  },
  CURRENCY_NOT_SUPPORTED: {
    meaning: "That currency isn't supported for this payee or card type.",
    cause: "A currency the receiving account can't accept.",
    fix: "Use one of PayPal's supported currencies for this account, or convert before charging.",
    docsUrl: RESPONSES_DOCS,
  },
  // ── Subscriptions ──────────────────────────────────────────────────────────
  SUBSCRIPTION_STATUS_INVALID: {
    meaning: "The subscription's current status doesn't allow that action.",
    cause:
      "Suspending a non-ACTIVE subscription, activating a non-SUSPENDED one, or acting on a CANCELLED or EXPIRED one (both terminal).",
    fix: "Fetch the subscription first and branch on its status: only ACTIVE can suspend, only SUSPENDED can activate, cancel works from APPROVAL_PENDING/APPROVED/ACTIVE/SUSPENDED, and nothing works on CANCELLED or EXPIRED.",
    docsUrl: SUBSCRIPTIONS_DOCS,
  },
  AGREEMENT_ALREADY_CANCELLED: {
    meaning: "This subscription/agreement was already cancelled.",
    cause: "Cancellation is terminal; a second cancel (or any action) hit it.",
    fix: "Treat as success for cancels; create a new subscription to re-subscribe the customer.",
    docsUrl: SUBSCRIPTIONS_DOCS,
  },
  // ── Disputes ───────────────────────────────────────────────────────────────
  DISPUTE_ALREADY_RESOLVED: {
    meaning: "This dispute has already been resolved.",
    cause: "Acting on a dispute after adjudication or accept-claim.",
    fix: "Refresh the dispute's status before acting; resolved disputes are read-only.",
    docsUrl: RESPONSES_DOCS,
  },
  // ── Webhooks ───────────────────────────────────────────────────────────────
  WEBHOOK_NUMBER_LIMIT_EXCEEDED: {
    meaning: "This PayPal app already has the maximum of 10 webhook endpoints.",
    cause:
      "Leftover registrations, often dead tunnel URLs from previous sessions or other tools.",
    fix: "Delete stale endpoints on the Webhooks page (PayPal Emulator auto-sweeps only the ones it created), then register again.",
    docsUrl: RESPONSES_DOCS,
  },
  // ── Auth / access ──────────────────────────────────────────────────────────
  AUTHENTICATION_FAILURE: {
    meaning: "PayPal rejected the credentials on this request.",
    cause:
      "Wrong or expired client id/secret, an expired access token, or credentials copied from the wrong tab of the developer dashboard, or a token the local emulator minted sent to PayPal's sandbox.",
    fix: "Open the sandbox switcher in the header (or Settings → Sandbox profiles) and check the active profile's pair came from the Sandbox tab of your app in developer.paypal.com → Apps & Credentials, then press Test credentials to prove the pair. The next call re-authenticates on its own.",
    docsUrl: AUTH_DOCS,
  },
  invalid_client: {
    meaning: "The OAuth token exchange rejected the client credentials.",
    cause:
      "Typo'd credentials, credentials from a production app rather than a sandbox one, or the emulator's paypal-emulator-mock pair still in your app's .env after switching to the sandbox.",
    fix: "Re-copy both values from developer.paypal.com → Apps & Credentials with the Sandbox tab selected.",
    docsUrl: AUTH_DOCS,
  },
  NOT_AUTHORIZED: {
    meaning: "The credentials are valid but not allowed to do this.",
    cause:
      "The app lacks a required feature or scope, e.g. Transaction Search not enabled, or a partner-only endpoint.",
    fix: `Enable the feature on your app in the developer dashboard, then get a new access token: PayPal keeps handing back a token issued before the change, without the new scope, until it expires (up to nine hours). Press "${MINT_TOKEN_ACTION}" in the sync menu to end PayPal Emulator's, or end your app's own with POST /v1/oauth2/token/terminate. Transaction Search then takes up to three hours to publish a transaction. Otherwise check the endpoint's required scopes.`,
    docsUrl: RESPONSES_DOCS,
  },
  PERMISSION_DENIED: {
    meaning: "The app doesn't have permission for this resource or action.",
    cause:
      "Missing feature/scope on the app, or acting on another account's resource.",
    fix: "Check the app's enabled features in the developer dashboard and that the resource belongs to this account. A feature enabled since only reaches an access token minted after the change, and PayPal keeps handing back the old one for up to nine hours.",
    docsUrl: RESPONSES_DOCS,
  },
  // ── Generic REST names ─────────────────────────────────────────────────────
  RESOURCE_NOT_FOUND: {
    meaning: "No resource exists with that id.",
    cause:
      "A typo'd or stale id, or the right id in the wrong environment (offline ids vanish on a data reset, and a sandbox id means nothing in another account's sandbox).",
    fix: "Verify the id and the environment it was created in. Offline, re-create the resource after a reset.",
    docsUrl: RESPONSES_DOCS,
  },
  INVALID_RESOURCE_ID: {
    meaning: "The id is malformed or doesn't exist.",
    cause: "A truncated/incorrect id, or one from a different environment.",
    fix: "Copy the id exactly from the create response, and match the environment.",
    docsUrl: RESPONSES_DOCS,
  },
  INVALID_REQUEST: {
    meaning: "The request body or parameters are malformed.",
    cause:
      "Missing required fields, an object or array where a single value belongs (or the reverse), or invalid combinations.",
    fix: "Compare the request against the endpoint's schema. The details array names the exact field when PayPal can tell.",
    docsUrl: RESPONSES_DOCS,
  },
  RATE_LIMIT_REACHED,
  INTERNAL_SERVICE_ERROR: {
    meaning: "Something failed on PayPal's side.",
    cause: "A transient upstream failure, not your request.",
    fix: "Retry with backoff, reusing the same PayPal-Request-Id. If it persists, quote the debug_id to PayPal support: it's their lookup key. (Emulator: amounts ending in .59 fail once, then succeed.)",
    docsUrl: RESPONSES_DOCS,
  },
};

/** Fallbacks when the body carries no recognisable identifier. */
const STATUS_FALLBACKS: Record<string, CatalogEntry> = {
  "400": {
    meaning: "Bad request: PayPal couldn't process the request as sent.",
    cause: "Malformed JSON, missing fields, or invalid parameter values.",
    fix: "Check the request body against the endpoint's schema.",
    docsUrl: RESPONSES_DOCS,
  },
  "401": {
    meaning: "Unauthenticated: the request's credentials were rejected.",
    cause: "Missing/expired access token or wrong client credentials.",
    fix: "Fetch a fresh token; verify credentials match the environment.",
    docsUrl: AUTH_DOCS,
  },
  "403": {
    meaning: "Forbidden: authenticated, but not allowed.",
    cause: "The app lacks a feature/scope, or the resource isn't yours.",
    fix: "Check the app's enabled features in the developer dashboard.",
    docsUrl: RESPONSES_DOCS,
  },
  "404": {
    meaning: "Not found: the path or resource doesn't exist.",
    cause: "A wrong URL path, a stale id, or the wrong environment.",
    fix: "Verify the endpoint path and that the id exists in this environment.",
    docsUrl: RESPONSES_DOCS,
  },
  "409": {
    meaning: "Conflict: the resource is in a state that blocks this action.",
    cause: "Concurrent updates or an action raced against a state change.",
    fix: "Re-fetch the resource and retry against its current state.",
    docsUrl: RESPONSES_DOCS,
  },
  "422": {
    meaning:
      "Business validation failed: the request is well-formed but not allowed.",
    cause: "A lifecycle or business rule (the details array usually names it).",
    fix: "Read details[].issue and description. They identify the exact rule.",
    docsUrl: RESPONSES_DOCS,
  },
  "429": RATE_LIMIT_REACHED,
  "5xx": {
    meaning: "Server error on PayPal's side.",
    cause: "A transient upstream failure.",
    fix: "Retry with backoff and the same PayPal-Request-Id; quote the debug_id to support if it persists.",
    docsUrl: RESPONSES_DOCS,
  },
  "0": NO_RESPONSE,
};

/**
 * The identifiers a PayPal-shaped error body carries, in the order they
 * explain it: every `details[].issue` (the specific business error), then the
 * top-level `name`, then OAuth's `error`. Deduplicated, and empty for a body
 * that is not JSON or names nothing, which is the honest answer for a shape
 * nobody recognizes.
 *
 * Shared by the per-request explainer below and the recurring-error inbox
 * (lib/error-groups.ts), so a call is grouped under exactly the identifiers
 * its explanation is looked up by.
 */
export function errorIdentifiers(responseBody: string): string[] {
  const candidates: string[] = [];
  try {
    const parsed = JSON.parse(responseBody) as {
      name?: unknown;
      error?: unknown;
      details?: unknown;
    };
    if (Array.isArray(parsed.details)) {
      for (const d of parsed.details as Array<{ issue?: unknown }>) {
        if (typeof d?.issue === "string" && d.issue) candidates.push(d.issue);
      }
    }
    if (typeof parsed.name === "string" && parsed.name) {
      candidates.push(parsed.name);
    }
    if (typeof parsed.error === "string" && parsed.error) {
      candidates.push(parsed.error);
    }
  } catch {
    // non-JSON body: no identifiers, which callers state rather than guess
  }
  return [...new Set(candidates)];
}

/**
 * The catalog's explanation of one identifier, or undefined when PayPal Emulator has
 * none. Never a status fallback: a caller that must not guess (the inbox)
 * gets a miss it can state, not generic advice dressed as specific.
 */
export function catalogExplanation(code: string): ErrorExplanation | undefined {
  // Own keys only: CATALOG is an object literal, so an issue named
  // `constructor` would find Object's member and pass for an explanation.
  if (!Object.hasOwn(CATALOG, code)) return undefined;
  const entry = CATALOG[code];
  return entry ? { code, ...entry } : undefined;
}

/** The explanation for a call that never got an HTTP response at all. */
export const NO_RESPONSE_EXPLANATION: ErrorExplanation = {
  code: "NO_RESPONSE",
  ...NO_RESPONSE,
};

/**
 * The Payments v1 resource families PayPal's upgrade guide maps to Orders v2
 * and Payments v2 (PAYMENTS_V1_UPGRADE_GUIDE, "Endpoint mapping"). Payouts
 * also live under `/v1/payments`, as `payouts` and `payouts-item`, and are
 * NOT here: they are Payouts v1, a current API the emulator serves
 * (lib/emulator/handlers/router.ts, "Payouts v1").
 */
const PAYMENTS_V1_RESOURCES = [
  "payment",
  "sale",
  "authorization",
  "orders",
  "capture",
  "refund",
] as const;

export type PaymentsV1Resource = (typeof PAYMENTS_V1_RESOURCES)[number];

/**
 * Which Payments v1 resource a path's segments address, or undefined for
 * any other path. Matched on whole segments, never on a prefix, so
 * `payouts` and `paymentx` are not v1 payments. Case-sensitive, as PayPal's
 * routes and the emulator's router are. `segments` are already decoded and
 * have no empty entries, as the emulator route hands them to the router.
 */
function paymentsV1ResourceOf(
  segments: readonly string[],
): PaymentsV1Resource | undefined {
  const [version, api, resource] = segments;
  if (version !== "v1" || api !== "payments") return undefined;
  return PAYMENTS_V1_RESOURCES.find((known) => known === resource);
}

/**
 * One recorded segment as the emulator route reads it. A malformed escape
 * (`%E0%A4%A`) cannot decode, and cannot spell a resource name either, so it
 * is compared as it stands.
 */
function decodedSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    if (error instanceof URIError) return raw;
    throw error;
  }
}

/**
 * Which Payments v1 resource a recorded `path` addresses, or undefined. The
 * path is read the way the emulator route reads it before dispatch
 * (app/api/mock/[...path]/route.ts, `segmentsFrom`): query dropped, empty
 * segments skipped, each segment percent-decoded. So the router's 404 and
 * the explainer of the recorded call agree even on `/v1/payments/%70ayment`,
 * which the proxy records exactly as sent.
 */
export function paymentsV1Resource(
  path: string,
): PaymentsV1Resource | undefined {
  return paymentsV1ResourceOf(
    (path.split("?")[0] ?? "").split("/").filter(Boolean).map(decodedSegment),
  );
}

/** Whether a recorded `path` is a call to the deprecated Payments v1 API. */
export function isLegacyPaymentsV1Path(path: string): boolean {
  return paymentsV1Resource(path) !== undefined;
}

/**
 * The same question for the router, which holds the segments already
 * decoded: decoding them a second time would read `%2570ayment`, sent as
 * such, as `payment`.
 */
export function isLegacyPaymentsV1Segments(
  segments: readonly string[],
): boolean {
  return paymentsV1ResourceOf(segments) !== undefined;
}

/**
 * Whether a recorded call earns the "Legacy Payments v1" chip on API
 * Requests: a call that creates, reads or executes a v1 payment and was
 * answered by PayPal's sandbox, or by a cassette replaying a sandbox answer
 * (app/api/paypal/[...path]/route.ts records a replay as `cassette`). Both
 * succeed where the emulator would 404, and this chip is the only thing that
 * flags them. An emulator row needs none: its 404 explanation says it.
 *
 * Only the `payment` family (`/v1/payments/payment` and everything under
 * it): every v1 checkout starts there, and nothing current calls it, so the
 * chip is never wrong. A `sale` is excluded because subscription payments are
 * still v1 sales in production (lib/emulator/wire.ts, buildSaleRefund), so a
 * sale call can be current code; `refund` for the same reason, since a sale
 * refund is read back as a v1 refund. The other families only exist behind a
 * v1 payment, whose own row carries the chip.
 */
export function showsLegacyPaymentsV1Chip(
  target: string,
  path: string,
): boolean {
  return (
    (target === "sandbox" || target === "cassette") &&
    paymentsV1Resource(path) === "payment"
  );
}

const PAYMENTS_V1: CatalogEntry = {
  meaning:
    "This is a Payments v1 call. PayPal has deprecated Payments v1 and will remove it: Orders v2 and Payments v2 replace it.",
  cause:
    "Offline, the local emulator does not serve Payments v1, so every v1 call answers 404 whatever id it names. Against PayPal's sandbox, a 404 here means the id does not exist. Code built on paypal-rest-sdk, an older tutorial or generated code often still calls v1.",
  fix: "Create the payment with POST /v2/checkout/orders and capture or authorize it there, then use /v2/payments for captures, refunds and authorizations. PayPal's upgrade guide maps every v1 call to its replacement.",
  docsUrl: PAYMENTS_V1_UPGRADE_GUIDE,
};

/**
 * A sale is how a subscription payment is still recorded in production, so
 * its fix names both readers: the one refunding a subscription payment, who
 * rehearses that offline from the subscription's row, and the one-time
 * payment, which has a Payments v2 home.
 */
const PAYMENTS_V1_SALE: CatalogEntry = {
  ...PAYMENTS_V1,
  fix: "Refunding a subscription payment is still a v1 sale refund in production. Offline, rehearse it from the subscription's row on Subscriptions: Simulate, then Refund last payment fires PAYMENT.SALE.REFUNDED as PayPal does. For a one-time payment, read and refund the capture with Payments v2: GET /v2/payments/captures/{id} and POST /v2/payments/captures/{id}/refund.",
};

/**
 * Whether current code can still call each family (see
 * showsLegacyPaymentsV1Chip): a 404 on one that can is only the unserved
 * route when the emulator answered it. Anywhere else it is PayPal saying the
 * id does not exist, and the body's identifiers are the accurate advice.
 */
const STILL_CALLED: Record<PaymentsV1Resource, boolean> = {
  payment: false,
  sale: true,
  authorization: false,
  orders: false,
  capture: false,
  refund: true,
};

/**
 * The one explanation a 404 on a Payments v1 path gets, or undefined for any
 * other status or path. A 404 there blames an id the developer may never have
 * got wrong: the emulator answers every v1 call that way, and the body's
 * INVALID_RESOURCE_ID would otherwise be explained as a stale id. Any other
 * status on a v1 path is explained by its body, as before.
 *
 * `target` is where the call went (the recorded row's `target`). A `sale` or
 * `refund` 404 is overridden only on the emulator: against the sandbox, or a
 * cassette replaying it, a subscription integration reading a wrong sale id
 * needs "check the id", not a migration guide (#1139 review).
 *
 * Shared by the per-request explainer below and the recurring-error inbox
 * (lib/error-groups.ts), so a v1 call reads the same in both.
 */
export function paymentsV1Explanation(
  httpStatus: number,
  path: string,
  target: string,
): ErrorExplanation | undefined {
  if (httpStatus !== 404) return undefined;
  const resource = paymentsV1Resource(path);
  if (resource === undefined) return undefined;
  if (STILL_CALLED[resource] && target !== "emulator") {
    return undefined;
  }
  return {
    code: "Payments v1",
    ...(resource === "sale" ? PAYMENTS_V1_SALE : PAYMENTS_V1),
  };
}

/** The recorded request an explanation can read, when the caller has it. */
export interface ExplainedRequest {
  path: string;
  /** Where the call went: `emulator`, `sandbox`, `cassette`. */
  target: string;
  /**
   * What kind of client id a token exchange sent (ApiLogEntry's
   * `credentialKind`), when the row was stamped. Absent on every other call.
   */
  credentialKind?: CredentialKind | undefined;
}

/**
 * `invalid_client` on a sandbox exchange that sent the emulator's own pair
 * (#1192): the cause is known, so it is named instead of guessed at.
 */
const EMULATOR_PAIR_ON_SANDBOX: Pick<CatalogEntry, "cause" | "fix"> = {
  cause:
    "Your app sent PayPal Emulator's paypal-emulator-mock pair, which only the local emulator accepts.",
  fix: "Put your sandbox app's client id and secret in your app's .env, restart it, and mint a new token through the proxy.",
};

/**
 * Explain a failed API request. Returns one explanation per recognised
 * identifier (deduped, details-first), or a single HTTP-status fallback when
 * nothing in the body is recognisable. Non-error statuses return [].
 *
 * `request` is the call's path and target, when the caller has them. A 404
 * on a Payments v1 path is explained as the deprecated API it is, instead of
 * by the id the body blames (paymentsV1Explanation).
 */
export function explainPayPalError(
  httpStatus: number,
  responseBody: string,
  request?: ExplainedRequest,
): ErrorExplanation[] {
  if (httpStatus !== 0 && (httpStatus < 400 || Number.isNaN(httpStatus))) {
    return [];
  }
  if (httpStatus === 0) {
    return [NO_RESPONSE_EXPLANATION];
  }
  const paymentsV1 =
    request === undefined
      ? undefined
      : paymentsV1Explanation(httpStatus, request.path, request.target);
  if (paymentsV1) return [paymentsV1];

  // Candidates are collected details-first, so specific issues explain
  // before generic top-level names; codes without a catalog entry (like the
  // envelope name UNPROCESSABLE_ENTITY) simply don't match.
  const emulatorPairOnSandbox =
    request?.target === "sandbox" && request.credentialKind === "emulator-pair";
  const explanations = errorIdentifiers(responseBody).flatMap((code) => {
    const explanation = catalogExplanation(code);
    if (!explanation) return [];
    return emulatorPairOnSandbox && code === "invalid_client"
      ? [{ ...explanation, ...EMULATOR_PAIR_ON_SANDBOX }]
      : [explanation];
  });

  if (explanations.length === 0) {
    const key = httpStatus >= 500 ? "5xx" : String(httpStatus);
    const fallback =
      STATUS_FALLBACKS[key] ??
      ({
        meaning: "The request failed.",
        cause: "An error status without a recognizable PayPal error body.",
        fix: "Inspect the response body above; the docs cover PayPal's error format.",
        docsUrl: RESPONSES_DOCS,
      } satisfies CatalogEntry);
    explanations.push({ code: `HTTP ${httpStatus}`, ...fallback });
  }

  return explanations;
}

/**
 * `description` is the field name the emulator's own builder writes
 * (`UnprocessableDetail`, lib/emulator/wire.ts). `satisfies` keeps the
 * literal type while checking it against that producer, so a rename there
 * fails to compile here instead of silently never matching again. The
 * envelope's `message` has no such type to derive from: every builder in that
 * file writes it as a literal.
 */
const DESCRIPTION = "description" satisfies keyof UnprocessableDetail;

/**
 * The sentence a PayPal-shaped error body carries, or `refusal` when it
 * carries none.
 *
 * `details[0].description` first, then the envelope `message`: the detail is
 * the specific business rule that refused ("PAYOUT_ITEM_NOT_CANCELLABLE: not
 * unclaimed") where the envelope carries PayPal's generic sentence for the
 * whole class of refusal, and quoting the generic one over the specific one
 * tells a developer nothing they did not already see.
 *
 * An EMPTY `description` or `message` falls through to the next candidate,
 * which is what `||` buys over `??`: a body that said nothing renders a
 * failure card with nothing in it (#437, Fable's `consider` 4019008461). A
 * body that is absent, is not an object, or whose `details` is not an array
 * of objects reaches `refusal` the same way. Every field is read from
 * `unknown` and checked where it is used, because the body comes from a third
 * party: real PayPal's, the emulator's, or a proxy in between.
 *
 * `refusal` is the caller's own: it names the surface the reader pressed and
 * what to do next, and it is a PARAMETER because that sentence differs per
 * surface while this read never does. Seven copies of this read existed
 * before #431 and they had already drifted: two read `message` only, one
 * still used `??`, and one had no next step in its fallback at all.
 */
export function errorBodyMessage(body: unknown, refusal: string): string {
  if (typeof body !== "object" || body === null) return refusal;

  const details: unknown = "details" in body ? body.details : undefined;
  const first: unknown = Array.isArray(details) ? details[0] : undefined;
  if (typeof first === "object" && first !== null && DESCRIPTION in first) {
    const description = first[DESCRIPTION];
    if (typeof description === "string" && description !== "")
      return description;
  }

  if ("message" in body) {
    const message = body.message;
    if (typeof message === "string" && message !== "") return message;
  }

  return refusal;
}
