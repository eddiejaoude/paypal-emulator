/**
 * The subscription status model: one parser for every boundary, one table of
 * which lifecycle action each status allows, one of which statuses a patch
 * accepts, and one set of words for each.
 *
 * PayPal documents six statuses (see SUBSCRIPTION_STATUSES in types/index)
 * and will add more without asking. Three boundaries carry a status into
 * PayPal Emulator — a webhook resource, an API response, and a stored row — and each
 * one used to narrow it with its own list, which is how APPROVED and EXPIRED
 * came to be dropped on the floor while a PayPal Emulator-only "PENDING" filled in
 * for anything unrecognised. Everything now goes through
 * `parseSubscriptionStatus`, and anything unrecognised becomes the explicit
 * UNKNOWN — visible in the UI, actionless, and logged once with its raw
 * value, never quietly re-labelled as a status PayPal Emulator does understand.
 *
 * Pure and dependency-free (no "server-only"): the emulator, the stores, the
 * Server Actions and the client components all read the same tables.
 */

import { SUBSCRIPTION_STATUSES } from "@/types";
import type {
  DocumentedSubscriptionStatus,
  Subscriber,
  SubscriptionStatus,
} from "@/types";
import { fmtDate } from "@/lib/format";

/** True when `value` is a status PayPal documents today. */
export function isDocumentedSubscriptionStatus(
  value: unknown,
): value is DocumentedSubscriptionStatus {
  return (
    typeof value === "string" &&
    (SUBSCRIPTION_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Raw values already reported. A status PayPal Emulator cannot read is worth one line
 * in the log — an ACTIVE subscription re-read on every page render is not
 * worth thousands, and a flooded log is one nobody looks at.
 */
const reportedUnknown = new Set<string>();

/**
 * Narrow any boundary value to a status PayPal Emulator can act on.
 *
 * Unknown values (including `null`, a number, or a future PayPal status)
 * become UNKNOWN and are logged once each with the raw value, so the
 * developer sees WHAT PayPal sent rather than a subscription that silently
 * looks cancelled.
 */
export function parseSubscriptionStatus(value: unknown): SubscriptionStatus {
  if (isDocumentedSubscriptionStatus(value)) return value;
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  if (!reportedUnknown.has(raw)) {
    reportedUnknown.add(raw);
    console.warn(
      `[subscription-status] unknown subscription status ${JSON.stringify(raw)}: ` +
        `stored and shown as UNKNOWN. Documented statuses: ${SUBSCRIPTION_STATUSES.join(", ")}.`,
    );
  }
  return "UNKNOWN";
}

/** The three lifecycle endpoints Subscriptions v1 exposes. */
export type SubscriptionAction = "suspend" | "cancel" | "activate";

/**
 * Which statuses each lifecycle action accepts — PayPal's own guards:
 *   suspend  — only an ACTIVE subscription can be paused.
 *   activate — only a SUSPENDED one can resume (POST /activate is the
 *              un-suspend endpoint, not a "start billing" one; a subscription
 *              starts billing on its own start_time).
 *   cancel   — anything not already over, including one the buyer has
 *              approved but that has not started billing.
 * CANCELLED and EXPIRED are terminal: they accept nothing, and neither does
 * UNKNOWN, because PayPal Emulator cannot know what it would be doing.
 *
 * The emulator enforces this table, the Subscriptions page shows only the
 * buttons it permits, and real PayPal answers 422
 * SUBSCRIPTION_STATUS_INVALID for the rest.
 */
export const SUBSCRIPTION_ACTION_ALLOWED_FROM: Record<
  SubscriptionAction,
  readonly DocumentedSubscriptionStatus[]
> = {
  suspend: ["ACTIVE"],
  cancel: ["APPROVAL_PENDING", "APPROVED", "ACTIVE", "SUSPENDED"],
  activate: ["SUSPENDED"],
};

/** Can this status take this lifecycle action? */
export function canSubscriptionAction(
  status: SubscriptionStatus,
  action: SubscriptionAction,
): boolean {
  return (
    SUBSCRIPTION_ACTION_ALLOWED_FROM[action] as readonly string[]
  ).includes(status);
}

/**
 * Which statuses `PATCH /v1/billing/subscriptions/{id}` accepts: "Updates a
 * subscription which could be in ACTIVE or SUSPENDED status"
 * (https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_patch).
 * Not a lifecycle action — it overrides plan-level attributes rather than
 * moving the subscription through the state machine — so it sits beside that
 * table rather than in it.
 *
 * The emulator enforces this (lib/emulator/handlers/subscriptions.ts) and
 * `buildSubscription` offers the `edit` link from it, with the one exception
 * PayPal itself makes: an APPROVAL_PENDING subscription is advertised the
 * link and still refused the call.
 */
export const SUBSCRIPTION_PATCH_ALLOWED_FROM: readonly DocumentedSubscriptionStatus[] =
  ["ACTIVE", "SUSPENDED"];

/** Can this status be patched? */
export function canPatchSubscription(status: SubscriptionStatus): boolean {
  return (SUBSCRIPTION_PATCH_ALLOWED_FROM as readonly string[]).includes(
    status,
  );
}

/**
 * How each status reads to a developer: the timeline's label, its dot colour
 * (PayPal Emulator's timeline palette, see CustomerTimelineEvent), and the sentence
 * the Subscriptions page uses when a row has nothing left to act on.
 *
 * Exhaustive by construction — a seventh status cannot compile without a
 * decision about how it reads.
 */
export const SUBSCRIPTION_STATUS_PRESENTATION: Record<
  SubscriptionStatus,
  {
    /** Customer-timeline label. */
    label: string;
    /** Timeline / activity-feed colour. */
    color: "green" | "amber" | "zinc" | "orange";
    /** What the status means, for a title attribute or an inert row. */
    note: string;
  }
> = {
  APPROVAL_PENDING: {
    label: "Subscription created: awaiting buyer approval",
    color: "amber",
    note: "Created, not yet approved by the buyer: no billing until it is",
  },
  APPROVED: {
    label: "Subscription approved: billing not started",
    color: "amber",
    note: "The buyer approved it; PayPal starts billing at the subscription's start_time",
  },
  ACTIVE: {
    label: "Subscription active",
    color: "green",
    note: "Billing on the plan's cycle",
  },
  SUSPENDED: {
    label: "Subscription suspended",
    color: "amber",
    note: "Billing paused: reactivate to resume it",
  },
  CANCELLED: {
    label: "Subscription cancelled",
    color: "zinc",
    note: "Cancellation is terminal",
  },
  EXPIRED: {
    label: "Subscription expired: term ran out",
    color: "zinc",
    note: "The term ran out; an expired subscription cannot be resumed",
  },
  UNKNOWN: {
    label: "Subscription in an unrecognized status",
    color: "orange",
    note: "PayPal reported a status this build does not know: check the server log for the raw value",
  },
};

/**
 * What a producer writes into `Subscriber.nextBillingDate` when PayPal
 * reported no next billing time at all.
 *
 * Empty because the field is a required `string` (see Subscriber in
 * types/index) that has to hold SOMETHING, and `""` is the one value that is
 * both falsy and unparseable: every existing reader either tests it for
 * truthiness or runs it through `Date.parse`, so all of them treat it as
 * absence without being changed.
 *
 * It does NOT signal "absent" to `updateSubscriberStatus`: that function
 * guards with `if (nextBillingDate)` (lib/sync-store.ts), so `""` takes the
 * same leave-the-column-alone branch an omitted argument does. Absence is
 * expressed by WRITING this value in a full row upsert, never by passing it
 * to that updater. An earlier version of this comment claimed the two were
 * distinguishable there; they are not.
 *
 * Empty rather than a dash: a dash is never a value, and this string reaches
 * a date column on the Subscriptions page and on a customer's profile. Rows
 * written by earlier builds still hold the old dash, which is why no reader
 * tests for one sentinel: they all go through `nextBillingTime`, which treats
 * ANY unparseable value as absence.
 */
export const NEXT_BILLING_UNSET = "";

/**
 * The stored next billing date as epoch milliseconds, or null when it is
 * absent. The one reading every consumer of `Subscriber.nextBillingDate`
 * shares, so the value producers write for "not scheduled"
 * (NEXT_BILLING_UNSET) and whatever an older build left in a row are the
 * same absence everywhere, rather than each reader comparing against its own
 * copy of a retired sentinel (#485).
 */
export function nextBillingTime(stored: string | undefined): number | null {
  if (!stored) return null;
  const time = Date.parse(stored);
  return Number.isNaN(time) ? null : time;
}

/**
 * The calendar day (yyyy-mm-dd, UTC) a subscriber next charges: its trial
 * end while in a trial, otherwise its next billing date. Undefined when
 * nothing is scheduled. Nothing bills before it, so it is the first day
 * Advance to date… offers, on the Subscriptions list and the subscription
 * page alike.
 */
export function nextChargeDay(
  sub: Pick<Subscriber, "trialEndsAt" | "nextBillingDate">,
): string | undefined {
  const time = nextBillingTime(sub.trialEndsAt || sub.nextBillingDate);
  return time === null ? undefined : new Date(time).toISOString().slice(0, 10);
}

/** The two things an absent next billing date can mean, and nothing else. */
type NextBillingAbsence = "Unknown" | "No next charge";

/**
 * Which of those two an absent date means, per status.
 *
 * Derived from the CURRENT status rather than stored alongside the date,
 * because `updateSubscriberStatus` moves a subscription's status without
 * touching its `next_billing_date`: a row written while APPROVAL_PENDING and
 * cancelled later would otherwise keep whichever word was true when it was
 * written. The word is a function of where the subscription is now.
 *
 * "Unknown" wherever billing can still happen and PayPal Emulator has not learned
 * when: the buyer has not approved yet, PayPal has not reached the
 * subscription's start_time, or a suspended subscription is waiting to
 * resume. "No next charge" only where there can never be another one.
 * UNKNOWN takes "Unknown" for the same reason it is actionless everywhere
 * else: a status this build cannot read is no evidence that billing is over.
 *
 * Exhaustive by construction, like SUBSCRIPTION_STATUS_PRESENTATION above: a
 * seventh status cannot compile without deciding which of the two it is.
 */
export const NEXT_BILLING_ABSENCE: Record<
  SubscriptionStatus,
  NextBillingAbsence
> = {
  APPROVAL_PENDING: "Unknown",
  APPROVED: "Unknown",
  ACTIVE: "Unknown",
  SUSPENDED: "Unknown",
  CANCELLED: "No next charge",
  EXPIRED: "No next charge",
  UNKNOWN: "Unknown",
};

/**
 * The "Next billing" cell, for every surface that renders one: the stored
 * date formatted, or the word its status makes true.
 *
 * One home for the wording so the Subscriptions page and a customer's
 * profile cannot drift into disagreeing about what an absent date says.
 */
export function nextBillingLabel(
  stored: string,
  status: SubscriptionStatus,
): string {
  // A terminal status wins over whatever date is stored, deliberately.
  // `updateSubscriberStatus` moves a subscription to CANCELLED or EXPIRED
  // without clearing next_billing_date, so the row keeps the date it used to
  // bill on. Formatting it would advertise a charge that cannot happen, which
  // is a worse lie than the dash this function replaced.
  if (NEXT_BILLING_ABSENCE[status] === "No next charge") {
    return NEXT_BILLING_ABSENCE[status];
  }
  return nextBillingTime(stored) === null
    ? NEXT_BILLING_ABSENCE[status]
    : fmtDate(stored);
}
