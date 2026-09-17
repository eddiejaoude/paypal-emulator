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
 * Every REST step travels over HTTP through Studio's own recording proxy
 * (`getProxyLoopbackUrl`, lib/env.ts) rather than calling the emulator in
 * process. The proxy route is the only writer of `api_logs`, so an
 * in-process step left a Test Lab run invisible on the API Requests page and
 * gave a #444 recording session with source "testlab" nothing at all to
 * record: its guide waited forever on evidence that could not arrive. Going
 * over HTTP also puts the run under the emulator's bearer check
 * (lib/emulator/handlers/router.ts), so a journey now exercises the
 * authentication an application does rather than bypassing it.
 *
 * Three things deliberately stay in process, because routing them through
 * the proxy would change what they mean:
 *
 *   • The store writes and awaited `emitWebhook` calls — `captureOrder`,
 *     `refundOrder`, the subscription arc, the authorization outcomes. There
 *     Studio stands in for PayPal's own backoffice rather than for an API
 *     client: no merchant endpoint makes a webhook arrive, and awaiting each
 *     emission is what guarantees the story's order, which the REST handlers
 *     cannot promise because they fire and forget.
 *   • `openDisputeForOrder`, because a BUYER opens a dispute and PayPal has
 *     no create API to mirror (lib/emulator/handlers/open-dispute.ts).
 *   • `getSyncedPlans`, a read of Studio's own store to pick a plan to bill.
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
import { openDisputeForOrder } from "@/lib/emulator/handlers";
import { getProxyLoopbackUrl } from "@/lib/env";
import { OFFLINE_CLIENT_ID, OFFLINE_CLIENT_SECRET } from "@/lib/paypal-api";
import { WEBHOOK_EVENTS } from "@/types";
import type { Order, Subscriber } from "@/types";
import { nowIso } from "@/lib/now";

export interface JourneyStepResult {
  label: string;
  detail?: string;
  ok: boolean;
}

/**
 * A resource a run created, named by the runner that created it rather than
 * parsed back out of a step's prose. It is what a Test Lab run links into:
 * "inspect the order this story left behind" needs the id, and the detail
 * line beside a step is copy, not data (#447).
 */
export interface JourneyRunResource {
  kind: "order" | "subscription" | "dispute";
  id: string;
}

export interface JourneyRunResult {
  journeyId: string;
  success: boolean;
  steps: JourneyStepResult[];
  error?: string;
  /**
   * The PayPal resources this run created, in the order it created them.
   * Absent when a run created none — and present on a FAILED run too, for
   * the resources it got as far as making.
   */
  resources?: ReadonlyArray<JourneyRunResource>;
}

// ─── Transport ───────────────────────────────────────────────────────────────

/**
 * How long one step waits for its own answer.
 *
 * The same ceiling the bundled example store gives this identical hop
 * (`REQUEST_TIMEOUT_MS`, examples/nextjs-checkout/src/lib/paypal.ts): the
 * call is loopback into Studio's own server, so ten seconds is already a
 * server that has stopped answering rather than a slow one. There is no
 * such thing here as a request that simply waits — a step with no deadline
 * leaves the Test Lab panel on "Running…" with nothing to report, which is
 * the one outcome a testing tool must not produce.
 *
 * A developer running the chaos panel at a higher injected latency will see
 * a journey time out, and that is now the honest answer: a journey is an API
 * client like any other, and the proxied call passes through the same chaos
 * gate their own app's calls do (lib/chaos.ts).
 */
const STEP_TIMEOUT_MS = 10_000;

/** One answer from the proxy: the status a journey branches on, and the body. */
interface JourneyAnswer {
  status: number;
  body: unknown;
}

/**
 * One call through the recording proxy.
 *
 * A non-2xx is an ANSWER, not a failure: the failure-recovery journey is
 * built out of a 422 and a 429, so the status is returned for the caller to
 * read. Only a call that never produced an answer throws, and it throws with
 * its cause attached — "fetch failed" on its own names neither the step nor
 * the reason, and this text is read by a developer who has just pressed a
 * button.
 */
async function proxyCall(
  method: string,
  path: string,
  init: { headers: Record<string, string>; body?: string },
): Promise<JourneyAnswer> {
  const url = `${getProxyLoopbackUrl()}/${path}`;
  let status: number;
  let text: string;
  try {
    const res = await fetch(url, {
      method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      // Asked of Studio now, and answered by the host it was addressed to:
      // never Next's data cache, and never a redirect somewhere else — the
      // same fence the proxy itself applies to its forward.
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
    status = res.status;
    text = await res.text();
  } catch (cause) {
    throw new Error(
      `Journey: ${method} ${url} did not answer within ` +
        `${STEP_TIMEOUT_MS / 1000}s. The recording proxy is Studio's own ` +
        "server, so this is Studio failing to reach itself.",
      { cause },
    );
  }

  try {
    return { status, body: text ? (JSON.parse(text) as unknown) : null };
  } catch (cause) {
    throw new Error(
      `Journey: ${method} ${url} answered ${status} with a body that is ` +
        "not JSON, which the emulator never sends.",
      { cause },
    );
  }
}

/**
 * Exchange the emulator's documented offline pair for a bearer token, through
 * the proxy like every other call.
 *
 * The pair comes from lib/paypal-api.ts rather than being written again
 * here: it is the one offline credential, and a second copy of it is a pair
 * that can drift out of agreement with the exchange it is sent to. Journeys
 * are offline-only (app/actions/journey.ts), so this pair is always the
 * right one.
 */
async function mintToken(): Promise<string> {
  const basic = Buffer.from(
    `${OFFLINE_CLIENT_ID}:${OFFLINE_CLIENT_SECRET}`,
  ).toString("base64");
  const answer = await proxyCall("POST", "v1/oauth2/token", {
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const token = (answer.body as { access_token?: string } | null)?.access_token;
  if (answer.status !== 200 || !token) {
    throw new Error(
      `Journey: the token exchange answered ${answer.status}, so no step ` +
        "could be authenticated.",
    );
  }
  return token;
}

/** The API client one run holds: one base, one deadline, one bearer token. */
interface JourneyApi {
  /** An authenticated call, as an application pointed at the proxy makes it. */
  call(method: string, path: string, body?: unknown): Promise<JourneyAnswer>;
  /**
   * The buyer following the approve link. Unauthenticated deliberately: the
   * buyer holds no merchant credentials, and at real PayPal this leg happens
   * on paypal.com (UNAUTHENTICATED_PATHS, lib/emulator/handlers/router.ts).
   */
  approve(id: string): Promise<JourneyAnswer>;
}

/**
 * One token per run, exchanged on the first call that needs it and reused
 * for the rest, which is what an SDK holding a session does. A journey that
 * makes no authenticated call — the subscription arc is entirely store
 * writes and webhooks — therefore exchanges nothing.
 */
function journeyApi(): JourneyApi {
  let bearer: Promise<string> | null = null;
  const token = (): Promise<string> => (bearer ??= mintToken());

  return {
    async call(method, path, body) {
      return proxyCall(method, path, {
        headers: {
          authorization: `Bearer ${await token()}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    },
    approve(id) {
      return proxyCall("GET", `approve?token=${encodeURIComponent(id)}`, {
        headers: {},
      });
    },
  };
}

// ─── Shared primitives ───────────────────────────────────────────────────────

type StepLogger = (label: string, detail?: string) => void;

/** What one run hands its journey: how to narrate, how to call, what it made. */
interface JourneyRun {
  log: StepLogger;
  api: JourneyApi;
  /** Record a resource this run created, for the Test Lab's link into it. */
  created: (kind: JourneyRunResource["kind"], id: string) => void;
}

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
  run: JourneyRun,
  amount: string,
  intent: "CAPTURE" | "AUTHORIZE",
  customer: string,
): Promise<Order> {
  const create = await run.api.call("POST", "v2/checkout/orders", {
    intent,
    purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
  });
  if (create.status !== 201) throw new Error("Journey: order create failed");
  const { id } = create.body as { id: string };

  const approve = await run.api.approve(id);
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
  // Still "emulator", not "proxy": offline the proxy records the call but
  // observes no order from it (that write is sandbox-only, see
  // app/api/paypal/[...path]/route.ts), so the provenance of this row is
  // unchanged by the journey moving onto HTTP.
  await insertPayment(order, "emulator");
  run.created("order", order.id);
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

async function subscriberLifecycle(run: JourneyRun): Promise<void> {
  const { log } = run;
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
  run.created("subscription", sub.id);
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

async function purchaseRefund(run: JourneyRun): Promise<void> {
  const { log } = run;
  const order = await approvedOrder(
    run,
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

async function purchaseDispute(run: JourneyRun): Promise<void> {
  const { log, api } = run;
  const order = await approvedOrder(
    run,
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
  run.created("dispute", dispute.id);
  log("Buyer opened a dispute", dispute.id);

  // Accept the claim through the real endpoint (refund + resolution). Sent
  // bodyless, as PayPal specifies it and as an SDK sends it.
  const accept = await api.call(
    "POST",
    `v1/customer/disputes/${dispute.id}/accept-claim`,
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
async function inquiryEvidenceResolved(run: JourneyRun): Promise<void> {
  const { log, api } = run;
  const order = await approvedOrder(
    run,
    "64.00",
    "CAPTURE",
    "journey.buyer@email.com",
  );
  await captureOrder(order);
  log("Order captured", `${order.id} · $64.00`);

  const captureId = captureIdFor(order.id);
  const tracked = await api.call(
    "POST",
    `v2/checkout/orders/${order.id}/track`,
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
  run.created("dispute", dispute.id);
  log("Buyer opens an inquiry", `${dispute.id} · CUSTOMER.DISPUTE.CREATED`);

  const message = await api.call(
    "POST",
    `v1/customer/disputes/${dispute.id}/send-message`,
    { message: "FedEx shows this delivered and signed for." },
  );
  if (message.status !== 200) throw new Error("Journey: send-message failed");
  log("Message sent to the buyer", "CUSTOMER.DISPUTE.UPDATED");

  // Evidence needs the merchant's turn, so escalate first: the claim comes
  // back to the seller, which is where proof of fulfilment belongs.
  const escalated = await api.call(
    "POST",
    `v1/customer/disputes/${dispute.id}/escalate`,
    { note: "The buyer has not responded; sending this to PayPal." },
  );
  if (escalated.status !== 200) throw new Error("Journey: escalate failed");
  log("Escalated to a claim", "CHARGEBACK · CUSTOMER.DISPUTE.UPDATED");

  const evidence = await api.call(
    "POST",
    `v1/customer/disputes/${dispute.id}/provide-evidence`,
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

  const settled = await api.call(
    "POST",
    `v1/customer/disputes/${dispute.id}/adjudicate`,
    { adjudication_outcome: "SELLER_FAVOR" },
  );
  if (settled.status !== 200) throw new Error("Journey: adjudicate failed");
  log(
    "Resolved in your favour — no refund",
    "CUSTOMER.DISPUTE.RESOLVED · RESOLVED_SELLER_FAVOUR",
  );
}

async function authorizationOutcomes(run: JourneyRun): Promise<void> {
  const { log } = run;
  const buyer = "journey.buyer@email.com";

  const orderA = await approvedOrder(run, "250.00", "AUTHORIZE", buyer);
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

  const orderB = await approvedOrder(run, "75.00", "AUTHORIZE", buyer);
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

async function failureRecovery(run: JourneyRun): Promise<void> {
  const { log, api } = run;
  const buyer = "journey.buyer@email.com";

  // 1. Async denial (.09): the capture call is accepted, the payment declines
  const denied = await approvedOrder(run, "18.09", "CAPTURE", buyer);
  const denyRes = await api.call(
    "POST",
    `v2/checkout/orders/${denied.id}/capture`,
  );
  if (denyRes.status !== 201) throw new Error("Journey: denial step failed");
  log("Capture accepted but DECLINED", `${denied.id} · PAYMENT.CAPTURE.DENIED`);

  // 2. Hard decline (.19): a synchronous 422 — no webhook at all
  const declined = await approvedOrder(run, "18.19", "CAPTURE", buyer);
  const hardRes = await api.call(
    "POST",
    `v2/checkout/orders/${declined.id}/capture`,
  );
  if (hardRes.status !== 422) throw new Error("Journey: expected a 422");
  log(
    "Capture hard-failed 422 INSTRUMENT_DECLINED",
    `${declined.id} · sync error, no webhook`,
  );

  // 3. Rate-limited (.29): first attempt 429s, the retry succeeds
  const flaky = await approvedOrder(run, "18.29", "CAPTURE", buyer);
  const first = await api.call(
    "POST",
    `v2/checkout/orders/${flaky.id}/capture`,
  );
  if (first.status !== 429) throw new Error("Journey: expected a 429");
  const retry = await api.call(
    "POST",
    `v2/checkout/orders/${flaky.id}/capture`,
  );
  if (retry.status !== 201) throw new Error("Journey: retry failed");
  log("Rate-limited 429, retry succeeded", `${flaky.id} · captured on retry`);

  // 4. Clean re-purchase
  const fresh = await approvedOrder(run, "18.00", "CAPTURE", buyer);
  await captureOrder(fresh);
  log("Fresh order captured cleanly", fresh.id);
}

// ─── Runner ──────────────────────────────────────────────────────────────────

const RUNNERS: Record<string, (run: JourneyRun) => Promise<void>> = {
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
  const resources: JourneyRunResource[] = [];
  const run: JourneyRun = {
    log: (label, detail) => steps.push({ label, detail, ok: true }),
    api: journeyApi(),
    created: (kind, id) => resources.push({ kind, id }),
  };

  try {
    await runner(run);
    return {
      journeyId,
      success: true,
      steps,
      ...(resources.length > 0 ? { resources } : {}),
    };
  } catch (err) {
    return {
      journeyId,
      success: false,
      steps,
      error: err instanceof Error ? err.message : "Journey failed",
      ...(resources.length > 0 ? { resources } : {}),
    };
  }
}
