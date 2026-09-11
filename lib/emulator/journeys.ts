import "server-only";

/**
 * Journey engine — runs the multi-step stories from lib/journey-catalog.ts.
 *
 * Each journey composes the emulator's own primitives into a coherent
 * history: consistent resources (same buyer across a story), state
 * transitions applied through the same store the dashboard reads, and the
 * matching webhooks fired AT YOUR HANDLER in strict order (every emission is
 * awaited — unlike the REST endpoints' production-faithful fire-and-forget,
 * a story's point is its sequence).
 *
 * State-only steps (create order, approve) dogfood the REST handlers; steps
 * that emit webhooks apply the same mutations those handlers would and then
 * await emitWebhook, so ordering is guaranteed even with a slow handler.
 */

import {
  insertPayment,
  setPaymentStatus,
  upsertSubscriber,
  updateSubscriberStatus,
  getSyncedPlans,
} from "@/lib/sync-store";
import { emitWebhook } from "@/lib/emulator/events";
import { authorizationIdFor, captureIdFor } from "@/lib/emulator/wire";
import { SAMPLE_PLANS, SAMPLE_PLAN_NAMES } from "@/lib/sample-ids";
import {
  handleEmulatorRequest,
  openDisputeForOrder,
} from "@/lib/emulator/handlers";
import { WEBHOOK_EVENTS } from "@/types";
import type { Order, Subscriber } from "@/types";
import { nowIso } from "@/lib/now";

export interface JourneyStepResult {
  label: string;
  detail?: string;
  ok: boolean;
}

export interface JourneyRunResult {
  journeyId: string;
  success: boolean;
  steps: JourneyStepResult[];
  error?: string;
}

// ─── Shared primitives ───────────────────────────────────────────────────────

function randomSuffix(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

/** Create + approve an order through the emulator's own REST surface. */
async function approvedOrder(
  amount: string,
  intent: "CAPTURE" | "AUTHORIZE",
  customer: string,
): Promise<Order> {
  const create = await handleEmulatorRequest(
    "POST",
    ["v2", "checkout", "orders"],
    {
      intent,
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  );
  if (create.status !== 201) throw new Error("Journey: order create failed");
  const { id } = create.body as { id: string };

  const approve = await handleEmulatorRequest(
    "GET",
    ["approve"],
    {},
    new URLSearchParams({ token: id }),
  );
  if (approve.status !== 200) throw new Error("Journey: approval failed");

  // The REST create hardcodes the sample buyer — journeys keep one consistent
  // customer per story so the Customers page tells it coherently.
  const order: Order = {
    kind: "order",
    id,
    status: "APPROVED",
    amount: parseFloat(amount),
    currency: "USD",
    customer,
    createdAt: nowIso(),
    intent,
  };
  await insertPayment(order, "emulator");
  return order;
}

/** Capture an approved order: status move + awaited webhook. */
async function captureOrder(order: Order): Promise<void> {
  await setPaymentStatus(order.id, "COMPLETED");
  await emitWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId: captureIdFor(order.id),
  });
}

async function refundOrder(order: Order): Promise<void> {
  await setPaymentStatus(order.id, "REFUNDED");
  await emitWebhook(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId: captureIdFor(order.id),
  });
}

function subscriptionResource(sub: Subscriber) {
  return {
    id: sub.id,
    type: "subscription" as const,
    amount: sub.amount,
    currency: sub.currency,
    customer: sub.email,
    planId: sub.planId,
    planName: sub.planName,
  };
}

// ─── Journey implementations ─────────────────────────────────────────────────

type StepLogger = (label: string, detail?: string) => void;

async function subscriberLifecycle(log: StepLogger): Promise<void> {
  const plans = await getSyncedPlans();
  const active = plans.filter((p) => p.status === "ACTIVE");
  // Prefer monthly — "a subscriber's first quarter" reads best in months
  const plan = active.find((p) => p.interval === "MONTH") ?? active[0];
  const sub: Subscriber = {
    id: `I-JRNY${randomSuffix()}`,
    planId: plan?.id ?? SAMPLE_PLANS.proMonthly,
    planName: plan?.name ?? SAMPLE_PLAN_NAMES.proMonthly,
    email: "journey.subscriber@email.com",
    status: "ACTIVE",
    nextBillingDate: new Date(Date.now() + 30 * 86_400_000)
      .toISOString()
      .slice(0, 10),
    amount: plan?.price ?? 29,
    currency: plan?.currency ?? "USD",
    createdAt: nowIso(),
  };

  await upsertSubscriber(sub);
  await emitWebhook(
    WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    subscriptionResource(sub),
  );
  log("Subscription activated", `${sub.id} on ${sub.planName}`);

  // Each cycle is its own sale with its own id — three renewals over the
  // quarter, not one sale delivered three times.
  for (const cycle of [1, 2] as const) {
    await emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
      ...subscriptionResource(sub),
      saleSequence: cycle,
    });
    log(`Renewal ${cycle} billed`, "PAYMENT.SALE.COMPLETED");
  }

  await updateSubscriberStatus(sub.id, "SUSPENDED");
  await emitWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED, {
    ...subscriptionResource(sub),
    status: "SUSPENDED",
  });
  log("Payment failed", "BILLING.SUBSCRIPTION.PAYMENT.FAILED");
  await emitWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED, {
    ...subscriptionResource(sub),
    status: "SUSPENDED",
  });
  log("Subscription suspended", sub.id);

  await updateSubscriberStatus(sub.id, "ACTIVE");
  await emitWebhook(
    WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    subscriptionResource(sub),
  );
  log("Subscriber recovered", "BILLING.SUBSCRIPTION.ACTIVATED");

  await emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
    ...subscriptionResource(sub),
    saleSequence: 3,
  });
  log("Renewal billed again", "PAYMENT.SALE.COMPLETED");
}

async function purchaseRefund(log: StepLogger): Promise<void> {
  const order = await approvedOrder(
    "34.00",
    "CAPTURE",
    "journey.buyer@email.com",
  );
  log("Order created and approved", order.id);

  await captureOrder(order);
  log("Payment captured", `${captureIdFor(order.id)} · $34.00`);

  await refundOrder(order);
  log("Refund issued", "PAYMENT.CAPTURE.REFUNDED");
}

async function purchaseDispute(log: StepLogger): Promise<void> {
  const order = await approvedOrder(
    "120.00",
    "CAPTURE",
    "journey.buyer@email.com",
  );
  await captureOrder(order);
  log("Order captured", `${order.id} · $120.00`);

  const dispute = await openDisputeForOrder(
    { ...order, status: "COMPLETED" },
    "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
  );
  log("Buyer opened a dispute", dispute.id);

  // Accept the claim through the real endpoint (refund + resolution)
  const accept = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", dispute.id, "accept-claim"],
    {},
  );
  if (accept.status !== 200) throw new Error("Journey: accept-claim failed");
  log("Claim accepted — capture refunded", "PAYMENT.CAPTURE.REFUNDED");
  log("Dispute resolved buyer-favour", "CUSTOMER.DISPUTE.RESOLVED");
}

/**
 * The dispute a merchant WINS: tracking added before anything went wrong,
 * a message, proof of fulfilment, and a seller-favour settlement. This is
 * the path the accept-claim journey never shows — the one where the
 * evidence exists because the shipment was tracked.
 */
async function inquiryEvidenceResolved(log: StepLogger): Promise<void> {
  const order = await approvedOrder(
    "64.00",
    "CAPTURE",
    "journey.buyer@email.com",
  );
  await captureOrder(order);
  log("Order captured", `${order.id} · $64.00`);

  const captureId = captureIdFor(order.id);
  const tracked = await handleEmulatorRequest(
    "POST",
    ["v2", "checkout", "orders", order.id, "track"],
    {
      capture_id: captureId,
      tracking_number: "443844607820",
      carrier: "FEDEX",
    },
  );
  if (tracked.status !== 201) throw new Error("Journey: track failed");
  log(
    "Shipment tracked — seller protection now ELIGIBLE",
    "443844607820 · FEDEX",
  );

  const dispute = await openDisputeForOrder(
    { ...order, status: "COMPLETED" },
    "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
  );
  log("Buyer opens an inquiry", `${dispute.id} · CUSTOMER.DISPUTE.CREATED`);

  const message = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", dispute.id, "send-message"],
    { message: "FedEx shows this delivered and signed for." },
  );
  if (message.status !== 200) throw new Error("Journey: send-message failed");
  log("Message sent to the buyer", "CUSTOMER.DISPUTE.UPDATED");

  // Evidence needs the merchant's turn, so escalate first: the claim comes
  // back to the seller, which is where proof of fulfilment belongs.
  const escalated = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", dispute.id, "escalate"],
    { note: "The buyer has not responded; sending this to PayPal." },
  );
  if (escalated.status !== 200) throw new Error("Journey: escalate failed");
  log("Escalated to a claim", "CHARGEBACK · CUSTOMER.DISPUTE.UPDATED");

  const evidence = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", dispute.id, "provide-evidence"],
    {
      evidences: [
        {
          evidence_type: "PROOF_OF_FULFILLMENT",
          evidence_info: {
            tracking_info: [
              { carrier_name: "FEDEX", tracking_number: "443844607820" },
            ],
          },
          notes: "Delivered and signed for.",
        },
      ],
    },
  );
  if (evidence.status !== 200) {
    throw new Error("Journey: provide-evidence failed");
  }
  log("Proof of fulfilment filed", "UNDER_REVIEW · PayPal is deciding");

  const settled = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", dispute.id, "adjudicate"],
    { adjudication_outcome: "SELLER_FAVOR" },
  );
  if (settled.status !== 200) throw new Error("Journey: adjudicate failed");
  log(
    "Resolved in your favour — no refund",
    "CUSTOMER.DISPUTE.RESOLVED · RESOLVED_SELLER_FAVOUR",
  );
}

async function authorizationOutcomes(log: StepLogger): Promise<void> {
  const buyer = "journey.buyer@email.com";

  const orderA = await approvedOrder("250.00", "AUTHORIZE", buyer);
  await setPaymentStatus(orderA.id, "AUTHORIZED");
  await emitWebhook(WEBHOOK_EVENTS.AUTHORIZATION_CREATED, {
    id: orderA.id,
    type: "order",
    amount: orderA.amount,
    currency: orderA.currency,
    customer: buyer,
  });
  log("Order A authorized", authorizationIdFor(orderA.id));
  await captureOrder({ ...orderA, status: "AUTHORIZED" });
  log("Authorization A captured", captureIdFor(orderA.id));

  const orderB = await approvedOrder("75.00", "AUTHORIZE", buyer);
  await setPaymentStatus(orderB.id, "AUTHORIZED");
  await emitWebhook(WEBHOOK_EVENTS.AUTHORIZATION_CREATED, {
    id: orderB.id,
    type: "order",
    amount: orderB.amount,
    currency: orderB.currency,
    customer: buyer,
  });
  log("Order B authorized", authorizationIdFor(orderB.id));

  await setPaymentStatus(orderB.id, "VOIDED");
  await emitWebhook(WEBHOOK_EVENTS.AUTHORIZATION_VOIDED, {
    id: orderB.id,
    type: "order",
    amount: orderB.amount,
    currency: orderB.currency,
    customer: buyer,
  });
  log("Authorization B voided", "funds released");
}

async function failureRecovery(log: StepLogger): Promise<void> {
  const buyer = "journey.buyer@email.com";

  // 1. Async denial (.09): the capture call is accepted, the payment declines
  const denied = await approvedOrder("18.09", "CAPTURE", buyer);
  const denyRes = await handleEmulatorRequest(
    "POST",
    ["v2", "checkout", "orders", denied.id, "capture"],
    {},
  );
  if (denyRes.status !== 201) throw new Error("Journey: denial step failed");
  log("Capture accepted but DECLINED", `${denied.id} · PAYMENT.CAPTURE.DENIED`);

  // 2. Hard decline (.19): a synchronous 422 — no webhook at all
  const declined = await approvedOrder("18.19", "CAPTURE", buyer);
  const hardRes = await handleEmulatorRequest(
    "POST",
    ["v2", "checkout", "orders", declined.id, "capture"],
    {},
  );
  if (hardRes.status !== 422) throw new Error("Journey: expected a 422");
  log(
    "Capture hard-failed 422 INSTRUMENT_DECLINED",
    `${declined.id} · sync error, no webhook`,
  );

  // 3. Rate-limited (.29): first attempt 429s, the retry succeeds
  const flaky = await approvedOrder("18.29", "CAPTURE", buyer);
  const first = await handleEmulatorRequest(
    "POST",
    ["v2", "checkout", "orders", flaky.id, "capture"],
    {},
  );
  if (first.status !== 429) throw new Error("Journey: expected a 429");
  const retry = await handleEmulatorRequest(
    "POST",
    ["v2", "checkout", "orders", flaky.id, "capture"],
    {},
  );
  if (retry.status !== 201) throw new Error("Journey: retry failed");
  log("Rate-limited 429, retry succeeded", `${flaky.id} · captured on retry`);

  // 4. Clean re-purchase
  const fresh = await approvedOrder("18.00", "CAPTURE", buyer);
  await captureOrder(fresh);
  log("Fresh order captured cleanly", fresh.id);
}

// ─── Runner ──────────────────────────────────────────────────────────────────

const RUNNERS: Record<string, (log: StepLogger) => Promise<void>> = {
  "subscriber-lifecycle": subscriberLifecycle,
  "purchase-refund": purchaseRefund,
  "purchase-dispute": purchaseDispute,
  "inquiry-evidence-resolved": inquiryEvidenceResolved,
  "authorization-outcomes": authorizationOutcomes,
  "failure-recovery": failureRecovery,
};

export async function runJourney(journeyId: string): Promise<JourneyRunResult> {
  const runner = RUNNERS[journeyId];
  if (!runner) {
    return {
      journeyId,
      success: false,
      steps: [],
      error: `Unknown journey: ${journeyId}`,
    };
  }

  const steps: JourneyStepResult[] = [];
  try {
    await runner((label, detail) => steps.push({ label, detail, ok: true }));
    return { journeyId, success: true, steps };
  } catch (err) {
    return {
      journeyId,
      success: false,
      steps,
      error: err instanceof Error ? err.message : "Journey failed",
    };
  }
}
