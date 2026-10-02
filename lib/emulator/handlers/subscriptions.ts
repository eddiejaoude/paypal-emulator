/**
 * Subscriptions v1 — create, read, revise, patch, the suspend/cancel/activate
 * lifecycle, the outstanding-balance capture and the transaction list.
 * https://developer.paypal.com/docs/api/subscriptions/v1/
 *
 * v1 only, exactly like the real API: create answers APPROVAL_PENDING with
 * an approve link, and it is buyer approval (see approve.ts) that activates
 * the subscription or applies a pending plan change.
 */

import {
  getSubscriberById,
  getSubscribers,
  getSyncedPlans,
  setSubscriberOutstandingBalance,
  setSubscriberOverrides,
  setSubscriberStatusReason,
  updateSubscriberStatus,
  upsertSubscriber,
} from "@/lib/sync-store";
import { emitWebhook, fireWebhook } from "@/lib/emulator/events";
import { nextSaleSequence, recordedSales } from "@/lib/emulator/sales";
import { rememberApprovalContext } from "@/lib/emulator/approval-context";
import { rememberPendingRevise } from "@/lib/emulator/revise-context";
import { getMockPublicUrl } from "@/lib/env";
import {
  canPatchSubscription,
  NEXT_BILLING_UNSET,
  nextBillingTime,
  SUBSCRIPTION_ACTION_ALLOWED_FROM,
} from "@/lib/subscription-status";
import {
  AMOUNT_VALUE,
  currencyCode,
  invalid,
  matches,
  moneyValue,
  required,
  SUBSCRIPTIONS_V1_ISSUES,
  unsupportedPatchOperation,
  validate,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  buildSubscription,
  buildSubscriptionTransaction,
  buildSubscriptionTransactions,
  notFound,
  randomId,
  selfLink,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { Subscriber, SubscriptionOverrides } from "@/types";
import { nowIso } from "@/lib/now";
import { roundMinorUnits } from "@/lib/money";
import { documentedBody } from "@/lib/emulator/openapi";

/**
 * Which statuses a capture accepts, in PayPal's own words (the 422
 * description of `subscriptions.capture-422`): a capture may collect from a
 * subscription that has ended or is paused — that is the point of an
 * outstanding balance. The patch's own table lives beside the lifecycle one
 * in lib/subscription-status.ts, because `buildSubscription` reads it too to
 * decide whether to offer the `edit` link.
 */
const CAPTURE_ALLOWED_FROM = ["ACTIVE", "SUSPENDED", "EXPIRED"] as const;

/**
 * The JSON-patch paths a subscription accepts, with the operations PayPal
 * documents for each. `add` and `replace` mean the same thing on a field that
 * may or may not be set yet, which is why PayPal lists both; `quantity`
 * always has a value (one unit), so only `replace` applies to it.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_patch
 */
const SUBSCRIPTION_PATCH_OPS: Record<string, readonly string[]> = {
  "/quantity": ["replace"],
  "/shipping_amount": ["add", "replace"],
  "/custom_id": ["add", "replace"],
  "/subscriber/shipping_address": ["add", "replace"],
};

/**
 * The date-time pattern Subscriptions v1 puts on `start_time` and `end_time`
 * (the `start_time` / `end_time` query parameters of the transactions list,
 * openapi/billing_subscriptions_v1.json): an RFC-3339 timestamp with a zone,
 * either `Z` or an offset. A bare date is refused, exactly like production —
 * "?start_time=2026-01-01" is the commonest way to get a 400 from this
 * endpoint.
 */
const RFC3339 =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[1-2]\d|3[01])[Tt]([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * The stored subscriber, in Subscriptions v1's wire shape. One definition for
 * the create 201, the GET, and (via lib/emulator/events.ts) the
 * BILLING.SUBSCRIPTION.* resource.
 */
function subscriptionWire(
  sub: Subscriber,
  options: { read?: boolean } = {},
): Record<string, unknown> {
  // The row keeps a date ("2026-04-01") or NEXT_BILLING_UNSET for "not
  // scheduled"; PayPal's next_billing_time is a timestamp, and absent when
  // there is none. nextBillingTime is the one reading of absence, so a row
  // an earlier build left holding a dash is unscheduled here too.
  const startsAt = nextBillingTime(sub.nextBillingDate);
  const scheduled = startsAt === null ? null : new Date(startsAt).toISOString();
  // Billing has not begun yet, so that scheduled date IS the subscription's
  // start_time — a create carrying a future start_time (#5) echoes it, and a
  // later GET of the same subscription reports the same value. Once billing
  // has started, start_time defaults to the create time, like PayPal's.
  const notYetBilling =
    sub.status === "APPROVAL_PENDING" || sub.status === "APPROVED";

  return buildSubscription({
    id: sub.id,
    ...(options.read ? { read: true } : {}),
    planId: sub.planId,
    status: sub.status,
    email: sub.email,
    amount: sub.amount,
    currency: sub.currency,
    createTime: sub.createdAt,
    updateTime: nowIso(),
    statusChangeNote: sub.statusReason,
    outstandingBalance: sub.outstandingBalance ?? 0,
    overrides: sub.overrides,
    ...(scheduled ? { nextBillingTime: scheduled } : {}),
    ...(scheduled && notYetBilling ? { startTime: scheduled } : {}),
  });
}

/**
 * Create returns APPROVAL_PENDING with an approve link, exactly like real
 * PayPal: a subscription only becomes ACTIVE (and only fires
 * BILLING.SUBSCRIPTION.ACTIVATED) after the buyer approves it. Offline the
 * approve link simulates the buyer — see handleApprove.
 *
 * `start_time` is honoured the way production does: a future start means the
 * buyer's approval does NOT start billing, so approval lands the
 * subscription in APPROVED and the first cycle waits for the date. That is
 * the only way APPROVED is reachable, and it is exactly how PayPal produces
 * it.
 */
export async function handleCreateSubscription(
  body: Json,
): Promise<EmulatorResponse> {
  const planId = typeof body.plan_id === "string" ? body.plan_id : "";
  const subscriberObj = asObject(body.subscriber);
  const email =
    typeof subscriberObj.email_address === "string"
      ? subscriberObj.email_address
      : "buyer@personal.example.com";

  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === planId);
  const id = `I-${randomId(12)}`;
  // A start_time in the future is the first billing date; anything else
  // (absent, unparseable, or already past) means billing starts on approval,
  // which is the unset date the row carries until then.
  const startTime =
    typeof body.start_time === "string" ? Date.parse(body.start_time) : NaN;
  const futureStart =
    !Number.isNaN(startTime) && startTime > Date.now()
      ? new Date(startTime).toISOString().slice(0, 10)
      : null;

  const subscriber: Subscriber = {
    id,
    planId,
    planName: plan?.name ?? "Mock Plan",
    email,
    status: "APPROVAL_PENDING",
    nextBillingDate: futureStart ?? NEXT_BILLING_UNSET,
    amount: plan?.price ?? 0,
    currency: plan?.currency ?? "USD",
    createdAt: nowIso(),
  };
  await upsertSubscriber(subscriber);

  // The buyer approval page mirrors real PayPal's return_url/cancel_url
  // redirects for subscriptions too.
  rememberApprovalContext(id, body.application_context);

  fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_CREATED, {
    id,
    type: "subscription",
    amount: subscriber.amount,
    currency: subscriber.currency,
    customer: email,
    planId,
    planName: subscriber.planName,
    status: "APPROVAL_PENDING",
  });

  // #5's future start_time is stored as the row's next billing date, and
  // subscriptionWire reads it back as `start_time` while billing has not
  // begun — so the create response and a later GET agree.
  return { status: 201, body: subscriptionWire(subscriber) };
}

export async function handleGetSubscription(
  id: string,
): Promise<EmulatorResponse> {
  // Look the subscription up for real — returning ACTIVE for any id would
  // teach integrations that bad ids succeed, which real PayPal never does.
  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  // A read, which PayPal answers without the `status_update_time` its own
  // create carries while approval is pending.
  return { status: 200, body: subscriptionWire(sub, { read: true }) };
}

/**
 * Revise a subscription onto a different plan — real PayPal's two-step flow:
 * POST /revise returns 200 with an approve link, the subscription STAYS on
 * the current plan, and only buyer approval applies the change (firing
 * BILLING.SUBSCRIPTION.UPDATED). Offline the approve link simulates the
 * buyer, exactly like create and order approval.
 */
export async function handleReviseSubscription(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const sub = await getSubscriberById(id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  if (sub.status !== "ACTIVE") {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      `Invalid subscription status for REVISE action; expected ACTIVE, current status is ${sub.status}.`,
    );
  }

  const planId = typeof body.plan_id === "string" ? body.plan_id : "";
  if (!planId) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "plan_id is required to revise a subscription.",
    );
  }
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === planId);
  if (!plan) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      `Plan ${planId} does not exist.`,
    );
  }

  rememberPendingRevise(id, {
    planId: plan.id,
    planName: plan.name,
    price: plan.price,
    currency: plan.currency,
  });
  rememberApprovalContext(id, body.application_context);

  const base = getMockPublicUrl();
  return {
    status: 200,
    body: {
      plan_id: plan.id,
      plan_overridden: false,
      links: [
        selfLink(`${base}/v1/billing/subscriptions/${id}`),
        selfLink(`${base}/approve?token=${id}`, "approve", "GET"),
      ],
    },
  };
}

/**
 * Suspend / cancel / activate — the real Subscriptions v1 lifecycle
 * endpoints, with real PayPal's guards: `reason` is required on suspend and
 * cancel (it reaches the buyer's email and the subscription's history) and
 * optional on activate, while which statuses each action accepts comes from
 * SUBSCRIPTION_ACTION_ALLOWED_FROM — the same table the Subscriptions page
 * builds its buttons from, so the UI can never offer an action the emulator
 * (or PayPal) will refuse. Success is a 204 with no body, exactly like
 * production, and the matching BILLING.SUBSCRIPTION.* webhook fires.
 */
export async function handleSubscriptionAction(
  id: string,
  action: "suspend" | "cancel" | "activate",
  body: Json,
): Promise<EmulatorResponse> {
  if (action !== "activate") {
    const invalid = validate([
      required(
        "/reason",
        body.reason,
        `The reason for ${action === "suspend" ? "suspending" : "cancelling"} the subscription.`,
      ),
    ]);
    if (invalid) return invalid;
  }

  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  const allowedFrom = SUBSCRIPTION_ACTION_ALLOWED_FROM[action];
  if (!(allowedFrom as readonly string[]).includes(sub.status)) {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      `Invalid subscription status for ${action.toUpperCase()} action; ` +
        `expected ${allowedFrom.join(" or ")}, current status is ${sub.status}.`,
    );
  }

  const nextStatus =
    action === "suspend"
      ? ("SUSPENDED" as const)
      : action === "cancel"
        ? ("CANCELLED" as const)
        : ("ACTIVE" as const);
  await updateSubscriberStatus(id, nextStatus);
  // The reason is the only record of WHY, and PayPal keeps it: it comes back
  // as the subscription's status_change_note and travels in the event. An
  // activate with none clears the note the suspension left, rather than
  // leaving it to explain a status it no longer describes.
  const statusReason =
    typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim()
      : null;
  await setSubscriberStatusReason(id, statusReason);

  const eventType =
    action === "suspend"
      ? WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED
      : action === "cancel"
        ? WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED
        : WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED;
  fireWebhook(eventType, {
    id: sub.id,
    type: "subscription",
    amount: sub.amount,
    currency: sub.currency,
    customer: sub.email,
    planId: sub.planId,
    planName: sub.planName,
    status: nextStatus,
    ...(statusReason ? { statusReason } : {}),
    outstandingBalance: sub.outstandingBalance ?? 0,
    overrides: sub.overrides,
  });

  // Real PayPal returns 204 No Content for all three lifecycle actions.
  return { status: 204, body: null };
}

/**
 * Charge the subscription's outstanding balance —
 * `POST /v1/billing/subscriptions/{id}/capture`.
 *
 * The dunning endpoint: when a cycle fails, PayPal carries what it could not
 * collect as `billing_info.outstanding_balance`, and this is how a merchant
 * collects it once the buyer fixes their funding source. Offline the balance
 * comes from the same place — the row's Fail payment simulation accrues the
 * cycle it could not bill — so the endpoint has something real to charge.
 *
 * Real semantics, https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_capture:
 *   • `note`, `capture_type` and `amount` are all required (400) — and since
 *     the operation is vendored, that 400 comes from the schema itself,
 *     pre-dispatch, rather than from a rule restated here
 *   • ACTIVE, SUSPENDED or EXPIRED only (422 SUBSCRIPTION_STATUS_INVALID)
 *   • nothing owed → 422 ZERO_OUTSTANDING_BALANCE
 *   • another currency → 422 CURRENCY_MISMATCH
 *   • more than is owed → 422 AMOUNT_GREATER_THAN_OUTSTANDING_BALANCE
 *   • success → 202 Accepted, no body, and the money arrives as
 *     PAYMENT.SALE.COMPLETED (a v1 sale, like every other subscription
 *     payment) with the balance reduced by what was charged.
 *
 * What is left below is only what `subscription_capture_request` is LOOSER
 * about than PayPal's runtime, the way lib/emulator/openapi/index.ts
 * describes: `money.value`'s pattern accepts `-5` and `29.000`, and
 * `currency_code` is three characters of anything, so `usd` and `"   "`
 * both pass it. The presence of `note`, `capture_type` and `amount`, the
 * `OUTSTANDING_BALANCE` enum and the note's length are the schema's now.
 *
 * Both money rules are the shared DOMAIN rules: the `INVALID_PARAMETER_VALUE`
 * sandbox answered here for a code or a value that is not one (#228) is the
 * same name the pre-dispatch gate answers for the same two fields on every
 * other API. The one name this endpoint adds is `INVALID_CAPTURE_AMOUNT`,
 * which `captureAmount` below says when and why.
 */
export async function handleCaptureSubscription(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const amountObj = asObject(body.amount);
  const refusal = validate([
    // `currencyCode` refuses a PRESENT non-code, blanks included, rather
    // than leaving one to `required` the way `matches` does: the schema
    // takes `"   "` (three characters, catch-all pattern), and a code that
    // is not a code must not reach the store and come back as a 422
    // CURRENCY_MISMATCH. Absence stays the schema's — it requires the whole
    // money object — so one field still reports once.
    currencyCode(
      "/amount/currency_code",
      amountObj.currency_code,
      'The three-character ISO-4217 currency code, e.g. "USD".',
      SUBSCRIPTIONS_V1_ISSUES,
    ),
    // `money.value` needs digits, so its own pattern refuses `""` and
    // `"   "` pre-dispatch; what it does NOT refuse is `-29.00` and
    // `29.000`, which is all this rule is here for.
    moneyValue(
      "/amount/value",
      amountObj.value,
      AMOUNT_VALUE,
      "A money value with at most two decimal places.",
      SUBSCRIPTIONS_V1_ISSUES,
    ),
    captureAmount(amountObj.value),
  ]);
  if (refusal) return refusal;

  const sub = await getSubscriberById(id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  if (!(CAPTURE_ALLOWED_FROM as readonly string[]).includes(sub.status)) {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      "Invalid subscription status for capture action; subscription status " +
        `should be active or suspended or expired. Current status is ${sub.status}.`,
    );
  }

  const outstanding = sub.outstandingBalance ?? 0;
  if (outstanding <= 0) {
    return unprocessable(
      "ZERO_OUTSTANDING_BALANCE",
      "Current outstanding balance should be greater than zero.",
      { field: "/amount", location: "body" },
    );
  }
  if (amountObj.currency_code !== sub.currency) {
    return unprocessable(
      "CURRENCY_MISMATCH",
      "The currency code is different from the subscription's currency code.",
      { field: "/amount/currency_code", location: "body" },
    );
  }

  const charge = roundMinorUnits(Number(amountObj.value));
  // A hundredth of a cent of tolerance, like the refund path: the value
  // arrives as a decimal string, and "29.00" must not exceed 29.
  if (charge > outstanding + 0.001) {
    return unprocessable(
      "AMOUNT_GREATER_THAN_OUTSTANDING_BALANCE",
      "The capture amount can not be greater than the current outstanding " +
        `balance. Outstanding: ${outstanding.toFixed(2)} ${sub.currency}.`,
      { field: "/amount/value", location: "body" },
    );
  }

  const remaining = roundMinorUnits(outstanding - charge);
  await setSubscriberOutstandingBalance(id, remaining);

  // The charge IS a subscription payment, so it arrives the way every other
  // one does — and it takes the next cycle's sale id, which is what puts it
  // in the subscription's transaction list.
  await emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
    id: sub.id,
    type: "subscription",
    amount: charge,
    currency: sub.currency,
    customer: sub.email,
    planId: sub.planId,
    planName: sub.planName,
    saleSequence: await nextSaleSequence(sub.id),
  });

  // 202 Accepted with no body: PayPal accepts the charge for processing
  // rather than answering with its result.
  return { status: 202, body: null };
}

/**
 * The capture endpoint's own word for an amount it cannot collect.
 *
 * Measured credentialed against sandbox (#318 recorded the pair; #611
 * re-probed it on 2026-10-02 with `-29.00`, `-0.01`, `-5`, `-.5`,
 * `-29.000` and `-1e3`): every negative value answers 400 with TWO details
 * on `/amount/value`, INVALID_PARAMETER_VALUE and INVALID_CAPTURE_AMOUNT,
 * each echoing the value. Sandbox's ORDER between the two is not stable: the
 * same `-29.00` came back in both orders across six identical requests,
 * so there is no order to copy. This one keeps INVALID_PARAMETER_VALUE
 * first, where `details[0]` already was before this rule existed and where
 * a client that branches on the first detail has been reading it.
 *
 * Negative only, by design of this change, and only the negatives the
 * published `money.value` pattern lets through: one it refuses itself
 * (`-1e3`, exponent notation) is answered by the pre-dispatch gate in
 * lib/emulator/openapi/index.ts, never reaches this rule, and still
 * carries INVALID_PARAMETER_VALUE alone. The same probe showed sandbox's
 * rule is wider (`0`, `0.00`, `-0`, `-1e3`, `abc`, `""` and `"   "` carry
 * INVALID_CAPTURE_AMOUNT too, and `0` carries nothing else), which #718
 * tracks; `29.000` and `1e3` carry INVALID_PARAMETER_VALUE alone.
 *
 * The description is Studio's: sandbox sends the message key
 * `subscription.capture.amount.invalid`, and nothing branches on it.
 */
function captureAmount(value: unknown): ValidationDetail | null {
  return typeof value === "string" && Number(value) < 0
    ? invalid(
        "INVALID_CAPTURE_AMOUNT",
        "/amount/value",
        "The capture amount must be greater than zero.",
        value,
      )
    : null;
}

/**
 * `GET /v1/billing/subscriptions/{id}/transactions?start_time&end_time` — the
 * subscription's payment history, which is how a merchant reconciles what it
 * actually collected (gross, PayPal's fee, and the net that landed).
 *
 * The rows are the sales the emulator recorded — every PAYMENT.SALE.COMPLETED
 * it delivered for this subscription, with any refund or reversal of them
 * moving the transaction's `status` to PARTIALLY_REFUNDED or REFUNDED. So the
 * list can never disagree with the events a handler received.
 *
 * `start_time` and `end_time` are REQUIRED query parameters, exactly like
 * production, and both are RFC-3339 timestamps.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_transactions
 *
 * Both rules stay here even though the operation is vendored, and for two
 * different reasons:
 *
 *   • the RFC-3339 shape, because `parametersOf` drops `pattern` from every
 *     parameter on purpose (scripts/vendor-openapi.mjs says why), so the
 *     vendored parameter carries `type: string` and nothing else;
 *   • the presence, because the pre-dispatch gate only validates parameter
 *     values it was GIVEN — `specViolations` skips an absent parameter
 *     rather than reading its `required` — so a request with no window at
 *     all reaches this handler and is refused here.
 *
 * Which makes this the one gated operation whose 400s are still entirely
 * hand-owned; tests/unit/emulator-openapi.test.ts records that.
 */
export async function handleListSubscriptionTransactions(
  id: string,
  query: URLSearchParams,
): Promise<EmulatorResponse> {
  const startTime = query.get("start_time");
  const endTime = query.get("end_time");
  const invalid = validate([
    required(
      "start_time",
      startTime,
      "The start time of the range of transactions to list.",
    ),
    matches("start_time", startTime, RFC3339, "An RFC-3339 date and time."),
    required(
      "end_time",
      endTime,
      "The end time of the range of transactions to list.",
    ),
    matches("end_time", endTime, RFC3339, "An RFC-3339 date and time."),
  ]);
  if (invalid) return invalid;

  const sub = await getSubscriberById(id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  const from = Date.parse(startTime as string);
  const to = Date.parse(endTime as string);
  const sales = await recordedSales(id);

  const transactions = sales
    .filter((sale) => {
      const at = Date.parse(sale.time);
      return at >= from && at <= to;
    })
    .map((sale) =>
      buildSubscriptionTransaction({
        saleId: sale.saleId,
        // PayPal's transaction status describes the money, not the
        // subscription: a fully refunded sale reads REFUNDED and a part-
        // refunded one PARTIALLY_REFUNDED, exactly like a capture.
        status:
          sale.refunded <= 0
            ? "COMPLETED"
            : sale.refunded >= sale.amount - 0.001
              ? "REFUNDED"
              : "PARTIALLY_REFUNDED",
        amount: sale.amount,
        currency: sale.currency,
        payerEmail: sub.email,
        time: sale.time,
      }),
    );

  return {
    status: 200,
    body: buildSubscriptionTransactions({
      subscriptionId: id,
      transactions,
      startTime: startTime as string,
      endTime: endTime as string,
    }),
  };
}

/**
 * `PATCH /v1/billing/subscriptions/{id}` — override the subscription-level
 * attributes PayPal lets a merchant change in place: `quantity`,
 * `shipping_amount`, `custom_id` and `subscriber.shipping_address`.
 *
 * Real semantics, https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_patch:
 * the body is an array of JSON-patch operations, the subscription must be
 * ACTIVE or SUSPENDED (422 SUBSCRIPTION_STATUS_INVALID), success is 204 No
 * Content, and the patched values are what every later read reports. PayPal's
 * patchable set is wider — pricing schemes, total cycles, taxes, payment
 * preferences, start_time, the card behind a subscription — and a path
 * outside the four above is REFUSED rather than quietly accepted, so nothing
 * can be learned offline that a real 400 would reject.
 *
 * A patch fires BILLING.SUBSCRIPTION.UPDATED, the event a handler must catch
 * to re-price entitlements — the same event a revise produces once approved.
 */
export async function handlePatchSubscription(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  // The patch body is a JSON ARRAY. Since #257 the vendored slice carries
  // this route's `patch_request`, so the gate has already refused a non-array
  // body and a member whose `op` is missing or outside PayPal's six. What
  // arrives here is an array, or undefined when the request carried no body
  // at all — which is what the coercion is for.
  //
  // Nothing else moved to the gate: the document publishes no `minItems`,
  // says nothing about WHICH op each path takes, and types a patch `value`
  // as any JSON value, so every rule below is this emulator's own.
  const operations: unknown[] = Array.isArray(body) ? body : [];

  const sub = await getSubscriberById(id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  // A no-op patch is 204, and it is answered BEFORE the status question.
  // Both halves are measured (#418, credentialed): sandbox answers `[]` with
  // `204 No Content` on the subscription this probe created, and that
  // subscription was APPROVAL_PENDING — a well-formed patch of one answers
  // 404 INVALID_RESOURCE_ID at sandbox (#257). So the no-op is decided in
  // front of whatever refuses a patch the subscription's state cannot take,
  // and the order here says so. The lookup stays first because no probe
  // reached it: the resource existed in every round.
  if (operations.length === 0) return { status: 204, body: null };

  // `move` and `copy`, with PayPal's name and a pointer at the member. Also
  // in front of the status check, for the reason above: it is a judgement
  // about the patch document rather than about the subscription.
  const unsupported = unsupportedPatchOperation(operations);
  if (unsupported) return unsupported;

  if (!canPatchSubscription(sub.status)) {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      "Invalid subscription status for patch action; subscription status " +
        `should be either active or suspended. Current status is ${sub.status}.`,
    );
  }

  // Applied to what is already stored, in order: a patch is a change to the
  // subscription as it stands, not a replacement of it.
  const overrides: SubscriptionOverrides = { ...(sub.overrides ?? {}) };
  for (const raw of operations) {
    const op = asObject(raw);
    const path = String(op.path);
    const patchable = SUBSCRIPTION_PATCH_OPS[path];
    if (!patchable) {
      return unprocessable(
        "INVALID_PATCH_PATH",
        `Path "${path}" is not patchable on a subscription. Studio's ` +
          "emulator accepts /quantity, /shipping_amount, /custom_id and " +
          "/subscriber/shipping_address.",
      );
    }
    if (!(patchable as readonly string[]).includes(String(op.op))) {
      return unprocessable(
        "INVALID_PARAMETER_VALUE",
        `Operation "${String(op.op)}" is not allowed on "${path}". PayPal ` +
          `accepts ${patchable.join(" and ")} there.`,
      );
    }

    if (path === "/quantity") {
      // PayPal's quantity is a STRING of digits, and a subscription bills for
      // at least one unit.
      const quantity = String(op.value);
      if (!/^\d+$/.test(quantity) || Number(quantity) < 1) {
        return unprocessable(
          "INVALID_PARAMETER_VALUE",
          "quantity must be a whole number of units, one or more.",
        );
      }
      overrides.quantity = quantity;
    } else if (path === "/shipping_amount") {
      const money = asObject(op.value);
      const shipping = Number(money.value);
      if (
        typeof money.value !== "string" ||
        !AMOUNT_VALUE.test(money.value) ||
        !Number.isFinite(shipping)
      ) {
        return unprocessable(
          "INVALID_PARAMETER_VALUE",
          "shipping_amount must be a money object with a two-decimal value.",
        );
      }
      if (money.currency_code !== sub.currency) {
        return unprocessable(
          "CURRENCY_MISMATCH",
          "The currency code is different from the subscription's currency code.",
          { field: "/shipping_amount/currency_code", location: "body" },
        );
      }
      overrides.shippingAmount = shipping;
    } else if (path === "/custom_id") {
      if (typeof op.value !== "string" || !op.value.trim()) {
        return unprocessable(
          "INVALID_PARAMETER_VALUE",
          "custom_id must be a non-empty string.",
        );
      }
      overrides.customId = op.value;
    } else {
      // /subscriber/shipping_address — PayPal's shipping_detail object. The
      // country code is the one field it cannot be without, and the only one
      // checked: the emulator echoes the address, it does not ship anything.
      // The value is free-form in the patch document, so it is narrowed
      // where the create declares it, `subscriber.shipping_address`: an
      // undeclared key is neither stored nor echoed (#378).
      const { subscriber } = documentedBody(
        "POST",
        ["v1", "billing", "subscriptions"],
        { subscriber: { shipping_address: op.value } },
      );
      const detail = asObject(asObject(subscriber).shipping_address);
      const address = asObject(detail.address);
      if (typeof address.country_code !== "string" || !address.country_code) {
        return unprocessable(
          "INVALID_PARAMETER_VALUE",
          "subscriber.shipping_address needs an address with a country_code.",
        );
      }
      overrides.shippingAddress = detail;
    }
  }

  await setSubscriberOverrides(id, overrides);

  fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
    id: sub.id,
    type: "subscription",
    amount: sub.amount,
    currency: sub.currency,
    customer: sub.email,
    planId: sub.planId,
    planName: sub.planName,
    status: sub.status,
    statusReason: sub.statusReason,
    outstandingBalance: sub.outstandingBalance ?? 0,
    overrides,
  });

  // Real PayPal returns 204 No Content.
  return { status: 204, body: null };
}
