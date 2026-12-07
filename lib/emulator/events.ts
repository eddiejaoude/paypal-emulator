/**
 * Webhook event engine — shared by the offline emulator and the Sandbox page.
 *
 * Responsibilities:
 *   • build PayPal-shaped resource payloads + webhook envelopes
 *   • deliver them to the developer's app (PAYPAL_EMULATOR_FORWARD_URL)
 *   • apply the matching lifecycle transition to PayPal Emulator's SQLite store, so the
 *     data the developer sees always agrees with the events they receive
 *
 * Keeping all of this in one place means a capture fired from the Sandbox page
 * and a capture fired by the developer's own SDK against the emulator behave
 * identically.
 */

import { randomBytes } from "node:crypto";
import {
  addAttempt,
  addEvent,
  MOCK_DELIVERY_ID_PREFIX,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { emitTransfer, eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";
import {
  getOrderById,
  getSyncedWebhookEndpoints,
  setPaymentStatus,
  getSubscriberById,
  upsertSubscriber,
  updateSubscriberStatus,
  updateSubscriberPlan,
} from "@/lib/sync-store";
import {
  buildForwardHeaders,
  deliveryOrder,
  forwardToApp,
  FORWARD_TIMEOUT_MS,
  MAX_DELIVERY_DELAY_SECONDS,
  receiverTimeoutSeconds,
  STALE_TRANSMISSION_AGE_MS,
  type DeliveryOptions,
} from "@/lib/forward";
import {
  decideFaultForward,
  FAULT_CASES,
  type EventVerification,
  type FaultCase,
  type ForwardAttemptResponse,
} from "@/lib/webhook-policy";

import { PAYPAL_AUTH_ALGO, signCertDelivery } from "@/lib/emulator/signature";
import { certificateUrl, EMULATOR_WEBHOOK_ID } from "@/lib/emulator/cert";
import {
  getPaymentSource,
  paymentSourceWire,
} from "@/lib/emulator/payment-source";
import { getForwardUrl } from "@/lib/env";
import { isDocumentedSubscriptionStatus } from "@/lib/subscription-status";
import {
  asObject,
  BASE36_CHARS,
  authorizationIdFor,
  buildAuthorization,
  buildCapture,
  buildDispute,
  buildEventEnvelope,
  buildInvoice,
  buildOrder,
  buildPayoutBatchHeader,
  buildPayoutItem,
  buildRefund,
  buildSale,
  buildSaleRefund,
  buildSubscription,
  buildVaultPaymentToken,
  captureIdFor,
  invoiceWireInput,
  payoutBatchHeaderWireInput,
  payoutItemWireInput,
  randomId,
  refundIdFor,
  saleIdFor,
  saleRefundIdFor,
  vaultCustomerIdFor,
  vaultTokenWireInput,
  type CaptureStatus,
  type CaptureView,
  type WebhookEnvelope,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type {
  Invoice,
  PayoutBatch,
  PayoutItem,
  Subscriber,
  SubscriptionOverrides,
  VaultToken,
} from "@/types";
import { nowIso } from "@/lib/now";
import { sleep } from "@/lib/sleep";
import type { Money } from "@/lib/money";

// ─── Resource shape ────────────────────────────────────────────────────────────

/**
 * A real resource pulled from PayPal Emulator's data, used to hydrate a webhook payload
 * with actual IDs, amounts, and customer info so the developer's handler can do
 * realistic lookups against records it already stored.
 */
export interface EmulatorResource {
  id: string;
  type:
    | "order"
    | "subscription"
    | "invoice"
    | "payout-batch"
    | "payout-item"
    | "vault-token";
  /**
   * The order's real intent, when the resource IS an Orders v2 order. Absent
   * for reporting transactions — they have none — so payload builders must
   * treat it as optional rather than assuming CAPTURE.
   */
  intent?: "CAPTURE" | "AUTHORIZE";
  /** Dispute fields (CUSTOMER.DISPUTE.* events). */
  disputeId?: string;
  disputeReason?: string;
  disputeStatus?: string;
  disputeStage?: string;
  disputeOutcome?: string;
  /**
   * The whole dispute, already built, for a CUSTOMER.DISPUTE.* event fired
   * by the dispute handlers. They project the stored dispute AND its
   * history (messages, evidence, offers) into one wire object, so the event
   * carries exactly what `GET /v1/customer/disputes/{id}` answers with — a
   * transition's event and the read that follows it can never disagree.
   * The scalar dispute fields above build the resource for a dispute the
   * Sandbox page simulates from scratch, which has no stored history.
   */
  disputeSnapshot?: Record<string, unknown>;
  amount?: number;
  currency?: string;
  customer?: string; // order customer email / subscriber email
  planId?: string;
  planName?: string;
  status?: string;
  /**
   * Why a subscription is in this status — the `reason` its suspend or cancel
   * carried, delivered as PayPal's `status_change_note`. The event is where a
   * handler learns it, so the stored row and the delivery must agree.
   */
  statusReason?: string;
  /** The subscription's unpaid balance, for BILLING.SUBSCRIPTION.* events. */
  outstandingBalance?: number;
  /** Subscription-level values a PATCH overrode, echoed by every event. */
  overrides?: SubscriptionOverrides;
  /** Refund amount for CAPTURE.REFUNDED events (partial refunds). */
  refundAmount?: number;
  /**
   * Everything refunded from the capture so far, this refund included — the
   * `total_refunded_amount` of the refund resource. Defaults to this refund's
   * own amount (a first, full refund).
   */
  refundedTotal?: number;
  /**
   * The refund's own id, for CAPTURE.REFUNDED. Real PayPal sends a REFUND as
   * that event's resource, so this — not the capture id — is `resource.id`.
   */
  refundId?: string;
  /**
   * Capture id for PAYMENT.CAPTURE.* events, and the disputed capture a
   * CUSTOMER.DISPUTE.* event's `seller_transaction_id` names (defaults to
   * captureIdFor(id)).
   */
  captureId?: string;
  /**
   * The capture's own `final_capture`, for PAYMENT.CAPTURE.* events. Absent
   * is true: a capture that took the order's whole amount, which is every
   * capture but an authorization's partial one (#848).
   */
  finalCapture?: boolean;
  /**
   * Which sale a subscription payment is: the cycle number PAYMENT.SALE.*
   * derives its sale id from (saleIdFor). Defaults to 1 — a subscription's
   * first payment — so a simulated sale still names a plausible cycle.
   */
  saleSequence?: number;
  /**
   * When a subscription sale billed (RFC-3339), for PAYMENT.SALE.COMPLETED:
   * the sale's `create_time`. A renewal is dated the cycle it pays for, so a
   * run of cycles advanced in one click still lands in the transaction
   * windows they billed in. Defaults to now. The delivery itself (its
   * envelope `create_time`, `transmission_time`, received time) stays on the
   * real clock: that records when the emulator sent it.
   */
  saleTime?: string;
  /**
   * The sale a refund or reversal is against, for PAYMENT.SALE.REFUNDED and
   * PAYMENT.SALE.REVERSED. It is the only id those resources carry, exactly
   * like production, so the caller must name the sale it is reversing.
   */
  saleId?: string;
  /**
   * The invoice an INVOICING.INVOICE.* event reports. Passed WHOLE rather
   * than as a handful of fields: an invoice's payload is its items, its
   * payments and its running paid total, and re-deriving those here would be
   * a second, drifting definition of the row the handler already wrote.
   */
  invoice?: Invoice;
  /** The batch a PAYMENT.PAYOUTSBATCH.* event reports, whole (same reason). */
  payoutBatch?: PayoutBatch;
  /** The item a PAYMENT.PAYOUTS-ITEM.* event reports, whole (same reason). */
  payoutItem?: PayoutItem;
  /**
   * The saved payment method a VAULT.PAYMENT-TOKEN.* event reports, whole.
   * Same reason as the invoice and the payout: the token IS the resource, and
   * re-deriving its brand, last digits and customer here would be a second
   * description of the row the vault handler already wrote.
   */
  vaultToken?: VaultToken;
}

/**
 * The price a resource states: both halves, or null when either is missing.
 * A stored subscription whose price nothing stated (#881) is handed over
 * with neither, and a row or payload built from it must say so rather than
 * fall back to an amount or a currency of its own.
 */
export function resourcePrice(resource: EmulatorResource): Money | null {
  return resource.amount !== undefined && resource.currency !== undefined
    ? { amount: resource.amount, currency: resource.currency }
    : null;
}

// ─── Payload builders ───────────────────────────────────────────────────────────

/** 30 days — the emulator's billing cycle for a subscription with no plan. */
const DEFAULT_CYCLE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Build the PayPal-shaped `resource` for an event type, seeded with a real
 * record from PayPal Emulator's data when there is one.
 *
 * Every shape comes from lib/emulator/wire.ts — the same builders the REST
 * handlers answer with — so the webhook for a capture and the 201 that
 * created it are the same object.
 *
 * The stand-in ids below are minted with `randomId`, like every handler's:
 * `Date.now()` gives two events fired inside the same millisecond — which is
 * what "Fire event" twice, or a journey, does — the same id, and an
 * at-least-once consumer cannot tell that apart from a redelivery.
 */
export function buildResourcePayload(
  eventType: string,
  resource?: EmulatorResource,
): { resourceType: string; payload: Record<string, unknown> } {
  const id = resource?.id ?? `MOCK-CAP-${randomId(10)}`;
  const amount = resource?.amount ?? 10;
  const currency = resource?.currency ?? "USD";
  const customer = resource?.customer ?? "buyer@personal.example.com";
  const now = nowIso();

  // ── Subscription events ──────────────────────────────────────────────────
  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    // The event name states the status it reports; a simulated EXPIRED
    // event carrying an ACTIVE subscription teaches a handler the opposite
    // of what it must do. Anything else keeps the status it was given —
    // the emulator never coerces a status it was handed.
    const status = eventType.includes("ACTIVATED")
      ? "ACTIVE"
      : eventType.includes("CANCELLED")
        ? "CANCELLED"
        : eventType.includes("SUSPENDED")
          ? "SUSPENDED"
          : eventType.includes("EXPIRED")
            ? "EXPIRED"
            : (resource?.status ?? "ACTIVE");
    // A stored subscription with no stated price (#881) states none here.
    // The stand-in amount above is only for an event simulated with no
    // subscription behind it at all.
    const price = resource ? resourcePrice(resource) : { amount, currency };
    return {
      resourceType: "subscription",
      payload: buildSubscription({
        id,
        planId: resource?.planId ?? "MOCK-PLAN",
        status,
        email: customer,
        price,
        createTime: now,
        nextBillingTime: new Date(Date.now() + DEFAULT_CYCLE_MS).toISOString(),
        // Everything the GET reports, so the delivery and the endpoint
        // describe the same subscription.
        statusChangeNote: resource?.statusReason,
        outstandingBalance: resource?.outstandingBalance ?? 0,
        overrides: resource?.overrides,
      }),
    };
  }

  // ── Checkout order approved ──────────────────────────────────────────────
  if (eventType === WEBHOOK_EVENTS.ORDER_APPROVED) {
    return {
      resourceType: "checkout-order",
      payload: buildOrder({
        id,
        status: "APPROVED",
        // The picked order's own intent when it has one; CAPTURE is Orders
        // v2's default for a resource simulated from scratch.
        intent: resource?.intent ?? "CAPTURE",
        amount,
        currency,
        payerEmail: customer,
        createTime: now,
      }),
    };
  }

  // ── Checkout order completed ─────────────────────────────────────────────
  // The order a capture completed, shaped like the Orders v2 order read:
  // `id` is the order, it states its intent and amount, and its purchase
  // unit carries the capture the PAYMENT.CAPTURE.COMPLETED sent with it
  // reports (eventCapture, so the two cannot disagree on its id, amount or
  // final_capture). A card order names no `payer` and carries its
  // `payment_source`, as the capture response and the read do
  // (lib/emulator/handlers/orders.ts, payerEmailOf). PayPal publishes no
  // sample for this event; the trigger is "A checkout order is processed."
  // https://developer.paypal.com/api/rest/webhooks/event-names/#orders-v2
  // Shape: https://developer.paypal.com/docs/api/orders/v2/#orders_get
  if (eventType === WEBHOOK_EVENTS.ORDER_COMPLETED) {
    const source = getPaymentSource(id);
    return {
      resourceType: "checkout-order",
      payload: buildOrder({
        id,
        status: "COMPLETED",
        intent: resource?.intent ?? "CAPTURE",
        amount,
        currency,
        ...(source?.type === "CARD" ? {} : { payerEmail: customer }),
        ...(source ? { paymentSource: paymentSourceWire(source) } : {}),
        createTime: now,
        updateTime: now,
        captures: [
          eventCapture({
            orderId: id,
            status: "COMPLETED",
            amount,
            currency,
            createTime: now,
            view: "order",
            resource,
          }),
        ],
      }),
    };
  }

  // ── Authorization events (intent=AUTHORIZE flow) ─────────────────────────
  // Like captures: resource.id is the AUTHORIZATION id; the order id travels
  // in supplementary_data.related_ids.order_id. The event's links are
  // PayPal's sample's, not the API's (AuthorizationView in wire.ts).
  if (eventType.startsWith("PAYMENT.AUTHORIZATION.")) {
    return {
      resourceType: "authorization",
      payload: buildAuthorization({
        authorizationId: authorizationIdFor(id),
        orderId: id,
        status: eventType.includes("VOIDED") ? "VOIDED" : "CREATED",
        view: "event",
        amount,
        currency,
        createTime: now,
      }),
    };
  }

  // ── Dispute events (Customer Disputes v1) ────────────────────────────────
  if (eventType.startsWith("CUSTOMER.DISPUTE.")) {
    return {
      resourceType: "dispute",
      // A handler-fired transition hands over the dispute it just wrote,
      // history and all. Only a simulated event builds one from scratch.
      payload:
        resource?.disputeSnapshot ??
        buildDispute({
          id: resource?.disputeId ?? `PP-D-MOCK-${randomId(8)}`,
          transactionId: resource?.captureId ?? captureIdFor(id),
          reason:
            resource?.disputeReason ?? "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
          status: resource?.disputeStatus ?? "WAITING_FOR_SELLER_RESPONSE",
          lifeCycleStage: resource?.disputeStage ?? "INQUIRY",
          ...(resource?.disputeOutcome
            ? { outcome: resource.disputeOutcome }
            : {}),
          amount,
          currency,
          customer,
          createTime: now,
        }),
    };
  }

  // ── Invoicing v2 ─────────────────────────────────────────────────────────
  //
  // The resource is the invoice itself. When one was handed over (every event
  // the Invoicing handlers fire) it is used verbatim; a one-off event fired
  // from the Test Lab with no invoice on file gets a minimal, single-item
  // stand-in whose status matches the event name — an INVOICING.INVOICE.PAID
  // carrying an unpaid invoice would teach a handler the opposite of the
  // truth.
  if (eventType.startsWith("INVOICING.INVOICE.")) {
    const status = eventType.endsWith(".PAID")
      ? "PAID"
      : eventType.endsWith(".CANCELLED")
        ? "CANCELLED"
        : (resource?.invoice?.status ?? "DRAFT");
    const invoice: Invoice = resource?.invoice ?? {
      id,
      number: "INV-0000",
      status,
      currency,
      recipient: customer,
      items: [{ name: "Consulting", quantity: 1, unitAmount: amount }],
      amount,
      paidAmount: status === "PAID" ? amount : 0,
      payments: [],
      invoiceDate: now.slice(0, 10),
      dueDate: new Date(Date.now() + DEFAULT_CYCLE_MS)
        .toISOString()
        .slice(0, 10),
      createdAt: now,
      updatedAt: now,
    };
    return {
      // PayPal's own `resource_type` for an invoicing delivery is the plural
      // "invoices", not the resource's singular name.
      resourceType: "invoices",
      // The event name states the status it reports, so a stand-in built for
      // a one-off INVOICING.INVOICE.PAID is PAID. A stored invoice keeps its
      // own status: the handler that fired the event had already written it.
      payload: buildInvoice({ ...invoiceWireInput(invoice), status }),
    };
  }

  // ── Payouts v1: the batch ────────────────────────────────────────────────
  //
  // PayPal states outright that "the PAYOUTSBATCH webhooks do not contain
  // item-related information" — the resource is the batch HEADER alone, and a
  // handler is told to follow the links for the items. The emulator sends
  // exactly that, so an integration cannot accidentally build on items it
  // will not receive in production.
  if (eventType.startsWith("PAYMENT.PAYOUTSBATCH.")) {
    const status = eventType.slice("PAYMENT.PAYOUTSBATCH.".length);
    const terminal = status === "SUCCESS" || status === "DENIED";
    const batch: PayoutBatch = resource?.payoutBatch ?? {
      id,
      status: "PENDING",
      senderBatchId: `BATCH-MOCK-${randomId(10)}`,
      amount,
      currency,
      fees: 0,
      items: [],
      createdAt: now,
      updatedAt: now,
    };
    return {
      resourceType: "payouts",
      payload: buildPayoutBatchHeader({
        ...payoutBatchHeaderWireInput(batch),
        status,
        ...(terminal ? { completedTime: batch.completedAt ?? now } : {}),
      }),
    };
  }

  // ── Payouts v1: one item ─────────────────────────────────────────────────
  if (eventType.startsWith("PAYMENT.PAYOUTS-ITEM.")) {
    const item: PayoutItem = resource?.payoutItem ?? {
      id,
      batchId: `PAYOUT-MOCK-${randomId(10)}`,
      status: "SUCCESS",
      amount,
      currency,
      receiver: customer,
      recipientType: "EMAIL",
      senderItemId: "ITEM-MOCK",
      createdAt: now,
      updatedAt: now,
    };
    return {
      resourceType: "payouts_item",
      payload: buildPayoutItem(payoutItemWireInput(item)),
    };
  }

  // ── Payment Method Tokens v3: a saved method appeared or went away ───────
  //
  // The resource is the PAYMENT TOKEN itself, which is what makes these two
  // events actionable: DELETED names the token a handler must stop charging,
  // and CREATED names the one it may start charging. PayPal's own
  // resource_type for the pair is `payment-token`.
  if (eventType.startsWith("VAULT.PAYMENT-TOKEN.")) {
    const token: VaultToken = resource?.vaultToken ?? {
      id,
      kind: "PAYMENT",
      status: "VAULTED",
      sourceType: "CARD",
      customerId: vaultCustomerIdFor(customer),
      email: customer,
      cardBrand: "VISA",
      cardLastDigits: "1881",
      cardExpiry: "2030-01",
      createdAt: now,
      updatedAt: now,
    };
    return {
      resourceType: "payment-token",
      payload: buildVaultPaymentToken(vaultTokenWireInput(token)),
    };
  }

  // ── Sale (v1 resource) — how subscription payments arrive ─────────────────
  //
  // Real PayPal delivers successful subscription billing as
  // PAYMENT.SALE.COMPLETED with the subscription id in billing_agreement_id.
  // The sale gets its own id — handlers must look up the subscription via
  // billing_agreement_id, exactly like production.
  if (eventType === WEBHOOK_EVENTS.SALE_COMPLETED) {
    const isSubscription = resource?.type === "subscription";
    return {
      resourceType: "sale",
      payload: buildSale({
        saleId: isSubscription
          ? saleIdFor(id, resource?.saleSequence ?? 1)
          : id,
        amount,
        currency,
        ...(isSubscription
          ? { billingAgreementId: id }
          : { parentPayment: id }),
        createTime: resource?.saleTime ?? now,
      }),
    };
  }

  // ── Refunded / reversed subscription payments (v1 resource) ──────────────
  //
  // Both events carry the v1 REFUND of a sale — not the sale, and not a
  // Payments v2 refund. The only id it names is `sale_id`, so a handler has
  // to resolve the sale (and through it the subscription), exactly like
  // production. Checked before the capture-refund branch below, which would
  // otherwise claim every event whose name contains REFUNDED.
  if (
    eventType === WEBHOOK_EVENTS.SALE_REFUNDED ||
    eventType === WEBHOOK_EVENTS.SALE_REVERSED
  ) {
    const saleId =
      resource?.saleId ?? saleIdFor(id, resource?.saleSequence ?? 1);
    const refundAmount = resource?.refundAmount ?? amount;
    const refundedTotal = resource?.refundedTotal ?? refundAmount;
    return {
      resourceType: "refund",
      payload: buildSaleRefund({
        refundId: resource?.refundId ?? saleRefundIdFor(saleId, refundedTotal),
        saleId,
        amount: refundAmount,
        currency,
        // PayPal's `reason` is free text. A reversal is not the merchant's
        // doing, and saying so is the difference a handler branches on.
        reason:
          eventType === WEBHOOK_EVENTS.SALE_REVERSED
            ? "Payment reversed by PayPal"
            : "Refunded by the merchant",
        createTime: now,
      }),
    };
  }

  // ── Refunds ──────────────────────────────────────────────────────────────
  //
  // PAYMENT.CAPTURE.REFUNDED carries a REFUND, not the refunded capture:
  // resource.id is the refund's own id and its status is COMPLETED. The
  // emulator used to send the capture with `status: "REFUNDED"`, so a handler
  // that de-duplicated on resource.id treated two partial refunds as one —
  // and the same handler double-refunded against real PayPal.
  if (eventType.includes("REFUNDED")) {
    const captureId = resource?.captureId ?? captureIdFor(id);
    const refundAmount = resource?.refundAmount ?? amount;
    const totalRefunded = resource?.refundedTotal ?? refundAmount;
    return {
      resourceType: "refund",
      payload: buildRefund({
        refundId:
          resource?.refundId ??
          refundIdFor(captureId, totalRefunded - refundAmount, totalRefunded),
        captureId,
        amount: refundAmount,
        currency,
        totalRefunded,
        createTime: now,
      }),
    };
  }

  // ── Default: PAYMENT.CAPTURE.COMPLETED / DECLINED / DENIED / PENDING ──────
  // A failed capture is DECLINED in Payments v2 and DENIED in v1; either name
  // describes the same capture, whose own status field reads DECLINED. A
  // capture of an AUTHORIZE order names its authorization, as its read does
  // (captureFor in lib/emulator/handlers/payment-objects.ts).
  const isPending = eventType === WEBHOOK_EVENTS.CAPTURE_PENDING;

  return {
    resourceType: "capture",
    payload: eventCapture({
      orderId: id,
      status:
        eventType.includes("DECLINED") || eventType.includes("DENIED")
          ? "DECLINED"
          : isPending
            ? "PENDING"
            : "COMPLETED",
      amount,
      currency,
      createTime: now,
      view: "payments",
      resource,
    }),
  };
}

/**
 * The capture an event reports: the whole resource of a PAYMENT.CAPTURE.*
 * event (`view: "payments"`), and the one inside the order a
 * CHECKOUT.ORDER.COMPLETED carries (`view: "order"`, the Orders v2 nesting,
 * which has no `supplementary_data`; see CaptureView). One builder for both,
 * so the two events sent for one capture name the same id, amount and
 * `final_capture`. A capture of an AUTHORIZE order names its authorization,
 * which its `up` link then points at, as its read does (#916).
 */
function eventCapture(input: {
  orderId: string;
  status: CaptureStatus;
  amount: number;
  currency: string;
  createTime: string;
  view: CaptureView;
  resource: EmulatorResource | undefined;
}): Record<string, unknown> {
  const { orderId, status, amount, currency, createTime, view, resource } =
    input;
  return buildCapture({
    captureId: resource?.captureId ?? captureIdFor(orderId),
    orderId,
    status,
    view,
    ...(status === "PENDING" ? { statusReason: "ECHECK" } : {}),
    ...(resource?.intent === "AUTHORIZE"
      ? { authorizationId: authorizationIdFor(orderId) }
      : {}),
    // A card capture is NOT_ELIGIBLE on every surface (buildCapture in
    // lib/emulator/wire.ts says which card fields the event carries).
    ...(getPaymentSource(orderId)?.card ? { fundedByCard: true } : {}),
    ...(resource?.finalCapture !== undefined
      ? { finalCapture: resource.finalCapture }
      : {}),
    amount,
    currency,
    createTime,
  });
}

/**
 * The header set PayPal puts on a delivery, with a REAL `SHA256withRSA`
 * signature over PayPal's documented string — `transmission_id|
 * transmission_time|webhook_id|crc32(rawBody)` — made with the emulator's
 * per-install key (lib/emulator/cert.ts) and checkable against the
 * certificate `paypal-cert-url` points at.
 *
 * That is the whole point: a handler written from PayPal's docs verifies an
 * emulator delivery offline, with no API call and no dev-only branch, and
 * rejects a tampered one. `rawBody` must be the exact string that is POSTed
 * — the checksum is over delivered bytes, not over a re-serialisation.
 *
 * `webhookId` is the endpoint the delivery is signed as. A listener supplies
 * it from its own configuration, so `x-paypal-emulator-webhook-id` states it too:
 * PayPal Emulator's non-PayPal marker headers are how the emulator says things PayPal
 * has no header for, and it saves the developer looking the id up. Reading it
 * back is safe — the id is inside the signature, so changing the header only
 * makes verification fail.
 */
export function buildWebhookHeaders(
  transmissionId: string,
  time: string,
  rawBody: string,
  webhookId: string = EMULATOR_WEBHOOK_ID,
): Record<string, string> {
  return {
    "content-type": "application/json",
    "paypal-transmission-id": transmissionId,
    "paypal-auth-algo": PAYPAL_AUTH_ALGO,
    "paypal-cert-url": certificateUrl(),
    "paypal-transmission-sig": signCertDelivery({
      transmissionId,
      transmissionTime: time,
      webhookId,
      rawBody,
    }),
    "paypal-transmission-time": time,
    "x-paypal-emulator-webhook-id": webhookId,
    "x-paypal-emulator-mock": "1",
  };
}

/**
 * The webhook id a delivery to `forwardUrl` is signed as: the id of the
 * endpoint registered for that URL when there is one, so a developer who
 * registers through `POST /v1/notifications/webhooks` verifies against the id
 * that endpoint returned — exactly like production. Otherwise the emulator's
 * documented default.
 *
 * Best-effort by design: the store being unreadable must not stop a delivery,
 * and the default still verifies.
 */
async function webhookIdFor(forwardUrl: string): Promise<string> {
  try {
    const endpoints = await getSyncedWebhookEndpoints();
    return (
      endpoints.find((endpoint) => endpoint.url === forwardUrl)?.id ??
      EMULATOR_WEBHOOK_ID
    );
  } catch {
    return EMULATOR_WEBHOOK_ID;
  }
}

/** Build a complete PayPal webhook event envelope ready to POST to the app. */
export function buildWebhookEnvelope(
  eventType: string,
  resource?: EmulatorResource,
): WebhookEnvelope {
  const { resourceType, payload } = buildResourcePayload(eventType, resource);

  return buildEventEnvelope({
    eventId: `${MOCK_DELIVERY_ID_PREFIX}${Date.now()}-${randomId(5, BASE36_CHARS)}`,
    eventType,
    resourceType,
    resource: payload,
    createTime: nowIso(),
    summary: `${eventType}: mock event from PayPal Emulator`,
  });
}

// ─── Lifecycle transitions ──────────────────────────────────────────────────────

/**
 * Mutate PayPal Emulator's stored data to match the event being fired, so the dashboard
 * and the developer's app stay consistent with the webhook stream.
 *
 * Best-effort: a missing resource (e.g. firing a one-off event with no matching
 * row) is silently ignored rather than throwing.
 */
export async function applyLifecycleTransition(
  eventType: string,
  resource?: EmulatorResource,
): Promise<void> {
  if (!resource?.id) return;

  try {
    // ── Captures move the underlying order's status ──────────────────────────
    if (eventType === WEBHOOK_EVENTS.CAPTURE_COMPLETED) {
      if (await getOrderById(resource.id))
        await setPaymentStatus(resource.id, "COMPLETED");
      return;
    }
    if (
      eventType === WEBHOOK_EVENTS.CAPTURE_DENIED ||
      eventType === WEBHOOK_EVENTS.CAPTURE_DECLINED
    ) {
      if (await getOrderById(resource.id))
        await setPaymentStatus(resource.id, "DECLINED");
      return;
    }
    if (eventType === WEBHOOK_EVENTS.CAPTURE_PENDING) {
      if (await getOrderById(resource.id))
        await setPaymentStatus(resource.id, "PENDING_SETTLEMENT");
      return;
    }
    if (eventType === WEBHOOK_EVENTS.CAPTURE_REFUNDED) {
      // Only flip COMPLETED → REFUNDED. The refund handler already wrote the
      // precise state (PARTIALLY_REFUNDED with a running total) before firing
      // this event — stomping it here would erase partial-refund tracking.
      const row = await getOrderById(resource.id);
      if (row?.status === "COMPLETED") {
        await setPaymentStatus(resource.id, "REFUNDED");
      }
      return;
    }

    // ── Subscription lifecycle ───────────────────────────────────────────────
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED) {
      const nextBillingDate = new Date(Date.now() + 30 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      // A known subscriber (e.g. one awaiting approval) keeps its original
      // creation date — activation is a status change, not a new record.
      const existing = await getSubscriberById(resource.id);
      if (existing) {
        await updateSubscriberStatus(resource.id, "ACTIVE", nextBillingDate);
        return;
      }
      const sub: Subscriber = {
        id: resource.id,
        planId: resource.planId ?? "",
        planName: resource.planName ?? "",
        email: resource.customer ?? "",
        status: "ACTIVE",
        nextBillingDate,
        price: resourcePrice(resource),
        createdAt: nowIso(),
      };
      await upsertSubscriber(sub);
      return;
    }
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED) {
      if (resource.planId) {
        await updateSubscriberPlan(resource.id, {
          planId: resource.planId,
          planName: resource.planName ?? resource.planId,
          price: resourcePrice(resource),
        });
      }
      return;
    }
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED) {
      await updateSubscriberStatus(resource.id, "CANCELLED");
      return;
    }
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED) {
      await updateSubscriberStatus(resource.id, "SUSPENDED");
      return;
    }
    // The term ran out: terminal, and no further lifecycle action works on
    // it. Mirrors the webhook route, so a simulated EXPIRED event and a real
    // one leave the same row behind.
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED) {
      await updateSubscriberStatus(resource.id, "EXPIRED");
      return;
    }
    // Mirrors the webhook route: a failed payment alone does not suspend —
    // PayPal retries and emits SUBSCRIPTION.SUSPENDED separately if it gives
    // up. Apply the status the resource itself carries, or leave unchanged.
    if (eventType === WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED) {
      if (isDocumentedSubscriptionStatus(resource.status)) {
        await updateSubscriberStatus(resource.id, resource.status);
      }
      return;
    }
    // A completed subscription payment implies the subscription is active —
    // mirrors the webhook route's handling of real PAYMENT.SALE.COMPLETED.
    if (
      eventType === WEBHOOK_EVENTS.SALE_COMPLETED &&
      resource.type === "subscription"
    ) {
      await updateSubscriberStatus(resource.id, "ACTIVE");
      return;
    }
  } catch {
    // Transition is a convenience — never let it break event delivery.
  }
}

// ─── Delivery ─────────────────────────────────────────────────────────────────

export interface DeliveryOutcome {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error?: string;
  eventId: string;
  targetUrl: string;
  /**
   * What the handler answered (#1220), as the attempt stored it: absent when
   * no answer arrived. Connect's "Fire at my handler" shows it beside the
   * status (#1248), so the developer reads it without opening the drawer.
   */
  response?: ForwardAttemptResponse;
}

/**
 * Sign a body with the emulator's certificate key and POST it to the
 * developer's app.
 *
 * Shared client and shared header builder: same 5s ceiling as the tunnel
 * proxy — a hung handler must never stall the caller (the Sandbox action, or
 * an emulator API response) — and the same PayPal Emulator markers, so a handler can
 * branch on x-paypal-emulator-forwarded / x-paypal-emulator-signature-verification identically
 * whichever of the three paths delivered the event. buildForwardHeaders
 * passes content-type, the paypal-* headers and the webhook id through, so
 * the emulator's own marker is re-stated here.
 */
async function postSignedDelivery(
  forwardUrl: string,
  eventId: string,
  rawBody: string,
  sentAt: string,
) {
  const headers = buildWebhookHeaders(
    eventId,
    sentAt,
    rawBody,
    await webhookIdFor(forwardUrl),
  );
  const result = await forwardToApp(
    forwardUrl,
    buildForwardHeaders(
      headers,
      {
        "x-paypal-emulator-signature-verification": "paypal-emulator-signed",
        "x-paypal-emulator-mock": "1",
      },
      // The emulator signed this one itself and states the id it signed as
      // in `headers` above, so there is no stored id to prefer over it.
      null,
    ),
    rawBody,
  );
  return { headers, result };
}

/**
 * Write one emulated delivery, or one attempt of it, to the event feed.
 *
 * The emulated action already succeeded and the delivery is its side effect,
 * so a store fault (SQLITE_BUSY while a sync holds the write lock, say) must
 * not change the caller's answer. It is handled by logging, never dropped:
 * otherwise a webhook the app may well have received is missing from the
 * feed with nothing saying why. Ids only, never the body (#869).
 */
async function storeDelivery(
  ids: { eventId: string; eventType: string },
  write: () => Promise<void>,
): Promise<void> {
  try {
    await write();
  } catch (error) {
    console.warn(
      "[paypal-emulator] emulated webhook could not be stored",
      ids,
      error,
    );
  }
}

/**
 * POST a webhook envelope to the developer's app, record it in PayPal Emulator's event
 * feed (so it shows alongside real tunnel events), and notify connected tabs.
 *
 * `stored` says the feed already has this event id, which is what a duplicate
 * delivery is: the second POST appends an ATTEMPT to the existing row rather
 * than inserting a second event, exactly as a PayPal redelivery of the same
 * `id` would. See lib/forward.ts for why the modes exist.
 */
async function deliverOnce(
  forwardUrl: string,
  envelope: WebhookEnvelope,
  stored: boolean,
): Promise<DeliveryOutcome> {
  const now = nowIso();
  // The signature covers the exact body string that goes over the wire.
  const rawBody = JSON.stringify(envelope);
  const { headers, result } = await postSignedDelivery(
    forwardUrl,
    envelope.id,
    rawBody,
    now,
  );

  const ids = { eventId: envelope.id, eventType: envelope.event_type };
  if (stored) {
    await storeDelivery(ids, () => addAttempt(envelope.id, result.attempt));
  } else {
    const paypalEmulatorEvent: ReceivedEvent = {
      id: envelope.id,
      type: envelope.event_type,
      receivedAt: now,
      headers,
      rawBody,
      forwarded: result.ok,
      attempts: [result.attempt],
      // PayPal Emulator built and signed this delivery with its own offline key, and
      // it never left the machine — the forward policy allows it (a local,
      // PayPal Emulator-signed delivery). See lib/webhook-policy.ts.
      verification: "paypal-emulator-signed",
      origin: "local",
      // The action that fired this event applied the matching transition to
      // PayPal Emulator's tables before delivering it.
      processed: true,
    };
    await storeDelivery(ids, () => addEvent(paypalEmulatorEvent));
  }
  eventBus.emit(WEBHOOK_RECEIVED);
  emitTransfer({
    kind: "webhook",
    direction: "outbound",
    outcome: result.ok ? "ok" : "failed",
  });

  return {
    ok: result.ok,
    status: result.status,
    latencyMs: result.attempt.latencyMs,
    error: result.attempt.error,
    eventId: envelope.id,
    targetUrl: forwardUrl,
    ...(result.attempt.response ? { response: result.attempt.response } : {}),
  };
}

/** One event, delivered once, the way every emulator-side change fires it. */
export async function deliverWebhookToApp(
  forwardUrl: string,
  envelope: WebhookEnvelope,
): Promise<DeliveryOutcome> {
  return deliverOnce(forwardUrl, envelope, false);
}

/**
 * Deliver one or more envelopes the way PayPal might: twice, backwards, late,
 * or normally (lib/forward.ts).
 *
 * The outcomes come back in DELIVERY order, which is the point — for
 * `out-of-order` that is the reverse of the order the events happened in, and
 * the caller reports it so the developer can see which arrived first.
 */
export async function deliverWebhookBatch(
  forwardUrl: string,
  envelopes: readonly WebhookEnvelope[],
  options: DeliveryOptions = {},
): Promise<DeliveryOutcome[]> {
  const mode = options.mode ?? "normal";
  if (mode === "delayed" && options.delaySeconds) {
    const seconds = Math.min(
      MAX_DELIVERY_DELAY_SECONDS,
      Math.max(1, Math.round(options.delaySeconds)),
    );
    await sleep(seconds * 1000);
  }

  const delivered: string[] = [];
  const outcomes: DeliveryOutcome[] = [];
  for (const envelope of deliveryOrder(envelopes, mode)) {
    const stored = delivered.includes(envelope.id);
    outcomes.push(await deliverOnce(forwardUrl, envelope, stored));
    if (!stored) delivered.push(envelope.id);
  }
  return outcomes;
}

/** What a fault case did, on top of what any delivery reports. */
export interface FaultDeliveryOutcome extends DeliveryOutcome {
  /** Whether an HTTP request was made at all. False for `dropped`. */
  attempted: boolean;
  /** True when PayPal Emulator stopped waiting at the deadline. */
  timedOut: boolean;
  /** The deadline the request had, in seconds. */
  timeoutSeconds: number;
  /** The exact bytes sent (or, for `dropped`, the bytes that were not). */
  wireBody: string;
}

/**
 * The body a `tampered-body` delivery sends: the signed one, changed after
 * signing. The amount when the resource carries one, because an amount
 * rewritten in transit is the tampering that costs money; the summary
 * otherwise, so every event type can be tampered with.
 *
 * Both money shapes the emulator sends: Payments v2 `{ value,
 * currency_code }` and the v1 sale and refund `{ total, currency }`
 * (buildSale, buildSaleRefund in lib/emulator/wire.ts), which every
 * subscription billing event carries.
 */
function tamperedBody(envelope: WebhookEnvelope): string {
  const amount = asObject(envelope.resource.amount);
  const key = (["value", "total"] as const).find(
    (field) => typeof amount[field] === "string",
  );
  if (key) {
    return JSON.stringify({
      ...envelope,
      resource: {
        ...envelope.resource,
        // 25.00 becomes 125.00: still a valid amount, never the signed one.
        amount: { ...amount, [key]: `1${String(amount[key])}` },
      },
    });
  }
  return JSON.stringify({
    ...envelope,
    summary: `${envelope.summary} (changed after signing)`,
  });
}

/**
 * Deliver ONE event as a PayPal Emulator-generated fault case (FaultCase in
 * lib/webhook-policy.ts, #359), and record it in the feed with the fault
 * case named, so it reads as PayPal Emulator's own test traffic.
 *
 * Every case goes through the same signing and forwarding code as an
 * ordinary delivery, changed in exactly one place:
 *
 *   dropped            nothing is sent. The row carries the headers the
 *                      delivery WOULD have had, and no attempt.
 *   receiver-timeout   sent with the caller's deadline (clamped to at most
 *                      FORWARD_TIMEOUT_MS), and aborted there.
 *   stale-timestamp    signed and sent with a transmission time
 *                      STALE_TRANSMISSION_AGE_MS in the past.
 *   tampered-body      signed over the envelope, sent with a changed body.
 *   invalid-signature  the signature header replaced by random bytes of an
 *                      RSA-2048 signature's length, so a verifier reads a
 *                      well-formed signature that no key made rather than
 *                      failing to parse it.
 *
 * Whether it may be sent is the forward policy's call (decideFaultForward),
 * not this function's: only the two cases that test the refusal itself send
 * what the policy refuses. Each case is one event under one id, because
 * PayPal would have sent one; a redelivery of the same id is what Retry
 * forward in the Webhooks drawer is for.
 */
export async function deliverFaultCase(
  forwardUrl: string,
  envelope: WebhookEnvelope,
  fault: FaultCase,
  options: { timeoutSeconds?: number } = {},
): Promise<FaultDeliveryOutcome> {
  const now = nowIso();
  const signedBody = JSON.stringify(envelope);
  const transmittedAt =
    fault === "stale-timestamp"
      ? new Date(Date.parse(now) - STALE_TRANSMISSION_AGE_MS).toISOString()
      : now;
  const signed = buildWebhookHeaders(
    envelope.id,
    transmittedAt,
    signedBody,
    await webhookIdFor(forwardUrl),
  );
  const headers =
    fault === "invalid-signature"
      ? {
          ...signed,
          "paypal-transmission-sig": randomBytes(256).toString("base64"),
        }
      : signed;
  const wireBody =
    fault === "tampered-body" ? tamperedBody(envelope) : signedBody;
  const verification: EventVerification = FAULT_CASES[fault].testsRefusal
    ? "failed"
    : "paypal-emulator-signed";
  const decision = decideFaultForward(fault, verification);
  const timeoutSeconds =
    fault === "receiver-timeout"
      ? receiverTimeoutSeconds(options.timeoutSeconds)
      : FORWARD_TIMEOUT_MS / 1000;

  const result =
    fault !== "dropped" && decision.forward
      ? await forwardToApp(
          forwardUrl,
          buildForwardHeaders(
            headers,
            {
              // PayPal Emulator's verdict, stated as honestly as on any other path: a
              // handler that trusts this header refuses the forged cases too.
              "x-paypal-emulator-signature-verification": verification,
              "x-paypal-emulator-mock": "1",
              // Labels the traffic as PayPal Emulator's own test, never PayPal's.
              "x-paypal-emulator-test-case": fault,
            },
            null,
          ),
          wireBody,
          timeoutSeconds * 1000,
        )
      : null;

  const paypalEmulatorEvent: ReceivedEvent = {
    id: envelope.id,
    type: envelope.event_type,
    receivedAt: now,
    headers,
    // The bytes that went over the wire, so the feed shows exactly what the
    // handler was given, tampering included.
    rawBody: wireBody,
    forwarded: result?.ok ?? false,
    attempts: result ? [result.attempt] : [],
    verification,
    origin: "local",
    forwardBlockReason: decision.blockReason,
    // A forged payload is never applied, which is what "failed" promises;
    // the other cases model an event that really happened.
    processed: verification !== "failed",
    faultCase: fault,
  };
  await storeDelivery(
    { eventId: envelope.id, eventType: envelope.event_type },
    () => addEvent(paypalEmulatorEvent),
  );
  eventBus.emit(WEBHOOK_RECEIVED);
  if (result) {
    emitTransfer({
      kind: "webhook",
      direction: "outbound",
      outcome: result.ok ? "ok" : "failed",
    });
  }

  return {
    ok: result?.ok ?? false,
    status: result?.status ?? null,
    latencyMs: result?.attempt.latencyMs ?? 0,
    error: result?.attempt.error,
    eventId: envelope.id,
    targetUrl: forwardUrl,
    attempted: result !== null,
    timedOut: result?.timedOut ?? false,
    timeoutSeconds,
    wireBody,
  };
}

/**
 * Re-deliver a stored event — the `resend` link every delivery carries
 * (POST /v1/notifications/webhooks-events/{id}/resend).
 *
 * The SAME event id and the SAME body go out again, and the attempt is
 * appended to the existing row rather than inserted as a second event:
 * PayPal's resend is a redelivery, which is precisely what makes it worth
 * pointing a handler's de-duplication at. Returns null when no
 * PAYPAL_EMULATOR_FORWARD_URL is configured — there is nowhere to deliver.
 */
export async function resendWebhookDelivery(
  eventId: string,
  eventType: string,
  rawBody: string,
): Promise<DeliveryOutcome | null> {
  const forwardUrl = getForwardUrl();
  if (!forwardUrl) return null;

  const { result } = await postSignedDelivery(
    forwardUrl,
    eventId,
    rawBody,
    nowIso(),
  );
  await storeDelivery({ eventId, eventType }, () =>
    addAttempt(eventId, result.attempt),
  );
  eventBus.emit(WEBHOOK_RECEIVED);
  emitTransfer({
    kind: "webhook",
    direction: "outbound",
    outcome: result.ok ? "ok" : "failed",
  });

  return {
    ok: result.ok,
    status: result.status,
    latencyMs: result.attempt.latencyMs,
    error: result.attempt.error,
    eventId,
    targetUrl: forwardUrl,
  };
}

/**
 * Fire a webhook envelope: deliver to PAYPAL_EMULATOR_FORWARD_URL when one is
 * configured, otherwise just record it in PayPal Emulator's event feed (status
 * PENDING — "received but not forwarded"). The feed is the record of what
 * happened; delivery is best-effort on top.
 */
export async function emitWebhook(
  eventType: string,
  resource?: EmulatorResource,
): Promise<DeliveryOutcome | null> {
  const envelope = buildWebhookEnvelope(eventType, resource);
  const forwardUrl = getForwardUrl();

  if (forwardUrl) {
    return deliverWebhookToApp(forwardUrl, envelope);
  }

  const now = nowIso();
  const rawBody = JSON.stringify(envelope);
  const paypalEmulatorEvent: ReceivedEvent = {
    id: envelope.id,
    type: envelope.event_type,
    receivedAt: now,
    headers: buildWebhookHeaders(envelope.id, now, rawBody),
    rawBody,
    forwarded: false,
    attempts: [],
    verification: "paypal-emulator-signed",
    origin: "local",
    processed: true,
  };
  await storeDelivery(
    { eventId: envelope.id, eventType: envelope.event_type },
    () => addEvent(paypalEmulatorEvent),
  );
  eventBus.emit(WEBHOOK_RECEIVED);
  emitTransfer({ kind: "webhook", direction: "inbound", outcome: "ok" });
  return null;
}

/**
 * Fire a webhook for an emulator-side state change.
 *
 * Fire-and-forget, like real PayPal: the API response (capture, refund,
 * subscription create) returns immediately and the webhook arrives
 * asynchronously — so a slow handler never stalls the developer's API call,
 * and integrations can't accidentally depend on webhook-before-response
 * ordering that production won't give them. The event is recorded in
 * PayPal Emulator's feed even when no PAYPAL_EMULATOR_FORWARD_URL is configured.
 */
export function fireWebhook(
  eventType: string,
  resource: EmulatorResource,
): void {
  emitWebhook(eventType, resource).catch((error: unknown) =>
    warnUnfired(eventType, resource, error),
  );
}

/** One event of a fireWebhooks chain. */
export interface WebhookStep {
  eventType: string;
  resource: EmulatorResource;
}

/**
 * What an Orders v2 capture that completes sends, in order: the capture's
 * PAYMENT.CAPTURE.COMPLETED, then the order's CHECKOUT.ORDER.COMPLETED. The
 * one rule the capture call, the create-call charge and the eCheck Settle
 * share. An authorization's capture (Payments v2) sends the first alone:
 * it can be captured in parts, and the order-level event is the Orders
 * API's (https://developer.paypal.com/api/rest/webhooks/event-names/#orders-v2).
 */
export function orderCompletedWebhooks(
  resource: EmulatorResource,
): WebhookStep[] {
  return [
    { eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED, resource },
    { eventType: WEBHOOK_EVENTS.ORDER_COMPLETED, resource },
  ];
}

/**
 * Fire several webhooks for one emulator-side change, in order: each is
 * recorded (and delivered, with a forward target) before the next starts.
 * Two fireWebhook calls race, so a capture's PAYMENT.CAPTURE.COMPLETED and
 * CHECKOUT.ORDER.COMPLETED would reach the feed and the forward target in
 * either order; this chain fixes it. Fire-and-forget like fireWebhook: the
 * API response still returns first.
 *
 * The chain fixes the order and nothing else: a step that throws is logged
 * by ids and the next step still fires, because PayPal's events are
 * independent notifications and one that never arrives does not suppress
 * another. The Test Lab's out-of-order delivery mode (lib/forward.ts) stays
 * the way to exercise the reverse order.
 */
export function fireWebhooks(steps: readonly WebhookStep[]): void {
  void (async () => {
    for (const { eventType, resource } of steps) {
      try {
        await emitWebhook(eventType, resource);
      } catch (error) {
        warnUnfired(eventType, resource, error);
      }
    }
  })();
}

function warnUnfired(
  eventType: string,
  resource: EmulatorResource,
  error: unknown,
): void {
  // Fire-and-forget keeps the API answer independent of the delivery, but
  // a delivery that never happened still says so in the server log. The
  // envelope (and so its id) may not exist yet; the resource id says which
  // change it was for. Ids only, never the body (#869).
  console.warn(
    "[paypal-emulator] emulated webhook could not be fired",
    { eventType, resourceId: resource.id },
    error,
  );
}
