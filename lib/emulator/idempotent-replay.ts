/**
 * What a `PayPal-Request-Id` replay answers, per operation.
 *
 * The emulator used to hold one rule for all of them: a cached `201` replayed
 * as `200`, every other status replayed as itself, the frozen original body
 * came back, and one six-hour window expired the lot. Three of those four are
 * per-API facts at PayPal, so this table carries them per operation instead:
 * the replay status, whether the body is re-read from the store at replay time
 * or served frozen, and how long the request id is remembered.
 *
 * Every row says where its answer comes from. `sourced` means a PayPal
 * document states it, quoted in the row's `source`. `approximation` means no
 * document states it and Studio picked something defensible: those rows say so
 * in the row itself, because the docs page and a test read the word rather
 * than a comment. Six of the forty-five rows are sourced in every cell and
 * thirty-eight answer a status PayPal never documents, which is the honest
 * shape of PayPal's published surface rather than a gap in the research
 * (issue #283, and the per-operation census on it).
 *
 * ── Current state, not the original response ──────────────────────────────
 *
 * PayPal's idempotency guideline is explicit that a replay is not a recording:
 * "PayPal provides the status of a request at the current time and not the
 * status of the original request."
 * https://developer.paypal.com/reference/guidelines/idempotency/
 *
 * So a replayed create of an order the buyer has since approved shows
 * `APPROVED`, not the `CREATED` the original 201 carried.
 *
 * WHICH rows re-read, stated so a reader can check it row by row. A row that
 * answered nothing at all (a 204, or a 202 that answers empty) replays
 * bodiless, so the choice belongs to the rows that carry a body: one of those
 * re-reads when the operation's own answer IS the resource a GET answers, and
 * freezes when it is not. PayPal's own documents type those two apart in
 * every frozen row that has a document: the payouts create answers `payout`
 * while the batch read answers `payout_batch`, a dispute action answers
 * `subsequent_action` (escalate, `escalate_response`) and never `dispute`, an
 * invoice send answers `link_description` and never `invoice`, a subscription
 * revise answers `subscription_revise_response`. The other frozen rows
 * answer something no read holds at all: a minted token, a computed
 * signature verdict, a reserved invoice number, PNG bytes, a `payment_id`.
 * Every row says which of those it is in its own source. (The slices under
 * lib/emulator/openapi/specs carry request schemas only, so those response
 * schemas are in the upstream documents at the commit its README pins rather
 * than in this repository.)
 *
 * Re-reading is not byte-identity with the original answer, and three rows
 * show it. The order read carries `intent` and `purchase_units[0].amount`
 * that a capture, an authorize and a track answer without
 * (handlers/orders.ts, capturedOrderResponse). The webhook endpoint read
 * carries `event_types[].status` that neither the create nor the PATCH sends
 * (handlers/webhooks.ts). The subscription read DROPS the
 * `status_update_time` its own create carries (handlers/subscriptions.ts).
 * All three are Studio matching what sandbox sends on the write path, and
 * PayPal types the write and the read of each pair with ONE schema (`order`,
 * `webhook`, `subscription`), so a replay that answers the read shape answers
 * the documented resource rather than an invention of Studio's.
 *
 * The alternative weighed and not taken was freezing the two webhook rows to
 * match the payout, since both withhold a field on the write path on purpose.
 * The payout freeze is not about a field: `payout` and `payout_batch` are two
 * schemas, so re-reading there answers a different object, while the webhook
 * create, PATCH and GET are all typed `webhook` upstream, whose
 * `event_type.status` is `readOnly` rather than absent. Freezing them would
 * have pinned Studio's narrower write body as the replay contract on an
 * operation PayPal documents no replay for at all, and the same argument
 * would then have taken the orders trio with it, which is the whole value of
 * those rows: a refund taken since the capture shows up in the replay.
 *
 * One row breaks the rule on purpose and says so: `POST /v1/billing/plans` is
 * frozen while issue #370 is open, because a plan read rebuilds
 * `billing_cycles` from flattened columns and hands back different billing
 * terms from the ones the create answered. It is the only row whose read
 * answers different DATA for a resource nothing has changed; the three
 * differences above are a field present or absent, not a value rewritten.
 *
 * ── Two things the documents do not settle ────────────────────────────────
 *
 * 1. The status of a replayed Payments v2 capture. The idempotency guideline
 *    walks through exactly that call and keeps `201`: "If this request
 *    succeeds, PayPal returns the latest status of the request, which is the
 *    HTTP 201 Created status code and a JSON response body that shows captured
 *    payment details."
 *    https://developer.paypal.com/reference/guidelines/idempotency/
 *    PayPal's own OpenAPI document for the same operation says `200`:
 *    "Demonstrates an idempotent capture request where the same
 *    PayPal-Request-Id is used, resulting in a 200 OK response with existing
 *    capture details."
 *    https://github.com/paypal/paypal-rest-api-specifications/blob/90e8041ffe02d80c452d2b476bedd59a8d219bdc/openapi/payments_payment_v2.json
 *    The table follows the OpenAPI document, for three reasons: it is the more
 *    specific source (per-API reference, which the guideline itself defers to
 *    for anything API-shaped), it is the machine-readable artefact this repo
 *    already vendors and validates against, and Orders v2 says `200` for its
 *    own capture in the same words. The guideline's `201` is recorded here so
 *    a reader meeting it is not left thinking Studio never saw it.
 *
 * 2. What a replay answers AFTER the resource changed. Nothing in PayPal's
 *    documents, and no measurement in this repository, covers it: every
 *    replay test here replays immediately, and the one credentialed sandbox
 *    comparison (tests/contract/support/scenarios.ts) replays an order create
 *    before anything happens to the order. The current-state decision rests on
 *    the guideline sentence quoted above and on nothing else. It cannot be
 *    measured against the sandbox either: that needs buyer approval, and
 *    "sandbox has no headless way to give it" (CONTRIBUTING.md).
 *
 * Retention is per-API because PayPal says it is: "To determine whether your
 * API supports it and for information about how long the server stores the ID,
 * see the reference for your API."
 * https://developer.paypal.com/reference/guidelines/idempotency/
 */

import { asObject } from "@/lib/emulator/wire";

/** Where a row's answer comes from, and the word the docs and tests read. */
export type ReplayBasis = "sourced" | "approximation";

export interface ReplayFacet<T> {
  readonly value: T;
  readonly basis: ReplayBasis;
  /**
   * The document and sentence that fixes the value, or — for an
   * approximation — what Studio chose and why, with nothing to follow.
   */
  readonly source: string;
}

/** How to find the resource a replay re-renders. */
export interface ReplayResource {
  /**
   * The field of the ORIGINAL response body, which the cache keeps, that
   * carries the resource id: `id` for most, `payout_item_id` for a returned
   * payout item. The frozen body is therefore both the fallback and the
   * pointer, so the sequential and the concurrent replay paths find the
   * resource the same way without the cache carrying a second copy of the id.
   */
  readonly idField: string;
  /**
   * The emulator GET whose answer IS the current state, with `{id}`
   * substituted. Re-dispatched through the router, so a replay renders
   * exactly what a read renders and no second renderer can drift from it.
   */
  readonly read: readonly string[];
}

/**
 * What the replay sends as a body: the resource as it is now, the original
 * bytes, or nothing at all for a 204. A current-state row cannot exist
 * without the resource to read, which is why they are one type.
 */
export type ReplayRendering =
  | (ReplayFacet<"current-state"> & { readonly resource: ReplayResource })
  | ReplayFacet<"frozen">
  | ReplayFacet<"none">;

export interface ReplayRule {
  /** Method and path template, e.g. `POST /v2/checkout/orders/{id}/capture`. */
  readonly operation: string;
  readonly method: "POST" | "PATCH";
  /** Path segments; a braced segment (`{id}`) matches any one segment. */
  readonly segments: readonly string[];
  /**
   * The status a replayed SUCCESS answers. A cached refusal (a 422
   * ORDER_ALREADY_CAPTURED, a 404) replays as itself: this is the success
   * status, not a rewrite of everything the operation can answer.
   */
  readonly replayStatus: ReplayFacet<number>;
  readonly rendering: ReplayRendering;
  /** How long the request id is remembered. */
  readonly retentionMs: ReplayFacet<number>;
  /** One line: what a caller sees, and why this row answers that way. */
  readonly reason: string;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Six hours: the window Orders v2 publishes, and the emulator's historical
 * default for every operation. Rows PayPal publishes no window for keep it,
 * labelled as the approximation it is.
 */
export const DEFAULT_RETENTION_MS = 6 * HOUR_MS;

// ─── The sentences the sourced rows rest on ──────────────────────────────────
//
// Quoted from PayPal's published OpenAPI documents at the commit this repo
// vendors (lib/emulator/openapi/specs/README.md), and from the two prose pages
// linked in the header comment.

const SPECS =
  "https://github.com/paypal/paypal-rest-api-specifications/blob/90e8041ffe02d80c452d2b476bedd59a8d219bdc/openapi";

const ORDERS_WINDOW = `Orders v2 PayPal-Request-Id: "The server stores keys for 6 hours." ${SPECS}/checkout_orders_v2.json`;
const ORDERS_CREATE_200 = `Orders v2 orders.create: "A successful response to an idempotent request returns the HTTP 200 OK status code with a JSON response body that shows order details." ${SPECS}/checkout_orders_v2.json`;
const ORDERS_CAPTURE_200 = `Orders v2 orders.capture: "A successful response to an idempotent request returns the HTTP 200 OK status code with a JSON response body that shows captured payment details." ${SPECS}/checkout_orders_v2.json`;
const ORDERS_AUTHORIZE_200 = `Orders v2 orders.authorize: "A successful response to an idempotent request returns the HTTP 200 OK status code with a JSON response body that shows authorized payment details." ${SPECS}/checkout_orders_v2.json`;
const ORDERS_TRACK_200 = `approximation: the 200 this document publishes for orders.track.create ("A successful response to an idempotent request returns the HTTP 200 OK status code with a JSON response body that shows tracker details.", ${SPECS}/checkout_orders_v2.json) describes a repeat of the capture_id and tracking_number pair, not a header replay, and handleAddTracking already answers that pair itself; Studio replays the header path as the same 200 rather than inventing a second status for it`;
const ORDERS_TRACK_CURRENT_STATE = `approximation: the guideline sentence behind every current-state row is about PayPal-Request-Id, which this operation does not declare, so re-reading the order is Studio's choice, taken to match the orders rows beside it (${SPECS}/checkout_orders_v2.json)`;
const ORDERS_TRACK_KEY = `approximation: orders.track.create declares no PayPal-Request-Id at all, its parameters being id, authorization and paypal_auth_assertion, because "Idempotency for trackers is based on the capture_id and tracking_number combination sent in the request body" (${SPECS}/checkout_orders_v2.json), so the header path is Studio's, on the default window`;

const PAYMENTS_CAPTURE_200 = `Payments v2 authorizations.capture: "Demonstrates an idempotent capture request where the same PayPal-Request-Id is used, resulting in a 200 OK response with existing capture details." ${SPECS}/payments_payment_v2.json — the guideline's worked example keeps 201 for this same call (https://developer.paypal.com/reference/guidelines/idempotency/); the per-API document wins, see this file's header`;
const PAYMENTS_REFUND_200 = `Payments v2 captures.refund: "Demonstrates an idempotent refund request where the same PayPal-Request-Id is used, resulting in a 200 OK response with the existing refund details." ${SPECS}/payments_payment_v2.json`;
const PAYMENTS_NO_WINDOW = `approximation: payments_payment_v2.json declares the PayPal-Request-Id header for this operation and states no retention anywhere, so Studio keeps its default window`;
const REFUND_WINDOW =
  'REST requests, PayPal-Request-Id: "a user calls refund captured payment with the PayPal-Request-Id header that contains a unique user-provided ID. The user can make the call again with the same ID in the PayPal-Request-Id header for up to 45 days." https://developer.paypal.com/api/rest/requests/';
const PAYMENTS_VOID_NO_STATUS = `approximation: payments_payment_v2.json declares the header for authorizations.void and documents no idempotent example, so the replayed status is Studio's; 204 is what the void itself answers`;

const BILLING_WINDOW = `Subscriptions v1 PayPal-Request-Id: "The server stores keys for 72 hours." ${SPECS}/billing_subscriptions_v1.json`;
const CATALOG_WINDOW = `Catalog Products v1 PayPal-Request-Id: "The server stores keys for 72 hours." ${SPECS}/catalogs_products_v1.json`;
const BILLING_BOTH_STATUSES = `approximation: the document publishes both a 200 and a 201 response for this create and never says which one a replay gets (${SPECS}/billing_subscriptions_v1.json), so Studio follows the APIs that do say: 200`;
const CATALOG_BOTH_STATUSES = `approximation: the document publishes both a 200 and a 201 response for this create and never says which one a replay gets (${SPECS}/catalogs_products_v1.json), so Studio follows the APIs that do say: 200`;
const BILLING_NO_HEADER = `approximation: billing_subscriptions_v1.json declares PayPal-Request-Id on create and capture only, never on this operation, so both the replay and its window are Studio's`;
const CATALOG_NO_HEADER = `approximation: catalogs_products_v1.json declares PayPal-Request-Id on the create only, never on this operation, so both the replay and its window are Studio's`;
const ORDERS_NO_HEADER = `approximation: checkout_orders_v2.json declares no PayPal-Request-Id on this PATCH, so both the replay and its window are Studio's`;
const SUBSCRIPTION_CAPTURE_NO_STATUS = `approximation: the document publishes a 200 and a 202 for subscriptions.capture and states no replay status (${SPECS}/billing_subscriptions_v1.json); 202 is what the capture itself answers`;

const VAULT_WINDOW = `Payment Tokens v3 PayPal-Request-Id: "The server stores keys for 3 hours." ${SPECS}/vault_payment_tokens_v3.json — SHORTER than Studio's default, so a vault replay stops before an orders one would`;
const VAULT_SETUP_200 = `Payment Tokens v3 setup-tokens.create 200: "Idempotent response for a successful creation of setup token." ${SPECS}/vault_payment_tokens_v3.json`;
const VAULT_PAYMENT_200 = `Payment Tokens v3 payment-tokens.create 200: "Idempotent response for a successful creation of payment token." ${SPECS}/vault_payment_tokens_v3.json`;

const PAYOUTS_WINDOW = `Payouts v1 PayPal-Request-Id: "The server stores keys for 30 days." ${SPECS}/payments_payouts_batch_v1.json`;
const PAYOUTS_NO_STATUS = `approximation: payments_payouts_batch_v1.json documents the 201 create and no replay status — its duplicate protection is documented on sender_batch_id instead — so 200 is Studio's`;
const PAYOUTS_ITEM_NO_HEADER = `approximation: payouts-item.cancel declares no PayPal-Request-Id (${SPECS}/payments_payouts_batch_v1.json), so both the replay and its window are Studio's`;

/**
 * Why the payout create is frozen while the batch it names is readable: the
 * create answers a header and a link (buildPayoutCreated), the read answers
 * the batch with its `items` and, once processed, `time_completed`
 * (batchToWire). PayPal types them apart too, `payout` for the create and
 * `payout_batch` for the read, so this is a different object rather than a
 * fuller one. Same rule as DISPUTE_LINKS_ONLY below.
 */
const PAYOUT_CREATE_SHAPE =
  "approximation: the create answers the batch header and a link (PayPal's payout schema), while a re-read answers the batch with its items and time_completed (payout_batch), which handleCreatePayout withholds on purpose because an integration that expected them offline would break against sandbox; a replay that answered the other schema would teach the wrong contract, so the original body comes back and the self link reads the current batch";

/**
 * Why the plan create is frozen while the plan it names is readable, and why
 * only for now: handleCreatePlan echoes the caller's `billing_cycles`
 * verbatim, while planWire rebuilds them from the flattened price, interval,
 * intervalCount and trial.days columns the store keeps. Issue #370 is that
 * read; when it lands, the row goes back to a current-state one reading
 * `GET /v1/billing/plans/{id}`.
 */
const PLAN_CREATE_CYCLES =
  "approximation: the create echoes the billing_cycles the caller declared, while a re-read rebuilds them from Studio's flattened columns and does not round-trip them: a trial of WEEK x 1 with total_cycles 2 reads back as DAY x 14 with total_cycles 1, and a regular cycle's total_cycles 12 reads back as 0. A replay that answered those would hand back billing terms the create never did, so the original body comes back and the self link in it reads the plan as it stands. Temporary: issue #370 fixes the read, and this row returns to current state with it";

/** Why no dispute action re-renders: its answer carries no dispute state. */
const DISPUTE_LINKS_ONLY =
  "approximation: the action answers a links-only envelope that carries no dispute state, so a re-read would change the shape rather than refresh it";

const NO_HEADER_DISPUTES =
  "approximation: customer_disputes_v1.json contains no PayPal-Request-Id and no idempotency statement at all, so every part of this row is Studio's";
const NO_HEADER_WEBHOOKS =
  "approximation: notifications_webhooks_v1.json contains no PayPal-Request-Id and no idempotency statement at all, so every part of this row is Studio's";
const NO_HEADER_INVOICING =
  "approximation: invoicing_v2.json contains no PayPal-Request-Id and no idempotency statement at all, so every part of this row is Studio's";
const NO_HEADER_OAUTH =
  "approximation: no PayPal document declares PayPal-Request-Id for the token exchange, so replaying it at all is Studio's convenience";

/** The guideline sentence every current-state row rests on. */
const CURRENT_STATE =
  'Idempotency guideline: "PayPal provides the status of a request at the current time and not the status of the original request." https://developer.paypal.com/reference/guidelines/idempotency/';

// ─── The resources a replay re-reads ─────────────────────────────────────────

const ORDER: ReplayResource = {
  idField: "id",
  read: ["v2", "checkout", "orders", "{id}"],
};
const CAPTURE: ReplayResource = {
  idField: "id",
  read: ["v2", "payments", "captures", "{id}"],
};
const REFUND: ReplayResource = {
  idField: "id",
  read: ["v2", "payments", "refunds", "{id}"],
};
const SUBSCRIPTION: ReplayResource = {
  idField: "id",
  read: ["v1", "billing", "subscriptions", "{id}"],
};
const PRODUCT: ReplayResource = {
  idField: "id",
  read: ["v1", "catalogs", "products", "{id}"],
};
const WEBHOOK_ENDPOINT: ReplayResource = {
  idField: "id",
  read: ["v1", "notifications", "webhooks", "{id}"],
};
const INVOICE: ReplayResource = {
  idField: "id",
  read: ["v2", "invoicing", "invoices", "{id}"],
};
const PAYOUT_ITEM: ReplayResource = {
  idField: "payout_item_id",
  read: ["v1", "payments", "payouts-item", "{id}"],
};
const SETUP_TOKEN: ReplayResource = {
  idField: "id",
  read: ["v3", "vault", "setup-tokens", "{id}"],
};
const PAYMENT_TOKEN: ReplayResource = {
  idField: "id",
  read: ["v3", "vault", "payment-tokens", "{id}"],
};

// ─── Row builders ────────────────────────────────────────────────────────────

function sourced(value: number, source: string): ReplayFacet<number> {
  return { value, basis: "sourced", source };
}

function approximate(value: number, source: string): ReplayFacet<number> {
  return { value, basis: "approximation", source };
}

/** The resource as it is NOW, re-read through `resource.read`. */
function currentState(
  basis: ReplayBasis,
  source: string,
  resource: ReplayResource,
): ReplayRendering {
  return { value: "current-state", basis, source, resource };
}

/** The original body, byte for byte — there is no resource behind it. */
function frozenBody(basis: ReplayBasis, source: string): ReplayRendering {
  return { value: "frozen", basis, source };
}

/** Nothing: a 204 (or a 202 that answers empty) replays empty. */
function noBody(basis: ReplayBasis, source: string): ReplayRendering {
  return { value: "none", basis, source };
}

interface RowInput {
  readonly operation: string;
  readonly replayStatus: ReplayFacet<number>;
  readonly rendering: ReplayRendering;
  readonly retentionMs: ReplayFacet<number>;
  readonly reason: string;
}

/** `POST /v2/checkout/orders/{id}/capture` split into method and segments. */
function row(input: RowInput): ReplayRule {
  const [method, path] = input.operation.split(" ");
  if (method !== "POST" && method !== "PATCH") {
    throw new Error(
      `Replay table row is not POST or PATCH: ${input.operation}`,
    );
  }
  return {
    ...input,
    method,
    segments: (path ?? "").split("/").filter(Boolean),
  };
}

/**
 * A row per POST and PATCH on the hand-maintained route list
 * (tests/support/hand-maintained-routes.ts), in the order
 * lib/emulator/handlers/router.ts dispatches them. A route with no row here
 * falls to DEFAULT_REPLAY_RULE, and tests/unit/emulator-replay-table.test.ts
 * fails when a route on that list has no row, when a row names a route no
 * route on the list reaches, or when a row's path is one the router does not
 * serve at all (the guard dispatches every row and refuses the router's own
 * "No mock handler" 404).
 *
 * What that does NOT prove is the census direction: the list is typed by
 * hand, so a route added to the router and to neither the list nor this
 * table is held by nothing and replays on Studio's default with no test
 * failing. Dispatching cannot close that direction either, because it starts
 * from the rows. The list's own header says as much at length.
 */
export const REPLAY_RULES: readonly ReplayRule[] = [
  row({
    operation: "POST /v1/oauth2/token",
    replayStatus: approximate(200, NO_HEADER_OAUTH),
    rendering: frozenBody(
      "approximation",
      "approximation: the exchange mints a bearer token and stores no resource, so there is nothing to re-read",
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_OAUTH),
    reason:
      "A retried exchange hands back the same token rather than minting a second one.",
  }),
  row({
    operation: "POST /v2/checkout/orders",
    replayStatus: sourced(200, ORDERS_CREATE_200),
    rendering: currentState("sourced", CURRENT_STATE, ORDER),
    retentionMs: sourced(6 * HOUR_MS, ORDERS_WINDOW),
    reason:
      "The order as it stands now: a replay after the buyer approved shows APPROVED, not the CREATED the original 201 carried.",
  }),
  row({
    operation: "POST /v2/checkout/orders/{id}/capture",
    replayStatus: sourced(200, ORDERS_CAPTURE_200),
    rendering: currentState("sourced", CURRENT_STATE, ORDER),
    retentionMs: sourced(6 * HOUR_MS, ORDERS_WINDOW),
    reason:
      "The captured order as it stands now, so a refund since the capture is visible in the replay.",
  }),
  row({
    operation: "POST /v2/checkout/orders/{id}/authorize",
    replayStatus: sourced(200, ORDERS_AUTHORIZE_200),
    rendering: currentState("sourced", CURRENT_STATE, ORDER),
    retentionMs: sourced(6 * HOUR_MS, ORDERS_WINDOW),
    reason:
      "The authorized order as it stands now, so a capture or void since then is visible in the replay.",
  }),
  row({
    operation: "POST /v2/checkout/orders/{id}/track",
    replayStatus: approximate(200, ORDERS_TRACK_200),
    rendering: currentState("approximation", ORDERS_TRACK_CURRENT_STATE, ORDER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, ORDERS_TRACK_KEY),
    reason:
      "The order with its trackers as they stand now, which is the same 200 a repeat of the capture and tracking number pair already earns.",
  }),
  row({
    operation: "PATCH /v2/checkout/orders/{id}",
    replayStatus: approximate(204, ORDERS_NO_HEADER),
    rendering: noBody("approximation", ORDERS_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, ORDERS_NO_HEADER),
    reason: "The patch answers 204, and a replay of nothing is still nothing.",
  }),
  row({
    operation: "PATCH /v2/checkout/orders/{id}/trackers/{tracker}",
    replayStatus: approximate(204, ORDERS_NO_HEADER),
    rendering: noBody("approximation", ORDERS_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, ORDERS_NO_HEADER),
    reason: "The patch answers 204, and a replay of nothing is still nothing.",
  }),
  row({
    operation: "POST /v2/payments/captures/{id}/refund",
    replayStatus: sourced(200, PAYMENTS_REFUND_200),
    rendering: currentState("sourced", CURRENT_STATE, REFUND),
    retentionMs: sourced(45 * DAY_MS, REFUND_WINDOW),
    reason:
      "The refund as it stands now, remembered for the 45 days PayPal's own refund example promises.",
  }),
  row({
    operation: "POST /v2/payments/authorizations/{id}/capture",
    replayStatus: sourced(200, PAYMENTS_CAPTURE_200),
    rendering: currentState("sourced", CURRENT_STATE, CAPTURE),
    retentionMs: approximate(DEFAULT_RETENTION_MS, PAYMENTS_NO_WINDOW),
    reason:
      "The capture as it stands now, so a refund taken since is visible in the replay.",
  }),
  row({
    operation: "POST /v2/payments/authorizations/{id}/void",
    replayStatus: approximate(204, PAYMENTS_VOID_NO_STATUS),
    rendering: noBody("approximation", PAYMENTS_VOID_NO_STATUS),
    retentionMs: approximate(DEFAULT_RETENTION_MS, PAYMENTS_NO_WINDOW),
    reason: "The void answers 204, and a replay of nothing is still nothing.",
  }),
  row({
    operation: "POST /v1/billing/subscriptions",
    replayStatus: approximate(200, BILLING_BOTH_STATUSES),
    rendering: currentState("sourced", CURRENT_STATE, SUBSCRIPTION),
    retentionMs: sourced(72 * HOUR_MS, BILLING_WINDOW),
    reason:
      "The subscription as it stands now, so a replay after approval shows ACTIVE rather than APPROVAL_PENDING.",
  }),
  row({
    operation: "PATCH /v1/billing/subscriptions/{id}",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason: "The patch answers 204, and a replay of nothing is still nothing.",
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/suspend",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason:
      "The suspend answers 204, and the replay is what keeps a retry off the already-suspended guard.",
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/cancel",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason:
      "The cancel answers 204, and the replay is what keeps a retry off the already-cancelled guard.",
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/activate",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason:
      "The activate answers 204, and the replay is what keeps a retry off the already-active guard.",
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/revise",
    replayStatus: approximate(200, BILLING_NO_HEADER),
    rendering: frozenBody(
      "approximation",
      "approximation: the revise 200 is a plan_id and an approve link, not the subscription, so no read renders the same shape",
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason:
      "The same approve link comes back, so a retry sends the buyer to the approval already in flight.",
  }),
  row({
    operation: "POST /v1/billing/subscriptions/{id}/capture",
    replayStatus: approximate(202, SUBSCRIPTION_CAPTURE_NO_STATUS),
    rendering: noBody("approximation", SUBSCRIPTION_CAPTURE_NO_STATUS),
    retentionMs: sourced(72 * HOUR_MS, BILLING_WINDOW),
    reason:
      "The capture is accepted asynchronously and answers 202 with no body, so the replay answers the same.",
  }),
  row({
    operation: "POST /v1/billing/plans",
    replayStatus: approximate(200, BILLING_BOTH_STATUSES),
    rendering: frozenBody("approximation", PLAN_CREATE_CYCLES),
    retentionMs: sourced(72 * HOUR_MS, BILLING_WINDOW),
    reason:
      "The billing cycles the create answered, which a plan read still rebuilds from Studio's columns rather than round-trips (issue #370); the self link in the body reads the plan as it stands.",
  }),
  row({
    operation: "PATCH /v1/billing/plans/{id}",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason: "The patch answers 204, and a replay of nothing is still nothing.",
  }),
  row({
    operation: "POST /v1/billing/plans/{id}/activate",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason: "The activate answers 204, so the replay is bodiless too.",
  }),
  row({
    operation: "POST /v1/billing/plans/{id}/deactivate",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason: "The deactivate answers 204, so the replay is bodiless too.",
  }),
  row({
    operation: "POST /v1/billing/plans/{id}/update-pricing-schemes",
    replayStatus: approximate(204, BILLING_NO_HEADER),
    rendering: noBody("approximation", BILLING_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, BILLING_NO_HEADER),
    reason:
      "The pricing update answers 204, so a retry does not apply the schemes twice.",
  }),
  row({
    operation: "POST /v1/catalogs/products",
    replayStatus: approximate(200, CATALOG_BOTH_STATUSES),
    rendering: currentState("sourced", CURRENT_STATE, PRODUCT),
    retentionMs: sourced(72 * HOUR_MS, CATALOG_WINDOW),
    reason: "The product as it stands now, edits since the create included.",
  }),
  row({
    operation: "PATCH /v1/catalogs/products/{id}",
    replayStatus: approximate(204, CATALOG_NO_HEADER),
    rendering: noBody("approximation", CATALOG_NO_HEADER),
    retentionMs: approximate(DEFAULT_RETENTION_MS, CATALOG_NO_HEADER),
    reason: "The patch answers 204, and a replay of nothing is still nothing.",
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/accept-claim",
    replayStatus: approximate(200, NO_HEADER_DISPUTES),
    rendering: frozenBody("approximation", DISPUTE_LINKS_ONLY),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_DISPUTES),
    reason: "The same links come back, and the claim is accepted once.",
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/adjudicate",
    replayStatus: approximate(200, NO_HEADER_DISPUTES),
    rendering: frozenBody("approximation", DISPUTE_LINKS_ONLY),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_DISPUTES),
    reason: "The same links come back, and the adjudication happens once.",
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/provide-evidence",
    replayStatus: approximate(200, NO_HEADER_DISPUTES),
    rendering: frozenBody("approximation", DISPUTE_LINKS_ONLY),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_DISPUTES),
    reason: "The same links come back, and the evidence lands once.",
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/send-message",
    replayStatus: approximate(200, NO_HEADER_DISPUTES),
    rendering: frozenBody("approximation", DISPUTE_LINKS_ONLY),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_DISPUTES),
    reason: "The same links come back, and the message is posted once.",
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/make-offer",
    replayStatus: approximate(200, NO_HEADER_DISPUTES),
    rendering: frozenBody("approximation", DISPUTE_LINKS_ONLY),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_DISPUTES),
    reason: "The same links come back, and one offer is made.",
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/accept-offer",
    replayStatus: approximate(200, NO_HEADER_DISPUTES),
    rendering: frozenBody("approximation", DISPUTE_LINKS_ONLY),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_DISPUTES),
    reason: "The same links come back, and the offer is accepted once.",
  }),
  row({
    operation: "POST /v1/customer/disputes/{id}/escalate",
    replayStatus: approximate(200, NO_HEADER_DISPUTES),
    rendering: frozenBody("approximation", DISPUTE_LINKS_ONLY),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_DISPUTES),
    reason: "The same links come back, and the dispute escalates once.",
  }),
  row({
    operation: "POST /v1/notifications/webhooks",
    replayStatus: approximate(200, NO_HEADER_WEBHOOKS),
    rendering: currentState(
      "approximation",
      NO_HEADER_WEBHOOKS,
      WEBHOOK_ENDPOINT,
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_WEBHOOKS),
    reason:
      "The endpoint as it stands now, event types edited since the create included.",
  }),
  row({
    operation: "PATCH /v1/notifications/webhooks/{id}",
    replayStatus: approximate(200, NO_HEADER_WEBHOOKS),
    rendering: currentState(
      "approximation",
      NO_HEADER_WEBHOOKS,
      WEBHOOK_ENDPOINT,
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_WEBHOOKS),
    reason:
      "The patch answers the endpoint, so the replay answers the endpoint as it stands now.",
  }),
  row({
    operation: "POST /v1/notifications/webhooks-events/{id}/resend",
    replayStatus: approximate(202, NO_HEADER_WEBHOOKS),
    rendering: noBody("approximation", NO_HEADER_WEBHOOKS),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_WEBHOOKS),
    reason:
      "The resend is accepted asynchronously with no body, and the replay does not deliver a second time.",
  }),
  row({
    operation: "POST /v1/notifications/verify-webhook-signature",
    replayStatus: approximate(200, NO_HEADER_WEBHOOKS),
    rendering: frozenBody(
      "approximation",
      "approximation: the verdict is computed from the request and stores nothing, so the frozen body is also the current answer",
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_WEBHOOKS),
    reason:
      "The same verification_status comes back, which is what re-running the check would compute anyway.",
  }),
  row({
    operation: "POST /v2/invoicing/generate-next-invoice-number",
    replayStatus: approximate(200, NO_HEADER_INVOICING),
    rendering: frozenBody(
      "approximation",
      "approximation: re-rendering would mint the NEXT number and hand back a different one, which is the opposite of what a retry asks for",
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_INVOICING),
    reason:
      "The retry keeps the number the first call reserved rather than burning another.",
  }),
  row({
    operation: "POST /v2/invoicing/invoices",
    replayStatus: approximate(200, NO_HEADER_INVOICING),
    rendering: currentState("approximation", NO_HEADER_INVOICING, INVOICE),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_INVOICING),
    reason:
      "The invoice as it stands now, so a replay after sending it shows SENT rather than DRAFT.",
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/send",
    replayStatus: approximate(200, NO_HEADER_INVOICING),
    rendering: frozenBody(
      "approximation",
      "approximation: the send 200 is a self link, not the invoice, so there is no resource state in it to refresh",
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_INVOICING),
    reason: "The same link comes back, and the buyer is emailed once.",
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/cancel",
    replayStatus: approximate(204, NO_HEADER_INVOICING),
    rendering: noBody("approximation", NO_HEADER_INVOICING),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_INVOICING),
    reason: "The cancel answers 204, and the cancellation notice goes once.",
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/payments",
    replayStatus: approximate(200, NO_HEADER_INVOICING),
    rendering: frozenBody(
      "approximation",
      "approximation: the body is the payment_id alone and the emulator has no per-payment read, so a re-render could only restate it",
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_INVOICING),
    reason: "The same payment_id comes back, so one recorded payment, not two.",
  }),
  row({
    operation: "POST /v2/invoicing/invoices/{id}/generate-qr-code",
    replayStatus: approximate(200, NO_HEADER_INVOICING),
    rendering: frozenBody(
      "approximation",
      "approximation: the body is image/png bytes, replayed verbatim with the content type the handler declared",
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, NO_HEADER_INVOICING),
    reason: "The same PNG comes back rather than a re-drawn one.",
  }),
  row({
    operation: "POST /v1/payments/payouts",
    replayStatus: approximate(200, PAYOUTS_NO_STATUS),
    rendering: frozenBody("approximation", PAYOUT_CREATE_SHAPE),
    retentionMs: sourced(30 * DAY_MS, PAYOUTS_WINDOW),
    reason:
      "The batch header the create answered, and the self link in it reads the batch as it stands now, items and all.",
  }),
  row({
    operation: "POST /v1/payments/payouts-item/{id}/cancel",
    replayStatus: approximate(200, PAYOUTS_ITEM_NO_HEADER),
    rendering: currentState(
      "approximation",
      PAYOUTS_ITEM_NO_HEADER,
      PAYOUT_ITEM,
    ),
    retentionMs: approximate(DEFAULT_RETENTION_MS, PAYOUTS_ITEM_NO_HEADER),
    reason: "The returned item as it stands now, and the money goes back once.",
  }),
  row({
    operation: "POST /v3/vault/setup-tokens",
    replayStatus: sourced(200, VAULT_SETUP_200),
    rendering: currentState("sourced", CURRENT_STATE, SETUP_TOKEN),
    retentionMs: sourced(3 * HOUR_MS, VAULT_WINDOW),
    reason:
      "The setup token as it stands now, so a replay after the buyer approved shows APPROVED.",
  }),
  row({
    operation: "POST /v3/vault/payment-tokens",
    replayStatus: sourced(200, VAULT_PAYMENT_200),
    rendering: currentState("sourced", CURRENT_STATE, PAYMENT_TOKEN),
    retentionMs: sourced(3 * HOUR_MS, VAULT_WINDOW),
    reason:
      "The saved instrument as it stands now, and one token rather than two.",
  }),
];

/**
 * What an operation with no row gets: the status it answered, its own body,
 * and the default window. Reachable only for a path the router does not serve
 * (its 404 is cached like any other definitive answer) or for one the router
 * serves that neither the table nor the hand-maintained route list names.
 */
export const DEFAULT_REPLAY_RULE: ReplayRule = {
  operation: "(no row)",
  method: "POST",
  segments: [],
  replayStatus: approximate(
    0,
    "approximation: no row, so the status the operation answered is replayed unchanged",
  ),
  rendering: frozenBody(
    "approximation",
    "approximation: no row, so there is no resource to re-read and the original body is replayed",
  ),
  retentionMs: approximate(
    DEFAULT_RETENTION_MS,
    "approximation: no row, so Studio's default window applies",
  ),
  reason:
    "An operation the table does not name replays exactly what it answered, for six hours.",
};

/** A braced segment (`{id}`, `{tracker}`) matches one segment; every other
 *  segment matches itself. */
function matches(rule: ReplayRule, segments: readonly string[]): boolean {
  if (rule.segments.length !== segments.length) return false;
  return rule.segments.every(
    (expected, index) =>
      expected.startsWith("{") || expected === segments[index],
  );
}

/**
 * Indexed by method and segment count, so a replay walks the handful of rows
 * that could possibly match rather than all of them. Built once, at import.
 */
const BY_SHAPE: Record<string, ReplayRule[]> = {};
for (const rule of REPLAY_RULES) {
  const shape = `${rule.method} ${rule.segments.length}`;
  (BY_SHAPE[shape] ??= []).push(rule);
}

/** The replay rule for this operation, or the default when it has no row. */
export function replayRuleFor(
  method: string,
  segments: readonly string[],
): ReplayRule {
  const rows = BY_SHAPE[`${method} ${segments.length}`];
  return rows?.find((row) => matches(row, segments)) ?? DEFAULT_REPLAY_RULE;
}

/**
 * The status a replay answers: the row's for a success, and the status itself
 * for anything else. A cached business refusal replays as the refusal it was —
 * a 422 ORDER_ALREADY_CAPTURED is not a success the table has an opinion on.
 */
export function replayStatusFor(
  rule: ReplayRule,
  cachedStatus: number,
): number {
  const success = cachedStatus >= 200 && cachedStatus < 300;
  return success ? rule.replayStatus.value : cachedStatus;
}

/**
 * The id of the resource to re-read, dug out of the original response body, or
 * null when the row keeps a frozen body, the cached answer was a refusal, or
 * the field is not there (a body shape that changed under the table).
 */
export function replayResourceId(
  rule: ReplayRule,
  cachedStatus: number,
  body: unknown,
): string | null {
  if (rule.rendering.value !== "current-state") return null;
  if (cachedStatus < 200 || cachedStatus >= 300) return null;

  // `asObject` is the emulator's own narrowing for "this came off the wire":
  // a non-object yields {}, so a body whose shape has drifted under the table
  // ends as undefined here and falls back to the frozen answer.
  const value = asObject(body)[rule.rendering.resource.idField];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The read path for that id: the braced segment filled in, ready for the
 *  router. */
export function replayReadSegments(rule: ReplayRule, id: string): string[] {
  if (rule.rendering.value !== "current-state") return [];
  return rule.rendering.resource.read.map((segment) =>
    segment.startsWith("{") ? id : segment,
  );
}
