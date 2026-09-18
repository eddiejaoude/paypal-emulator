import "server-only";

/**
 * Journey engine — runs the multi-step stories from lib/journey-catalog.ts.
 *
 * Each journey composes the emulator's own primitives into a coherent
 * history: consistent resources (same buyer across a story), state
 * transitions applied by the endpoints an application would call, and the
 * matching webhooks fired AT YOUR HANDLER in the story's own order.
 *
 * Every REST step travels over HTTP through Studio's own recording proxy
 * rather than calling the emulator in process. The base is handed in by the
 * caller (app/actions/journey.ts reads the host the developer reached Studio
 * on) rather than composed from a default port, so a scenario still works on
 * a dev server started with `-p 4000` (#444). The proxy route is the only
 * writer of `api_logs`, so an in-process step left a Test Lab run invisible
 * on the API Requests page and gave a #444 recording session with source
 * "testlab" nothing at all to record: its guide waited forever on evidence
 * that could not arrive. Going over HTTP also puts the run under the
 * emulator's bearer check (lib/emulator/handlers/router.ts), so a journey
 * exercises the authentication an application does rather than bypassing it.
 *
 * The money-moving steps travel the same way — authorize, capture, void,
 * refund — and each one WAITS for the delivery it fired to be stored before
 * the story moves on (`awaitDelivery`). The REST handlers deliver the way
 * production does, which is fire-and-forget, so without that wait a later
 * step's webhook can overtake an earlier one and the sequence the story
 * exists to demonstrate is not the sequence a handler receives.
 *
 * Three things deliberately stay in process, because no endpoint makes them
 * happen:
 *
 *   • The subscription arc — activation, the renewals, the failed payment,
 *     the suspension and the recovery. There Studio stands in for PayPal's
 *     own backoffice rather than for an API client: no merchant call makes a
 *     renewal arrive, so the arc is store writes plus awaited `emitWebhook`.
 *   • `openDisputeForOrder`, because a BUYER opens a dispute and PayPal has
 *     no create API to mirror (lib/emulator/handlers/open-dispute.ts).
 *   • `getSyncedPlans`, a read of Studio's own store to pick a plan to bill.
 */

import {
  insertPayment,
  upsertSubscriber,
  updateSubscriberStatus,
  getSyncedPlans,
} from "@/lib/sync-store";
import { DEV_SERVER_NEXT_STEP } from "@/lib/mode-copy";
import { emitWebhook } from "@/lib/emulator/events";
import {
  asObject,
  asString,
  authorizationIdFor,
  captureIdFor,
} from "@/lib/emulator/wire";
import { SAMPLE_PLANS, SAMPLE_PLAN_NAMES } from "@/lib/sample-ids";
import { openDisputeForOrder } from "@/lib/emulator/handlers";
import { isUnexpectedRedirect } from "@/lib/paypal-http";
import { OFFLINE_CLIENT_ID, OFFLINE_CLIENT_SECRET } from "@/lib/paypal-api";
import { getEventsForResources } from "@/lib/webhook-store";
import { sleep } from "@/lib/sleep";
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
 * One call through the recording proxy, on the base this run was given.
 *
 * A non-2xx is an ANSWER, not a failure: the failure-recovery journey is
 * built out of a 422 and a 429, so the status is returned for the caller to
 * read. Only a call that never produced an answer throws.
 */
async function proxyCall(
  proxyBase: string,
  method: string,
  path: string,
  init: { headers: Record<string, string>; body?: string },
): Promise<JourneyAnswer> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(`${proxyBase}/${path}`, {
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
    throw transportFailure(method, path, cause);
  }

  try {
    return { status, body: text ? (JSON.parse(text) as unknown) : null };
  } catch (cause) {
    throw new Error(
      `${method} ${path} answered ${status} with a body that is not JSON, ` +
        "which the emulator never sends. Run the scenario again, and open " +
        "the recorded call on API Requests if it happens twice.",
      { cause },
    );
  }
}

/**
 * Why a step got no answer at all, in one sentence the reader can act on.
 *
 * Three unrelated causes used to read as the same ten-second timeout, which
 * sent a developer looking for a slow server when the dev server had
 * restarted under them or something else had claimed the port. Each cause
 * gets its own sentence and keeps the original on `cause`: the reader gets
 * the sentence, the log gets the detail (see the runJourney catch below).
 * The loopback address is never in the text — the developer did not choose
 * it, and it is the same host every time.
 */
function transportFailure(method: string, path: string, cause: unknown): Error {
  if (isUnexpectedRedirect(cause)) {
    return new Error(
      `${method} ${path} was answered by a redirect rather than by Studio's ` +
        "own proxy, so the scenario stopped instead of following it. Check " +
        "that nothing else is serving the port Studio runs on, then run the " +
        "scenario again.",
      { cause },
    );
  }
  if (cause instanceof DOMException && cause.name === "TimeoutError") {
    return new Error(
      `${method} ${path} did not answer within ` +
        `${STEP_TIMEOUT_MS / 1000} seconds, so the scenario stopped there. ` +
        "A scenario's calls pass through the chaos settings like any other " +
        "call: lower the injected latency in Settings, then run again.",
      { cause },
    );
  }
  return new Error(
    `Studio could not reach its own proxy for ${method} ${path}. ` +
      DEV_SERVER_NEXT_STEP,
    { cause },
  );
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
async function mintToken(proxyBase: string): Promise<string> {
  const basic = Buffer.from(
    `${OFFLINE_CLIENT_ID}:${OFFLINE_CLIENT_SECRET}`,
  ).toString("base64");
  const answer = await proxyCall(proxyBase, "POST", "v1/oauth2/token", {
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (answer.status !== 200) {
    throw stepFailure("The token exchange", answer);
  }
  const token = (answer.body as { access_token?: string } | null)?.access_token;
  if (!token) {
    throw new Error(
      "The token exchange answered 200 without an access token, so no step " +
        "could be authenticated. Run the scenario again, and open the " +
        "recorded call on API Requests if it happens twice.",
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
function journeyApi(proxyBase: string): JourneyApi {
  let bearer: Promise<string> | null = null;
  const token = (): Promise<string> => (bearer ??= mintToken(proxyBase));

  return {
    async call(method, path, body) {
      return proxyCall(proxyBase, method, path, {
        headers: {
          authorization: `Bearer ${await token()}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    },
    approve(id) {
      return proxyCall(
        proxyBase,
        "GET",
        `approve?token=${encodeURIComponent(id)}`,
        { headers: {} },
      );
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

/**
 * The failure a step reports when the proxy answered something the story
 * cannot continue from.
 *
 * Twelve sites used to throw "order create failed" and the like, which is
 * the text a developer reads verbatim in the Test Lab toast and on the card
 * (components/dashboard/test-lab/journeys-panel.tsx): no status, no PayPal
 * error name, and nothing to do about it. A proxied step passes through the
 * same chaos gate an application's calls do, so an injected failure is the
 * likeliest reason a story stops, and the sentence says so.
 */
function stepFailure(step: string, answer: JourneyAnswer): Error {
  const name = asString(asObject(answer.body).name);
  return new Error(
    `${step} answered ${answer.status}${name ? ` (${name})` : ""}. ` +
      "Chaos settings inject failures across the emulator: check Settings, " +
      "then run again.",
  );
}

/**
 * How long between two reads while waiting for a delivery. The handler that
 * fires it runs in this same process, so the wait is a scheduling hop rather
 * than a network one.
 */
const DELIVERY_POLL_MS = 25;

/**
 * How many stored deliveries naming these ids one wait reads. A story names
 * a handful of events per order, and the read is bounded so a long-lived
 * offline database cannot turn the wait into a table scan.
 */
const DELIVERY_LOOKUP_LIMIT = 25;

/**
 * Wait until the delivery a proxied step fired has been stored.
 *
 * The REST handlers fire their webhooks the way production does, which is
 * fire-and-forget (`fireWebhook`, lib/emulator/events.ts), so a step that
 * has answered is not a step whose event has arrived. A story's whole point
 * is its sequence, so every money-moving step waits here: without the wait
 * the capture's delivery can land after the refund's, and a handler is
 * taught an order of events that PayPal would not have sent.
 *
 * One read per poll, deliberately: there is nothing narrower to subscribe to
 * than "a webhook was stored", and the loop is bounded by the same deadline
 * one step gets.
 */
async function awaitDelivery(
  eventType: string,
  ids: readonly string[],
  step: string,
): Promise<void> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    const stored = await getEventsForResources(ids, DELIVERY_LOOKUP_LIMIT);
    if (stored.some((event) => event.type === eventType)) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `${step} was accepted, but its ${eventType} webhook had not arrived ` +
          `within ${STEP_TIMEOUT_MS / 1000} seconds, so the scenario ` +
          "stopped rather than record the rest of the story out of order. " +
          "Run the scenario again.",
      );
    }
    await sleep(DELIVERY_POLL_MS);
  }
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
  if (create.status !== 201) throw stepFailure("The order create", create);
  const { id } = create.body as { id: string };

  const approve = await run.api.approve(id);
  if (approve.status !== 200) {
    throw stepFailure("The buyer approval", approve);
  }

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

/**
 * Capture an approved CAPTURE-intent order, then wait for the capture's own
 * delivery.
 *
 * This was a store write plus an awaited `emitWebhook`, which recorded no
 * capture request at all. A recording's guide settles its capture step from
 * a recorded capture naming the order (lib/journey-model.ts), so a recording
 * driven by a scenario showed that step waiting forever while the webhook
 * step beside it read as settled (#444).
 */
async function captureOrder(run: JourneyRun, order: Order): Promise<void> {
  const answer = await run.api.call(
    "POST",
    `v2/checkout/orders/${order.id}/capture`,
  );
  if (answer.status !== 201) throw stepFailure("The capture", answer);
  await awaitDelivery(
    WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    [order.id, captureIdFor(order.id)],
    "The capture",
  );
}

/**
 * Reserve the funds an AUTHORIZE-intent order asked for: the leg that has to
 * happen before an authorization exists to capture or to void.
 */
async function authorizeOrder(run: JourneyRun, order: Order): Promise<void> {
  const answer = await run.api.call(
    "POST",
    `v2/checkout/orders/${order.id}/authorize`,
  );
  if (answer.status !== 201) throw stepFailure("The authorization", answer);
  await awaitDelivery(
    WEBHOOK_EVENTS.AUTHORIZATION_CREATED,
    [order.id, authorizationIdFor(order.id)],
    "The authorization",
  );
}

/**
 * Capture an authorization — a different endpoint from the order capture
 * above, because real PayPal refuses `orders/{id}/capture` for an
 * AUTHORIZE-intent order and the emulator enforces the same rule
 * (handleCaptureOrder, lib/emulator/handlers/orders.ts).
 */
async function captureAuthorization(
  run: JourneyRun,
  order: Order,
): Promise<void> {
  const answer = await run.api.call(
    "POST",
    `v2/payments/authorizations/${authorizationIdFor(order.id)}/capture`,
  );
  if (answer.status !== 201) {
    throw stepFailure("The authorization capture", answer);
  }
  await awaitDelivery(
    WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    [order.id, captureIdFor(order.id)],
    "The authorization capture",
  );
}

/** Refund the capture in full, through Payments v2 like an application does. */
async function refundOrder(run: JourneyRun, order: Order): Promise<void> {
  const answer = await run.api.call(
    "POST",
    `v2/payments/captures/${captureIdFor(order.id)}/refund`,
  );
  if (answer.status !== 201) throw stepFailure("The refund", answer);
  // The delivery carries the REFUND, so its own id is the one that names it;
  // the order id is passed too because that is what the payload relates back
  // to (extractEventRefs, lib/event-mapping.ts).
  const refundId = asString(asObject(answer.body).id);
  await awaitDelivery(
    WEBHOOK_EVENTS.CAPTURE_REFUNDED,
    refundId ? [order.id, refundId] : [order.id],
    "The refund",
  );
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

  await captureOrder(run, order);
  log("Payment captured", `${captureIdFor(order.id)} · $34.00`);

  await refundOrder(run, order);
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
  await captureOrder(run, order);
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
  if (accept.status !== 200) throw stepFailure("Accepting the claim", accept);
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
  await captureOrder(run, order);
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
  if (tracked.status !== 201) {
    throw stepFailure("The shipment tracker", tracked);
  }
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
  if (message.status !== 200) throw stepFailure("The dispute message", message);
  log("Message sent to the buyer", "CUSTOMER.DISPUTE.UPDATED");

  // Evidence needs the merchant's turn, so escalate first: the claim comes
  // back to the seller, which is where proof of fulfilment belongs.
  const escalated = await api.call(
    "POST",
    `v1/customer/disputes/${dispute.id}/escalate`,
    { note: "The buyer has not responded; sending this to PayPal." },
  );
  if (escalated.status !== 200) {
    throw stepFailure("The escalation", escalated);
  }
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
    throw stepFailure("The evidence upload", evidence);
  }
  log("Proof of fulfilment filed", "UNDER_REVIEW · PayPal is deciding");

  const settled = await api.call(
    "POST",
    `v1/customer/disputes/${dispute.id}/adjudicate`,
    { adjudication_outcome: "SELLER_FAVOR" },
  );
  if (settled.status !== 200) throw stepFailure("The adjudication", settled);
  log(
    "Resolved in your favour — no refund",
    "CUSTOMER.DISPUTE.RESOLVED · RESOLVED_SELLER_FAVOUR",
  );
}

async function authorizationOutcomes(run: JourneyRun): Promise<void> {
  const { log, api } = run;
  const buyer = "journey.buyer@email.com";

  const orderA = await approvedOrder(run, "250.00", "AUTHORIZE", buyer);
  await authorizeOrder(run, orderA);
  log("Order A authorized", authorizationIdFor(orderA.id));
  await captureAuthorization(run, orderA);
  log("Authorization A captured", captureIdFor(orderA.id));

  const orderB = await approvedOrder(run, "75.00", "AUTHORIZE", buyer);
  await authorizeOrder(run, orderB);
  log("Order B authorized", authorizationIdFor(orderB.id));

  const voided = await api.call(
    "POST",
    `v2/payments/authorizations/${authorizationIdFor(orderB.id)}/void`,
  );
  if (voided.status !== 204) throw stepFailure("The void", voided);
  await awaitDelivery(
    WEBHOOK_EVENTS.AUTHORIZATION_VOIDED,
    [orderB.id, authorizationIdFor(orderB.id)],
    "The void",
  );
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
  if (denyRes.status !== 201) {
    throw stepFailure("The declining capture", denyRes);
  }
  await awaitDelivery(
    WEBHOOK_EVENTS.CAPTURE_DENIED,
    [denied.id, captureIdFor(denied.id)],
    "The declining capture",
  );
  log("Capture accepted but DECLINED", `${denied.id} · PAYMENT.CAPTURE.DENIED`);

  // 2. Hard decline (.19): a synchronous 422 — no webhook at all, so there
  // is no delivery to wait for here.
  const declined = await approvedOrder(run, "18.19", "CAPTURE", buyer);
  const hardRes = await api.call(
    "POST",
    `v2/checkout/orders/${declined.id}/capture`,
  );
  if (hardRes.status !== 422) {
    throw stepFailure("The hard-declining capture", hardRes);
  }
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
  if (first.status !== 429) {
    throw stepFailure("The rate-limited capture", first);
  }
  const retry = await api.call(
    "POST",
    `v2/checkout/orders/${flaky.id}/capture`,
  );
  if (retry.status !== 201) throw stepFailure("The retried capture", retry);
  await awaitDelivery(
    WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    [flaky.id, captureIdFor(flaky.id)],
    "The retried capture",
  );
  log("Rate-limited 429, retry succeeded", `${flaky.id} · captured on retry`);

  // 4. Clean re-purchase
  const fresh = await approvedOrder(run, "18.00", "CAPTURE", buyer);
  await captureOrder(run, fresh);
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

/** What a run needs from its caller: the proxy base to dial. */
export interface JourneyRunOptions {
  /**
   * Studio's own recording proxy, as this request reached Studio
   * (`http://${host}/api/paypal`). Passed in rather than composed here: a
   * base derived from a default port is wrong on every dev server started on
   * another one, and every REST step of a run goes through it (#444).
   */
  proxyBase: string;
}

/**
 * What the Test Lab reads when a scenario stopped and the throw carried no
 * words of its own: a non-Error value, or an `Error` with an empty message.
 * "Journey failed" named what failed and gave no next step, and it used the
 * codebase's word rather than the reader's: the panel, the catalogue and the
 * MCP tool all call these scenarios (#431).
 *
 * Written here rather than taken from `thrownMessage` (app/actions/result.ts)
 * for the reason recorded at lib/mode-copy.ts:86-91: a lib module importing
 * `@/app/actions/result` reverses the direction every other lib module keeps
 * and drags `next/headers` into the emulator (#451 review). The step list is
 * also this surface's own next step, which no action shares.
 */
const SCENARIO_STOPPED =
  "Studio could not finish that scenario. Run it again, and check the step " +
  "list on the card for how far it got.";

export async function runJourney(
  journeyId: string,
  options: JourneyRunOptions,
): Promise<JourneyRunResult> {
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
    api: journeyApi(options.proxyBase),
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
    // Two audiences. The developer reads one sentence in the Test Lab; the
    // terminal gets which journey stopped, the step it had reached, and the
    // `cause` the sentence deliberately dropped — which is the only place a
    // restarted dev server is told apart from an injected chaos failure.
    const lastStep = steps[steps.length - 1]?.label ?? "no step completed";
    console.error(
      `[studio] the ${journeyId} scenario stopped after ${steps.length} ` +
        `step(s), last: ${lastStep}.`,
      err,
    );
    return {
      journeyId,
      success: false,
      steps,
      error:
        err instanceof Error && err.message !== ""
          ? err.message
          : SCENARIO_STOPPED,
      ...(resources.length > 0 ? { resources } : {}),
    };
  }
}
