/**
 * Which PayPal resources a recorded API call names, read off the call itself.
 *
 * The rule this file exists to keep (issues #283 and #356): a log row and a
 * resource are linked only by an id that is genuinely IN the exchange, either
 * in the request path or in the response body. Nothing is inferred from an
 * amount, a timestamp, or the shape of an id. That matters because a guessed
 * edge between two payment records is a false financial relationship, and it
 * looks exactly like a true one.
 *
 * Three consequences worth stating, because all three are deliberate absences:
 *
 *   • Orders v2 and Transaction Search stay separate records. A reporting row
 *     reports `paypal_reference_id` with type `ODR`, which names an order,
 *     and promoting that into an order link is exactly the merge the issues
 *     forbid: one call would then sit on two different resources' timelines
 *     as though it had touched both. A reporting call links to the
 *     transaction ids it returned and to nothing else.
 *   • The `up` link on a refund is not followed. lib/event-mapping.ts does
 *     derive an order id from an emulator capture id there (ORD-X ⇄ CAP-X),
 *     which is sound for PayPal Emulator's own webhooks and is still id parsing. Ids
 *     are opaque here: a kind comes from WHERE the id was found, never from
 *     what it looks like.
 *   • The cross-model ids the #356 families hand out are left alone for the
 *     same reason as `paypal_reference_id`: a payout item's
 *     `transaction_id` and a dispute's `seller_transaction_id` name a row in
 *     another API's model, and which model is a guess from the field's
 *     position rather than something the answer states. A payout links to
 *     payout ids, a dispute to its dispute id.
 *
 * Pure and free of "server-only" on purpose, like lib/event-mapping.ts: the
 * store calls it at insert time, the Requests page renders its labels, and
 * the unit tests exercise it without a database.
 *
 * Sources for the field positions below (the response shape per endpoint is
 * the whole basis for a kind):
 *   https://developer.paypal.com/docs/api/orders/v2/
 *   https://developer.paypal.com/docs/api/payments/v2/
 *   https://developer.paypal.com/docs/api/subscriptions/v1/
 *   https://developer.paypal.com/docs/api/transaction-search/v1/
 *   https://developer.paypal.com/docs/api/invoicing/v2/
 *   https://developer.paypal.com/docs/api/payments.payouts-batch/v1/
 *   https://developer.paypal.com/docs/api/customer-disputes/v1/
 */

import { parseJson } from "@/lib/row-parse";

/** Every kind of resource a recorded call can be linked to. */
export const RESOURCE_KINDS = [
  "order",
  "authorization",
  "capture",
  "refund",
  "subscription",
  /** A Transaction Search row. Never an order, see the header. */
  "transaction",
  /**
   * The three #356 added, because PayPal Emulator serves all three of these APIs
   * (lib/emulator/handlers/invoicing.ts, payouts.ts and disputes.ts) and a
   * call to any of them used to store no link at all: a developer could
   * create an invoice, send a payout or open a dispute and the data map had
   * nothing to show.
   */
  "invoice",
  /** A Payouts v1 batch OR one of its items, see RESOURCE_KIND_LABELS. */
  "payout",
  "dispute",
] as const;

export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Where in the exchange the id was found. The evidence for the link. */
export type ResourceRefSource = "path" | "response";

export interface ResourceRef {
  id: string;
  kind: ResourceKind;
  source: ResourceRefSource;
}

/**
 * The two guards a read needs, because a stored kind or source is a string
 * from a column: a build that predates a kind must not present a value it
 * cannot explain (lib/row-parse.ts's parseEnum takes a fallback, and there is
 * no honest fallback for "what kind of resource is this").
 */
export function isResourceKind(value: string): value is ResourceKind {
  return (RESOURCE_KINDS as readonly string[]).includes(value);
}

export function isResourceSource(value: string): value is ResourceRefSource {
  return value === "path" || value === "response";
}

/**
 * Ids kept per recorded call.
 *
 * A Transaction Search page can carry hundreds of transaction ids, so this is
 * the bound on an otherwise unbounded per-row write. The index is a way to
 * find the call again, not an archive of it.
 *
 * It bounds the FULL answer rather than the stored copy of it: the proxy route
 * extracts before it truncates the body for storage, because JSON cut off at
 * 20 KB does not parse and yields no ids at all rather than the first few.
 * This comment used to claim the stored truncation gave a prefix of the ids,
 * and review measured the truth: a 26 KB reporting answer gave none.
 */
export const MAX_RESOURCE_REFS = 20;

/**
 * The longest id stored. PayPal's are well under it (an order or capture id
 * is 17 characters, a subscription id 14), and the cap is what stops a body
 * field that merely SITS where an id should be from widening the column.
 */
const MAX_ID_LENGTH = 64;

/** Said wherever a resource has no recorded calls. One wording, one home. */
export const NO_CALLS_FOR_ID = "No API calls recorded for this id.";

/** How each kind reads in the UI. */
export const RESOURCE_KIND_LABELS: Record<ResourceKind, string> = {
  order: "Order",
  authorization: "Authorization",
  capture: "Capture",
  refund: "Refund",
  subscription: "Subscription",
  // Named for the API that reports it, because the whole point of keeping the
  // two models apart is that a developer can see which one they are looking
  // at (the `kind` column in lib/sync-store.ts draws the same line).
  transaction: "Reported transaction",
  invoice: "Invoice",
  // One label for a batch and for one of its items, because that is the
  // truth about the ids: Payouts v1 hands out a `payout_batch_id` and a
  // `payout_item_id`, and both are opaque, so nothing here can tell which
  // of the two an id is without parsing it. A developer reading the chip
  // has the id beside the word and the call in the trace.
  payout: "Payout",
  dispute: "Dispute",
};

/** How the evidence for a link reads in the UI. */
export const RESOURCE_SOURCE_LABELS: Record<ResourceRefSource, string> = {
  path: "in the request path",
  response: "in the response body",
};

/**
 * The kinds that address a row on the Payments page, and so a timeline: an
 * Orders v2 order by its id, a Transaction Search row by its transaction id.
 *
 * A capture, an authorization or a refund is a STEP on an order's timeline
 * rather than a record of its own, so it has no page to link to. The call
 * that produced one almost always names its order too — in the path for an
 * Orders v2 capture, in `supplementary_data.related_ids` for a Payments v2
 * one — and that is the link a developer follows. Deriving the order from
 * the capture id's shape would be the id parsing this file refuses.
 *
 * An invoice, a payout and a dispute are not payment records either, for a
 * different reason: each has its own dashboard page, but a Payments row is an
 * Orders v2 order or a reported transaction and neither of those is what an
 * invoice id names. Adding one here would send a developer to a Payments
 * lookup that can only answer "not found": lib/sync-store.ts's
 * getPaymentById reads synced_transactions and nothing else, and an invoice
 * lives in its own table.
 */
const PAYMENT_RECORD_KINDS = [
  "order",
  "transaction",
] as const satisfies readonly ResourceKind[];

/** An `order` or a `transaction`: the two kinds a timeline link can open. */
export type PaymentRecordKind = (typeof PAYMENT_RECORD_KINDS)[number];

export function isPaymentRecordKind(
  kind: ResourceKind,
): kind is PaymentRecordKind {
  return (PAYMENT_RECORD_KINDS as readonly ResourceKind[]).includes(kind);
}

/**
 * One id named as one kind: what a timeline link is resolved FROM. An id
 * string is only unique within a kind, so neither half identifies a record
 * on its own (lib/sync-store.ts's resolvePaymentRowKeys answers the pair).
 */
export interface PaymentRecordRef {
  id: string;
  kind: PaymentRecordKind;
}

/**
 * The key a resolved row key is stored under, and the React key of a ref in
 * a list. Written once because a lookup that dropped the kind is exactly the
 * collision issue #384 is about.
 */
export function resourceRefKey(kind: ResourceKind, id: string): string {
  return `${kind}:${id}`;
}

/**
 * Said wherever a payment id resolves to no single stored record, on both
 * surfaces that offer a timeline link. One meaning, two lengths, one home.
 *
 * True of all three ways resolution comes up empty: the record was never
 * synced, it has been removed, or the id covers several reporting rows. In
 * every one of them there is no single timeline to open, and a link that
 * picked a record would be the merge issues #283 and #356 forbid.
 *
 * Neither sentence carries the advice: the way out is the control beside it,
 * a link to the Payments page filtered by the id ({@link PAYMENT_SEARCH_LABEL}).
 * The Payments page is the honest first move in all three cases, where a
 * sync only helps the first, and it is where the several-rows case used to
 * land on its own (app/dashboard/payments/[id]/page.tsx redirects a
 * transaction_id covering several rows to `?q=`).
 *
 * The panel says the short form because one expanded row can list
 * {@link MAX_RESOURCE_REFS} ids and none of them resolves before a sync: the
 * header's full sentence, twenty times over, is what a screen reader then
 * reads out.
 */
export const NO_TIMELINE_FOR_ID =
  "PayPal Emulator has no single stored record for this id, so there is no timeline " +
  "to open.";

export const NO_TIMELINE_SHORT = "No single stored record, so no timeline.";

/** The control both surfaces offer instead of the link they cannot build. */
export const PAYMENT_SEARCH_LABEL = "Find this payment";

/** The Payments page, filtered to one id: every row that answers to it. */
export function paymentSearchHref(id: string): string {
  return `/dashboard/payments?q=${encodeURIComponent(id)}`;
}

/** The sandbox comparison page (#358): API Requests' second reading of a call. */
export const COMPARE_WITH_EMULATOR_HREF = "/dashboard/requests/compare";

/**
 * The comparison of one sandbox recording, and of one emulator recording
 * beside it when one is chosen. Ids travel in the URL so a comparison can be
 * linked and reloaded; the page looks each up in the file it belongs to.
 */
export function compareWithEmulatorHref(
  sandboxLogId: string,
  emulatorLogId?: string,
): string {
  const query = new URLSearchParams({ sandbox: sandboxLogId });
  if (emulatorLogId !== undefined) query.set("emulator", emulatorLogId);
  return `${COMPARE_WITH_EMULATOR_HREF}?${query.toString()}`;
}

/**
 * The PayPal collections a path can address, and the kind of resource each
 * one holds. Matched on the normalized path, so the id and the action after
 * the collection are positional rather than pattern-matched out of a URL.
 */
const COLLECTIONS = {
  orders: { prefix: "v2/checkout/orders", kind: "order" },
  authorizations: {
    prefix: "v2/payments/authorizations",
    kind: "authorization",
  },
  captures: { prefix: "v2/payments/captures", kind: "capture" },
  refunds: { prefix: "v2/payments/refunds", kind: "refund" },
  subscriptions: { prefix: "v1/billing/subscriptions", kind: "subscription" },
  transactions: { prefix: "v1/reporting/transactions", kind: "transaction" },
  // Invoicing v2, Payouts v1 and Customer Disputes v1: the prefixes PayPal
  // publishes in the documents PayPal Emulator vendors, and the ones the emulator
  // routes on (lib/emulator/openapi/specs/invoicing_v2.json,
  // payments_payouts_batch_v1.json and customer_disputes_v1.json, matched in
  // lib/emulator/handlers/router.ts).
  invoices: { prefix: "v2/invoicing/invoices", kind: "invoice" },
  payouts: { prefix: "v1/payments/payouts", kind: "payout" },
  // A separate collection rather than a path under `payouts`, because that is
  // how PayPal addresses an item: `payouts-item/{payout_item_id}`, a sibling
  // of `payouts`. The hyphen is what keeps the two apart here too, since a
  // prefix matches on `${prefix}/` and `payouts-item/...` is not that.
  payoutItems: { prefix: "v1/payments/payouts-item", kind: "payout" },
  disputes: { prefix: "v1/customer/disputes", kind: "dispute" },
} as const satisfies Record<string, { prefix: string; kind: ResourceKind }>;

type CollectionName = keyof typeof COLLECTIONS;

interface PathParts {
  collection: CollectionName;
  /** The id addressed, absent on a create or a list. */
  resourceId?: string;
  /** The sub-action, e.g. `capture` on an order or `refund` on a capture. */
  action?: string;
}

/**
 * Split a recorded path into the collection it addresses, the id it names and
 * the action it performs. Undefined for a path in none of the collections
 * above (a token exchange, a webhook registration, a product, a plan, or
 * `v2/invoicing/generate-next-invoice-number`, which sits beside the invoice
 * collection rather than in it): those carry no resource this correlation
 * covers.
 */
function readPath(path: string): PathParts | undefined {
  const normalized = path.split("?")[0]?.replace(/^\/+/, "") ?? "";
  for (const name of Object.keys(COLLECTIONS) as CollectionName[]) {
    const { prefix } = COLLECTIONS[name];
    if (normalized === prefix) return { collection: name };
    if (!normalized.startsWith(`${prefix}/`)) continue;
    // The first segment after the collection is the id, the second the
    // action. A deeper path (`.../trackers/{tracker_id}`) still names its
    // order in that first segment, which is the id this links on.
    const rest = normalized.slice(prefix.length + 1).split("/");
    const resourceId = rest[0];
    const action = rest[1];
    return {
      collection: name,
      ...(resourceId ? { resourceId } : {}),
      ...(action ? { action } : {}),
    };
  }
  return undefined;
}

/**
 * The endpoint a recorded path addresses, with the id in its collection's id
 * position written as `{id}` and the query string dropped:
 * `/v2/checkout/orders/5O1…/capture?x=1` is `/v2/checkout/orders/{id}/capture`.
 *
 * Positional, from the same COLLECTIONS table extractResourceRefs reads, so
 * no segment is judged by what it looks like. A path outside those
 * collections, and any segment past the first id (a tracker id), is kept
 * exactly as recorded: two calls that differ there stay two endpoints rather
 * than being merged on a guess. The recurring-error inbox groups on this
 * (lib/error-groups.ts).
 */
export function endpointTemplate(path: string): string {
  const normalized = path.split("?")[0]?.replace(/^\/+/, "") ?? "";
  const parts = readPath(path);
  if (!parts?.resourceId) return `/${normalized}`;
  const { prefix } = COLLECTIONS[parts.collection];
  const afterId = normalized.slice(prefix.length + 1 + parts.resourceId.length);
  return `/${prefix}/{id}${afterId}`;
}

/**
 * What the resource in a response's top-level `id` IS, per endpoint.
 *
 * This is the one place the action in the path matters: a POST to
 * `/v2/payments/captures/{id}/refund` answers with a REFUND, whose id has
 * nothing to do with the capture in the path, and a POST to
 * `/v2/payments/authorizations/{id}/capture` answers with a capture. Reading
 * either answer as its collection's kind would file it under the wrong
 * resource. Every Orders v2 answer — create, capture, authorize, confirm —
 * is the order itself; the capture it minted is inside `purchase_units`.
 *
 * `/v1/billing/subscriptions/{id}/capture` is the third: PayPal documents the
 * answer as a transaction
 * (https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_capture),
 * so its id is filed as one and not as the subscription in the path, which
 * gets its own link from there. PayPal Emulator's emulator answers 202 with no body,
 * so this only bites against the sandbox, which is exactly the case a
 * developer would then not be able to explain (found in review).
 */
function answerKind(parts: PathParts): ResourceKind {
  const { collection, action } = parts;
  if (collection === "authorizations" && action === "capture") return "capture";
  if (collection === "captures" && action === "refund") return "refund";
  if (collection === "subscriptions" && action === "capture") {
    return "transaction";
  }
  return COLLECTIONS[collection].kind;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The explicit resource ids a recorded exchange names.
 *
 * Path first, so an id present in both places is attributed to the path: that
 * is the stronger evidence, since it is what the caller addressed rather than
 * what the target chose to echo back.
 *
 * Called once per row at insert time (lib/api-log-store.ts), never on a read
 * — the same trade lib/event-mapping.ts makes for webhook deliveries, and for
 * the same reason: a page that cross-references rows must not re-parse every
 * stored body to do it.
 */
export function extractResourceRefs(input: {
  path: string;
  responseBody: string;
}): ResourceRef[] {
  const parts = readPath(input.path);
  if (!parts) return [];

  const refs: ResourceRef[] = [];
  const seen = new Set<string>();
  /**
   * Keep an id ONCE, with the kind and the source it was first found under,
   * in discovery order, up to the cap. Once and not once per kind, because
   * the stored link is keyed by (call, id): one id names one thing, and path
   * order is what settles which — what the caller addressed outranks what
   * the target echoed back.
   *
   * The candidate is `unknown` because most of these come straight out of a
   * parsed body. A string that is trimmed, non-empty, whitespace-free and
   * within MAX_ID_LENGTH is kept, which is deliberately NOT a check of the
   * id's shape: that would be parsing it.
   */
  const add = (
    candidate: unknown,
    kind: ResourceKind,
    source: ResourceRefSource,
  ): void => {
    if (refs.length >= MAX_RESOURCE_REFS) return;
    if (typeof candidate !== "string") return;
    const id = candidate.trim();
    if (!id || id.length > MAX_ID_LENGTH || /\s/.test(id)) return;
    if (seen.has(id)) return;
    seen.add(id);
    refs.push({ id, kind, source });
  };

  if (parts.resourceId) {
    add(parts.resourceId, COLLECTIONS[parts.collection].kind, "path");
  }

  const body = parseJson<Record<string, unknown>>(input.responseBody, {});
  add(body.id, answerKind(parts), "response");

  // Orders v2 nests what a capture or an authorize minted.
  for (const unit of asArray(body.purchase_units)) {
    const payments = asRecord(asRecord(unit)?.payments);
    if (!payments) continue;
    for (const capture of asArray(payments.captures)) {
      add(asRecord(capture)?.id, "capture", "response");
    }
    for (const authorization of asArray(payments.authorizations)) {
      add(asRecord(authorization)?.id, "authorization", "response");
    }
    for (const refund of asArray(payments.refunds)) {
      add(asRecord(refund)?.id, "refund", "response");
    }
  }

  // Payments v2 states a resource's relatives outright, which is the only
  // reason a capture or refund answer can reach its order at all.
  const related = asRecord(asRecord(body.supplementary_data)?.related_ids);
  if (related) {
    add(related.order_id, "order", "response");
    add(related.authorization_id, "authorization", "response");
    add(related.capture_id, "capture", "response");
  }

  // Transaction Search, its own ids only: `paypal_reference_id` names an
  // order and is deliberately left alone (see the header).
  for (const detail of asArray(body.transaction_details)) {
    const info = asRecord(asRecord(detail)?.transaction_info);
    add(info?.transaction_id, "transaction", "response");
  }

  // Invoicing v2 needs no read of its own, and that is the point worth
  // writing down: an invoice is keyed by a plain `id`, which the read above
  // already took, and every other id-shaped thing on the answer is refused.
  // What is refused, and why:
  //   • `detail.invoice_number` — the human number a merchant prints. The
  //     emulator mints it separately from the id and says why
  //     (lib/emulator/wire.ts, buildInvoice): an integration that reconciles
  //     on the number must not be able to read it as the id. It also repeats
  //     across accounts, so a link on it would join one developer's invoice
  //     to another's.
  //   • `items[].id` — a line on the invoice, not a resource. The emulator
  //     derives it from the line's position (`ITEM-1`), which is as good a
  //     demonstration as any that it addresses nothing.
  //   • `payments.transactions[].payment_id` — the merchant's note of money
  //     taken outside PayPal, which belongs to no collection here.
  //   • the entries of a list page. A list is walked only for Transaction
  //     Search, where the list IS the endpoint: there is no
  //     `/v1/reporting/transactions/{id}` to address a row by. Invoices,
  //     disputes and payouts each have their own read, so walking their
  //     pages would put one browse call on twenty resources' timelines.

  // Customer Disputes v1 publishes no `id` at all: the dispute is
  // `dispute_id`, which is also the field PayPal Emulator's event feed reads
  // (lib/event-mapping.ts). `disputed_transactions[].seller_transaction_id`
  // is left alone as a cross-model id, see the header.
  //
  // Every dispute endpoint PayPal publishes carries the id in the path as
  // well, so this read is the net rather than the common case: it keeps the
  // rule uniform (the body's own name for the resource is evidence) and it
  // is what still links a dispute whose path id could not be stored.
  add(body.dispute_id, "dispute", "response");

  // Payouts v1 publishes no `id` either. The batch is named in
  // `batch_header.payout_batch_id`, which is ALL the create 201 carries; a
  // batch read lists its items; an item read names the item and its batch.
  // Left alone: `sender_batch_id` and `sender_item_id`, which are the
  // caller's own strings rather than PayPal's ids (the emulator invents an
  // item one when the caller omits it, lib/emulator/handlers/payouts.ts), so
  // two integrations can pick the same one and neither addresses anything;
  // and `transaction_id` on a landed item, which is cross-model.
  add(asRecord(body.batch_header)?.payout_batch_id, "payout", "response");
  add(body.payout_batch_id, "payout", "response");
  add(body.payout_item_id, "payout", "response");
  for (const item of asArray(body.items)) {
    add(asRecord(item)?.payout_item_id, "payout", "response");
  }

  return refs;
}

// ─── Deliveries ──────────────────────────────────────────────────────────────
//
// The same rule as a recorded call's, for a webhook delivery: it names a
// payment or a subscription only by an id it carries, as stored at insert
// time (EventRefs in lib/event-mapping.ts). Here rather than there because
// the journey model is rendered by client components and must not import
// event-mapping's emulator dependencies to apply it.

/**
 * The ids a delivery can name a PAYMENT by, the explicit link first: the
 * order a capture, authorization or refund ties back to, then what the
 * delivery is about (an order event's own order id). One rule for the payment
 * timeline (buildTimeline in lib/paypal.ts), the customer timeline, the
 * journey model's approval and webhook steps (lib/journey-model.ts) and the
 * Activity groups (lib/activity-groups.ts, #984), so they can never disagree
 * about which deliveries belong to a payment. An empty id names nothing.
 */
export function paymentIdsNamedBy(refs: {
  resourceId?: string;
  relatedOrderId?: string;
}): string[] {
  return [refs.relatedOrderId, refs.resourceId].filter(
    (id): id is string => !!id,
  );
}

/**
 * The ids a delivery can name a SUBSCRIPTION by, the explicit link first:
 * the subscription a sale's `billing_agreement_id` names, then what the
 * delivery is about (a BILLING.SUBSCRIPTION.* event's own id). Shared by the
 * customer timeline and the Activity groups.
 */
export function subscriptionIdsNamedBy(refs: {
  resourceId?: string;
  relatedSubscriptionId?: string;
}): string[] {
  return [refs.relatedSubscriptionId, refs.resourceId].filter(
    (id): id is string => !!id,
  );
}
