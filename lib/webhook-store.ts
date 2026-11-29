import "server-only";

import type { Row } from "@libsql/client";
import { getDb, WEBHOOK_CERT_FETCHED_KEY } from "./db";
import {
  FORWARD_BLOCK_REASONS,
  isFaultCase,
  isProcessedReason,
  isVerificationFailureReason,
  type DeliveryOrigin,
  type EventVerification,
  type FaultCase,
  type ForwardAttemptResponse,
  type ForwardBlockReason,
  type ForwardTrigger,
  type HandlerVerification,
  type HandlerVerificationState,
  type ProcessedReason,
  type ProcessRecord,
  type VerificationFailureReason,
} from "./webhook-policy";
import { inFlightForward, releaseInFlightForward } from "./forward";
import { isMockEvent } from "./webhook-health";
import { MOCK_EVENT_ID_PREFIX } from "./sample-ids";
import { parseEnum, parseJson } from "./row-parse";
import { LIKE_ESCAPE, likeContains, likeStartsWith } from "./sql-like";
import { extractEventRefs } from "./event-mapping";
import { WEBHOOK_EVENTS } from "@/types";
import { nowIso } from "@/lib/now";
import {
  attemptHealthSample,
  deliveryHealthSamples,
  type HandlerOutcome,
  type HealthSample,
  type WebhookHealthFilter,
} from "./health-history";
import { recordHealthSamples } from "./health-history-store";

/**
 * Webhook event store — backed by the current environment's SQLite file.
 *
 * All functions are async. Data survives server restarts.
 * Max 200 events returned per query — sufficient for local dev use.
 */

export interface ForwardAttempt {
  timestamp: string;
  targetUrl: string;
  /** HTTP status from the developer's app. null = network error or timeout. */
  status: number | null;
  latencyMs: number;
  error?: string;
  /**
   * The `paypal-transmission-id` this forward carried: which PayPal attempt
   * it relayed. A PayPal redelivery carries a new one; PayPal Emulator's retry
   * re-sends the stored one. Absent when the forward carried none, and on
   * attempts recorded before #345.
   */
  transmissionId?: string;
  /**
   * What sent it (see ForwardTrigger). Absent on attempts recorded before
   * #345.
   */
  trigger?: ForwardTrigger;
  /**
   * What the handler answered (#1220). Absent on a transport error, on a
   * timeout before any status arrived, and on every attempt recorded before
   * the answer was kept.
   *
   * Stored in its own column, `attempt_responses`, not in `attempts`: every
   * list, feed, stat and timeline reads `attempts` and shows none of this,
   * so only the reads that go through rowToEvent (the drawer's) carry it.
   */
  response?: ForwardAttemptResponse;
  /**
   * The handler's own postback verdict on this delivery, reached while this
   * attempt was on the wire (lib/forward.ts, #1268). Never stored with the
   * attempt: addAttempt and addEvent move it onto the row's
   * handler_verification columns, where every other verdict lands.
   */
  handlerVerification?: HandlerVerification;
}

/**
 * Verification state and the forward-policy vocabulary live in
 * lib/webhook-policy.ts (pure, so the rules are unit-testable). Re-exported
 * here because the store is where most callers meet them.
 */
export type { DeliveryOrigin, EventVerification, ForwardBlockReason };

/**
 * A stored delivery WITHOUT its raw body and headers — the shape every list,
 * feed, stat and timeline read returns.
 *
 * The bodies are the bulk of the table (200 rows of raw JSON per render) and
 * nothing outside the payload drawer and the fixture download needs them:
 * the ids a delivery is cross-referenced by are stored in their own columns
 * at insert time, so a read can answer "which order is this about?" without
 * touching raw_body at all.
 */
export interface ReceivedEventSummary {
  /** PayPal-Transmission-Id header — unique per delivery attempt. */
  id: string;
  /** e.g. CHECKOUT.ORDER.COMPLETED */
  type: string;
  receivedAt: string;
  /**
   * The cross-referencing ids, read out of the body ONCE at insert time.
   * Optional on write — writers hand over `rawBody` and the store extracts
   * them (see eventInsertArgs) — and always populated on read.
   */
  resourceId?: string;
  resourceType?: string;
  relatedOrderId?: string;
  relatedSubscriptionId?: string;
  /**
   * Whether the forward target ACCEPTED this event (2xx). Independent of
   * `receivedAt` (PayPal Emulator has it either way), of `verification`, and of
   * `processed`.
   */
  forwarded: boolean;
  /**
   * One entry per forward attempt, oldest first: the first delivery, each
   * PayPal redelivery relayed, and each retry from the UI.
   */
  attempts: ForwardAttempt[];
  /** Signature verification result. Optional on write; defaults to "unverified". */
  verification?: EventVerification;
  /**
   * Where the delivery entered PayPal Emulator. Optional on write; reads back as
   * "unknown" for rows stored before PayPal Emulator tracked it. The forward policy
   * needs it as much as it needs `verification` — "unverified" means something
   * different off the internet than it does on loopback.
   */
  origin?: DeliveryOrigin;
  /**
   * Why the forward policy refused to relay this delivery — null/absent when
   * it was allowed. Set even when the development bypass then forwarded it
   * anyway, so the feed can say a rejected payload was relayed.
   *
   * A record of what was decided AT RECEIPT, for display. It is never the
   * input to a later decision: the retry path recomputes from verification +
   * origin, so a row stored before this column existed cannot slip through
   * on a NULL.
   */
  forwardBlockReason?: ForwardBlockReason | null;
  /**
   * The webhook endpoint id PayPal delivered to, recorded so a delivery held
   * for verification can be re-checked against the SAME endpoint. PayPal's
   * signature covers the webhook id, so checking a stored delivery against a
   * newer tunnel's id would answer FAILURE for a perfectly good event.
   */
  verificationWebhookId?: string | null;
  /**
   * Whether PayPal Emulator applied this event to its own tables — three states, not
   * two: true (applied), false (tracked, not applied), null/undefined
   * (unknown; the row predates processing tracking). Never inferred from
   * `verification`: the code that wrote those rows swallowed processing
   * errors, so a retroactive "applied" would be a guess.
   */
  processed?: boolean | null;
  /**
   * Why `processed` is false, when the code that recorded it said: a body
   * PayPal Emulator could not read, an event type it does not mirror, or a failure
   * whose detail is in the server log. Null for an applied row, for a row
   * PayPal Emulator never tried to apply (an unconfirmed delivery), and for every
   * row written before #876.
   */
  processedReason?: ProcessedReason | null;
  /**
   * Set when the developer asked PayPal Emulator for this delivery to go wrong on
   * purpose (a Test Lab fault case, #359); null for every ordinary delivery.
   * What makes a deliberately forged or dropped event read as PayPal Emulator's own
   * test traffic in the feed, and keeps it out of the handler's acceptance
   * rate.
   */
  faultCase?: FaultCase | null;
  /**
   * What PayPal Emulator saw the developer's HANDLER do about this delivery's
   * signature (#1268): its verify-webhook-signature answer, or a certificate
   * fetch while the delivery was in flight. Null when nothing was seen.
   * Never written by the insert paths: only recordHandlerVerification and
   * the attempt writes stamp it, so a sample re-base or a poller re-upsert
   * leaves it alone.
   */
  handlerVerification?: HandlerVerification | null;
}

/** A stored delivery with the bytes PayPal sent — the drawer's shape. */
export interface ReceivedEvent extends ReceivedEventSummary {
  headers: Record<string, string>;
  rawBody: string;
  /**
   * The stored profile whose PayPal app owns `verificationWebhookId`, when
   * PayPal Emulator knew it at receipt: only that app's token can ask PayPal about
   * the endpoint's signatures, so a re-verify asks as this profile, not the
   * active one (#837). Null for the seeded PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID, which
   * records no owner, for local deliveries, and for rows written before
   * this was recorded.
   */
  verificationProfileId?: string | null;
}

/** Human-readable text for a stored block reason. */
export function blockReasonText(reason: ForwardBlockReason): string {
  return FORWARD_BLOCK_REASONS[reason];
}

/**
 * The seeded-sample id prefix lives in lib/sample-ids.ts with every other
 * sample identifier, and the predicate over it in the pure
 * lib/webhook-health.ts — so the rule the UI counts on is the one this file
 * filters on in SQL. Re-exported here because the store is where most callers
 * meet it, exactly as with the forward-policy vocabulary above.
 */
export { MOCK_EVENT_ID_PREFIX, isMockEvent };

/**
 * Envelope id prefix for events fired by the emulator / Sandbox simulator
 * (see buildWebhookEnvelope). Distinct from MOCK_EVENT_ID_PREFIX: these are
 * synthetic deliveries the developer triggered, not seeded samples, and they
 * count as real deliveries, except a Test Lab fault test (`fault_case`):
 * the acceptance rate and coverage leave it out, because a handler doing
 * the right thing with one would otherwise read as failing.
 */
export const MOCK_DELIVERY_ID_PREFIX = "WH-MOCK-";

// Note: synthetic events (MOCK-RCV-* / WH-MOCK-*) no longer need a bulk purge.
// With one database file per environment, offline artifacts live in offline.db
// and never sit next to real sandbox data, so switching modes can't mix
// them. The factory reset in Settings (resetAllPayPalEmulatorData) still wipes an
// environment wholesale; re-seeding only ever touches the samples.

// ─── Helpers ─────────────────────────────────────────────────────────────────

const VERIFICATIONS: readonly EventVerification[] = [
  "verified",
  "paypal-emulator-signed",
  "polled",
  "failed",
  "unverified",
  "verification-pending",
];

const ORIGINS: readonly DeliveryOrigin[] = ["tunnel", "local", "unknown"];

/**
 * Verification states that make a stored delivery worth keeping forever: it
 * either carries an authenticity proof, or it is still awaiting one and a
 * redelivery can still rescue it. Anything else is a delivery PayPal Emulator could
 * not authenticate, and — off the internet — is prunable.
 */
const RETAINED_VERIFICATIONS: Record<string, true> = {
  verified: true,
  "paypal-emulator-signed": true,
  polled: true,
  "verification-pending": true,
};

/**
 * How many unauthenticated TUNNEL deliveries are kept, oldest dropped first.
 *
 * The tunnel is the one internet-reachable surface, so anything can post at
 * it: without a cap, a sender that never verifies can grow webhook_events
 * until the disk is full (the same reason api_logs has MAX_LOGS). Verified,
 * PayPal Emulator-signed, polled and still-pending rows are never touched, and neither
 * is anything that arrived on loopback.
 */
export const MAX_UNAUTHENTICATED_TUNNEL_EVENTS = 5000;

/** SQL predicate for the prunable set — one definition, used twice below. */
const PRUNABLE = `verification NOT IN ('verified', 'paypal-emulator-signed', 'polled',
                                       'verification-pending')
                  AND delivery_origin = 'tunnel'`;

/**
 * The columns a read needs when it is not showing the payload — every column
 * except `raw_body` and `headers`, which together are the bulk of the table.
 *
 * Mirrors PAYMENT_COLUMNS in lib/sync-store, and for the same reason: the
 * Webhooks list, the Overview, the sidebar feed, the delivery stats and every
 * timeline used to `SELECT *` 200 rows of raw JSON and then JSON.parse three
 * fields out of each one, per render, to display none of it.
 */
const EVENT_COLUMNS = `id, type, received_at, forwarded, attempts,
  verification, delivery_origin, forward_block_reason, processed_state,
  processed_reason, verification_webhook_id, resource_id, resource_type,
  related_order_id, related_subscription_id, fault_case,
  handler_verification, handler_verification_at, handler_verification_reason`;

const HANDLER_VERIFICATION_STATES: readonly HandlerVerificationState[] = [
  "verified",
  "failed",
  "self-verified",
];

/**
 * The stored stamp, or null. An unknown state or a missing time reads as no
 * stamp, and an unknown reason as none, as the other columns' unknown names
 * do, so an older or damaged row never breaks the feed read.
 */
function rowToHandlerVerification(row: Row): HandlerVerification | null {
  const stored = String(row.handler_verification ?? "");
  const state = HANDLER_VERIFICATION_STATES.find((known) => known === stored);
  const at = row.handler_verification_at
    ? String(row.handler_verification_at)
    : "";
  if (!state || !at) return null;
  const reason = String(row.handler_verification_reason ?? "");
  return {
    state,
    at,
    reason:
      state === "failed" && isVerificationFailureReason(reason) ? reason : null,
  };
}

function rowToEventSummary(row: Row): ReceivedEventSummary {
  const fault = row.fault_case ? String(row.fault_case) : "";
  const reason = row.processed_reason ? String(row.processed_reason) : "";
  const blocked = row.forward_block_reason
    ? String(row.forward_block_reason)
    : null;
  return {
    id: String(row.id),
    type: String(row.type),
    receivedAt: String(row.received_at),
    resourceId: row.resource_id ? String(row.resource_id) : "",
    resourceType: row.resource_type ? String(row.resource_type) : "",
    relatedOrderId: row.related_order_id
      ? String(row.related_order_id)
      : undefined,
    relatedSubscriptionId: row.related_subscription_id
      ? String(row.related_subscription_id)
      : undefined,
    forwarded: Number(row.forwarded) === 1,
    attempts: parseJson<ForwardAttempt[]>(row.attempts, []),
    verification: parseEnum(row.verification, VERIFICATIONS, "unverified"),
    origin: parseEnum(row.delivery_origin, ORIGINS, "unknown"),
    verificationWebhookId: row.verification_webhook_id
      ? String(row.verification_webhook_id)
      : null,
    forwardBlockReason:
      blocked && blocked in FORWARD_BLOCK_REASONS
        ? (blocked as ForwardBlockReason)
        : null,
    // NULL survives as null — "we never tracked this" is not "it was not
    // applied", and only the three-state value can say so.
    processed:
      row.processed_state === null || row.processed_state === undefined
        ? null
        : Number(row.processed_state) === 1,
    // An unknown name reads as no reason, so the drawer falls back to its
    // own copy rather than the feed read failing.
    processedReason: isProcessedReason(reason) ? reason : null,
    // An unknown name reads as an ordinary delivery rather than failing
    // the whole feed read, as parseEnum does for the columns above.
    faultCase: isFaultCase(fault) ? fault : null,
    handlerVerification: rowToHandlerVerification(row),
  };
}

/**
 * The attempts with each one's stored answer merged back in (#1220).
 * `attempt_responses` is keyed by attempt index; an index with no entry (a
 * transport error, or an attempt recorded before the column existed) reads
 * back with no `response`, and so does every attempt of a row whose column
 * is the migrated-in `{}`.
 */
function withResponses(
  attempts: ForwardAttempt[],
  stored: unknown,
): ForwardAttempt[] {
  const responses = parseJson<Record<string, ForwardAttemptResponse>>(
    stored,
    {},
  );
  return attempts.map((attempt, index) => {
    const key = String(index);
    // Own keys only, as isSecretKey in lib/redact.ts reads them.
    return Object.hasOwn(responses, key)
      ? { ...attempt, response: responses[key] }
      : attempt;
  });
}

/**
 * The two columns a list of attempts is stored as: `attempts` without any
 * answer, and `attempt_responses` holding each answer under its attempt's
 * index. The reverse of withResponses.
 */
function splitAttempts(attempts: readonly ForwardAttempt[]): {
  attempts: string;
  responses: string;
} {
  const responses: Record<string, ForwardAttemptResponse> = {};
  const bare = attempts.map(
    ({ response, handlerVerification: _verdict, ...attempt }, index) => {
      if (response) responses[String(index)] = response;
      return attempt;
    },
  );
  return {
    attempts: JSON.stringify(bare),
    responses: JSON.stringify(responses),
  };
}

/**
 * Only for the reads that SELECT * — the drawer, the poller, the re-base.
 * The one mapper that reads `attempt_responses`: the summary reads list
 * `attempts` alone, so a feed never loads a handler's answer.
 */
function rowToEvent(row: Row): ReceivedEvent {
  const summary = rowToEventSummary(row);
  return {
    ...summary,
    attempts: withResponses(summary.attempts, row.attempt_responses),
    headers: parseJson<Record<string, string>>(row.headers, {}),
    rawBody: String(row.raw_body ?? ""),
    verificationProfileId: row.verification_profile_id
      ? String(row.verification_profile_id)
      : null,
  };
}

// ─── Store API ────────────────────────────────────────────────────────────────

/**
 * PayPal's own event id, read out of a delivery's raw body.
 *
 * This is the identifier PayPal documents for deduplication and the only one
 * stable across delivery attempts — the PayPal-Transmission-Id header (the
 * row's primary key) identifies one ATTEMPT, and PayPal does not document
 * whether a retry reuses it. Returns null when the body is not JSON or
 * carries no string `id`; such a delivery is stored with a NULL
 * payload_event_id, which the UNIQUE index counts as distinct.
 */
export function payloadEventId(rawBody: string): string | null {
  try {
    const body = JSON.parse(rawBody) as { id?: unknown };
    return typeof body.id === "string" && body.id ? body.id : null;
  } catch {
    return null;
  }
}

/**
 * Columns every insert below writes, in `eventInsertArgs` order — as a list,
 * so the placeholder row and the upsert's SET clause are DERIVED from it
 * rather than hand-counted beside it.
 */
const INSERT_COLUMN_NAMES = [
  "id",
  "type",
  "received_at",
  "headers",
  "raw_body",
  "forwarded",
  "attempts",
  "verification",
  "delivery_origin",
  "forward_block_reason",
  "processed_state",
  "processed_reason",
  "verification_webhook_id",
  "verification_profile_id",
  "payload_event_id",
  "resource_id",
  "resource_type",
  "related_order_id",
  "related_subscription_id",
  "first_seen_at",
  "fault_case",
  "attempt_responses",
] as const;

const INSERT_COLUMNS = `(${INSERT_COLUMN_NAMES.join(", ")})`;

const INSERT_PLACEHOLDERS = `(${INSERT_COLUMN_NAMES.map(() => "?").join(", ")})`;

/**
 * Columns a re-upsert must NOT overwrite.
 *
 * The first two identify the row rather than describe it: `id` is the primary
 * key the conflict matched on, and `payload_event_id` is the UNIQUE identity
 * — assigning it from `excluded` would make the statement conflict with the
 * very row it is updating.
 *
 * `first_seen_at` is when PayPal Emulator first stored this delivery, which a later
 * write cannot know better than the first one did. Keeping it out of the SET
 * list is what makes the sample re-base (which re-upserts every seeded
 * delivery on a stale boot) and a poller re-fetch leave the Activity badge
 * alone instead of re-announcing history as new.
 */
const PRESERVED_ON_UPSERT: Record<string, true> = {
  id: true,
  payload_event_id: true,
  first_seen_at: true,
};

/** `type = excluded.type, received_at = excluded.received_at, …` */
const UPSERT_ASSIGNMENTS = INSERT_COLUMN_NAMES.filter(
  (column) => !PRESERVED_ON_UPSERT[column],
)
  .map((column) => `${column} = excluded.${column}`)
  .join(", ");

function eventInsertArgs(event: ReceivedEvent) {
  // The body is read for its ids HERE and nowhere else: every read takes them
  // from the columns below instead of parsing raw_body again.
  const refs = extractEventRefs(event.rawBody);
  const attempts = splitAttempts(event.attempts);
  return [
    event.id,
    event.type,
    event.receivedAt,
    JSON.stringify(event.headers),
    event.rawBody,
    event.forwarded ? 1 : 0,
    attempts.attempts,
    event.verification ?? "unverified",
    // "unknown" is a read-time reading of a missing value, never a written
    // one: a row PayPal Emulator writes today always knows where it came from.
    event.origin && event.origin !== "unknown" ? event.origin : null,
    event.forwardBlockReason ?? null,
    event.processed === null || event.processed === undefined
      ? null
      : event.processed
        ? 1
        : 0,
    event.processedReason ?? null,
    event.verificationWebhookId ?? null,
    event.verificationProfileId ?? null,
    payloadEventId(event.rawBody),
    // Empty string is not an id — store NULL so the index stays sparse and a
    // "no resource" row never matches a lookup for one.
    refs.resourceId || null,
    refs.resourceType || null,
    refs.relatedOrderId ?? null,
    refs.relatedSubscriptionId ?? null,
    // Ingest time: when PayPal Emulator stored the delivery, not when the delivery
    // says it happened. `received_at` is rewritten wholesale by the sample
    // re-base; this is not (see PRESERVED_ON_UPSERT).
    nowIso(),
    event.faultCase ?? null,
    attempts.responses,
  ];
}

/**
 * One upsert for a received event, shared by every writer.
 *
 * `ON CONFLICT … DO UPDATE`, deliberately NOT `INSERT OR REPLACE`: replace is
 * delete-and-reinsert, so every column absent from `INSERT_COLUMN_NAMES` is
 * reset to its default on a re-upsert of an existing row — silently blanking
 * data the write path knows nothing about. The sample re-base re-upserts the
 * whole seeded set on a stale boot (lib/sample-freshness.ts) and the poller
 * re-upserts a re-fetched event, so that reset is a live path, not a
 * theoretical one. Updating in place keeps the row's identity and anything
 * stored beside it.
 *
 * Two conflict targets, matching the two identities the table enforces (see
 * addEventIfNew): the transmission-id primary key, and PayPal's own event id.
 * Either way the STORED row is refreshed in place rather than a second copy
 * appearing beside it — which is what INSERT OR REPLACE achieved by deleting
 * whichever row got in the way.
 */
function eventUpsert(event: ReceivedEvent) {
  return {
    sql: `INSERT INTO webhook_events
            ${INSERT_COLUMNS}
          VALUES ${INSERT_PLACEHOLDERS}
          ON CONFLICT(id)               DO UPDATE SET ${UPSERT_ASSIGNMENTS}
          ON CONFLICT(payload_event_id) DO UPDATE SET ${UPSERT_ASSIGNMENTS}`,
    args: eventInsertArgs(event),
  };
}

/**
 * The upsert statements for a set of events, WITHOUT executing them — for a
 * writer that has to land them inside a transaction of its own. The sample
 * re-base (lib/sample-freshness.ts) re-dates and re-signs the seeded
 * deliveries in the same batch as every other sample row, so the dataset can
 * never end up half-shifted.
 *
 * Going through here rather than an UPDATE is what keeps `payload_event_id`
 * and the four resource-ref columns derived from the body they describe:
 * eventInsertArgs re-reads them from `rawBody` on every write.
 */
export function eventUpserts(events: ReceivedEvent[]) {
  return events.map(eventUpsert);
}

/**
 * Insert a received event, refreshing the stored row when it is already
 * there. Used by the emulator and the sample-data seeder, where re-running
 * intentionally refreshes the fixed-id sample rows.
 *
 * The emulator calls this once per event it fires, so that is when the
 * delivery reaches the health history. The seeder writes through addEvents,
 * and its fixed-id samples are excluded by id regardless.
 *
 * The emulator also stores a delivery's FIRST attempt through here, after
 * the handler answered it, so each attempt's handler verdict lands here as
 * it does in addAttempt (#1268).
 */
export async function addEvent(event: ReceivedEvent): Promise<void> {
  const db = await getDb();
  await db.execute(eventUpsert(event));
  for (const attempt of event.attempts) {
    await stampFromAttempt(event.id, attempt);
  }
  await recordHealthSamples(storedDeliverySamples(event));
}

/**
 * What a newly stored delivery adds to the health history (#353): its
 * verdict, once it has one, and any forward attempt it was stored with. A
 * seeded sample adds nothing, the exclusion lib/webhook-health.ts makes.
 */
function storedDeliverySamples(event: ReceivedEvent): HealthSample[] {
  if (isMockEvent(event)) return [];
  return [
    ...deliveryHealthSamples({
      verification: event.verification ?? "unverified",
      blocked: Boolean(event.forwardBlockReason),
      receivedAt: event.receivedAt,
    }),
    ...event.attempts.map(attemptHealthSample),
  ];
}

/**
 * Insert (or refresh) many events in ONE transaction — the sample-data
 * seeder, which writes a dozen fixed-id rows on every offline reload and used
 * to pay a separate round trip for each.
 *
 * One transaction also means the sample set lands whole: a reader can no
 * longer catch the feed halfway through a reload.
 */
export async function addEvents(events: ReceivedEvent[]): Promise<void> {
  if (events.length === 0) return;
  const db = await getDb();
  await db.batch(eventUpserts(events), "write");
}

/**
 * The WHERE clause that finds a stored delivery by PayPal's event id, and its
 * args: the row id (a polled event is keyed by it), payload_event_id (every
 * row written since that column existed), and the body, but ONLY for a row
 * whose payload_event_id is NULL: one written before the column existed,
 * which migrated in as NULL while its body still carries the id. (A body
 * with no string id at top level is stored with NULL too; it has no event
 * id to find, and there are few of them.)
 *
 * Narrowing the LIKE to those rows is what lets SQLite answer from indexes:
 * a MULTI-INDEX OR over the primary key and idx_we_payload_event_id (once
 * for `= ?`, once for `IS NULL`), where `id = ? OR raw_body LIKE ?` read
 * every stored body on every call (#867). No backfill: legacy rows that
 * share an event id would collide on the unique index.
 *
 * PayPal event ids are [A-Z0-9-], but the id arrives over the wire: any
 * wildcard in it is ESCAPED rather than stripped, so the query answers the
 * question that was asked instead of a looser one.
 */
function payloadIdMatch(eventId: string) {
  return {
    sql: `(id = ?
            OR payload_event_id = ?
            OR (payload_event_id IS NULL AND raw_body LIKE ? ${LIKE_ESCAPE}))`,
    args: [eventId, eventId, likeContains(`"id":"${eventId}"`)],
  };
}

/**
 * True when a stored delivery already carries this PayPal event id: as its
 * row id (a previously-polled event), as its payload_event_id (an event that
 * arrived through the tunnel, whose row is keyed by TRANSMISSION id), or in
 * the body of a row written before payload_event_id existed.
 *
 * Poll mode's pre-filter, not its guarantee: addEventIfNew's UNIQUE index on
 * payload_event_id is the gate that actually decides. This runs first so a
 * re-fetched event is skipped before PayPal Emulator signs a forward for it, and it
 * covers the one case the index cannot: a legacy row whose payload_event_id
 * is NULL (see payloadIdMatch).
 */
export async function hasEventWithPayloadId(eventId: string): Promise<boolean> {
  if (!eventId) return false;
  const db = await getDb();
  const match = payloadIdMatch(eventId);
  const result = await db.execute({
    sql: `SELECT 1 FROM webhook_events WHERE ${match.sql} LIMIT 1`,
    args: match.args,
  });
  return result.rows.length > 0;
}

/**
 * The stored delivery an id names, payload-free, or null: the object
 * inspector's webhook lookup (#1223). Either id a developer holds works:
 * the row's own (the transmission id the Webhooks drawer opens by) or
 * PayPal's event id from the body (`WH-…`, what a handler logs), which the
 * UNIQUE payload_event_id index answers. A pasted id is matched exactly,
 * never as a pattern.
 */
export async function findEventSummaryById(
  id: string,
): Promise<ReceivedEventSummary | null> {
  if (!id) return null;
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${EVENT_COLUMNS} FROM webhook_events
           WHERE id = ? OR payload_event_id = ?
           ORDER BY id = ? DESC
           LIMIT 1`,
    args: [id, id, id],
  });
  const row = result.rows[0];
  return row ? rowToEventSummary(row) : null;
}

/**
 * Insert a received delivery only if PayPal Emulator has not stored it before, and
 * report whether this call is the one that stored it. THE dedupe gate: every
 * caller forwards and processes only on `true`, so "one row" and "one
 * forward" are the same guarantee.
 *
 * Two identities, both enforced by the database rather than by a
 * read-then-write check two concurrent deliveries can both pass:
 *
 *   payload_event_id — PayPal's event id from the body. The identity that
 *                      matters: PayPal redelivers the same event with a
 *                      fresh transmission id (and, after a rotation, a fresh
 *                      certificate), so this is the only key under which two
 *                      attempts are recognisably one event. NULL for a body
 *                      with no id, and SQLite counts NULLs as distinct — an
 *                      unidentifiable delivery is stored, never used to
 *                      silence the next one.
 *   id               — the PayPal-Transmission-Id header, kept as the
 *                      primary key. Attacker-controllable over the tunnel,
 *                      so a replayed or id-colliding delivery must never
 *                      overwrite a stored row either.
 */
export async function addEventIfNew(event: ReceivedEvent): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `INSERT INTO webhook_events
            ${INSERT_COLUMNS}
          VALUES ${INSERT_PLACEHOLDERS}
          ON CONFLICT(id) DO NOTHING
          ON CONFLICT(payload_event_id) DO NOTHING`,
    args: eventInsertArgs(event),
  });
  if (result.rowsAffected === 0) return false;
  await recordHealthSamples(storedDeliverySamples(event));

  // Bounded storage for the one surface the internet can reach. Runs only
  // when the row just written is itself prunable, so a verified delivery
  // never pays for it.
  if (
    event.origin === "tunnel" &&
    !RETAINED_VERIFICATIONS[event.verification ?? "unverified"]
  ) {
    await pruneUnauthenticatedTunnelEvents();
  }
  return true;
}

/**
 * Drop the oldest tunnel deliveries that never reached a trustworthy verdict,
 * keeping at most `limit`. Returns how many rows were removed.
 *
 * `limit` exists so the retention RULE can be tested at a handful of rows
 * instead of at the shipped cap — the eviction order and the spared set are
 * the same claims at any limit. Callers pass nothing;
 * MAX_UNAUTHENTICATED_TUNNEL_EVENTS is the only value PayPal Emulator ever runs with.
 */
export async function pruneUnauthenticatedTunnelEvents(
  limit = MAX_UNAUTHENTICATED_TUNNEL_EVENTS,
): Promise<number> {
  const db = await getDb();
  const result = await db.execute({
    sql: `DELETE FROM webhook_events
           WHERE ${PRUNABLE}
             AND id NOT IN (SELECT id FROM webhook_events
                             WHERE ${PRUNABLE}
                             ORDER BY received_at DESC
                             LIMIT ?)`,
    args: [limit],
  });
  return result.rowsAffected;
}

/**
 * Return the most recent events, newest first (default 200) — payload-free.
 *
 * The readers, all of which want the newest window: through
 * cachedReceivedEvents in lib/paypal.ts, the Overview's delivery verdict
 * (getDashboardStats) and the unlimited listWebhookEvents() behind the
 * Webhooks page's delivery stats and the search index; directly, the Health
 * page's recent-deliveries check (recentDeliveriesCheck) and the diagnostic
 * bundle (lib/diagnostics.ts), each with its own limit or the default. The
 * sidebar activity feed is NOT one: it reads listWebhookEvents(limit), which
 * goes to getEventsPage. Timelines read by id (getEventSummariesForResources),
 * so a busy store cannot crowd them out. The drawer fetches the one event it
 * is showing with getEvent().
 */
export async function getEvents(limit = 200): Promise<ReceivedEventSummary[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${EVENT_COLUMNS} FROM webhook_events
          ORDER BY received_at DESC LIMIT ?`,
    args: [limit],
  });
  return result.rows.map(rowToEventSummary);
}

/**
 * One page of events, newest first. `excludeMockSeeds` hides the seeded
 * MOCK-RCV-* sample rows (the post-sync view) at the SQL level so pagination
 * counts stay consistent with the rows returned.
 */
export async function getEventsPage(opts: {
  limit: number;
  offset?: number;
  excludeMockSeeds?: boolean;
}): Promise<ReceivedEventSummary[]> {
  const db = await getDb();
  const where = opts.excludeMockSeeds
    ? `WHERE id NOT LIKE ? ${LIKE_ESCAPE}`
    : "";
  const args: (string | number)[] = opts.excludeMockSeeds
    ? [likeStartsWith(MOCK_EVENT_ID_PREFIX)]
    : [];
  args.push(opts.limit, opts.offset ?? 0);
  const result = await db.execute({
    sql: `SELECT ${EVENT_COLUMNS} FROM webhook_events ${where}
          ORDER BY received_at DESC LIMIT ? OFFSET ?`,
    args,
  });
  return result.rows.map(rowToEventSummary);
}

/**
 * The status predicate for one handler class, over an attempt's JSON. The
 * same split handlerOutcome (lib/health-history.ts) counts by: a fetch
 * status is always 200 to 599, so "5xx" is everything outside 200 to 499.
 */
const HANDLER_STATUS_SQL: Record<HandlerOutcome, string> = {
  "2xx": "BETWEEN 200 AND 299",
  "3xx": "BETWEEN 300 AND 399",
  "4xx": "BETWEEN 400 AND 499",
  "5xx": "NOT BETWEEN 200 AND 499",
  "no-answer": "IS NULL",
};

/**
 * One page of the stored deliveries a health count came from (#353), newest
 * first, with how many there are.
 *
 * The window is the count's own: a verdict was counted in the bucket of the
 * moment its delivery arrived, so verdicts filter on `received_at`, while a
 * handler answer was counted in the bucket of its attempt, so those filter on
 * the attempt's timestamp and list each delivery with at least one such
 * attempt. An attempt cannot precede its delivery, so `received_at < to`
 * bounds the scan the JSON test runs over. Seeded samples are excluded here
 * as they are from the counts.
 */
export async function getEventsForHealth(
  filter: WebhookHealthFilter,
  page: { limit: number; offset: number },
): Promise<{ events: ReceivedEventSummary[]; total: number }> {
  const db = await getDb();
  const { from, to } = filter.range;
  let predicate: string;
  let args: string[];
  switch (filter.metric) {
    case "verification":
      predicate = `verification = ? AND received_at >= ? AND received_at < ?`;
      args = [filter.outcome, from, to];
      break;
    case "forward-policy":
      predicate = `verification <> 'verification-pending'
                   AND forward_block_reason IS ${filter.outcome === "refused" ? "NOT NULL" : "NULL"}
                   AND received_at >= ? AND received_at < ?`;
      args = [from, to];
      break;
    case "handler":
      predicate = `received_at < ?
                   AND EXISTS (
                     SELECT 1 FROM json_each(webhook_events.attempts) AS attempt
                      WHERE json_extract(attempt.value, '$.timestamp') >= ?
                        AND json_extract(attempt.value, '$.timestamp') < ?
                        AND json_extract(attempt.value, '$.status')
                            ${HANDLER_STATUS_SQL[filter.outcome]})`;
      args = [to, from, to];
      break;
  }
  const where = `WHERE id NOT LIKE ? ${LIKE_ESCAPE} AND ${predicate}`;
  const whereArgs = [likeStartsWith(MOCK_EVENT_ID_PREFIX), ...args];
  const [result, count] = await Promise.all([
    db.execute({
      sql: `SELECT ${EVENT_COLUMNS} FROM webhook_events ${where}
            ORDER BY received_at DESC, id LIMIT ? OFFSET ?`,
      args: [...whereArgs, page.limit, page.offset],
    }),
    db.execute({
      sql: `SELECT COUNT(*) AS count FROM webhook_events ${where}`,
      args: whereArgs,
    }),
  ]);
  return {
    events: result.rows.map(rowToEventSummary),
    total: Number(count.rows[0]?.count ?? 0),
  };
}

/** Per-event-type delivery aggregate for the handler coverage report. */
export interface CoverageStat {
  type: string;
  /**
   * Events of this type on file, INCLUDING seeded samples. Receipt has no
   * handler in it, so provenance doesn't change whether PayPal Emulator holds a
   * payload of this type — see statusFor() in lib/coverage.
   */
  seen: number;
  /** Real (non-seeded, non-fault-case) events of this type received/emitted. */
  total: number;
  /** Events the forward target accepted (2xx). */
  accepted: number;
  /** Events with at least one forward attempt (accepted or not). */
  attempted: number;
  /**
   * Events the forward policy refused to relay (failed/unverified signature).
   * Counted separately so a refusal never reads as a handler failure.
   */
  blocked: number;
  lastReceivedAt: string | null;
  lastAcceptedAt: string | null;
}

/**
 * Aggregate delivery outcomes per event type. Every count except `seen`
 * excludes seeded MOCK-RCV-* samples — their pre-baked "deliveries" are
 * fixtures, and coverage must reflect the developer's actual handler, not
 * sample history. Emulator/simulator-fired WH-MOCK-* deliveries are real
 * POSTs to the forward target and count — except a Test Lab fault test
 * (`fault_case`), because a handler doing the right thing with one would
 * otherwise read as failing. Same rule as lib/webhook-health.
 */
export async function getCoverageStats(): Promise<CoverageStat[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `WITH d AS (
            SELECT type,
                   (id NOT LIKE ? ${LIKE_ESCAPE} AND fault_case IS NULL)
                     AS is_real,
                   forwarded,
                   attempts,
                   forward_block_reason,
                   received_at
            FROM webhook_events
          )
          SELECT type,
                 COUNT(*) AS seen,
                 SUM(is_real) AS total,
                 SUM(CASE WHEN is_real THEN forwarded ELSE 0 END) AS accepted,
                 SUM(CASE WHEN is_real AND attempts != '[]'
                          THEN 1 ELSE 0 END) AS attempted,
                 SUM(CASE WHEN is_real AND forward_block_reason IS NOT NULL
                           AND attempts = '[]' THEN 1 ELSE 0 END) AS blocked,
                 MAX(CASE WHEN is_real THEN received_at END) AS last_received,
                 MAX(CASE WHEN is_real AND forwarded = 1
                          THEN received_at END) AS last_accepted
          FROM d
          GROUP BY type`,
    args: [likeStartsWith(MOCK_EVENT_ID_PREFIX)],
  });
  return result.rows.map((row) => ({
    type: String(row.type),
    seen: Number(row.seen),
    total: Number(row.total ?? 0),
    accepted: Number(row.accepted ?? 0),
    attempted: Number(row.attempted ?? 0),
    blocked: Number(row.blocked ?? 0),
    lastReceivedAt: row.last_received ? String(row.last_received) : null,
    lastAcceptedAt: row.last_accepted ? String(row.last_accepted) : null,
  }));
}

/**
 * Whether the developer's handler has ever accepted (2xx) a real delivery:
 * the first-session card's forward tick (#1181). Real means the rows
 * getCoverageStats counts: no seeded MOCK-RCV-* sample, whose `forwarded`
 * is a fixture, and no Test Lab fault case. `forwarded` is only ever set by
 * an attempt the handler answered 2xx (ReceivedEventSummary.forwarded), so a
 * delivery nothing answered never matches.
 */
export async function hasAcceptedRealDelivery(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT 1 FROM webhook_events
           WHERE forwarded = 1
             AND id NOT LIKE ? ${LIKE_ESCAPE}
             AND fault_case IS NULL
           LIMIT 1`,
    args: [likeStartsWith(MOCK_EVENT_ID_PREFIX)],
  });
  return result.rows.length > 0;
}

/** Total stored events, optionally excluding seeded MOCK-RCV-* samples. */
export async function countEvents(excludeMockSeeds = false): Promise<number> {
  const db = await getDb();
  const result = excludeMockSeeds
    ? await db.execute({
        sql: `SELECT COUNT(*) AS count FROM webhook_events
               WHERE id NOT LIKE ? ${LIKE_ESCAPE}`,
        args: [likeStartsWith(MOCK_EVENT_ID_PREFIX)],
      })
    : await db.execute(`SELECT COUNT(*) AS count FROM webhook_events`);
  return Number(result.rows[0]?.count ?? 0);
}

/** Return a single event by its transmission ID. */
export async function getEvent(id: string): Promise<ReceivedEvent | undefined> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM webhook_events WHERE id = ? LIMIT 1`,
    args: [id],
  });
  return result.rows[0] ? rowToEvent(result.rows[0]) : undefined;
}

/**
 * The deliveries whose payload explicitly names one of these resources,
 * oldest first — the journey inspector's one correlation read (#356, #444).
 *
 * Two predicates, both of them an id a payload carried: `resource_id` is what
 * the delivery is about, and `related_order_id` is the order a Payments v2
 * resource names in `supplementary_data.related_ids`. Nothing here matches on
 * an amount, a time or an id's shape, so a delivery that names none of the
 * ids a recording observed cannot settle one of its steps.
 *
 * `SELECT *` because a journey shows the payload as its evidence, which is
 * the same reason the drawer reads it that way. Bounded by `limit`, and the
 * caller passes the ids it read from recorded calls rather than a pattern.
 */
export async function getEventsForResources(
  resourceIds: readonly string[],
  limit: number,
): Promise<ReceivedEvent[]> {
  if (resourceIds.length === 0) return [];
  const placeholders = resourceIds.map(() => "?").join(", ");
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM webhook_events
           WHERE resource_id IN (${placeholders})
              OR related_order_id IN (${placeholders})
           ORDER BY received_at, id
           LIMIT ?`,
    args: [...resourceIds, ...resourceIds, limit],
  });
  return result.rows.map(rowToEvent);
}

/**
 * The deliveries whose payload named this one id in any of the three places
 * a payload can name it, oldest first, with their bodies. The journey
 * inspector's read for any root with no focus order: an id no recorded call
 * named (#1370), and a subscription, invoice, payout, dispute or orderless
 * capture whose recorded calls did name it (#1393).
 *
 * Three predicates rather than getEventsForResources' two, because the
 * webhook drawer offers Inspect journey for every id it shows, and it shows
 * `related_subscription_id` too: a sale names its subscription only there.
 * Each column is indexed (idx_we_resource_id, idx_we_related_order_id,
 * idx_we_related_subscription_id in lib/db.ts), so the OR is three index
 * searches. Kept apart from getEventsForResources on purpose: a checkout
 * reads deliveries by the order and capture ids its calls named, and a
 * subscription id is never one of those, so widening that read would only
 * add a predicate that can match an id of the wrong kind.
 *
 * `SELECT *` for the reason getEventsForResources gives, and bounded by
 * `limit`.
 */
export async function getEventsNamingId(
  id: string,
  limit: number,
): Promise<ReceivedEvent[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM webhook_events
           WHERE resource_id = ?
              OR related_order_id = ?
              OR related_subscription_id = ?
           ORDER BY received_at, id
           LIMIT ?`,
    args: [id, id, id, limit],
  });
  return result.rows.map(rowToEvent);
}

/**
 * The deliveries that name any of these ids, newest first and payload-free:
 * the payment and customer timelines' read (#841).
 *
 * Those timelines used to pick their rows out of getEvents()' newest 200, so
 * once a profile held more than 200 deliveries an older payment's webhooks
 * vanished from its page while still sitting in this table. Selecting by id
 * instead means the size of everything else in the store no longer decides
 * what one resource's timeline shows.
 *
 * Three predicates, each an id the payload carried and each indexed
 * (idx_we_resource_id, idx_we_related_order_id,
 * idx_we_related_subscription_id in lib/db.ts), so SQLite answers the OR as
 * a union of three index searches rather than a scan: `resource_id` is what
 * the delivery is about, `related_order_id` the order a capture names, and
 * `related_subscription_id` the subscription a sale names, which is the only
 * place a subscription payment's sale delivery carries it.
 *
 * `excludeMockSeeds` drops the seeded MOCK-RCV-* samples in SQL, before the
 * LIMIT, so a sample row can never take the slot of a real one.
 *
 * `limit` is the server-side bound every list read carries, and `total` is
 * how many deliveries match under the same predicates, so a caller that cuts
 * can say it did (the getEventsForHealth shape). It is counted only when the
 * read came back full: below the limit the rows ARE the total, so the usual
 * timeline stays one query.
 */
export async function getEventSummariesForResources(
  resourceIds: readonly string[],
  opts: { limit: number; excludeMockSeeds: boolean },
): Promise<{ events: ReceivedEventSummary[]; total: number }> {
  if (resourceIds.length === 0) return { events: [], total: 0 };
  const placeholders = resourceIds.map(() => "?").join(", ");
  const where = `WHERE (resource_id IN (${placeholders})
                        OR related_order_id IN (${placeholders})
                        OR related_subscription_id IN (${placeholders}))
                 ${opts.excludeMockSeeds ? `AND id NOT LIKE ? ${LIKE_ESCAPE}` : ""}`;
  const whereArgs: string[] = [...resourceIds, ...resourceIds, ...resourceIds];
  if (opts.excludeMockSeeds) {
    whereArgs.push(likeStartsWith(MOCK_EVENT_ID_PREFIX));
  }
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${EVENT_COLUMNS} FROM webhook_events ${where}
           ORDER BY received_at DESC, id DESC
           LIMIT ?`,
    args: [...whereArgs, opts.limit],
  });
  const events = result.rows.map(rowToEventSummary);
  if (events.length < opts.limit) return { events, total: events.length };
  const count = await db.execute({
    sql: `SELECT COUNT(*) AS count FROM webhook_events ${where}`,
    args: whereArgs,
  });
  return { events, total: Number(count.rows[0]?.count ?? 0) };
}

/**
 * Every delivery about one subscription, newest first and payload-free: the
 * subscription page's timeline (#1218).
 *
 * getEventSummariesForResources with the subscription's id finds the
 * `BILLING.SUBSCRIPTION.*` deliveries (their resource is the subscription)
 * and the `PAYMENT.SALE.COMPLETED` ones (they name it in
 * `related_subscription_id`). It cannot find a refund or a reversal of one
 * of its sales: a v1 refund names only the `sale_id` it reversed, exactly
 * like production, so the third predicate matches those against the sale
 * ids the subscription's own sales carry, the same join
 * getSubscriptionSaleDeliveries makes for the transactions list.
 *
 * Unlike that ledger read, a delivery whose signature failed is kept: a
 * timeline lists what arrived, and the Webhooks drawer it links to says why
 * it was refused. The body is read only for the two refund types, and only
 * when it parses, so a stored body that is not JSON cannot fail the read.
 *
 * `limit` and `total` follow getEventSummariesForResources: the total is
 * counted only when the read came back full.
 */
export async function getEventSummariesForSubscription(
  subscriptionId: string,
  opts: { limit: number; excludeMockSeeds: boolean },
): Promise<{ events: ReceivedEventSummary[]; total: number }> {
  if (!subscriptionId) return { events: [], total: 0 };
  const sales = `WITH sales AS (
                   SELECT resource_id FROM webhook_events
                    WHERE type = ? AND related_subscription_id = ?
                 )`;
  const where = `WHERE (resource_id = ?
                        OR related_subscription_id = ?
                        OR (type IN (?, ?)
                            AND CASE WHEN json_valid(raw_body)
                                     THEN json_extract(raw_body, '$.resource.sale_id')
                                END IN (SELECT resource_id FROM sales)))
                 ${opts.excludeMockSeeds ? `AND id NOT LIKE ? ${LIKE_ESCAPE}` : ""}`;
  const whereArgs: string[] = [
    WEBHOOK_EVENTS.SALE_COMPLETED,
    subscriptionId,
    subscriptionId,
    subscriptionId,
    WEBHOOK_EVENTS.SALE_REFUNDED,
    WEBHOOK_EVENTS.SALE_REVERSED,
  ];
  if (opts.excludeMockSeeds) {
    whereArgs.push(likeStartsWith(MOCK_EVENT_ID_PREFIX));
  }
  const db = await getDb();
  const result = await db.execute({
    sql: `${sales} SELECT ${EVENT_COLUMNS} FROM webhook_events ${where}
           ORDER BY received_at DESC, id DESC
           LIMIT ?`,
    args: [...whereArgs, opts.limit],
  });
  const events = result.rows.map(rowToEventSummary);
  if (events.length < opts.limit) return { events, total: events.length };
  const count = await db.execute({
    sql: `${sales} SELECT COUNT(*) AS count FROM webhook_events ${where}`,
    args: whereArgs,
  });
  return { events, total: Number(count.rows[0]?.count ?? 0) };
}

/**
 * Every delivery about one payout batch, newest first and payload-free: the
 * payout page's Events tab (#1223).
 *
 * A payout delivery has no `id` to store in `resource_id`: PayPal's
 * PAYMENT.PAYOUTSBATCH.* resource is the batch header alone, which names the
 * batch in `payout_batch_id`, and a PAYMENT.PAYOUTS-ITEM.* resource names
 * its item in `payout_item_id` and its batch in `payout_batch_id`
 * (lib/emulator/events.ts). So the batch is matched in the body, and only
 * in the bodies of payout deliveries: the type prefix is checked first, so
 * no other delivery's body is read, and a body that is not JSON cannot fail
 * the read.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts_get
 *
 * `limit` and `total` follow getEventSummariesForResources: the total is
 * counted only when the read came back full.
 */
export async function getEventSummariesForPayoutBatch(
  batchId: string,
  opts: { limit: number; excludeMockSeeds: boolean },
): Promise<{ events: ReceivedEventSummary[]; total: number }> {
  if (!batchId) return { events: [], total: 0 };
  const where = `WHERE type LIKE ? ${LIKE_ESCAPE}
                   AND CASE WHEN json_valid(raw_body)
                            THEN json_extract(raw_body, '$.resource.payout_batch_id')
                       END = ?
                 ${opts.excludeMockSeeds ? `AND id NOT LIKE ? ${LIKE_ESCAPE}` : ""}`;
  const whereArgs: string[] = [likeStartsWith("PAYMENT.PAYOUTS"), batchId];
  if (opts.excludeMockSeeds) {
    whereArgs.push(likeStartsWith(MOCK_EVENT_ID_PREFIX));
  }
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${EVENT_COLUMNS} FROM webhook_events ${where}
           ORDER BY received_at DESC, id DESC
           LIMIT ?`,
    args: [...whereArgs, opts.limit],
  });
  const events = result.rows.map(rowToEventSummary);
  if (events.length < opts.limit) return { events, total: events.length };
  const count = await db.execute({
    sql: `SELECT COUNT(*) AS count FROM webhook_events ${where}`,
    args: whereArgs,
  });
  return { events, total: Number(count.rows[0]?.count ?? 0) };
}

/** What `findEvents` narrows by. Every filter is optional; `limit` is not. */
export interface EventFilter {
  /** An exact event name, e.g. PAYMENT.CAPTURE.COMPLETED. */
  type?: string;
  /** A PayPal id the delivery names: what it is about, or its order or subscription. */
  resource?: string;
  /** A UTC ISO instant: only deliveries PayPal Emulator stored at or after it. */
  since?: string;
  limit: number;
  /** Rows to skip, for the next page. Defaults to 0. */
  offset?: number;
}

/**
 * The deliveries matching a filter, newest first and payload-free: the
 * control route's list (GET /api/paypal-emulator/webhooks, #1263) and the
 * workflow runner's webhook assertion (#854) read the same predicate.
 *
 * `resource` matches the three id columns getEventSummariesForResources
 * matches, each indexed, so a delivery that names an order only through
 * `related_order_id`, or a subscription only through
 * `related_subscription_id`, is found. `type` is an exact match on the
 * indexed column.
 *
 * `since` compares when PayPal Emulator STORED the delivery
 * (`first_seen_at`), not the instant the delivery claims (`received_at`): a
 * polled delivery carries PayPal's own, earlier time, and it is still new to
 * a caller who asked "what arrived after I started". A row stored before
 * `first_seen_at` existed falls back to `received_at`.
 *
 * Ordered `received_at DESC, id DESC` with the LIMIT in SQL, so the newest
 * match is the first row however many older ones the store holds. The
 * runner used to read the OLDEST 50 rows for a resource and pick its match
 * out of those, which missed the delivery a run had just caused (#854).
 *
 * `total` is how many deliveries match. It is counted only when the rows
 * cannot say it themselves: a short first page IS the total, and a short
 * later page is the offset plus its rows (the getEventSummariesForResources
 * rule, extended to pages).
 */
export async function findEvents(
  filter: EventFilter,
): Promise<{ events: ReceivedEventSummary[]; total: number }> {
  const clauses: string[] = [];
  const whereArgs: string[] = [];
  if (filter.type !== undefined) {
    clauses.push("type = ?");
    whereArgs.push(filter.type);
  }
  if (filter.resource !== undefined) {
    clauses.push(`(resource_id = ? OR related_order_id = ?
                   OR related_subscription_id = ?)`);
    whereArgs.push(filter.resource, filter.resource, filter.resource);
  }
  if (filter.since !== undefined) {
    clauses.push("COALESCE(first_seen_at, received_at) >= ?");
    whereArgs.push(filter.since);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const offset = filter.offset ?? 0;
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${EVENT_COLUMNS} FROM webhook_events ${where}
           ORDER BY received_at DESC, id DESC
           LIMIT ? OFFSET ?`,
    args: [...whereArgs, filter.limit, offset],
  });
  const events = result.rows.map(rowToEventSummary);
  if (events.length < filter.limit && (offset === 0 || events.length > 0)) {
    return { events, total: offset + events.length };
  }
  const count = await db.execute({
    sql: `SELECT COUNT(*) AS count FROM webhook_events ${where}`,
    args: whereArgs,
  });
  return { events, total: Number(count.rows[0]?.count ?? 0) };
}

/**
 * The raw bodies of specific stored deliveries, keyed by id.
 *
 * The one bulk read of `raw_body`, and deliberately opt-in: the MCP
 * list_webhook_events tool returns payloads (an agent asking for events wants
 * to see them), which is an explicit on-demand request for a bounded set —
 * not a per-render page load. Every other list path takes the summary columns
 * and never touches this.
 */
export async function getEventBodies(
  ids: string[],
): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT id, raw_body FROM webhook_events
           WHERE id IN (${ids.map(() => "?").join(", ")})`,
    args: ids,
  });
  const bodies: Record<string, string> = {};
  for (const row of result.rows) {
    bodies[String(row.id)] = String(row.raw_body ?? "");
  }
  return bodies;
}

/** Return the total number of stored events. */
export async function getEventCount(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT COUNT(*) as count FROM webhook_events`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Delete the seeded MOCK-RCV-* sample events, and only those.
 *
 * The offline seeder re-runs whenever the payments table is empty — including
 * on an offline "Reload samples" — so it must be able to refresh its own
 * fixtures without touching deliveries PayPal Emulator actually RECEIVED. Those are the
 * record of what arrived: fixtures downloaded from them, handler coverage
 * measured from them, and (for tunnel and poll deliveries) data PayPal will
 * never hand back. Same rule as clearSampleApiLogs().
 *
 * The factory reset in Settings is the one thing that wipes the table
 * wholesale — see resetAllPayPalEmulatorData() in lib/sync-store.
 */
export async function clearSampleEvents(): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `DELETE FROM webhook_events WHERE id LIKE ? ${LIKE_ESCAPE}`,
    args: [likeStartsWith(MOCK_EVENT_ID_PREFIX)],
  });
}

/**
 * The seeded MOCK-RCV-* sample deliveries, bodies and headers included — the
 * one read that wants the whole envelope of every sample row at once.
 *
 * For the sample re-base (lib/sample-freshness.ts), which re-dates a stale
 * dataset and re-signs what it re-dated: signing needs the exact body bytes
 * and the transmission id, so a payload-free summary cannot serve it. Bounded
 * by the sample set itself — a dozen rows the seeder wrote.
 */
export async function getSampleDeliveries(): Promise<ReceivedEvent[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM webhook_events WHERE id LIKE ? ${LIKE_ESCAPE}
           ORDER BY received_at ASC`,
    args: [likeStartsWith(MOCK_EVENT_ID_PREFIX)],
  });
  return result.rows.map(rowToEvent);
}

/**
 * Append a forward attempt to an existing event.
 * Flips `forwarded = true` only when the attempt returned 2xx — the app
 * accepted the event. A 4xx is the handler rejecting it, which must show as
 * a failure. Once delivered, a later failed retry doesn't un-deliver it.
 *
 * One UPDATE that appends in SQL, not a read followed by a write: attempts
 * of one event can land together (a tunnel redelivery relayed while an
 * earlier attempt is still in flight, #345), and a read-modify-write keeps
 * only the last of them.
 *
 * The handler's answer goes into `attempt_responses` in the SAME statement,
 * keyed by the new attempt's index (#1220). SQLite evaluates every SET
 * expression against the row as it was before the UPDATE, so
 * `json_array_length(attempts)` there is the index the attempt is appended
 * at, and two concurrent appends can never file an answer under the other's
 * attempt.
 *
 * What the handler did about the signature while the attempt was on the
 * wire is stamped right after (stampFromAttempt, #1268).
 */
export async function addAttempt(
  id: string,
  attempt: ForwardAttempt,
): Promise<void> {
  const db = await getDb();
  const accepted =
    attempt.status !== null && attempt.status >= 200 && attempt.status < 300;
  const { response, handlerVerification: _verdict, ...bare } = attempt;
  const answer = response ? JSON.stringify(response) : null;
  const result = await db.execute({
    sql: `UPDATE webhook_events
             SET attempts = json_insert(attempts, '$[#]', json(?)),
                 attempt_responses = CASE WHEN ? IS NULL
                   THEN attempt_responses
                   ELSE json_set(attempt_responses,
                                 '$."' || json_array_length(attempts) || '"',
                                 json(?))
                 END,
                 forwarded = CASE WHEN ? THEN 1 ELSE forwarded END
           WHERE id = ?`,
    args: [JSON.stringify(bare), answer, answer, accepted ? 1 : 0, id],
  });
  if (result.rowsAffected === 0) return;
  await stampFromAttempt(id, attempt);
  // Every attempt is one handler answer in the health history (#353), in the
  // bucket of the attempt itself: a retry an hour later is evidence about
  // the handler an hour later.
  if (!isMockEvent({ id })) {
    await recordHealthSamples([attemptHealthSample(attempt)]);
  }
}

// ─── The handler's own verification (#1268) ──────────────────────────────────

/**
 * Stamp what the handler did about the signature while one attempt was on
 * the wire, once that attempt is stored.
 *
 * The postback verdict is the latest one parked on the forward
 * (lib/forward.ts), which stays findable until here so a handler that
 * answers 2xx first and verifies right after is still counted, or else the
 * one the attempt came back with. It is written unless the row already
 * holds a later one: a postback that arrives once the forward is released
 * stamps the row directly, and the latest wins whichever way it went. The
 * forward is released as soon as its verdict is read, before any await, so
 * no postback can be parked on an entry nothing will read again.
 *
 * Then, for an attempt the handler accepted 2xx, a certificate fetch inside
 * the attempt's window (from `timestamp - latencyMs`, when the request went
 * out, to `timestamp`) is PayPal's self-verification method:
 * `self-verified`, written only where nothing is stamped yet, so it never
 * overwrites a postback verdict. A handler caches the certificate, so later
 * deliveries cannot be told apart this way, and are not stamped.
 */
async function stampFromAttempt(
  id: string,
  attempt: ForwardAttempt,
): Promise<void> {
  // Only a forward that has resolved is this attempt's: a newer one with the
  // same transmission id, still on the wire, keeps its entry and its verdict.
  const forward = attempt.transmissionId
    ? inFlightForward(attempt.transmissionId)
    : undefined;
  const parked = forward?.settled ? forward : undefined;
  if (parked) releaseInFlightForward(parked);
  const verdict = parked?.verdict ?? attempt.handlerVerification;
  const db = await getDb();
  if (verdict) {
    await db.execute({
      sql: `UPDATE webhook_events
               SET handler_verification = ?, handler_verification_at = ?,
                   handler_verification_reason = ?
             WHERE id = ?
               AND (handler_verification_at IS NULL
                    OR handler_verification = 'self-verified'
                    OR handler_verification_at <= ?)`,
      args: [verdict.state, verdict.at, verdict.reason, id, verdict.at],
    });
  }
  const accepted =
    attempt.status !== null && attempt.status >= 200 && attempt.status < 300;
  const sentAt = Date.parse(attempt.timestamp) - attempt.latencyMs;
  if (!accepted || !Number.isFinite(sentAt)) return;
  await db.execute({
    sql: `UPDATE webhook_events
             SET handler_verification = 'self-verified',
                 handler_verification_at = (
                   SELECT value FROM paypal_emulator_config WHERE key = ?),
                 handler_verification_reason = NULL
           WHERE id = ?
             AND handler_verification IS NULL
             AND EXISTS (SELECT 1 FROM paypal_emulator_config
                          WHERE key = ? AND value >= ? AND value <= ?)`,
    args: [
      WEBHOOK_CERT_FETCHED_KEY,
      id,
      WEBHOOK_CERT_FETCHED_KEY,
      new Date(sentAt).toISOString(),
      attempt.timestamp,
    ],
  });
}

/**
 * Stamp the handler's verify-webhook-signature verdict on the delivery it
 * names, and report whether one was stamped.
 *
 * Only a delivery one of whose forwards carried `transmissionId` is ever
 * stamped: that is what makes the call the HANDLER's. PayPal Emulator's own
 * checks before a forward (lib/webhook-ingest.ts) name a transmission id no
 * forward has carried yet, and so does any id the handler never received.
 *
 * A forward whose attempt is not stored yet (the usual case: a handler
 * verifies before it answers, or right after a fast 2xx) is where the
 * verdict is parked, and it lands with the attempt (stampFromAttempt).
 * Otherwise the stored row is
 * stamped now. Either way the latest postback wins: a SUCCESS after a
 * FAILURE replaces it, and so does the reverse.
 */
export async function recordHandlerVerification(input: {
  transmissionId: string;
  eventId: string;
  verdict: "verified" | "failed";
  reason: VerificationFailureReason | null;
}): Promise<boolean> {
  if (!input.transmissionId || !input.eventId) return false;
  const stamp: HandlerVerification = {
    state: input.verdict,
    at: nowIso(),
    reason: input.verdict === "failed" ? input.reason : null,
  };
  const inFlight = inFlightForward(input.transmissionId);
  if (inFlight && payloadEventId(inFlight.rawBody) === input.eventId) {
    inFlight.verdict = stamp;
    return true;
  }
  const db = await getDb();
  const result = await db.execute({
    sql: `UPDATE webhook_events
             SET handler_verification = ?, handler_verification_at = ?,
                 handler_verification_reason = ?
           WHERE (id = ? OR payload_event_id = ?)
             AND EXISTS (SELECT 1 FROM json_each(webhook_events.attempts)
                          WHERE json_extract(value, '$.transmissionId') = ?)`,
    args: [
      stamp.state,
      stamp.at,
      stamp.reason,
      input.eventId,
      input.eventId,
      input.transmissionId,
    ],
  });
  return result.rowsAffected > 0;
}

/**
 * Note that the developer's handler fetched the signing certificate just
 * now (`GET /v1/notifications/certs/{id}` over HTTP). Per database, like
 * every other fact the first-session card reads, and cleared by a reset
 * (resetAllPayPalEmulatorData in lib/sync-store.ts).
 */
export async function recordWebhookCertFetch(): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO paypal_emulator_config (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`,
    args: [WEBHOOK_CERT_FETCHED_KEY, nowIso()],
  });
}

/** When the handler last fetched the signing certificate, or null. */
export async function readWebhookCertFetchedAt(): Promise<string | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT value FROM paypal_emulator_config WHERE key = ? LIMIT 1`,
    args: [WEBHOOK_CERT_FETCHED_KEY],
  });
  const value = result.rows[0]?.value;
  return typeof value === "string" ? value : null;
}

/**
 * Whether the handler has verified a real delivery, by postback or by the
 * certificate: the first-session card's verify tick. Real means the rows
 * hasAcceptedRealDelivery counts: no seeded MOCK-RCV-* sample and no Test
 * Lab fault case, whose FAILURE is the correct answer rather than news.
 */
export async function hasHandlerVerifiedDelivery(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT 1 FROM webhook_events
           WHERE handler_verification IN ('verified', 'self-verified')
             AND id NOT LIKE ? ${LIKE_ESCAPE}
             AND fault_case IS NULL
           LIMIT 1`,
    args: [likeStartsWith(MOCK_EVENT_ID_PREFIX)],
  });
  return result.rows.length > 0;
}

/**
 * The most recent stamp on a real delivery (no sample, no Test Lab fault
 * case, as hasHandlerVerifiedDelivery), or null for none.
 */
export async function latestHandlerVerification(): Promise<HandlerVerificationState | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT handler_verification FROM webhook_events
           WHERE handler_verification IS NOT NULL
             AND id NOT LIKE ? ${LIKE_ESCAPE}
             AND fault_case IS NULL
           ORDER BY handler_verification_at DESC
           LIMIT 1`,
    args: [likeStartsWith(MOCK_EVENT_ID_PREFIX)],
  });
  const stored = String(result.rows[0]?.handler_verification ?? "");
  return HANDLER_VERIFICATION_STATES.find((state) => state === stored) ?? null;
}

/**
 * Record what processing this event came to. Separate from forwarding on
 * purpose: an event can be processed but never forwarded (no
 * PAYPAL_EMULATOR_FORWARD_URL), or forwarded but never processed (PayPal Emulator only acts on
 * events PayPal confirmed, or that it fetched itself).
 *
 * Always writes an explicit true/false, with the reason beside a false one.
 * NULL is reserved for rows written before this was tracked at all.
 */
export async function setProcessed(
  id: string,
  record: ProcessRecord,
): Promise<void> {
  const db = await getDb();
  const reason: ProcessedReason | null =
    record.outcome === "applied"
      ? null
      : record.outcome === "failed"
        ? "failed"
        : record.reason;
  await db.execute({
    sql: `UPDATE webhook_events SET processed_state = ?, processed_reason = ? WHERE id = ?`,
    args: [record.outcome === "applied" ? 1 : 0, reason, id],
  });
}

/**
 * How many stored deliveries the forward policy REJECTED and never sent (i.e.
 * the bypass did not override them). Deliveries merely held for verification
 * are counted by countPendingVerification instead — they were not rejected,
 * and reporting them as such would misdescribe a temporary state.
 */
export async function countBlockedEvents(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT COUNT(*) AS count FROM webhook_events
      WHERE forward_block_reason IS NOT NULL
        AND attempts = '[]'
        AND verification != 'verification-pending'`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Find every stored delivery for a PayPal EVENT id — the id inside the body,
 * which is the identifier PayPal documents as the deduplication key and the
 * only one that is stable across delivery attempts. (The transmission id in
 * the header identifies one ATTEMPT; PayPal does not document it as stable
 * across retries, so nothing here depends on it being either way.)
 *
 * Returns ALL matches (oldest first) rather than the first: several rows can
 * legitimately share an event id — a settled row plus an imposter wearing the
 * same id — and only the caller holds the raw bytes that tell which one an
 * incoming redelivery belongs to. Returning just the oldest would let an
 * earlier row shadow the one the redelivery actually matches.
 *
 * The match is by index except for legacy rows (see payloadIdMatch), and is
 * then confirmed by parsing, so an event that merely MENTIONS the id
 * somewhere in its payload is not mistaken for the event itself.
 */
export async function findEventsByPayloadId(
  eventId: string,
): Promise<ReceivedEvent[]> {
  if (!eventId) return [];
  const db = await getDb();
  const match = payloadIdMatch(eventId);
  const result = await db.execute({
    sql: `SELECT * FROM webhook_events
           WHERE ${match.sql}
           ORDER BY received_at ASC`,
    args: match.args,
  });
  const matches: ReceivedEvent[] = [];
  for (const row of result.rows) {
    const event = rowToEvent(row);
    if (event.id === eventId) {
      matches.push(event);
      continue;
    }
    try {
      const body = JSON.parse(event.rawBody) as { id?: unknown };
      if (typeof body.id === "string" && body.id === eventId) {
        matches.push(event);
      }
    } catch {
      // Unparseable body can't be the event we're looking for.
    }
  }
  return matches;
}

/**
 * The PAYMENT.SALE.* deliveries that make up one subscription's payment
 * history: the sales it was billed for, plus the refunds and reversals of
 * those sales.
 *
 * This IS the emulator's sales ledger, and deliberately so — a subscription
 * payment exists offline exactly when an event said it did, so a second table
 * of sales could only drift from the stream the developer's handler received.
 * Sales are matched on `billing_agreement_id` (stored at insert time in
 * related_subscription_id, the same column the Customers page joins on); a
 * v1 refund carries no subscription id at all — only the `sale_id` it
 * reversed, exactly like production — so the refunds are matched against the
 * sale ids the first half found.
 *
 * Oldest first: a payment history reads forwards, and the running refund
 * total per sale has to accumulate in delivery order.
 *
 * A delivery whose signature FAILED is not part of it. PayPal Emulator never acts on
 * a payload it could not authenticate, and the Test Lab's tampered-body and
 * invalid-signature cases (#359) store exactly that: a forged sale must not
 * become a payment the subscription's transactions list reports.
 */
export async function getSubscriptionSaleDeliveries(
  subscriptionId: string,
): Promise<Array<{ type: string; rawBody: string; receivedAt: string }>> {
  if (!subscriptionId) return [];
  const db = await getDb();
  const result = await db.execute({
    sql: `WITH sales AS (
            SELECT resource_id FROM webhook_events
             WHERE type = ? AND related_subscription_id = ?
               AND verification != 'failed'
          )
          SELECT type, raw_body, received_at FROM webhook_events
           WHERE verification != 'failed'
             AND ((type = ? AND related_subscription_id = ?)
              OR (type IN (?, ?)
                  AND json_extract(raw_body, '$.resource.sale_id')
                      IN (SELECT resource_id FROM sales)))
           ORDER BY received_at ASC`,
    args: [
      WEBHOOK_EVENTS.SALE_COMPLETED,
      subscriptionId,
      WEBHOOK_EVENTS.SALE_COMPLETED,
      subscriptionId,
      WEBHOOK_EVENTS.SALE_REFUNDED,
      WEBHOOK_EVENTS.SALE_REVERSED,
    ],
  });
  return result.rows.map((row) => ({
    type: String(row.type),
    rawBody: String(row.raw_body),
    receivedAt: String(row.received_at),
  }));
}

/**
 * The sales half of {@link getSubscriptionSaleDeliveries}, for many
 * subscriptions in one query: every PAYMENT.SALE.COMPLETED delivered for any
 * of them, reduced to what dates a sale. The Subscriptions page reads its
 * whole visible page with this rather than one ledger read per row, and the
 * customer timeline reads a customer's subscriptions the same way.
 *
 * Same rows and the same rule as the ledger (a delivery whose signature
 * failed is no payment), so a date read from here cannot disagree with
 * `GET …/transactions`. `createTime` is the sale's own `create_time`, or
 * null when the body carries none; `saleTimeOf` (lib/emulator/sales.ts)
 * turns the pair into the sale's time exactly as the ledger does.
 */
export async function getSaleCompletedTimes(
  subscriptionIds: readonly string[],
): Promise<
  Array<{
    subscriptionId: string;
    saleId: string;
    createTime: string | null;
    receivedAt: string;
  }>
> {
  if (subscriptionIds.length === 0) return [];
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT related_subscription_id, resource_id,
                 json_extract(raw_body, '$.resource.create_time') AS create_time,
                 received_at
            FROM webhook_events
           WHERE type = ? AND verification != 'failed'
             AND related_subscription_id IN (${subscriptionIds.map(() => "?").join(", ")})
           ORDER BY received_at ASC`,
    args: [WEBHOOK_EVENTS.SALE_COMPLETED, ...subscriptionIds],
  });
  return result.rows.map((row) => ({
    subscriptionId: String(row.related_subscription_id),
    saleId: String(row.resource_id ?? ""),
    createTime: typeof row.create_time === "string" ? row.create_time : null,
    receivedAt: String(row.received_at),
  }));
}

/**
 * Resolve a delivery that was held awaiting verification, ONCE.
 *
 * The `WHERE ... AND verification = 'verification-pending'` is the whole
 * point: two concurrent redeliveries of the same event both verify with
 * PayPal, and both then try to promote the row. SQLite settles it — only the
 * caller whose UPDATE reports a changed row gets `true` and goes on to
 * process the event, so PayPal Emulator applies it exactly once. Forwarding is per
 * attempt, not per promotion: every verified attempt, the loser of this
 * UPDATE included, is relayed to the app (see redelivery in
 * lib/webhook-ingest.ts), as PayPal would have delivered each of them.
 *
 * `headers` replaces the stored ones when given: for a PayPal REDELIVERY the
 * attempt that verified carries its own transmission id, time and signature,
 * and those are the headers a later re-forward must send if the developer's
 * handler is to verify it against PayPal itself.
 *
 * "unverified" is a settlement too: when PayPal REJECTS the verification
 * request itself (400/422 — see WebhookSignatureCheck), the question can never
 * be answered and holding the row would leave it stuck forever. It settles as
 * terminally unverified — blocked, never as failed, because PayPal returned
 * no verdict on the signature.
 */
export async function resolvePendingVerification(
  id: string,
  next: {
    verification: Extract<
      EventVerification,
      "verified" | "failed" | "unverified"
    >;
    blockReason: ForwardBlockReason | null;
    headers?: Record<string, string>;
  },
): Promise<boolean> {
  const db = await getDb();
  // RETURNING the receipt time: a settled verdict is counted in the bucket
  // of the moment the delivery arrived (#353), so the Webhooks list a health
  // count links to, filtered on received_at, holds exactly what it counted.
  const result = next.headers
    ? await db.execute({
        sql: `UPDATE webhook_events
                 SET verification = ?, forward_block_reason = ?, headers = ?
               WHERE id = ? AND verification = 'verification-pending'
           RETURNING received_at`,
        args: [
          next.verification,
          next.blockReason,
          JSON.stringify(next.headers),
          id,
        ],
      })
    : await db.execute({
        sql: `UPDATE webhook_events
                 SET verification = ?, forward_block_reason = ?
               WHERE id = ? AND verification = 'verification-pending'
           RETURNING received_at`,
        args: [next.verification, next.blockReason, id],
      });
  const settled = result.rows[0];
  if (!settled) return false;
  if (!isMockEvent({ id })) {
    await recordHealthSamples(
      deliveryHealthSamples({
        verification: next.verification,
        blocked: next.blockReason !== null,
        receivedAt: String(settled.received_at),
      }),
    );
  }
  return true;
}

/** How many stored deliveries are still waiting on a verification answer. */
export async function countPendingVerification(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT COUNT(*) AS count FROM webhook_events
      WHERE verification = 'verification-pending'`,
  );
  return Number(result.rows[0]?.count ?? 0);
}
