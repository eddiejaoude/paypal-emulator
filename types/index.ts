import type {
  DeliveryOrigin,
  EventVerification,
  FaultCase,
  ForwardBlockReason,
  ForwardAttemptResponse,
  ForwardTrigger,
  HandlerVerification,
  ProcessedReason,
} from "@/lib/webhook-policy";
import type { Money } from "@/lib/money";

// ─── Payments: two distinct PayPal models ────────────────────────────────────
//
// PayPal exposes money in two shapes and PayPal Emulator keeps them apart, because
// conflating them means inventing fields PayPal never sent:
//
//   Order              an Orders v2 resource (POST /v2/checkout/orders). A
//                      checkout object with a real `intent` — CAPTURE or
//                      AUTHORIZE — that drives its lifecycle. PayPal Emulator's offline
//                      emulator creates these; its ids are PayPal Emulator's `ORD-…`.
//
//   PaymentTransaction a reporting record from Transaction Search
//                      (GET /v1/reporting/transactions), classified by its own
//                      `transaction_event_code` and whose status may be
//                      pending, denied, successful, or reversed — so a row is
//                      not necessarily money that moved. It has no intent —
//                      the API never reports one — and PayPal's
//                      `transaction_id` (kept verbatim in `transactionId`) is
//                      not guaranteed to identify a capture. PayPal states
//                      outright that a transaction ID "is not unique in the
//                      reporting system", so PayPal Emulator keys the row itself: `id`
//                      (see lib/payment-key.ts). Its tie to another PayPal
//                      resource is `paypal_reference_id` +
//                      `paypal_reference_id_type`.
//
// Both are listed on the Payments page, so they share PaymentBase and are
// discriminated by `kind`. Never widen one into the other: an `Order` without
// a genuine intent, or a `PaymentTransaction` with one, is fabricated data.

// Status values PayPal Emulator renders for a payment row.
// APPROVED = buyer approved, awaiting capture (set by the emulator's /approve)
// AUTHORIZED = funds reserved (intent AUTHORIZE), awaiting capture or void
// PARTIALLY_REFUNDED / PENDING (settlement) mirror real capture statuses:
// a capture can be partially refunded, and an eCheck capture returns 201
// while its money is still settling. PENDING_SETTLEMENT is PayPal Emulator's row
// label for the latter (the wire responses use PayPal's real shapes).
export type PaymentStatus =
  | "COMPLETED"
  | "PENDING"
  | "APPROVED"
  | "AUTHORIZED"
  | "VOIDED"
  | "REFUNDED"
  | "PARTIALLY_REFUNDED"
  | "PENDING_SETTLEMENT"
  | "DECLINED";

/**
 * The statuses a reporting record can hold. APPROVED / AUTHORIZED / VOIDED
 * are Orders v2 lifecycle states — Transaction Search has no code for them
 * (see lib/transaction-status.ts), so they can only ever describe an Order.
 * PARTIALLY_REFUNDED stays in the union for round-tripping: pre-split PayPal Emulator
 * versions could write it to a synced row, and migrated databases keep it.
 */
export type TransactionStatus = Exclude<
  PaymentStatus,
  "APPROVED" | "AUTHORIZED" | "VOIDED"
>;

/** The intent an Orders v2 order was created with. */
export type OrderIntent = "CAPTURE" | "AUTHORIZE";

/**
 * What `paypal_reference_id` on a Transaction Search row points at:
 * ODR = order, TXN = transaction, SUB = subscription,
 * PAP = pre-approved payment. PayPal may add codes, so unknown values are
 * carried through verbatim rather than dropped.
 */
export type PayPalReferenceType = "ODR" | "TXN" | "SUB" | "PAP" | (string & {});

/** Fields every payment row on the Payments page has, whatever its kind. */
export interface PaymentBase {
  /**
   * PAYPAL EMULATOR'S ROW KEY — the primary key of one row in PayPal Emulator's mirror, and the
   * `/dashboard/payments/<id>` URL segment. For an `Order` it is the Orders v2
   * order id, which identifies a single PayPal resource. For a
   * `PaymentTransaction` it is derived from the immutable reporting fields
   * that identify the row (lib/payment-key.ts) — PayPal's own
   * `transaction_id` lives in `transactionId` and does NOT identify a row on
   * its own. Stable across a row's lifecycle, so the URL survives a status
   * change. Never send this value to a PayPal API.
   */
  id: string;
  status: PaymentStatus;
  amount: number;
  currency: string;
  /**
   * Customer identity — the payer's email wherever one exists. This is the
   * join key for the Customers page (subscribers key on email) and the
   * /dashboard/customers/[slug] URL, so it must never hold a display name
   * when an email is available.
   */
  customer: string;
  /** Payer's display name, when the API provided one. Presentation only. */
  customerName?: string;
  /**
   * PayPal's fee for this payment, signed as reported by Transaction
   * Search (negative when deducted, positive when reversed by a refund).
   * Present on synced reporting rows, and on an order whose capture PayPal
   * reported with a `seller_receivable_breakdown` (a capture answer or a
   * capture event), stored with the same sign so the reporting row that
   * later supersedes it reads the same.
   */
  fee?: number;
  /**
   * Running total refunded from this capture (emulator partial refunds).
   * amount − refundedAmount is what remains refundable.
   */
  refundedAmount?: number;
  createdAt: string;
}

/**
 * An Orders v2 resource. `intent` is a genuine field of the order the
 * developer created — it is what gates capture vs. authorize — so it is
 * required here and exists nowhere else.
 */
export interface Order extends PaymentBase {
  kind: "order";
  intent: OrderIntent;
}

/**
 * A row returned by Transaction Search. There is deliberately no `intent`:
 * the reporting API does not report one, and PayPal Emulator must not invent it.
 */
export interface PaymentTransaction extends PaymentBase {
  kind: "transaction";
  status: TransactionStatus;
  /**
   * PayPal's `transaction_id`, verbatim — what you search for in the PayPal
   * dashboard and quote in a support ticket.
   *
   * NOT a row identifier. PayPal's Transaction Search reference states
   * outright: "A transaction ID is not unique in the reporting system. The
   * response can list two transactions with the same ID." Every row instead
   * carries its own `eventCode` classifying what that row records. PayPal Emulator
   * therefore keys rows by `id` and treats a shared transaction_id as
   * ordinary, not as a conflict to resolve by dropping data.
   */
  transactionId: string;
  /**
   * `transaction_event_code` — PayPal's five-digit code classifying what this
   * row records: T0006 "Express Checkout payment", T0107 "Payment fee",
   * T1106 "Payment reversal", T1107 "Payment refund", and so on. The primary
   * discriminator between two rows sharing a transaction_id, and part of the
   * row key.
   */
  eventCode?: string;
  /**
   * `transaction_updated_date` — "the date and time when the transaction was
   * last changed". Stored because it is real reporting data, but deliberately
   * NOT part of the row key: it moves on every change, and a key that moved
   * with it would give the row a new URL each time its status advanced.
   * `createdAt` holds `transaction_initiation_date`, which does feed the key.
   */
  updatedAt?: string;
  /**
   * PayPal's related-resource id, verbatim from `paypal_reference_id`.
   * Meaningless without its type — read them together.
   */
  paypalReferenceId?: string;
  /** `paypal_reference_id_type` — what the reference id above points at. */
  paypalReferenceType?: PayPalReferenceType;
}

/** Anything the Payments page lists: an Orders v2 order or a reporting row. */
export type PaymentRecord = Order | PaymentTransaction;

/**
 * Where a payment row came from, which is a different question from `kind`
 * (which PayPal object it is).
 *
 *   'reporting'  — PayPal's Transaction Search, the account's own ledger.
 *                  This is the only source the Overview figures count in
 *                  sandbox mode, because it is the only one PayPal has
 *                  published, priced and charged a fee against.
 *   'emulator'   — a resource the local emulator created. Offline there is
 *                  no reporting API, so the emulator IS the ledger and its
 *                  rows count.
 *   'proxy'      — an order PayPal Emulator saw pass through the recording proxy when
 *                  the developer's own app called PayPal. Real, and hours
 *                  ahead of Transaction Search, which takes up to three
 *                  hours to publish a transaction.
 *   'orders_api' — an order PayPal Emulator fetched from the Orders v2 API by id,
 *                  after a buyer approval return (lib/approval-sync.ts).
 *   'webhook'    — an order a signature-verified (or polled) capture event
 *                  confirmed: PayPal itself said the money moved, carrying
 *                  the status and PayPal's fee, still hours ahead of
 *                  Transaction Search (#334).
 *
 * The last three are observations, not the ledger: none of them is what
 * PayPal published, and the reporting row for the same payment supersedes
 * them when it lands. They are listed and marked, never counted.
 */
export const PAYMENT_SOURCES = [
  "reporting",
  "emulator",
  "proxy",
  "orders_api",
  "webhook",
] as const;

export type PaymentSource = (typeof PAYMENT_SOURCES)[number];

/** The sources that are an environment's settled ledger, so they count. */
export const LEDGER_PAYMENT_SOURCES: readonly PaymentSource[] = [
  "reporting",
  "emulator",
];

/**
 * A payment as STORED: the record plus the provenance the row carries. Reads
 * return this; writers take a `PaymentRecord` and are told the source
 * separately, so nothing can construct a payment with a provenance it did
 * not come from.
 */
export type StoredPayment = PaymentRecord & { source: PaymentSource };

/**
 * The sources that are an observation rather than the ledger: real, ahead of
 * PayPal's reporting, and superseded by the reporting row when it lands.
 * Read by the supersede pass in replacePayments, which uses it to decide
 * what a published row is allowed to replace, and by every surface that
 * marks a row, rather than each repeating the literals.
 */
export const OBSERVED_PAYMENT_SOURCES: readonly PaymentSource[] = [
  "proxy",
  "orders_api",
  "webhook",
];

/**
 * How much each provenance knows about a payment, highest first: the ledger,
 * then PayPal's own signed statement that a capture happened, then a
 * sighting (an answer seen through the proxy, or fetched on an approval
 * return). A row's provenance only ever moves UP this table: a proxied
 * answer arriving after a capture event must not relabel a confirmation as a
 * sighting. Enforced in the store's upsert (lib/sync-store.ts
 * paymentInsert), so no writer can get it wrong.
 */
export const PAYMENT_SOURCE_RANK: Record<PaymentSource, number> = {
  reporting: 3,
  emulator: 3,
  webhook: 2,
  proxy: 1,
  orders_api: 1,
};

/** Narrow a payment row to an Orders v2 order. */
export function isOrder(payment: PaymentRecord): payment is Order {
  return payment.kind === "order";
}

/** Narrow a payment row to a Transaction Search reporting row. */
export function isPaymentTransaction(
  payment: PaymentRecord,
): payment is PaymentTransaction {
  return payment.kind === "transaction";
}

/**
 * The order intent when — and only when — the row genuinely has one.
 * Reporting rows return undefined instead of a fabricated "CAPTURE".
 */
export function orderIntent(payment: PaymentRecord): OrderIntent | undefined {
  return isOrder(payment) ? payment.intent : undefined;
}

/**
 * The PayPal-side id to SHOW for a row — an order's Orders v2 id, or a
 * reporting row's `transaction_id`. This is the value a developer recognises
 * and can look up at PayPal; `payment.id` is PayPal Emulator's row key and is not.
 */
export function paypalIdFor(payment: PaymentRecord): string {
  return isPaymentTransaction(payment) ? payment.transactionId : payment.id;
}

/**
 * The customer to SHOW for a row: the payer's name, else their email, else
 * the word "unknown". An order PayPal Emulator observed before a payer approved it
 * names neither (lib/order-mapping.ts stores `customer: ""`), and an empty
 * string on screen reads as nothing at all, to a screen reader most of all
 * (#552). Only `customer` addresses a customer page, so a caller links this
 * label only when `customer` is non-empty.
 *
 * Takes the two fields it reads rather than a whole record, so a narrower
 * read (the dispute simulator's order choices, #1090) names a customer the
 * same way without a second helper.
 */
export function customerLabelFor(
  payment: Pick<PaymentRecord, "customer" | "customerName">,
): string {
  return payment.customerName || payment.customer || "unknown";
}

// Subscription / billing types
export type PlanStatus = "ACTIVE" | "INACTIVE";
/**
 * Every status PayPal's Subscriptions v1 documents, in lifecycle order:
 *   APPROVAL_PENDING — created, awaiting buyer approval
 *   APPROVED         — buyer approved; billing has not started yet
 *   ACTIVE           — billing
 *   SUSPENDED        — billing paused, resumable
 *   CANCELLED        — ended by merchant or buyer (terminal)
 *   EXPIRED          — the term ran out (terminal)
 *
 * Source: the `status` enum of Subscriptions v1's `subscription_status`
 * schema — https://developer.paypal.com/api/subscriptions/v1/#subscriptions_get
 * (spec: paypal/paypal-rest-api-specifications, openapi/billing_subscriptions_v1.json).
 *
 * The runtime list is the type's only source, so a status can never be
 * accepted by one and rejected by the other. Parsing lives in
 * lib/subscription-status.
 */
export const SUBSCRIPTION_STATUSES = [
  "APPROVAL_PENDING",
  "APPROVED",
  "ACTIVE",
  "SUSPENDED",
  "CANCELLED",
  "EXPIRED",
] as const;

/** A status PayPal documents today. */
export type DocumentedSubscriptionStatus =
  (typeof SUBSCRIPTION_STATUSES)[number];

/**
 * What PayPal Emulator stores and renders: a documented status, or the explicit
 * UNKNOWN it uses for anything else — a status PayPal adds after this build,
 * or a row written by a future one. UNKNOWN is never a silent stand-in for a
 * real status: it wears its own badge, offers no lifecycle action, and the
 * raw value is logged once by parseSubscriptionStatus.
 */
export type SubscriptionStatus = DocumentedSubscriptionStatus | "UNKNOWN";
export type BillingInterval = "MONTH" | "YEAR" | "WEEK" | "DAY";

export interface BillingPlan {
  id: string;
  /**
   * The catalog product this plan bills for — PayPal's `product_id`, which
   * every plan has (its create refuses a body without one).
   *
   * Optional for two reasons, neither of them the sample data: a row stored
   * before this field existed does not carry it, and a synced plan PayPal
   * reported without a product does not either (lib/paypal-api.ts stores only
   * what PayPal sent, and replacePlans writes NULL). A plan whose product is
   * unknown must read as unknown rather than as one pointing at some other
   * product. The sample plans do carry it, so the documented product filter
   * answers offline (lib/mock.ts, issue #390).
   */
  productId?: string;
  name: string;
  description: string;
  /**
   * The REGULAR cycle's fixed price, or null when the plan states none: a
   * tiered or volume plan, or a cycle with no `pricing_scheme`. Null reads
   * "No fixed price" on a plan card (components/dashboard/plan-price.tsx) and
   * never prices a subscriber, so a subscriber on such a plan reads "Unknown"
   * until PayPal reports a payment (Subscriber.price). 0 USD would be a price
   * and a currency PayPal never named (issue #890, the plan-side twin of
   * Subscriber.price).
   */
  price: Money | null;
  interval: BillingInterval;
  intervalCount: number;
  subscribers: number;
  status: PlanStatus;
  createdAt: string;
  /**
   * Trial period, when the plan has a TRIAL billing cycle: `price` (0 for
   * free trials) charged once, then the REGULAR price after `days`.
   */
  trial?: { price: number; days: number };
  /**
   * The `billing_cycles[]` a plan create declared, kept in PayPal's own wire
   * shape so a read answers the terms the caller sent rather than terms
   * rebuilt from the flattened columns above: a trial of one week billed
   * twice is not a fourteen-day trial billed once, and `total_cycles` 12 is
   * not the 0 that means "until cancelled" (issue #370).
   *
   * Absent on a plan PayPal Emulator synced or seeded, which declared none, and on a
   * row written before this field existed, whose declared cycles the older
   * build dropped rather than stored. Either way the flattened columns above
   * are all that survives, and the read rebuilds from them through
   * buildBillingCycles exactly as it always has.
   */
  billingCycles?: Array<Record<string, unknown>>;
}

/**
 * A PayPal Catalog product — the parent a billing plan belongs to. Managed by
 * catalog-as-code (see lib/catalog); the emulator stores and lists these so a
 * plan-create can validate its product exists, exactly like real PayPal.
 */
export interface Product {
  id: string;
  name: string;
  description: string;
  /** PHYSICAL | DIGITAL | SERVICE. */
  type: string;
  category: string;
  createdAt: string;
}

export interface Subscriber {
  id: string;
  planId: string;
  planName: string;
  email: string;
  status: SubscriptionStatus;
  nextBillingDate: string;
  /**
   * What the subscriber pays per cycle, or null when nothing PayPal sent
   * states it: no last payment yet, and a plan PayPal Emulator could not read or that
   * has no fixed price. Null is shown as the word "Unknown" and never enters
   * a money figure, because 0 USD would be a price and a currency PayPal
   * never named (issue #881).
   */
  price: Money | null;
  createdAt: string;
  /** Set while the subscription is in its trial period (ISO date). */
  trialEndsAt?: string;
  /**
   * The `reason` the merchant sent with the suspend or cancel that produced
   * the current status. PayPal requires one on both calls and reports it back
   * as the subscription's `status_change_note`, so it is part of the record —
   * "why is this subscriber suspended?" is not answerable from the status
   * alone.
   */
  statusReason?: string;
  /**
   * Unpaid balance PayPal carries on the subscription after a failed billing
   * cycle (`billing_info.outstanding_balance`). Charged by
   * `POST /v1/billing/subscriptions/{id}/capture`.
   */
  outstandingBalance?: number;
  /** Subscription-level values a PATCH has overridden — see below. */
  overrides?: SubscriptionOverrides;
}

/**
 * The subscription fields `PATCH /v1/billing/subscriptions/{id}` may override,
 * as PayPal Emulator stores them. PayPal's patchable set is wider (pricing schemes,
 * total cycles, taxes, payment preferences, start_time, payment source); these
 * four are the subscription-level ones that do not require modelling a plan
 * override inside the subscription, and each is echoed back by the GET.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_patch
 */
export interface SubscriptionOverrides {
  /** How many of the plan's units the subscriber is billed for. */
  quantity?: string;
  /** Shipping charged on top of the plan price. */
  shippingAmount?: number;
  /** The merchant's own id for this subscription. */
  customId?: string;
  /**
   * PayPal's `shipping_detail` object, stored as delivered: the emulator
   * echoes it under `subscriber.shipping_address` and never reads inside it.
   */
  shippingAddress?: Record<string, unknown>;
}

// Webhook types
//
// Forwarding state — what happened between PayPal Emulator and YOUR app. It says
// nothing about whether the event was verified or processed; those are
// separate fields on WebhookEvent.
//   DELIVERED — your handler returned 2xx
//   FAILED    — forwarded, but your handler errored, refused, or timed out
//   BLOCKED   — PayPal Emulator refused to forward it (see blockReason)
//   PENDING   — never forwarded (no PAYPAL_EMULATOR_FORWARD_URL configured)
export type WebhookDeliveryStatus =
  "DELIVERED" | "FAILED" | "BLOCKED" | "PENDING";

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  createdAt: string;
}

export interface WebhookDeliveryAttempt {
  timestamp: string;
  /**
   * The status the handler answered with, or null when nothing answered at
   * all (a refused connection or a timeout). Never 0: no server sends that.
   */
  httpStatus: number | null;
  latencyMs: number;
  url: string;
  error?: string;
  /** The PayPal transmission id the attempt carried, when it carried one. */
  transmissionId?: string;
  /** What sent it; absent on attempts recorded before PayPal Emulator tracked it. */
  trigger?: ForwardTrigger;
  /**
   * What the handler answered (#1220). Present only on the drawer's read,
   * and only when an HTTP status arrived after PayPal Emulator started
   * keeping answers: a transport error and an older attempt carry none.
   */
  response?: ForwardAttemptResponse;
}

export interface WebhookEvent {
  id: string;
  type: string;
  status: WebhookDeliveryStatus;
  resourceId: string;
  resourceType: string;
  /**
   * Order id from resource.supplementary_data.related_ids.order_id.
   * Capture events carry the capture id in resourceId, so this is how an
   * event ties back to the order it belongs to.
   */
  relatedOrderId?: string;
  /**
   * Subscription id from resource.billing_agreement_id — how a
   * PAYMENT.SALE.COMPLETED (subscription payment) ties back to its
   * subscription.
   */
  relatedSubscriptionId?: string;
  /**
   * How this event's authenticity was established. See EventVerification in
   * lib/webhook-policy.ts for the full definition of each state.
   */
  verification?: EventVerification;
  /**
   * Why PayPal Emulator's forward policy refused to relay this delivery — null when it
   * was allowed. Present alongside a DELIVERED/FAILED status only when the
   * development bypass forwarded a rejected delivery anyway.
   */
  blockReason?: ForwardBlockReason | null;
  /**
   * Where the delivery entered PayPal Emulator. "unknown" for events stored before
   * PayPal Emulator tracked it — the forward policy treats that strictly.
   */
  origin?: DeliveryOrigin;
  /**
   * Whether PayPal Emulator applied this event to its own tables:
   *   true  — applied
   *   false — tracked, and not applied
   *   null  — unknown; the event predates processing tracking, and the code
   *           that stored it swallowed processing errors, so neither answer
   *           can be claimed. Renders as "Processing history unavailable".
   */
  processed?: boolean | null;
  /**
   * Why `processed` is false, when PayPal Emulator recorded one (#876): see
   * ProcessedReason in lib/webhook-policy.ts. Null for an applied event, for
   * one PayPal Emulator never tried to apply, and for one stored before reasons were.
   */
  processedReason?: ProcessedReason | null;
  /**
   * The Test Lab fault case this delivery was deliberately made to exercise
   * (#359), or null for an ordinary delivery. Marks it as PayPal Emulator-generated
   * test traffic, and keeps it out of the handler's acceptance rate.
   */
  faultCase?: FaultCase | null;
  /**
   * What PayPal Emulator saw the developer's handler do about this delivery's
   * signature (#1268): its verify-webhook-signature verdict, or a
   * certificate fetch while it was in flight. Null when nothing was seen.
   */
  handlerVerification?: HandlerVerification | null;
  /**
   * When the handler last fetched the signing certificate, on the drawer's
   * detail read only: what the drawer says about a delivery that carries no
   * stamp of its own, because a handler caches the certificate.
   */
  certFetchedAt?: string | null;
  timestamp: string;
  /**
   * How many times PayPal Emulator's Retry forward re-sent this delivery. A PayPal
   * redelivery is not a retry: it is another delivery, listed in `attempts`
   * with its own transmission id. See retryCount in lib/event-mapping.ts.
   */
  retries: number;
  payload: Record<string, unknown>;
  attempts: WebhookDeliveryAttempt[];
}

// API request log
export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

// Payment timeline — used for both kinds of payment row
export interface PaymentTimelineEvent {
  label: string;
  detail?: string;
  timestamp: string;
  type: "info" | "success" | "error" | "webhook";
  /**
   * The delivery this entry is, open in the Webhooks drawer. Set on stored
   * webhook entries only: no other step has a page of its own to open.
   */
  href?: string;
}

/**
 * A payment row plus its timeline. Intersecting (not extending) keeps the
 * `kind` discriminant working, so `payment.intent` is still only reachable
 * after narrowing to an Order.
 */
export type PaymentWithTimeline = StoredPayment & {
  timeline: PaymentTimelineEvent[];
};

// Health check
export type HealthStatus = "pass" | "warn" | "fail";

export interface HealthCheck {
  id: string;
  label: string;
  description: string;
  status: HealthStatus;
  detail?: string;
  fixUrl?: string;
  fixLabel?: string;
}

// Environment
export interface AppCredentials {
  clientId: string;
  /** PayPal Emulator only ever authenticates against PayPal's sandbox. */
  environment: "sandbox";
}

// Cloudflare tunnel state
export interface TunnelState {
  active: boolean;
  url: string | null;
  webhookId: string | null;
  error: string | null;
  /** Why PayPal webhook registration failed (tunnel itself may still be up). */
  webhookError: string | null;
  /**
   * True while PayPal Emulator is automatically re-establishing a tunnel whose
   * process died unexpectedly. The UI shows this as its own state — the
   * tunnel is neither up nor cleanly stopped.
   */
  reconnecting: boolean;
  /** 1-based respawn attempt currently scheduled/in flight (0 when idle). */
  reconnectAttempt: number;
}

/** A per-currency total. Amounts in different currencies are never added. */
export interface CurrencyTotal {
  currency: string;
  total: number;
}

// Customer — derived by joining payments + subscribers on email
export interface Customer {
  email: string;
  /**
   * Orders and reporting transactions alike, newest first — at most
   * CUSTOMER_HISTORY_LIMIT rows (lib/sync-store.ts). `totals` describes the
   * whole history, however much of it is listed here.
   */
  payments: StoredPayment[];
  /** Newest first, capped the same way. */
  subscriptions: Subscriber[];
  /** COMPLETED payment totals, one entry per currency, largest first. */
  spend: CustomerSpend[];
  firstSeen: string; // earliest createdAt across payments + subscriptions
  totals: CustomerTotals;
}

/** Spend in one currency, with the payments behind it. */
export interface CustomerSpend extends CurrencyTotal {
  /** COMPLETED payments making up `total` — the denominator for an average. */
  completed: number;
}

/**
 * What the customer profile counts, counted over EVERY stored row rather
 * than over the capped lists above: a figure that shrank with the read cap
 * would be a wrong figure, not a smaller one.
 */
export interface CustomerTotals {
  payments: number;
  completedPayments: number;
  subscriptions: number;
  activeSubscriptions: number;
}

/**
 * Per-currency revenue breakdown.
 *   gross    — all successfully captured payments, incl. later-refunded ones
 *   refunded — captured payments PayPal reports as reversed/refunded
 *   fees     — PayPal fees kept (known only for synced reporting rows)
 *   net      — gross − refunded − fees
 */
export interface CurrencyBreakdown {
  currency: string;
  gross: number;
  refunded: number;
  fees: number;
  net: number;
}

// Overview stats
export interface DashboardStats {
  /** One entry per currency, largest gross first — never summed together. */
  revenue: CurrencyBreakdown[];
  /** Payments currently in COMPLETED (refunded ones are not counted). */
  completedPayments: number;
  activeSubscriptions: number;
  /**
   * Handler acceptance over PayPal Emulator's recent REAL webhook deliveries — the one
   * shared definition in lib/webhook-health. `rate` is measured over the
   * `answered` deliveries and is null when none was answered (seeded samples
   * never count); `noAnswer` counts the forwards nothing answered at all,
   * which are never rejections.
   */
  webhookAcceptance: {
    rate: number | null;
    answered: number;
    noAnswer: number;
  };
}

// ─── Activity feed ───────────────────────────────────────────────────────────

/** Which of the feed's three sources an item came from. */
export type ActivityKind = "payment" | "webhook" | "subscriber";

/**
 * How the item went, as a value rather than a colour.
 *
 * `blocked` is its own state on purpose: a delivery PayPal Emulator refused to forward
 * is not "still on its way" (`pending`) and not a handler failure (`failed`).
 * `neutral` is for the states where nothing is pending and nothing went
 * wrong — a voided authorization, a cancelled subscription.
 */
export type ActivityStatus =
  "ok" | "pending" | "failed" | "blocked" | "neutral";

/**
 * One row of the activity feed — the sidebar panel and the Activity page,
 * both built by lib/activity.ts.
 *
 * `kind` and `status` are DATA, not presentation: the feed is re-fetched as
 * JSON from /api/paypal-emulator/activity, so a Tailwind class name (the old `dot`) or
 * a ReactNode icon could never be a field here. The client maps both to a
 * glyph and a colour (components/layout/activity-icon.tsx), which is also
 * what makes a missing case a type error instead of a blank square.
 */
export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  label: string;
  /** The detail line: a customer, a resource id, a plan name. */
  sub: string;
  /**
   * A payment's money, printed after `sub` (#987). Carried as amount and
   * currency and formatted at the edge, so the line never assumes dollars,
   * and kept apart from `sub` so a narrow row truncates the customer rather
   * than the amount (components/layout/activity-sub.tsx).
   */
  amount?: Money;
  /** Hover explanation — used where two words can't carry the whole story. */
  title?: string;
  href: string;
  timestamp: string;
  status: ActivityStatus;
}

/**
 * The source-specific facts an expanded Activity group shows for one item
 * (#984), beside the feed item itself. Typed per source, so a payment always
 * carries its money with its currency and a delivery never carries a payload:
 * raw webhook bodies stay on the Webhooks page.
 */
export type ActivityItemDetail =
  | {
      kind: "payment";
      /** PayPal's id: the order id, or a reporting row's transaction_id. */
      resourceId: string;
      /** PayPal Emulator's row key, which is what tells two reporting rows apart. */
      rowKey: string;
      amount: Money;
    }
  | {
      kind: "webhook";
      /** The id of the resource the delivery is about. */
      resourceId: string;
      /** The delivery's own id, unique where two name the same resource. */
      deliveryId: string;
      eventType: string;
    }
  | {
      kind: "subscriber";
      /** The subscription id. */
      resourceId: string;
      plan: string;
    };

/** One child row of an Activity group: the feed item and its facts. */
export type ActivityGroupChild = ActivityItem & ActivityItemDetail;

/**
 * What an Activity group is about, and the id a developer recognizes it by.
 * A `webhook` subject is a delivery nothing else could safely be correlated
 * with, so its group is that one delivery.
 */
export type ActivityGroupSubject =
  | { kind: "payment"; id: string; rowKey: string; href: string }
  | { kind: "subscription"; id: string; href: string }
  | { kind: "webhook"; id: string; deliveryId: string; href: string };

/**
 * Correlated activity, one top-level row of the Activity page (#984): a
 * payment or a subscription and the deliveries that name it, or one delivery
 * on its own. Built by lib/activity-groups.ts.
 */
export interface ActivityGroup {
  /** Stable across renders and pages: the correlation it was built from. */
  id: string;
  subject: ActivityGroupSubject;
  /** Oldest first, so an expanded group reads as a timeline. Never empty. */
  children: ActivityGroupChild[];
  /** The newest child: what the collapsed row reports and groups sort by. */
  latest: ActivityGroupChild;
  /**
   * Activity older than the bounded read may belong to this group and is
   * not among its children. The page says so rather than letting a short
   * group read as the whole story.
   */
  truncated: boolean;
}

// ─── Webhook event types ─────────────────────────────────────────────────────
//
// The event names PayPal Emulator handles, as one shared constant so a typo in a new
// branch fails typechecking instead of silently never matching. Names are
// taken from PayPal's own list (developer.paypal.com/api/rest/webhooks/
// event-names) — tests/unit/fixtures/paypal-event-names.txt holds a
// checked-in copy and the catalogue is asserted against it.
//
// Note the real PayPal quirks encoded here: PAYMENT-APPROVAL has a hyphen;
// a declined capture is DECLINED in Payments v2 but DENIED in v1 and in the
// marketplaces table, so both spellings are real and both are handled; and
// successful subscription billing arrives as PAYMENT.SALE.COMPLETED (a v1
// sale), not as a BILLING.SUBSCRIPTION.* event.
export const WEBHOOK_EVENTS = {
  CAPTURE_COMPLETED: "PAYMENT.CAPTURE.COMPLETED",
  CAPTURE_DECLINED: "PAYMENT.CAPTURE.DECLINED",
  CAPTURE_DENIED: "PAYMENT.CAPTURE.DENIED",
  CAPTURE_REFUNDED: "PAYMENT.CAPTURE.REFUNDED",
  CAPTURE_REVERSED: "PAYMENT.CAPTURE.REVERSED",
  CAPTURE_PENDING: "PAYMENT.CAPTURE.PENDING",
  ORDER_APPROVED: "CHECKOUT.ORDER.APPROVED",
  // PayPal documents it "for use by marketplaces and platforms only"; the
  // emulator models no platform context, so it sends it after every order
  // capture that completes (lib/emulator/compatibility-matrix.ts records it).
  ORDER_COMPLETED: "CHECKOUT.ORDER.COMPLETED",
  PAYMENT_APPROVAL_REVERSED: "CHECKOUT.PAYMENT-APPROVAL.REVERSED",
  SUBSCRIPTION_CREATED: "BILLING.SUBSCRIPTION.CREATED",
  SUBSCRIPTION_UPDATED: "BILLING.SUBSCRIPTION.UPDATED",
  SUBSCRIPTION_ACTIVATED: "BILLING.SUBSCRIPTION.ACTIVATED",
  SUBSCRIPTION_EXPIRED: "BILLING.SUBSCRIPTION.EXPIRED",
  SUBSCRIPTION_CANCELLED: "BILLING.SUBSCRIPTION.CANCELLED",
  SUBSCRIPTION_SUSPENDED: "BILLING.SUBSCRIPTION.SUSPENDED",
  SUBSCRIPTION_PAYMENT_FAILED: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
  SALE_COMPLETED: "PAYMENT.SALE.COMPLETED",
  // A refunded or reversed subscription payment arrives the same way a
  // successful one does: as a v1 PAYMENT.SALE.* event whose resource is the
  // v1 refund object naming the sale it reversed (`sale_id`). PayPal lists
  // both under subscriptions — REFUNDED is "a merchant refunds a sale",
  // REVERSED is "a payment is reversed on a subscription".
  SALE_REFUNDED: "PAYMENT.SALE.REFUNDED",
  SALE_REVERSED: "PAYMENT.SALE.REVERSED",
  AUTHORIZATION_CREATED: "PAYMENT.AUTHORIZATION.CREATED",
  AUTHORIZATION_VOIDED: "PAYMENT.AUTHORIZATION.VOIDED",
  DISPUTE_CREATED: "CUSTOMER.DISPUTE.CREATED",
  DISPUTE_UPDATED: "CUSTOMER.DISPUTE.UPDATED",
  DISPUTE_RESOLVED: "CUSTOMER.DISPUTE.RESOLVED",
  INVOICE_CREATED: "INVOICING.INVOICE.CREATED",
  INVOICE_UPDATED: "INVOICING.INVOICE.UPDATED",
  INVOICE_PAID: "INVOICING.INVOICE.PAID",
  INVOICE_CANCELLED: "INVOICING.INVOICE.CANCELLED",
  PAYOUTSBATCH_PROCESSING: "PAYMENT.PAYOUTSBATCH.PROCESSING",
  PAYOUTSBATCH_SUCCESS: "PAYMENT.PAYOUTSBATCH.SUCCESS",
  PAYOUTSBATCH_DENIED: "PAYMENT.PAYOUTSBATCH.DENIED",
  PAYOUTS_ITEM_SUCCEEDED: "PAYMENT.PAYOUTS-ITEM.SUCCEEDED",
  PAYOUTS_ITEM_FAILED: "PAYMENT.PAYOUTS-ITEM.FAILED",
  PAYOUTS_ITEM_BLOCKED: "PAYMENT.PAYOUTS-ITEM.BLOCKED",
  PAYOUTS_ITEM_UNCLAIMED: "PAYMENT.PAYOUTS-ITEM.UNCLAIMED",
  // One L, unlike INVOICING.INVOICE.CANCELLED — PayPal spells the two
  // differently and both spellings are in its own list.
  PAYOUTS_ITEM_CANCELED: "PAYMENT.PAYOUTS-ITEM.CANCELED",
  // The vault's two events. PayPal also sends
  // VAULT.PAYMENT-TOKEN.DELETION-INITIATED, for the asynchronous deletion a
  // buyer starts from their own PayPal account; PayPal Emulator's delete is the
  // merchant's API call, which completes synchronously and sends DELETED.
  VAULT_PAYMENT_TOKEN_CREATED: "VAULT.PAYMENT-TOKEN.CREATED",
  VAULT_PAYMENT_TOKEN_DELETED: "VAULT.PAYMENT-TOKEN.DELETED",
} as const;

export type WebhookEventType =
  (typeof WEBHOOK_EVENTS)[keyof typeof WEBHOOK_EVENTS];

// Payload-free WebhookEvent for list views — the drawer fetches the full
// event (with payload) on demand via getWebhookEventDetail.
export type WebhookEventSummary = Omit<WebhookEvent, "payload">;

// ─── Disputes ────────────────────────────────────────────────────────────────
//
// Modelled on PayPal's Customer Disputes v1 shapes (reasons, statuses,
// lifecycle stages, and outcomes use PayPal's real enum values).

export type DisputeReason =
  | "MERCHANDISE_OR_SERVICE_NOT_RECEIVED"
  | "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED"
  | "UNAUTHORISED"
  | "CREDIT_NOT_PROCESSED"
  | "DUPLICATE_TRANSACTION"
  | "INCORRECT_AMOUNT"
  | "OTHER";

export type DisputeStatus =
  | "WAITING_FOR_SELLER_RESPONSE"
  | "WAITING_FOR_BUYER_RESPONSE"
  | "UNDER_REVIEW"
  | "RESOLVED";

export type DisputeStage = "INQUIRY" | "CHARGEBACK";

export type DisputeOutcome = "RESOLVED_BUYER_FAVOUR" | "RESOLVED_SELLER_FAVOUR";

export interface Dispute {
  /** PayPal-style dispute id (PP-D-…). */
  id: string;
  /** The disputed capture/transaction id. */
  transactionId: string;
  /** The underlying order id (for linking in the UI). */
  orderId: string;
  reason: DisputeReason;
  status: DisputeStatus;
  lifeCycleStage: DisputeStage;
  outcome?: DisputeOutcome;
  /**
   * What a resolution actually refunded — `dispute_outcome.amount_refunded`.
   * Set only once the dispute is resolved, and only when money moved: an
   * accepted offer refunds the OFFER's amount, which is not always the
   * whole disputed amount.
   */
  refundedAmount?: number;
  amount: number;
  currency: string;
  customer: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Who acted on a dispute. PayPal's own actor enum also has `ARBITER` (a
 * PayPal agent); PayPal Emulator has no agents, so a transition is either the
 * merchant's or the simulated buyer's.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-message
 */
export type DisputeActor = "BUYER" | "SELLER";

/**
 * The merchant-proposed offer types, exactly PayPal's enum.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-offer_type
 */
export type DisputeOfferType =
  | "REFUND"
  | "REFUND_WITH_RETURN"
  | "REFUND_WITH_REPLACEMENT"
  | "REPLACEMENT_WITHOUT_REFUND";

/**
 * PayPal's offer history event types.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-offer_history
 */
export type DisputeOfferEvent = "PROPOSED" | "ACCEPTED" | "DENIED";

/**
 * An uploaded evidence or message document. PayPal Emulator stores the METADATA a
 * dispute response shows and never the bytes: the emulator is a development
 * tool, and a directory of buyers' receipts is not something it should own.
 */
export interface DisputeDocument {
  name: string;
  /** Bytes as declared by the upload, for the size the dispute shows. */
  size: number;
  /** The part's own content type, when the client sent one. */
  contentType?: string;
}

/**
 * One append-only entry in a dispute's history: a message, a piece of
 * evidence, or an offer event. The three share a table because they share a
 * shape — an actor, a time, a lifecycle stage and a payload — and because a
 * dispute's history is read whole, in order, every time it is read at all.
 */
export type DisputeActivityKind = "MESSAGE" | "EVIDENCE" | "OFFER";

export interface DisputeMessageEntry {
  kind: "MESSAGE";
  actor: DisputeActor;
  stage: DisputeStage;
  at: string;
  content: string;
  documents: DisputeDocument[];
}

export interface DisputeEvidenceEntry {
  kind: "EVIDENCE";
  actor: DisputeActor;
  stage: DisputeStage;
  at: string;
  /** PayPal's evidence_type, e.g. PROOF_OF_FULFILLMENT. */
  evidenceType: string;
  notes?: string;
  /** evidence_info.tracking_info — a proof of fulfilment carries these. */
  trackingInfo: Array<{ carrierName: string; trackingNumber: string }>;
  /** evidence_info.refund_ids — a proof of refund carries these. */
  refundIds: string[];
  documents: DisputeDocument[];
}

export interface DisputeOfferEntry {
  kind: "OFFER";
  actor: DisputeActor;
  stage: DisputeStage;
  at: string;
  eventType: DisputeOfferEvent;
  offerType: DisputeOfferType;
  /** Absent for REPLACEMENT_WITHOUT_REFUND, which moves no money. */
  amount?: number;
  currency: string;
  note?: string;
}

export type DisputeActivity =
  DisputeMessageEntry | DisputeEvidenceEntry | DisputeOfferEntry;

// ─── Orders v2 shipment tracking ─────────────────────────────────────────────

/**
 * A tracker added to a captured order — `POST /v2/checkout/orders/{id}/track`.
 * Keyed, like PayPal's tracker id, by the capture and the tracking number:
 * a repeat of the same pair is the same tracker, not a second one.
 * https://developer.paypal.com/docs/api/orders/v2/#orders_track
 */
export interface OrderTracker {
  /** `<capture_id>-<tracking_number>`, PayPal's own tracker id format. */
  id: string;
  orderId: string;
  captureId: string;
  trackingNumber: string;
  /** PayPal's carrier enum value, or OTHER with carrierNameOther set. */
  carrier: string;
  carrierNameOther?: string;
  /** SHIPPED, or CANCELLED once the tracker is cancelled by PATCH. */
  status: "SHIPPED" | "CANCELLED";
  notifyPayer: boolean;
  items: Array<Record<string, unknown>>;
  createdAt: string;
  updatedAt: string;
}
// ─── Invoicing v2 ────────────────────────────────────────────────────────────
//
// Modelled on PayPal's Invoicing v2 shapes. Only the statuses the emulator can
// actually reach are modelled: PayPal documents seventeen (MARKED_AS_PAID,
// PAID_EXTERNAL, SHARED, …) and inventing a transition into one PayPal Emulator never
// performs would teach an integration a lifecycle production does not offer.
// https://developer.paypal.com/docs/api/invoicing/v2/#definition-invoice_status

export type InvoiceStatus =
  "DRAFT" | "SENT" | "PARTIALLY_PAID" | "PAID" | "CANCELLED";

/** One invoice line item — `items[]` in the Invoicing v2 invoice. */
export interface InvoiceItem {
  name: string;
  /** PayPal sends the quantity as a string; PayPal Emulator stores the number. */
  quantity: number;
  unitAmount: number;
}

/**
 * A payment recorded against an invoice — one entry of
 * `payments.transactions[]`.
 *
 * `method` is PayPal's whole `payment_method` enum, as
 * lib/emulator/openapi/specs/invoicing_v2.json carries it. It listed five of
 * the eight until #227 vendored that slice: `CREDIT_CARD`, `DEBIT_CARD` and
 * `OTHER` are values PayPal accepts and PayPal Emulator answered 400 for, which is the
 * offline/sandbox disagreement this emulator exists to prevent, in the
 * direction that is harder to notice.
 * https://developer.paypal.com/docs/api/invoicing/v2/#definition-payment_detail
 */
export interface InvoicePayment {
  /** The payment's own id — `payment_id`, PayPal's transaction reference. */
  id: string;
  type: "PAYPAL" | "EXTERNAL";
  method:
    | "BANK_TRANSFER"
    | "CASH"
    | "CHECK"
    | "CREDIT_CARD"
    | "DEBIT_CARD"
    | "PAYPAL"
    | "WIRE_TRANSFER"
    | "OTHER";
  amount: number;
  /** `payment_date` — a date with no time, exactly as PayPal reports it. */
  date: string;
  note?: string;
}

export interface Invoice {
  /** PayPal-style invoice id (INV2-…). */
  id: string;
  /** The merchant-facing invoice number (`detail.invoice_number`). */
  number: string;
  status: InvoiceStatus;
  currency: string;
  /**
   * The recipient's email: the `primary_recipients[0].billing_info.email_address`
   * the wire echoes, and the `resource.customer` INVOICING.INVOICE.* events
   * carry. `""` when the invoice names nobody, which Invoicing v2 accepts
   * (#265).
   */
  recipient: string;
  recipientName?: string;
  items: InvoiceItem[];
  /** Item total; the invoice's `amount.value` is this plus nothing else. */
  amount: number;
  /** Everything paid against it so far — `payments.paid_amount`. */
  paidAmount: number;
  payments: InvoicePayment[];
  note?: string;
  /** `detail.invoice_date` (date, no time). */
  invoiceDate: string;
  /** `detail.payment_term.due_date` (date, no time). */
  dueDate: string;
  createdAt: string;
  updatedAt: string;
}

// ─── Payouts v1 ──────────────────────────────────────────────────────────────
//
// PayPal's batch_enum and transaction_enum, minus the values only its own
// portal can produce: a batch CANCELED comes from cancelling an uploaded
// payouts file, and ONHOLD/REFUNDED/REVERSED items from PayPal's own risk and
// reversal machinery. PayPal Emulator reaches PENDING → PROCESSING → SUCCESS | DENIED,
// and per item SUCCESS | FAILED | BLOCKED | UNCLAIMED | RETURNED.
// https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#definition-batch_status

export type PayoutBatchStatus = "PENDING" | "PROCESSING" | "SUCCESS" | "DENIED";

export type PayoutItemStatus =
  "PENDING" | "SUCCESS" | "FAILED" | "BLOCKED" | "UNCLAIMED" | "RETURNED";

export interface PayoutItem {
  /** PayPal-generated item id (`payout_item_id`). */
  id: string;
  batchId: string;
  status: PayoutItemStatus;
  amount: number;
  currency: string;
  /** The recipient, as `payout_item.receiver` — an email for EMAIL type. */
  receiver: string;
  recipientType: "EMAIL" | "PHONE" | "PAYPAL_ID";
  /** The sender's own tracking id (`sender_item_id`). */
  senderItemId: string;
  note?: string;
  /** Set once the item is processed — `transaction_id`. */
  transactionId?: string;
  /** PayPal's own name for why an item failed, e.g. RECEIVER_UNREGISTERED. */
  errorName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PayoutBatch {
  /** PayPal-generated batch id (`payout_batch_id`). */
  id: string;
  status: PayoutBatchStatus;
  /** The sender's own batch id (`sender_batch_id`). */
  senderBatchId: string;
  emailSubject?: string;
  /** The batch total — the sum of its items. */
  amount: number;
  currency: string;
  /** Payouts fee, 0 until the batch reaches PROCESSING, like production. */
  fees: number;
  items: PayoutItem[];
  createdAt: string;
  updatedAt: string;
  /** `time_completed` — set when the batch leaves PROCESSING. */
  completedAt?: string;
}

// ─── Payment Method Tokens v3 (the vault) ────────────────────────────────────
//
// A saved payment method, and the two-step flow that saves it: a SETUP token
// holds the instrument temporarily (three days at PayPal) and, once approved,
// is exchanged for a PAYMENT token that can be charged with no buyer present.
// https://developer.paypal.com/docs/api/payment-tokens/v3/

/**
 * Which of the two resources a stored row is. One table, because they are
 * one instrument at two points in its life: the payment token is minted FROM
 * the setup token's own stored source, so describing the source twice would
 * be describing it differently.
 */
export type VaultTokenKind = "SETUP" | "PAYMENT";

/**
 * PayPal's `payment_token_status`, restricted to the values this flow reaches.
 * PayPal also documents TOKENIZED (network tokenization, which PayPal Emulator does
 * not emulate).
 * https://developer.paypal.com/docs/api/payment-tokens/v3/#definition-payment_token_status
 */
export type VaultTokenStatus =
  /** A setup token whose instrument still needs buyer approval. */
  | "PAYER_ACTION_REQUIRED"
  /** A setup token ready to be exchanged for a payment token. */
  | "APPROVED"
  /** A payment token: the instrument is saved. */
  | "VAULTED";

/** Which instrument a vaulted token holds. */
export type VaultSourceType = "CARD" | "PAYPAL";

/**
 * A saved payment method, or the setup token on its way to becoming one.
 *
 * PayPal Emulator stores what PayPal returns and nothing more: for a card that is the
 * brand, the last four digits and the expiry — never the number, never the
 * security code, which is exactly the point of a vault.
 */
export interface VaultToken {
  /** The PayPal-generated token id (`id`), setup or payment. */
  id: string;
  kind: VaultTokenKind;
  status: VaultTokenStatus;
  sourceType: VaultSourceType;
  /**
   * PayPal's own customer id (`customer.id`) — minted on the first save for
   * a buyer, echoed when the caller supplies it.
   */
  customerId: string;
  /**
   * The caller's own customer reference (`customer.merchant_customer_id`),
   * when it sent one. PayPal's documented purpose for it is mapping its
   * customer id onto the merchant's, so PayPal Emulator keeps it verbatim.
   */
  merchantCustomerId?: string;
  /**
   * The buyer's email, when the flow knows it: a vaulted PayPal wallet
   * carries one, and a card save may name it as the merchant customer
   * reference. It is the join key the Customers page groups on, so a token
   * without one simply does not appear on a customer profile.
   */
  email?: string;
  /** CARD: the brand PayPal reports (`payment_source.card.brand`). */
  cardBrand?: string;
  /** CARD: `last_digits` — the only part of the number that is stored. */
  cardLastDigits?: string;
  /** CARD: `expiry`, in PayPal's `YYYY-MM` form. */
  cardExpiry?: string;
  /** CARD: the cardholder name the save carried. */
  cardName?: string;
  /**
   * PAYPAL: the wallet's own `usage_type` (MERCHANT or PLATFORM) — the field
   * PayPal requires on a wallet vault instruction.
   */
  usageType?: string;
  /** PAYPAL: `usage_pattern`, the charge model the agreement expects. */
  usagePattern?: string;
  /** The description shown to the buyer on the approval flow. */
  description?: string;
  /**
   * The order whose capture minted this token, when it came from
   * `payment_source.paypal.attributes.vault` rather than from the vault
   * endpoints. Purely provenance: it is what lets the dashboard say where a
   * saved method came from.
   */
  orderId?: string;
  createdAt: string;
  updatedAt: string;
}
