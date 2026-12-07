/**
 * The emulator's wire format: id minting, HATEOAS links, PayPal's error
 * envelopes, and ONE BUILDER PER PAYPAL OBJECT (order, capture,
 * authorization, refund, subscription, plan, product, dispute, sale, webhook
 * endpoint, event envelope).
 *
 * Everything the emulator puts on the wire is shaped here, so a resource has
 * exactly one definition no matter which side emits it: the REST handlers
 * (lib/emulator/handlers/*), the webhook engine (lib/emulator/events.ts) and
 * the seeded fixtures (lib/sample-events.ts) all call these.
 *
 * The shapes are copied from real PayPal responses on purpose. An integration
 * that reads `purchase_units[0].payments.captures[0]`, branches on
 * `details[0].issue`, or follows a link offline must find the same fields,
 * with the same values, when it runs against sandbox — otherwise the emulator
 * teaches an integration that production breaks.
 */

import { randomInt } from "node:crypto";
import { getMockPublicUrl } from "@/lib/env";
import {
  roundMinorUnits,
  type Money as PayPalEmulatorMoney,
} from "@/lib/money";
import {
  canPatchSubscription,
  canSubscriptionAction,
} from "@/lib/subscription-status";
import type {
  Invoice,
  PayoutBatch,
  PayoutItem,
  SubscriptionStatus,
  VaultToken,
  WebhookEventType,
} from "@/types";

export interface EmulatorResponse {
  status: number;
  /**
   * The response body: a JSON-serialisable value, a string, or BYTES.
   *
   * A `Uint8Array` (or a `string` that is not JSON) is streamed through
   * verbatim by /api/mock, and only when the handler also declared its own
   * `content-type` below — that header is what says "this is not JSON".
   * Invoicing's `generate-qr-code` answers `image/png` that way, and the
   * webhook signing certificate answers PEM text.
   */
  body: unknown;
  /** Extra response headers (e.g. Retry-After on a simulated 429). */
  headers?: Record<string, string>;
}

/**
 * A parsed JSON request body, exactly as it arrives on the wire: an object
 * whose values are still unknown. Every handler module reads its request
 * through this, and narrows a nested field with `asObject` before reading it.
 */
export type Json = Record<string, unknown>;

export function asObject(value: unknown): Json {
  return value && typeof value === "object" ? (value as Json) : {};
}

/**
 * A request field as the string it is supposed to be, or `""` when it is
 * anything else. Every handler reads a caller-supplied string this way: a
 * number or an object where a signature header belongs is not a value to
 * branch on, and `""` fails every check it is fed to.
 */
export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
/** Lowercase base 36, the alphabet of the `req-` and `WH-MOCK-` id suffixes. */
export const BASE36_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * `length` characters drawn from `alphabet` by the CSPRNG. These ids only
 * name fake resources, but an order id doubles as the approval token in
 * PayPal's flow, so `Math.random` is the wrong source for them (#1484).
 */
export function randomId(length: number, alphabet = ID_CHARS): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[randomInt(alphabet.length)];
  }
  return out;
}

/**
 * PayPal stamps every error with a debug id and asks for it in support
 * tickets. The emulator's are `mock-` prefixed, so one glance at a log line
 * says which side answered.
 */
export function debugId(): string {
  return `mock-${randomId(12)}`;
}

export function selfLink(href: string, rel = "self", method = "GET") {
  return { href, rel, method };
}

/** PayPal's cross-API error reference — every `name` and `issue` below. */
const ERROR_DOCS = "https://developer.paypal.com/api/rest/responses/";

/**
 * How PayPal decorates the `information_link` on an error envelope — its own
 * inconsistency, mapped by two credentialed runs of the contract suite
 * (issue #218). The split is by API FAMILY, not by status, apart from
 * Payments v2, which splits by ROUTE (#732):
 *
 *   • `encType` — Orders v2's `400 INVALID_REQUEST`, and everything
 *     Payments v2's authorization capture refuses with a body: its 400
 *     (`invoice_id: []`, `final_capture: "notbool"`) and its 422s
 *     (`AUTHORIZATION_ALREADY_CAPTURED`, `AUTHORIZATION_VOIDED`), #732. It
 *     carries `"encType": "application/json"` and no `method`.
 *   • `method`  — everything else PayPal answered. Orders v2's own 404 and
 *     422, and EVERY v1 error including the 400s from
 *     `POST /v1/catalogs/products`, `POST /v1/billing/plans` and
 *     `POST /v1/billing/subscriptions`, carry `"method": "GET"`.
 *   • `none`    — the gateway's own 401 `AUTHENTICATION_FAILURE`, which
 *     never reaches the REST layer, carries neither, and so does the rest
 *     of Payments v2 (#732): the capture refund's 400 (`amount.value:
 *     "BOGUS"`, an over-long `invoice_id` or `note_to_payer`, an amount
 *     with no `currency_code`) and its 422s (`REFUND_AMOUNT_EXCEEDED`,
 *     `CANNOT_BE_ZERO_OR_NEGATIVE`, `CAPTURE_FULLY_REFUNDED`), the void's
 *     422s (`PREVIOUSLY_CAPTURED`, and `PREVIOUSLY_VOIDED`, which the
 *     emulator still sends as `AUTHORIZATION_VOIDED` until #769), and the
 *     family's 404 on every route.
 *
 * `ROUTE_DECORATION` in lib/emulator/openapi/index.ts carries all six
 * Payments v2 routes: the two gated schema 400s, the router's unmeasured
 * wrong-top-level-body 400 on the void, and the three GET rows that complete
 * the map but cannot receive body refusals because `readBody` in
 * app/api/mock/[...path]/route.ts drops a GET body before the router runs.
 * The void uses the same route rule as its measured 404s and 422s.
 * lib/emulator/handlers/payments.ts sends its 404s and 422s with that
 * decoration. `MOCK_ROUTE_DECORATION` in lib/emulator/failures.ts does the
 * 422 and linked non-400 envelopes. `find-eligible-methods` is ungated: its
 * handler-owned `INVALID_REQUEST` 400s and its 422s keep the `method`
 * default, which its probe did not compare; its measured `VALIDATION_ERROR`
 * 400 carries a bare `information_link` and no `links` array (#619).
 * Each Payments v2 422 above was measured credentialed on 2026-10-02 on a
 * card order sandbox created for the probe; the authorization capture's
 * `AUTHORIZATION_DENIED` (#691) and the refund's
 * `CAPTURE_STATUS_NOT_COMPLETED` were not, and take their route's decoration
 * by inference.
 *
 * The rule above is by family because #218 probed missing and out-of-range
 * fields. It does NOT hold for a request whose BODY failed deserialisation:
 * PayPal answers those with `links: []` and no information_link at all,
 * measured in #264 on two endpoints of Subscriptions v1,
 * `POST /v1/billing/subscriptions/{id}/capture` with `amount` sent as a
 * string and `POST /v1/billing/plans` with `billing_cycles` sent as a
 * string. One family, so "by family" is not the axis: what the two share is
 * the LAYER that answered, and the corroboration is that neither reached
 * path-parameter validation (the malformed `subscription_id` detail every
 * other answer to the same request carries is absent). Orders v2 keeps its
 * link on both deserializer refusals measured there (a patch member that is
 * not an object, #318; a structure where a string belongs, #662).
 *
 * A refusal from PayPal's validator rather than its deserializer keeps the
 * link: `POST /v1/billing/subscriptions` with `plan_id: 123` answered
 * `/plan_id INVALID_PARAMETER_SYNTAX` WITH `information_link` (#264,
 * measured). #264 read that as a wrong-typed scalar; #313 measured
 * `plan_id: "123"` answering the same: sandbox reads a number into a
 * string field as its text, so that refusal is the id's own format rule
 * and never a type refusal at all (see `declaredString` in
 * lib/emulator/openapi/schema.ts). So sandbox's discriminator is the layer:
 * a structure given a non-structure, or the reverse, fails the
 * deserializer. #662 measured the reverse direction: an array or object
 * where a string belongs answers `MALFORMED_REQUEST_JSON` with `links: []`
 * on the v1 families (Catalog Products, Subscriptions, Webhooks), and with
 * the link KEPT on Orders v2 and Payments v2, so on those two the layer
 * does not decide the link. #732 measured the same of a boolean field: a
 * structure, a fraction or a string no boolean is read from
 * (`quantity_supported: "notbool"`) is refused alone, with `links: []` on
 * Subscriptions v1 and the link kept on Orders v2 and Payments v2.
 *
 * Both are now answered as measured: `misplacedValue` in
 * lib/emulator/openapi/schema.ts finds them before the walker runs, and
 * `deserializerRefusal` in lib/emulator/openapi/index.ts sends a v1
 * family's answer with no link. The same direction on an `integer` or
 * `number` field (`total_cycles: []`) is unmeasured and left to the walker,
 * whose scalar cases push `INVALID_PARAMETER_SYNTAX` with the family's
 * link; `MisplacedValue` names that boundary. The first direction is not
 * answered as measured either: the walker's `object` and `array` cases push
 * `INVALID_PARAMETER_SYNTAX` for a value that is not one, and `detail()`
 * does not carry which case produced it, so the class is known where it is
 * detected and dropped before the envelope is built. The emulator
 * therefore still decorates those, which is the `links` and `keyPaths`
 * drift recorded on the string-amount step in
 * tests/contract/support/scenarios.ts. Closing it means threading that
 * class from those two cases the way #662 threads its own, not inventing
 * a discriminator.
 *
 * The body ITSELF in the wrong JSON type (`"x"`, `1`, `[]` where the request
 * is an object, `{}` where a JSON Patch array belongs) is the same layer,
 * measured in #707 on the same families with the same split: `links: []`
 * on the v1 families, the link kept on Orders v2 and Payments v2.
 * `MistypedBody` in lib/emulator/openapi/schema.ts carries that class to
 * the same envelope.
 *
 * Named rather than inlined so a reader of any one envelope can see that the
 * difference is PayPal's and not this emulator's.
 */
export type LinkDecoration = "method" | "encType" | "none";

/**
 * The `information_link` PayPal attaches to an error body. Real responses
 * point at the per-API anchor for the issue; the emulator points at the
 * shared error reference, which documents the same names.
 */
export function informationLink(
  issue: string,
  decoration: LinkDecoration = "method",
) {
  return {
    href: `${ERROR_DOCS}#error-${issue}`,
    rel: "information_link",
    ...(decoration === "method" ? { method: "GET" } : {}),
    ...(decoration === "encType" ? { encType: "application/json" } : {}),
  };
}

/**
 * PayPal-shaped 404. `message` says which id was wrong (more useful than
 * PayPal's generic sentence); `details[].issue` carries the machine-readable
 * INVALID_RESOURCE_ID an integration actually branches on, with PayPal's own
 * wording when an id names nothing. `decoration` is the family's (see
 * `LinkDecoration`): Payments v2 sends `none`.
 */
export function notFound(
  message: string,
  decoration: LinkDecoration = "method",
): EmulatorResponse {
  return {
    status: 404,
    body: {
      name: "RESOURCE_NOT_FOUND",
      message,
      debug_id: debugId(),
      details: [
        {
          issue: "INVALID_RESOURCE_ID",
          description:
            "Specified resource ID does not exist. Please check the resource ID and try again.",
        },
      ],
      links: [informationLink("INVALID_RESOURCE_ID", decoration)],
    },
  };
}

/**
 * The 404 the LEGACY v1 gateway answers, which is what Webhooks v1 sends for
 * an endpoint or event id it does not hold — observed on sandbox in the first
 * credentialed contract run (issue #218 B.2):
 *
 *   { "name": "INVALID_RESOURCE_ID", "message": "Resource id is invalid",
 *     "debug_id": …, "information_link": …, "details": [], "links": [] }
 *
 * Three things differ from `notFound` above, and all three matter to a client:
 * the ISSUE name is the envelope `name` (there is no `RESOURCE_NOT_FOUND`
 * wrapper), `information_link` is a bare STRING rather than a member of
 * `links[]`, and `details[]` is present but EMPTY — so a handler that reads
 * `details[0].issue` finds nothing and has to branch on `name`.
 *
 * The message is PayPal's, verbatim: unlike `notFound`, this envelope does
 * not name the id that was wrong, and inventing a better sentence here would
 * be inventing a shape.
 */
export function legacyNotFound(): EmulatorResponse {
  return legacyRefusal(404, "INVALID_RESOURCE_ID", "Resource id is invalid");
}

/**
 * One `details[]` entry of the legacy envelope, as sandbox writes it on a
 * Webhooks v1 VALIDATION_ERROR: the `issue` is PROSE ("Not a valid webhook
 * URL"), the `field` is a property path without a slash (`url`,
 * `event_types[0].name`), and there is no `description` (#692).
 */
export interface LegacyDetail {
  field: string;
  location: "body";
  issue: string;
}

/**
 * The same LEGACY v1 envelope at another status, for a Webhooks v1 refusal
 * that carries its own name.
 *
 * MEASURED on sandbox, three codes on `PATCH /v1/notifications/webhooks/{id}`:
 *
 *   • `400 WEBHOOK_PATCH_REQUEST_NO_CHANGE` for an empty patch array, where
 *     the same body is a `204 No Content` on the plan, subscription and
 *     product patches (#418, credentialed, three probe rounds; that probe
 *     recorded the status and the code), and for a patch whose result is
 *     what is already stored (#692).
 *   • `400 INVALID_WEBHOOK_PATCH_REQUEST` for a patch `path` that is a
 *     scalar, `null` or absent (#613, credentialed, 2026-10-01, three probe
 *     rounds, the same answer every round), message
 *     "The patch request is malformed", and for every other member that
 *     cannot be applied, such as a `replace` of `/nope` (#692).
 *   • `400 VALIDATION_ERROR`, message "Invalid data provided", for a
 *     patched url or event type list sandbox will not store (#692,
 *     credentialed, 2026-10-02, three probe rounds). The only one of the
 *     three whose `details[]` is not empty: see `LegacyDetail`.
 *
 * The ENVELOPE was an inference from this family's own 404 (#218 B.2) when
 * #418 landed, and #613's probe observed it for the two older codes: the
 * code is the `name`, `details[]` is present and empty, `information_link`
 * is a bare string, and `links[]` is empty. So a client branches on `name`
 * here, not on `details[].issue`. VALIDATION_ERROR (#692) is the same
 * envelope with a non-empty `details[]`: a client still branches on
 * `name`, then reads `details[].field` and the prose beside it, never an
 * issue code, because sandbox sends none.
 *
 * The MESSAGE is the caller's. The no-change one is PayPal Emulator's, written before
 * sandbox's ("No change in webhook") was recorded, and says what to do next;
 * the other two are sandbox's, verbatim.
 */
export function legacyRefusal(
  status: number,
  name: string,
  message: string,
  details: readonly LegacyDetail[] = [],
): EmulatorResponse {
  return {
    status,
    body: {
      name,
      message,
      debug_id: debugId(),
      information_link: informationLink(name).href,
      details,
      links: [],
    },
  };
}

/**
 * One failing business rule, in PayPal's `details[]` shape. `field` and
 * `location` are carried when the failure is attributable to one input
 * (PayPal sends them for those, and omits them for state-machine refusals
 * like ORDER_ALREADY_CAPTURED). `value` is the offending input as a string,
 * carried only where PayPal was measured echoing it (#612): sandbox sends
 * `"42"` for a numeric patch `path`, so the caller stringifies.
 */
export interface UnprocessableDetail {
  field?: string;
  value?: string;
  location?: "body" | "path" | "query";
  issue: string;
  description: string;
}

/**
 * PayPal-shaped 422 carrying EVERY failing rule, with one `information_link`
 * per issue — how PayPal answers an order whose breakdown and whose item
 * totals are both wrong. An emulator that reported one at a time would make
 * an integration round-trip once per line of its cart. `decoration` is the
 * family's, or on Payments v2 the route's (see `LinkDecoration`).
 */
export function unprocessableAll(
  details: UnprocessableDetail[],
  decoration: LinkDecoration = "method",
): EmulatorResponse {
  return {
    status: 422,
    body: {
      name: "UNPROCESSABLE_ENTITY",
      details: details.map((detail) => ({
        ...(detail.field ? { field: detail.field } : {}),
        ...(detail.value === undefined ? {} : { value: detail.value }),
        ...(detail.location ? { location: detail.location } : {}),
        issue: detail.issue,
        description: detail.description,
      })),
      message:
        "The requested action could not be performed, semantically incorrect, or failed business validation.",
      debug_id: debugId(),
      links: details.map((detail) => informationLink(detail.issue, decoration)),
    },
  };
}

/** The single-issue 422: a state-machine refusal, or one bad input. */
export function unprocessable(
  issue: string,
  description: string,
  attribution: Omit<UnprocessableDetail, "issue" | "description"> = {},
  decoration: LinkDecoration = "method",
): EmulatorResponse {
  return unprocessableAll([{ ...attribution, issue, description }], decoration);
}

/**
 * Why a simulated failure happened, appended to PayPal's own wording. Three
 * things produce these two responses — a magic amount, PayPal's
 * `PayPal-Mock-Response` header, and the global chaos settings — and a
 * developer staring at a 429 needs to know which one it was.
 */
const SIMULATED_RATE_LIMIT =
  "(Simulated: an amount ending .29, or PayPal-Mock-Response " +
  "RATE_LIMIT_REACHED: retry with backoff; the retry will succeed.)";

const SIMULATED_SERVER_ERROR =
  "(Simulated: an amount ending .59, or PayPal-Mock-Response " +
  "INTERNAL_SERVER_ERROR: retry; the retry will succeed.)";

/**
 * PayPal-shaped 429, including the Retry-After header real PayPal sends.
 * Chaos passes its own `retryAfter` and `reason`; the magic amount and the
 * mock header share the defaults, which is what makes those two triggers
 * byte-identical.
 */
export function rateLimited(
  options: { retryAfter?: number; reason?: string } = {},
): EmulatorResponse {
  return {
    status: 429,
    headers: { "Retry-After": String(options.retryAfter ?? 1) },
    body: {
      name: "RATE_LIMIT_REACHED",
      message: `Too many requests. Blocked due to rate limiting. ${
        options.reason ?? SIMULATED_RATE_LIMIT
      }`,
      debug_id: debugId(),
    },
  };
}

/** PayPal-shaped 500. */
export function serverError(reason?: string): EmulatorResponse {
  return {
    status: 500,
    body: {
      name: "INTERNAL_SERVER_ERROR",
      message: `An internal server error has occurred. ${
        reason ?? SIMULATED_SERVER_ERROR
      }`,
      debug_id: debugId(),
    },
  };
}

// ─── Resource builders ───────────────────────────────────────────────────────
//
// One builder per PayPal object, shared by the API handlers
// (lib/emulator/handlers/*), the webhook engine (lib/emulator/events.ts) and
// the seeded fixtures (lib/sample-events.ts). A shape written down twice is a
// shape that drifts: the emulator used to send a capture WITH a fee breakdown
// in the webhook and WITHOUT one in the 201 that created it, and a
// PAYMENT.CAPTURE.REFUNDED event whose resource was a capture rather than a
// refund. Defining each object once removes the possibility.
//
// Every field set below is copied from PayPal's own reference or from the
// webhook callback samples in its OpenAPI specifications; each builder names
// the document it came from.

// ─── The merchant every emulated resource belongs to ─────────────────────────
//
// Real PayPal copies these out of the account behind the credentials: the
// payee on every purchase unit, the invoicer on every invoice, the payee a
// plan is billed to. Offline there is no account, so PayPal Emulator has ONE stand-in
// merchant, stated here rather than in each builder — an integration that
// reads `purchase_units[0].payee.merchant_id` offline must find the same
// value on every read, exactly as a real account id is stable.

/** The merchant's email — what PayPal reports as `payee.email_address`. */
export const MERCHANT_EMAIL = "merchant@business.example.com";

/** The account's display name, as an invoice's `invoicer` carries it. */
export const MERCHANT_BUSINESS_NAME = "PayPal Emulator Merchant";

/**
 * The merchant's PayPal account id. Thirteen characters of PayPal's own
 * account-id alphabet — `^[2-9A-HJ-NP-Z]{13}$`, which excludes the four
 * characters a human misreads (0/O, 1/I); see `account_id` in
 * lib/emulator/openapi/specs/checkout_orders_v2.json. Fixed rather than
 * derived so it survives a database reset, and readable so nobody mistakes
 * it for a real account.
 */
export const MERCHANT_ID = "STUDMERCHANT2";

/**
 * The account a payment goes to, as `payee` reports it on a purchase unit,
 * a capture read and (as `payer`) a refund read. The emulator has one
 * merchant, so a `payee` the caller named on the purchase unit wins on the
 * fields it set and the account's own id fills the rest: offline there is
 * no second account whose merchant id could be looked up (issue #218 C).
 */
export function payeeOf(
  named?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    email_address: MERCHANT_EMAIL,
    merchant_id: MERCHANT_ID,
    ...named,
  };
}

/**
 * The merchant's contact number, in PayPal's `phone` shape — what a
 * `GET /v1/billing/plans` element carries as
 * `payee.display_data.business_phone`.
 *
 * A reserved fictional number (Ofcom's 020 7946 09xx range) for the same
 * reason the emails are `example.com` addresses: it can never reach anyone.
 * `tests/unit/contract-redaction.test.ts` plants THIS constant (it imports
 * it) in the plan body it asserts on, so the emulator produces the shape that
 * leaked in the first credentialed contract run and the gate is pinned
 * against the same bytes — neither side can drift from the other (issue
 * #218 A).
 */
export const MERCHANT_PHONE = {
  country_code: "44",
  national_number: "2079460958",
} as const;

/** PayPal's money shape: a three-letter code and a two-decimal string. */
export interface Money {
  currency_code: string;
  value: string;
}

export interface Link {
  href: string;
  rel: string;
  method: string;
}

export function money(amount: number, currency: string): Money {
  return { currency_code: currency, value: amount.toFixed(2) };
}

/**
 * PayPal's standard US rate for an online transaction — 2.9% + $0.30 — used
 * for every `paypal_fee` the emulator reports. A merchant's real rate depends
 * on their account, so the number is illustrative; what matters on the wire is
 * that `gross_amount - paypal_fee = net_amount` holds, because that is the
 * arithmetic an integration reconciles against.
 */
export function paypalFee(amount: number): number {
  return roundMinorUnits(amount * 0.029 + 0.3);
}

// ─── Deterministic ids ───────────────────────────────────────────────────────
//
// Real PayPal mints opaque ids. The emulator mints DERIVED ones, so the id in
// a capture response, the id in the webhook payload and the id the refund
// endpoint accepts all agree — and so a link it emits can be resolved back to
// the row that answers it with no extra storage.

/**
 * Derive the capture id for an emulator order (ORD-X → CAP-X). Real PayPal
 * capture webhooks carry the CAPTURE id in `resource.id`, not the order id, so
 * the emulator must too or a handler built offline breaks on sandbox.
 * Non-emulator ids (a synced transaction id IS a capture id) pass through.
 *
 * `sequence` numbers the captures of one authorization, which may take
 * several (#848): the first keeps CAP-X, so every single-capture flow names
 * its capture as it always has, and each later one is CAP-X-2, CAP-X-3, so
 * no two captures share an id.
 */
export function captureIdFor(orderId: string, sequence = 1): string {
  if (!orderId.startsWith("ORD-")) return orderId;
  const first = `CAP-${orderId.slice(4)}`;
  return sequence === 1 ? first : `${first}-${sequence}`;
}

/** Deterministic authorization id (ORD-X → AUTH-X), mirroring captureIdFor. */
export function authorizationIdFor(orderId: string): string {
  return orderId.startsWith("ORD-") ? `AUTH-${orderId.slice(4)}` : orderId;
}

/** CAP-X or CAP-X-n, the two shapes captureIdFor mints. */
const CAPTURE_ID = /^CAP-([A-Z0-9]+)(?:-[1-9][0-9]*)?$/;

/**
 * The order behind a capture id, or null when the id names no capture.
 *
 * Only a CAP- id resolves. A bare ORDER id does not: real PayPal 404s
 * `POST /v2/payments/captures/{order_id}/refund`, and an emulator that
 * accepted it taught the single most common Payments v2 mistake as valid.
 */
export function orderIdForCapture(captureId: string): string | null {
  const match = CAPTURE_ID.exec(captureId);
  return match ? `ORD-${match[1]}` : null;
}

/** The order behind an authorization id, or null. Same rule as captures. */
export function orderIdForAuthorization(
  authorizationId: string,
): string | null {
  return authorizationId.startsWith("AUTH-")
    ? `ORD-${authorizationId.slice(5)}`
    : null;
}

/**
 * True when an id that arrived on the buyer-approval return is one the
 * EMULATOR minted — the only question this answers, and the reason it is
 * named for the approval flow rather than for emulator ids in general.
 *
 * What can land on /approve is an order id (`ORD-`), one of the ids derived
 * from it (`CAP-`, `AUTH-`, `REF-`), or a journey subscription (`I-JRNY…`).
 * Those are the prefixes tested here. The emulator mints plenty of others —
 * `PP-D-`, `PAYOUT-`, `INV2-`, `SETUP-`/`VT-`, `P-`/`PROD-`,
 * `WH-MOCK-EP-` — and none of them can be the subject of an approval
 * return, so a broader claim would only invite a caller this cannot serve.
 * Real PayPal mints opaque ids carrying none of these prefixes, which is
 * what makes the test decisive (lib/approval-return.ts).
 *
 * Note the one approval shape it cannot claim: a plain subscription id
 * (`I-` + 12 characters) is minted the same way by both sides, so it is
 * deliberately absent. The classifier separates those by query shape instead
 * — in sandbox mode only real PayPal returns a subscription via
 * `subscription_id` (offline sends it too, but is never classified).
 */
export function isEmulatorApprovalId(id: string): boolean {
  return (
    id.startsWith("ORD-") ||
    id.startsWith("CAP-") ||
    id.startsWith("AUTH-") ||
    id.startsWith("REF-") ||
    id.startsWith("I-JRNY")
  );
}

const REFUND_ID = /^REF-([A-Z0-9]+(?:-[1-9][0-9]*)?)-(\d+)-(\d+)$/;

/**
 * The id of one refund of an emulator capture: the capture's suffix plus the
 * refunded-total window this refund closed, in cents
 * (`REF-8F3K2P-0-1000` refunded $10.00 of CAP-8F3K2P while nothing of it was
 * refunded yet, and `REF-8F3K2P-2-0-1000` the same of CAP-8F3K2P-2, an
 * authorization's second capture).
 *
 * Two properties matter. Every refund gets its OWN id — a handler that
 * de-duplicates on `resource.id` must see two partial refunds as two events,
 * which is the double-refund bug class the shared id used to hide. And the id
 * is reversible, so `GET /v2/payments/refunds/{id}` can answer from the
 * capture's stored refund total instead of a second table.
 */
export function refundIdFor(
  captureId: string,
  refundedBefore: number,
  refundedAfter: number,
): string {
  const suffix = captureId.startsWith("CAP-") ? captureId.slice(4) : captureId;
  return `REF-${suffix}-${Math.round(refundedBefore * 100)}-${Math.round(
    refundedAfter * 100,
  )}`;
}

/** Read a refund id back: which capture, which amount, which running total. */
export function parseRefundId(refundId: string): {
  captureId: string;
  amount: number;
  totalRefunded: number;
} | null {
  const match = REFUND_ID.exec(refundId);
  if (!match) return null;
  const before = Number(match[2]) / 100;
  const after = Number(match[3]) / 100;
  if (after <= before) return null;
  return {
    captureId: `CAP-${match[1]}`,
    amount: roundMinorUnits(after - before),
    totalRefunded: after,
  };
}

// ─── Payments v2: capture, authorization, refund ─────────────────────────────

/**
 * PayPal's seller-protection block, and what a shipment does to it.
 *
 * A PayPal-wallet capture is covered, but not equally for both claim types.
 * PayPal's Seller Protection program requires the payment to be marked
 * "eligible" or "partially eligible" for an Unauthorized Transaction claim,
 * and "eligible" for an Item Not Received claim, which additionally
 * requires proof of shipment or delivery. So a wallet capture with no
 * tracker covers UNAUTHORIZED_TRANSACTION only, and adding tracking
 * (POST /v2/checkout/orders/{id}/track) is what earns ELIGIBLE and Item Not
 * Received cover — the whole point of putting a tracking number on a
 * shipment before a dispute arrives.
 *
 * A CARD capture is not a PayPal-wallet payment, and the program covers
 * none of it: sandbox answers a captured card NOT_ELIGIBLE with no
 * `dispute_categories`, before a tracker and after one (#693, credentialed
 * runs on 2026-10-01 and 2026-10-02). A card dispute is the card network's
 * chargeback, which this block does not describe.
 *
 * https://www.paypal.com/us/legalhub/paypal/seller-protection
 * https://developer.paypal.com/docs/api/payments/v2/#definition-seller_protection
 */
export function sellerProtection(
  hasShipment: boolean,
  fundedByCard = false,
): {
  status: string;
  dispute_categories?: string[];
} {
  if (fundedByCard) return { status: "NOT_ELIGIBLE" };
  return hasShipment
    ? {
        status: "ELIGIBLE",
        dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"],
      }
    : {
        status: "PARTIALLY_ELIGIBLE",
        dispute_categories: ["UNAUTHORIZED_TRANSACTION"],
      };
}

/**
 * PayPal's capture statuses. A refund does not remove the capture; it moves
 * the capture's own status, which is why an order stays COMPLETED while its
 * capture reads PARTIALLY_REFUNDED or REFUNDED.
 * https://developer.paypal.com/docs/api/payments/v2/#definition-capture_status
 */
export type CaptureStatus =
  "COMPLETED" | "DECLINED" | "PENDING" | "PARTIALLY_REFUNDED" | "REFUNDED";

/**
 * Which document's capture this is. Orders v2 nests a `capture` in the
 * order's `purchase_units[].payments.captures[]`, and its schema has no
 * `supplementary_data` and no `payee`: the order around it is the parent
 * and the purchase unit names the payee. Payments v2 answers a `capture-2`
 * on its own (`GET /v2/payments/captures/{id}`, a webhook resource), which
 * adds both. Sandbox agrees with the documents: a card capture inside the
 * order carries neither, and the same capture read on its own carries both
 * (#693, measured 2026-10-01).
 *
 * `"authorization"` is the 201 of `POST /v2/payments/authorizations/{id}/
 * capture`, which the document types as a `capture-2` but sandbox answers
 * with neither field, and with no `processor_response` on an approved
 * card: the card was verified when it was authorized, and the
 * authorization carries that verdict (#691's three credentialed runs on
 * 2026-10-02, recorded on #693). So it is shaped like the capture inside
 * the order, and captureFor leaves out the approval.
 * https://developer.paypal.com/docs/api/payments/v2/#captures_get
 */
export type CaptureView = "order" | "payments" | "authorization";

export interface CaptureInput {
  captureId: string;
  /** The order this capture belongs to, when it has one. */
  orderId?: string;
  /**
   * The authorization this capture settled, for a capture of an AUTHORIZE
   * order. Sandbox links such a capture `up` to its authorization rather
   * than its order, on the 201, on `GET /v2/payments/captures/{id}` and on
   * the capture inside the order's read, and the read names it in
   * `related_ids` beside the order (measured 2026-10-29, #916). Only read
   * when the capture names an order too.
   */
  authorizationId?: string;
  status: CaptureStatus;
  amount: number;
  currency: string;
  /** Defaults to "payments", the shape a capture has on its own. */
  view?: CaptureView;
  /**
   * The account the money went to, as `payee` reports it. Sent on a
   * Payments v2 read only (see CaptureView): a webhook resource has not
   * been measured carrying one, so it is opt-in rather than the default.
   */
  payee?: Record<string, unknown>;
  /** PENDING only — PayPal's reason code (the emulator simulates ECHECK). */
  statusReason?: string;
  finalCapture?: boolean;
  /**
   * True when the capture has a shipment tracker, which is what moves
   * seller protection to ELIGIBLE — see sellerProtection above. Defaults
   * false: nothing has been shipped at the moment a capture is created.
   */
  hasShipment?: boolean;
  /** True for a card capture, which seller protection does not cover. */
  fundedByCard?: boolean;
  /**
   * The card processor's own verdict — `avs_code`, `cvv_code` and the
   * `response_code`. Present only on a card capture, approved or refused:
   * the wallet flow has no processor to report.
   * https://developer.paypal.com/docs/api/orders/v2/#definition-processor_response
   */
  processorResponse?: Record<string, string>;
  /**
   * The card network's own reference for the charge. Sandbox sends it on a
   * COMPLETED card capture and drops it once the capture is refunded (#693,
   * measured 2026-10-02), so the caller decides when it applies.
   * https://developer.paypal.com/docs/api/orders/v2/#definition-network_transaction_reference
   */
  networkTransactionReference?: { id: string; network: string };
  createTime: string;
  updateTime?: string;
}

/**
 * A capture — the object in `purchase_units[].payments.captures[]` of an
 * order (`view: "order"`), the body of `GET /v2/payments/captures/{id}` and
 * the `resource` of every PAYMENT.CAPTURE.COMPLETED / DECLINED / PENDING
 * event (`view: "payments"`), and the 201 of an authorization's capture
 * (`view: "authorization"`; see CaptureView).
 *
 * A card order's event resource (buildResourcePayload in
 * lib/emulator/events.ts) takes one card field from the stored payment
 * source, `fundedByCard`, so its seller protection agrees with the API on
 * what a dispute can claim. It carries no `processor_response` and no
 * `network_transaction_reference`: neither has been measured on a webhook,
 * so the event keeps the wallet shape there.
 *
 * Field set: https://developer.paypal.com/docs/api/payments/v2/#captures_get
 * COMPLETED / DECLINED / PENDING samples (the fee breakdown is present on a
 * declined capture and absent on a pending one — PayPal's own callback
 * examples in openapi/payments_payment_v2.json, components.callbacks).
 */
export function buildCapture(input: CaptureInput): Record<string, unknown> {
  const {
    captureId,
    orderId,
    authorizationId,
    status,
    amount,
    currency,
    view = "payments",
    payee,
    statusReason,
    finalCapture = true,
    hasShipment = false,
    fundedByCard = false,
    processorResponse,
    networkTransactionReference,
    createTime,
    updateTime = createTime,
  } = input;
  const fee = paypalFee(amount);
  const namesOrder = !!orderId && orderId !== captureId;
  const authorization = namesOrder ? authorizationId : undefined;

  const links: Link[] = [
    selfLink(`${getMockPublicUrl()}/v2/payments/captures/${captureId}`),
  ];
  // Every capture but a DECLINED one offers `refund`, a fully REFUNDED one
  // included, because that is what sandbox sends (measured 2026-10-29 for
  // #771 on the contract card): a REFUNDED capture's read, and the capture
  // inside its order's read, carry self, refund and up, and a second refund
  // is then refused 422 CAPTURE_FULLY_REFUNDED. A capture declined by
  // CCREJECT-REFUSED carries self and up alone, in the create and in its
  // read. The link names the call, not a promise that it will succeed.
  if (status !== "DECLINED") {
    links.push(
      selfLink(
        `${getMockPublicUrl()}/v2/payments/captures/${captureId}/refund`,
        "refund",
        "POST",
      ),
    );
  }
  if (authorization !== undefined) {
    links.push(
      selfLink(
        `${getMockPublicUrl()}/v2/payments/authorizations/${authorization}`,
        "up",
        "GET",
      ),
    );
  } else if (namesOrder) {
    links.push(
      selfLink(
        `${getMockPublicUrl()}/v2/checkout/orders/${orderId}`,
        "up",
        "GET",
      ),
    );
  }

  return {
    id: captureId,
    status,
    ...(statusReason ? { status_details: { reason: statusReason } } : {}),
    amount: money(amount, currency),
    final_capture: finalCapture,
    seller_protection: sellerProtection(hasShipment, fundedByCard),
    // PENDING money has not settled, so no receivable exists yet.
    ...(status === "PENDING"
      ? {}
      : {
          seller_receivable_breakdown: {
            gross_amount: money(amount, currency),
            paypal_fee: money(fee, currency),
            net_amount: money(Math.max(0, amount - fee), currency),
          },
        }),
    ...(namesOrder && view === "payments"
      ? {
          supplementary_data: {
            related_ids: {
              order_id: orderId,
              ...(authorization !== undefined
                ? { authorization_id: authorization }
                : {}),
            },
          },
        }
      : {}),
    ...(payee && view === "payments" ? { payee } : {}),
    ...(networkTransactionReference
      ? { network_transaction_reference: networkTransactionReference }
      : {}),
    ...(processorResponse ? { processor_response: processorResponse } : {}),
    create_time: createTime,
    update_time: updateTime,
    links,
  };
}

/**
 * PayPal's authorization statuses, the ones the emulator reaches. DENIED is a
 * card the processor refused in the create call: sandbox answers a card
 * AUTHORIZE order carrying a rejection trigger `201 COMPLETED` with its
 * authorization DENIED (measured 2026-10-02, #691). PARTIALLY_CAPTURED is
 * one with a capture against it that is still open for more: sandbox reads
 * it back that way after a 40.00 capture of 100.00 sent with `final_capture`
 * false or left out (measured 2026-10-09, #848).
 * https://developer.paypal.com/docs/api/payments/v2/#definition-authorization_status
 */
export type AuthorizationStatus =
  "CREATED" | "PARTIALLY_CAPTURED" | "VOIDED" | "CAPTURED" | "DENIED";

/**
 * Which surface an authorization is shaped for: `"api"` is every answer of
 * PayPal's REST API (`GET /v2/payments/authorizations/{id}` and the
 * authorization inside an order's `purchase_units[].payments`), `"event"`
 * the `resource` of a PAYMENT.AUTHORIZATION.* webhook. They differ in the
 * links a closed authorization offers (see buildAuthorization).
 */
export type AuthorizationView = "api" | "event";

export interface AuthorizationInput {
  authorizationId: string;
  orderId?: string;
  status: AuthorizationStatus;
  view: AuthorizationView;
  amount: number;
  currency: string;
  /** The card processor's verdict, as on a capture (see CaptureInput). */
  processorResponse?: Record<string, string>;
  createTime: string;
  updateTime?: string;
  expirationTime?: string;
}

/** PayPal holds an authorization for 29 days before it expires. */
export const AUTHORIZATION_VALID_MS = 29 * 24 * 60 * 60 * 1000;

/**
 * A Payments v2 authorization — `purchase_units[].payments.authorizations[]`,
 * `GET /v2/payments/authorizations/{id}`, and the `resource` of every
 * PAYMENT.AUTHORIZATION.* event.
 *
 * Field set: https://developer.paypal.com/docs/api/payments/v2/#authorizations_get
 *
 * The `capture` and `void` links depend on the surface. The API offers both
 * on a CAPTURED or VOIDED authorization as on an open one: sandbox's read,
 * and the authorization inside the order's read, carried them after a whole
 * capture, after a partial capture and a void, and after a void alone
 * (measured 2026-10-29, #917). The link names the call, not a promise:
 * following one is refused 422. A DENIED one keeps neither, unmeasured. An
 * event offers them only while the authorization is open (CREATED, or
 * PARTIALLY_CAPTURED, #848), as PayPal's PAYMENT.AUTHORIZATION.VOIDED sample
 * carries `self` alone; no delivery has been measured.
 */
export function buildAuthorization(
  input: AuthorizationInput,
): Record<string, unknown> {
  const {
    authorizationId,
    orderId,
    status,
    view,
    amount,
    currency,
    processorResponse,
    createTime,
    updateTime = createTime,
    expirationTime = new Date(
      Date.parse(createTime) + AUTHORIZATION_VALID_MS,
    ).toISOString(),
  } = input;
  const namesOrder = !!orderId && orderId !== authorizationId;
  const href = `${getMockPublicUrl()}/v2/payments/authorizations/${authorizationId}`;
  const open = status === "CREATED" || status === "PARTIALLY_CAPTURED";

  const links: Link[] = [selfLink(href)];
  if (view === "api" ? status !== "DENIED" : open) {
    links.push(selfLink(`${href}/capture`, "capture", "POST"));
    links.push(selfLink(`${href}/void`, "void", "POST"));
  }
  if (namesOrder) {
    links.push(
      selfLink(
        `${getMockPublicUrl()}/v2/checkout/orders/${orderId}`,
        "up",
        "GET",
      ),
    );
  }

  return {
    id: authorizationId,
    status,
    amount: money(amount, currency),
    // Nothing has shipped against an authorization — no money has even
    // moved yet — so Item Not Received cover is not in play.
    seller_protection: sellerProtection(false),
    ...(namesOrder
      ? { supplementary_data: { related_ids: { order_id: orderId } } }
      : {}),
    ...(processorResponse ? { processor_response: processorResponse } : {}),
    expiration_time: expirationTime,
    create_time: createTime,
    update_time: updateTime,
    links,
  };
}

export interface RefundInput {
  refundId: string;
  /** The capture this refund reverses. */
  captureId: string;
  amount: number;
  currency: string;
  /** Everything refunded from that capture so far, this refund included. */
  totalRefunded: number;
  createTime: string;
  updateTime?: string;
  /**
   * Who pays the refund: the merchant account, in `payee`'s two fields.
   * Sandbox sends it on `GET /v2/payments/refunds/{id}` and not on the
   * refund's own 201 (#693, measured 2026-10-01 and 2026-10-02), so only
   * the read passes one.
   */
  payer?: Record<string, unknown>;
}

/**
 * A Payments v2 refund — the 201 body of
 * `POST /v2/payments/captures/{id}/refund`, the body of
 * `GET /v2/payments/refunds/{id}`, and (this is the fix) the `resource` of
 * PAYMENT.CAPTURE.REFUNDED: real PayPal sends a REFUND there, with its own id
 * and `status: COMPLETED`, never the capture with `status: REFUNDED`.
 *
 * Field set and the `paypal_fee: 0.00` / `net_amount == gross_amount`
 * convention: https://developer.paypal.com/docs/api/payments/v2/#refunds_get
 * and the PAYMENT.CAPTURE.REFUNDED callback sample in
 * openapi/payments_payment_v2.json.
 */
export function buildRefund(input: RefundInput): Record<string, unknown> {
  const {
    refundId,
    captureId,
    amount,
    currency,
    totalRefunded,
    createTime,
    updateTime = createTime,
    payer,
  } = input;

  return {
    id: refundId,
    // The emulator refunds synchronously, like a PayPal-balance refund.
    status: "COMPLETED",
    amount: money(amount, currency),
    seller_payable_breakdown: {
      gross_amount: money(amount, currency),
      // `paypal_fee` here is the fee REFUNDED to the merchant, and under
      // PayPal's current policy none is: the original transaction fee is
      // kept, so nothing comes back with the refund. Its own refund example
      // shows the same 0.00.
      // https://developer.paypal.com/docs/api/payments/v2/#refunds_get
      paypal_fee: money(0, currency),
      net_amount: money(amount, currency),
      total_refunded_amount: money(totalRefunded, currency),
    },
    create_time: createTime,
    update_time: updateTime,
    ...(payer ? { payer } : {}),
    links: [
      selfLink(`${getMockPublicUrl()}/v2/payments/refunds/${refundId}`),
      selfLink(
        `${getMockPublicUrl()}/v2/payments/captures/${captureId}`,
        "up",
        "GET",
      ),
    ],
  };
}

// ─── Orders v2 ───────────────────────────────────────────────────────────────

/**
 * PayPal's order statuses, minus SAVED, which PayPal Emulator never reaches.
 * PAYER_ACTION_REQUIRED is an order the buyer still has to act on at its
 * `payer-action` link: a card parked on a 3D Secure challenge, or an order
 * that named `payment_source.paypal` without a `vault_id`, which is PayPal's
 * current wallet flow (#838). An order with no `payment_source` is CREATED
 * and offers `approve` instead.
 * https://developer.paypal.com/docs/api/orders/v2/#definition-order_status
 */
export type OrderWireStatus =
  "CREATED" | "APPROVED" | "COMPLETED" | "VOIDED" | "PAYER_ACTION_REQUIRED";

/**
 * The 3D Secure outcome an order read reports, in PayPal's own field names.
 * https://developer.paypal.com/api/orders-v2/expanded/3d-secure
 */
export interface AuthenticationResultInput {
  liabilityShift: string;
  enrollmentStatus?: string;
  authenticationStatus?: string;
}

/**
 * The card an order was funded with, as `payment_source.card` reports it —
 * the brand, the last four digits, and whatever authentication or vaulting
 * happened along the way. The number is never here, because PayPal never
 * returns it.
 * https://developer.paypal.com/docs/api/orders/v2/#definition-card_response
 */
export interface OrderCardSourceInput {
  brand: string;
  lastDigits: string;
  expiry?: string;
  name?: string;
  /** `authentication_result`, once 3D Secure has run. */
  authentication?: AuthenticationResultInput;
  /** `attributes.vault` — the token a `store_in_vault` instruction minted. */
  vault?: { id: string; customerId: string };
}

/**
 * `payment_source` on an order: which instrument funded it. Absent for the
 * plain wallet flow, where the buyer picks their instrument on paypal.com and
 * PayPal reports the payer rather than a source.
 */
export interface OrderPaymentSourceInput {
  card?: OrderCardSourceInput;
  paypal?: {
    email?: string;
    /** `attributes.vault` — the token this order's capture saved. */
    vault?: { id: string; customerId: string };
  };
}

/**
 * `payment_source` for an order response, built from whichever instrument
 * funded it. The vault block is PayPal's `vault_response`: the token's id,
 * its status, and the customer it now belongs to.
 * https://developer.paypal.com/docs/api/orders/v2/#definition-vault_response
 */
function orderPaymentSource(
  input: OrderPaymentSourceInput,
): Record<string, unknown> {
  const vaulted = (vault: { id: string; customerId: string }) => ({
    vault: {
      id: vault.id,
      status: "VAULTED",
      customer: { id: vault.customerId },
    },
  });

  return {
    ...(input.card
      ? {
          card: {
            ...(input.card.name ? { name: input.card.name } : {}),
            last_digits: input.card.lastDigits,
            brand: input.card.brand,
            // PayPal reports the funding type it detected. The emulator says
            // CREDIT: its test cards are credit cards, and an integration
            // must read the field rather than assume it is absent.
            type: "CREDIT",
            ...(input.card.expiry ? { expiry: input.card.expiry } : {}),
            ...(input.card.authentication
              ? {
                  authentication_result: {
                    liability_shift: input.card.authentication.liabilityShift,
                    three_d_secure: {
                      ...(input.card.authentication.authenticationStatus
                        ? {
                            authentication_status:
                              input.card.authentication.authenticationStatus,
                          }
                        : {}),
                      ...(input.card.authentication.enrollmentStatus
                        ? {
                            enrollment_status:
                              input.card.authentication.enrollmentStatus,
                          }
                        : {}),
                    },
                  },
                }
              : {}),
            ...(input.card.vault
              ? { attributes: vaulted(input.card.vault) }
              : {}),
          },
        }
      : {}),
    ...(input.paypal
      ? {
          paypal: {
            ...(input.paypal.email
              ? {
                  email_address: input.paypal.email,
                  payer_id: payerIdFor(input.paypal.email),
                }
              : {}),
            ...(input.paypal.vault
              ? { attributes: vaulted(input.paypal.vault) }
              : {}),
          },
        }
      : {}),
  };
}

export interface OrderInput {
  id: string;
  status: OrderWireStatus;
  /** Present on create and on a read; PayPal's capture response omits it. */
  intent?: "CAPTURE" | "AUTHORIZE";
  /**
   * The purchase unit's total. Omitted on a capture/authorize response, where
   * PayPal returns the unit's `payments` without restating the amount.
   */
  amount?: number;
  currency: string;
  payerEmail?: string;
  createTime?: string;
  updateTime?: string;
  captures?: Array<Record<string, unknown>>;
  authorizations?: Array<Record<string, unknown>>;
  /**
   * The rest of the purchase unit, in PayPal's own wire shape — everything
   * `PATCH /v2/checkout/orders/{id}` can set (lib/emulator/purchase-unit.ts).
   * `breakdown` rides inside `amount`, exactly as `amount_with_breakdown`
   * documents it.
   * https://developer.paypal.com/docs/api/orders/v2/#definition-purchase_unit
   */
  unit?: {
    breakdown?: Record<string, unknown>;
    items?: Array<Record<string, unknown>>;
    shipping?: Record<string, unknown>;
    payee?: Record<string, unknown>;
    description?: string;
    custom_id?: string;
    invoice_id?: string;
    soft_descriptor?: string;
  };
  /**
   * The purchase unit's shipment trackers, as `POST …/track` returns them
   * and a later order read repeats. Built by buildTracker below.
   */
  trackers?: Array<Record<string, unknown>>;
  /**
   * Which instrument funded the order — `payment_source`. Present whenever
   * the caller named one (a card, or a wallet it asked to vault); absent for
   * the plain wallet flow, where PayPal reports the payer instead.
   */
  paymentSource?: OrderPaymentSourceInput;
}

/**
 * An Orders v2 order — the create 201, the `GET /v2/checkout/orders/{id}`
 * body, the capture/authorize 201 envelope, and the `resource` of
 * CHECKOUT.ORDER.APPROVED.
 *
 * Field set: https://developer.paypal.com/docs/api/orders/v2/#orders_get
 * (and `orders_capture` / `orders_authorize`, whose purchase units carry
 * `payments` and whose order-level `links` are `self` alone).
 *
 * The link set follows the order's state, so it only ever offers a call the
 * emulator implements AND the order will accept: `approve` while the buyer
 * has not, `payer-action` (and nothing but `self` beside it) while a card
 * waits on a 3D Secure challenge or a PayPal wallet waits on the buyer,
 * `update` (PayPal's rel for the PATCH — sandbox answers `update`, while the
 * `orders_create_simple` example in PayPal's own OpenAPI specification says
 * `edit`; the first credentialed contract run settled it, issue #218 C) while
 * the order is still patchable, then `capture` or `authorize` per the order's
 * own intent.
 */
export function buildOrder(input: OrderInput): Record<string, unknown> {
  const {
    id,
    status,
    intent,
    amount,
    currency,
    payerEmail,
    createTime,
    updateTime,
    captures,
    authorizations,
    unit,
    trackers,
    paymentSource,
  } = input;
  const href = `${getMockPublicUrl()}/v2/checkout/orders/${id}`;

  const links: Link[] = [selfLink(href)];
  if (status === "CREATED") {
    links.push(
      selfLink(`${getMockPublicUrl()}/approve?token=${id}`, "approve", "GET"),
    );
  }
  if (status === "PAYER_ACTION_REQUIRED") {
    // The link the buyer follows to act: at real PayPal, its 3D Secure page
    // for a card or its checkout for a wallet; offline, the approval page
    // PayPal Emulator serves, which completes the same leg.
    links.push(
      selfLink(
        `${getMockPublicUrl()}/approve?token=${id}`,
        "payer-action",
        "GET",
      ),
    );
  }
  if (status === "CREATED" || status === "APPROVED") {
    links.push(
      selfLink(href, "update", "PATCH"),
      intent === "AUTHORIZE"
        ? selfLink(`${href}/authorize`, "authorize", "POST")
        : selfLink(`${href}/capture`, "capture", "POST"),
    );
  }

  const payments = {
    ...(captures?.length ? { captures } : {}),
    ...(authorizations?.length ? { authorizations } : {}),
  };

  return {
    id,
    status,
    ...(paymentSource
      ? { payment_source: orderPaymentSource(paymentSource) }
      : {}),
    ...(intent ? { intent } : {}),
    purchase_units: [
      {
        reference_id: "default",
        ...(amount === undefined
          ? {}
          : {
              amount: {
                ...money(amount, currency),
                ...(unit?.breakdown ? { breakdown: unit.breakdown } : {}),
              },
            }),
        // EVERY purchase unit carries a payee on sandbox — the account the
        // money is going to, which a marketplace integration reads to check
        // it is charging on behalf of the right seller (see payeeOf).
        payee: payeeOf(unit?.payee),
        ...(unit?.description ? { description: unit.description } : {}),
        ...(unit?.custom_id ? { custom_id: unit.custom_id } : {}),
        ...(unit?.invoice_id ? { invoice_id: unit.invoice_id } : {}),
        ...(unit?.soft_descriptor
          ? { soft_descriptor: unit.soft_descriptor }
          : {}),
        ...(unit?.items?.length ? { items: unit.items } : {}),
        // PayPal nests trackers under the unit's shipping detail, which is
        // where an integration reading the order back looks for them —
        // alongside whatever address a PATCH put there.
        ...(unit?.shipping || trackers?.length
          ? {
              shipping: {
                ...unit?.shipping,
                ...(trackers?.length ? { trackers } : {}),
              },
            }
          : {}),
        ...(Object.keys(payments).length ? { payments } : {}),
      },
    ],
    ...(payerEmail ? { payer: { email_address: payerEmail } } : {}),
    ...(createTime ? { create_time: createTime } : {}),
    ...(updateTime ? { update_time: updateTime } : {}),
    links,
  };
}

// ─── Orders v2: shipment tracking ────────────────────────────────────────────

export interface TrackerInput {
  /** `<capture_id>-<tracking_number>` — PayPal's own tracker id format. */
  id: string;
  /** The order the tracker hangs off, for the `up` and `edit` links. */
  orderId: string;
  status: "SHIPPED" | "CANCELLED";
  items?: Array<Record<string, unknown>>;
  /** Whether PayPal emails the payer the tracking details. */
  notifyPayer: boolean;
}

/**
 * One tracker inside `purchase_units[].shipping.trackers[]` — the object
 * `POST /v2/checkout/orders/{id}/track` answers with, and an order read
 * repeats.
 *
 * Link pair (`up` to the order, `edit` to the tracker's own PATCH) from
 * PayPal's own response sample:
 * https://developer.paypal.com/docs/api/orders/v2/#orders_track
 *
 * The field set is sandbox's rather than the document's. The `tracker`
 * schema inherits `activity_timestamps`, and sandbox sends neither
 * `create_time` nor `update_time` on a tracker, in the track response or in
 * the order read after it; it does send `notify_payer`, which the schema
 * names only on the request, `false` when the request left it out (#693,
 * measured 2026-10-01 and 2026-10-02).
 */
export function buildTracker(input: TrackerInput): Record<string, unknown> {
  const { id, orderId, status, items, notifyPayer } = input;
  const orderHref = `${getMockPublicUrl()}/v2/checkout/orders/${orderId}`;

  return {
    id,
    status,
    ...(items?.length ? { items } : {}),
    links: [
      selfLink(orderHref, "up", "GET"),
      selfLink(`${orderHref}/trackers/${id}`, "edit", "PATCH"),
    ],
    notify_payer: notifyPayer,
  };
}

// ─── Payments v1: the sale a subscription payment arrives as ─────────────────

export interface SaleInput {
  saleId: string;
  amount: number;
  currency: string;
  /** The subscription being billed, for a renewal. */
  billingAgreementId?: string;
  /** The payment a one-off sale belongs to. */
  parentPayment?: string;
  createTime: string;
  updateTime?: string;
}

/**
 * A Payments v1 sale — the `resource` of PAYMENT.SALE.COMPLETED, which is how
 * successful subscription billing arrives (the subscription id travels in
 * `billing_agreement_id`, so a handler has to look it up from there).
 *
 * Field set: https://developer.paypal.com/docs/api/payments/v1/#sale_get —
 * v1 money is `total` + `currency`, not `value` + `currency_code`. No `links`:
 * PayPal's sale carries a self link to the deprecated v1 Payments API, which
 * this emulator does not serve, and a link it cannot answer is the drift this
 * module exists to remove.
 */
export function buildSale(input: SaleInput): Record<string, unknown> {
  const {
    saleId,
    amount,
    currency,
    billingAgreementId,
    parentPayment,
    createTime,
    updateTime = createTime,
  } = input;

  return {
    id: saleId,
    state: "completed",
    amount: { total: amount.toFixed(2), currency },
    payment_mode: "INSTANT_TRANSFER",
    ...(billingAgreementId
      ? { billing_agreement_id: billingAgreementId }
      : parentPayment
        ? { parent_payment: parentPayment }
        : {}),
    create_time: createTime,
    update_time: updateTime,
  };
}

/**
 * The id of one subscription payment: the subscription's suffix plus which
 * cycle it paid for (I-ABC → SALE-ABC-1, SALE-ABC-2, …).
 *
 * Derived, like every other emulator id, so the sale in a renewal's webhook,
 * the sale listed by `GET …/transactions`, and the `sale_id` a refund of it
 * names are the same string — and so the subscription behind a sale is
 * recoverable from the id alone. Real PayPal mints a fresh opaque id per
 * sale; what matters for an integration is that each cycle has its OWN id,
 * which this gives.
 */
export function saleIdFor(subscriptionId: string, sequence: number): string {
  const suffix = subscriptionId.startsWith("I-")
    ? subscriptionId.slice(2)
    : subscriptionId;
  return `SALE-${suffix}-${sequence}`;
}

/** The subscription a derived sale id belongs to, or null. */
export function subscriptionIdForSale(saleId: string): string | null {
  const match = /^SALE-([A-Z0-9]+)-\d+$/.exec(saleId);
  return match ? `I-${match[1]}` : null;
}

export interface SaleRefundInput {
  refundId: string;
  /** The sale being reversed. */
  saleId: string;
  amount: number;
  currency: string;
  /** PayPal's free-text reason; omitted when there is none. */
  reason?: string;
  createTime: string;
  updateTime?: string;
}

/**
 * A Payments v1 refund — the `resource` of PAYMENT.SALE.REFUNDED and of
 * PAYMENT.SALE.REVERSED, the two ways money goes back out of a subscription.
 *
 * Field set: the response of `POST /v1/payments/sale/{sale_id}/refund`
 * (https://developer.paypal.com/api/deprecated/payments/v1/sale-refund/),
 * which PayPal's own webhook reference names as the resource for both events
 * (https://developer.paypal.com/api/rest/webhooks/event-names/). v1 money
 * again: `total` + `currency`. The only tie back to the subscription is
 * `sale_id` — exactly like production, so a handler has to resolve the sale,
 * and cannot get away with reading a subscription id that real PayPal never
 * sends. No `links`, for the same reason buildSale has none.
 */
export function buildSaleRefund(
  input: SaleRefundInput,
): Record<string, unknown> {
  const {
    refundId,
    saleId,
    amount,
    currency,
    reason,
    createTime,
    updateTime = createTime,
  } = input;

  return {
    id: refundId,
    state: "completed",
    amount: { total: amount.toFixed(2), currency },
    ...(reason ? { reason } : {}),
    sale_id: saleId,
    create_time: createTime,
    update_time: updateTime,
  };
}

/**
 * The id of one refund of a subscription payment: the sale's id plus the
 * running total refunded from it, in minor units (SALE-ABC-1 → REF-ABC-1-2900).
 * Same rule as refundIdFor for captures — two partial refunds of one sale get
 * two ids, so a handler de-duplicating on `resource.id` sees two events.
 */
export function saleRefundIdFor(saleId: string, refundedAfter: number): string {
  return `REF-${saleId.replace(/^SALE-/, "")}-${Math.round(refundedAfter * 100)}`;
}

// ─── Subscriptions v1 ────────────────────────────────────────────────────────

/** PayPal's three lifecycle endpoints, in the order a subscription meets them. */
const SUBSCRIPTION_ACTIONS = ["suspend", "activate", "cancel"] as const;

/**
 * The payer id PayPal would have minted for this buyer: 13 characters of
 * PayPal's own alphabet, derived from the email so the same buyer keeps the
 * same id across restarts (a real `subscriber.payer_id` is stable too, and an
 * integration keying customers on it must be able to rely on that offline).
 */
export function payerIdFor(email: string): string {
  // FNV-1a, then base-36-ish over PayPal's uppercase id alphabet.
  let hash = 0x811c9dc5;
  for (let i = 0; i < email.length; i++) {
    hash ^= email.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  let out = "";
  for (let i = 0; i < 13; i++) {
    out += ID_CHARS[hash % ID_CHARS.length];
    hash = Math.imul(hash ^ (i + 1), 0x01000193) >>> 0;
  }
  return out;
}

export interface SubscriptionInput {
  id: string;
  planId: string;
  status: string;
  email: string;
  /**
   * The price per cycle, or null for a subscription PayPal Emulator stores with no
   * stated price (#881): its `last_payment`, `outstanding_balance` and
   * `shipping_amount` are then left out, because each would need a currency
   * nothing named.
   */
  price: PayPalEmulatorMoney | null;
  createTime: string;
  updateTime?: string;
  /** When the status last changed; defaults to update_time, like PayPal. */
  statusUpdateTime?: string;
  /** When billing starts; defaults to create_time. */
  startTime?: string;
  /** The next scheduled charge, when the subscription has one. */
  nextBillingTime?: string;
  /** Retries PayPal has already burned on this subscription. */
  failedPaymentsCount?: number;
  /**
   * Why the subscription is in this status — PayPal's `status_change_note`,
   * the `reason` the suspend or cancel carried.
   */
  statusChangeNote?: string;
  /** Unpaid balance a failed cycle left behind; 0 when paid up. */
  outstandingBalance?: number;
  /**
   * This subscription is being READ (`GET /v1/billing/subscriptions/{id}`)
   * rather than answered from its create. PayPal sends `status_update_time`
   * on the create of a subscription still awaiting approval and omits it
   * from the read — its own inconsistency, and the only thing this flag
   * changes (issue #218, run two).
   */
  read?: boolean;
  /**
   * The values a PATCH overrode. Each is echoed exactly where PayPal reports
   * it: `quantity` and `shipping_amount` and `custom_id` on the subscription,
   * `shipping_address` inside `subscriber`.
   */
  overrides?: {
    quantity?: string;
    shippingAmount?: number;
    customId?: string;
    shippingAddress?: Record<string, unknown>;
  };
}

/**
 * A Subscriptions v1 subscription — the create 201, the
 * `GET /v1/billing/subscriptions/{id}` body, and the `resource` of every
 * BILLING.SUBSCRIPTION.* event.
 *
 * Field set: https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_get
 * The status is passed through verbatim — an unrecognised one is never
 * coerced, because a status the emulator does not know is still the status the
 * caller has to handle. The action links come from the ONE table each
 * endpoint's own guard already reads (SUBSCRIPTION_ACTION_ALLOWED_FROM and
 * SUBSCRIPTION_PATCH_ALLOWED_FROM, lib/subscription-status.ts), so the links
 * can never offer an action the endpoint would refuse — a second copy of
 * either table here is the drift this module exists to remove. The one
 * exception is `edit` on an APPROVAL_PENDING subscription, which sandbox
 * advertises and then refuses; the link block below says why.
 */
export function buildSubscription(
  input: SubscriptionInput,
): Record<string, unknown> {
  const {
    id,
    planId,
    status,
    email,
    price,
    createTime,
    updateTime = createTime,
    startTime = createTime,
    nextBillingTime,
    failedPaymentsCount = 0,
    statusChangeNote,
    outstandingBalance = 0,
    overrides = {},
    read = false,
  } = input;
  const statusUpdateTime = input.statusUpdateTime ?? updateTime;
  const href = `${getMockPublicUrl()}/v1/billing/subscriptions/${id}`;

  // Nothing has been paid, and nobody has approved: PayPal reports a
  // pre-approval subscription as a stub (issue #218, run two). No
  // `billing_info` — the emulator used to invent a `last_payment` for a
  // subscription that had never billed — no `subscriber.payer_id` (PayPal
  // learns the payer at approval) and no `update_time`.
  const approved = status !== "APPROVAL_PENDING";

  const links: Link[] = [selfLink(href)];
  if (!approved) {
    links.push(
      selfLink(`${getMockPublicUrl()}/approve?token=${id}`, "approve", "GET"),
    );
  }
  // `edit` is the subscription's own PATCH, and it comes from that endpoint's
  // status table (SUBSCRIPTION_PATCH_ALLOWED_FROM) rather than the lifecycle
  // one — with the single exception PayPal itself makes: an APPROVAL_PENDING
  // subscription is handed the link and still refused the call, which is what
  // sandbox does on the create 201 and on the read (issue #220). Terminal and
  // unrecognised statuses get no `edit`: a CANCELLED subscription's own
  // BILLING.SUBSCRIPTION.CANCELLED resource carries `self` alone.
  if (!approved || canPatchSubscription(status as SubscriptionStatus)) {
    links.push(selfLink(href, "edit", "PATCH"));
  }
  // Before approval PayPal offers no lifecycle action at all — not even the
  // `cancel` its own status table allows, because it refuses that call while
  // approval is pending. The link set is the truthful one.
  if (approved) {
    for (const action of SUBSCRIPTION_ACTIONS) {
      if (canSubscriptionAction(status as SubscriptionStatus, action)) {
        links.push(selfLink(`${href}/${action}`, action, "POST"));
      }
    }
  }

  return {
    id,
    plan_id: planId,
    // The emulator never overrides plan pricing per subscription.
    plan_overridden: false,
    status,
    // Only present when something explained the status: PayPal omits the
    // note rather than sending an empty one.
    ...(statusChangeNote ? { status_change_note: statusChangeNote } : {}),
    // On a CREATE but not on a READ while approval is pending — PayPal's own
    // inconsistency, mirrored the way the plan's `listed` and the webhook
    // endpoint's `read` flags mirror theirs.
    ...(approved || !read ? { status_update_time: statusUpdateTime } : {}),
    start_time: startTime,
    // A patched quantity replaces the default of one unit.
    quantity: overrides.quantity ?? "1",
    ...(overrides.shippingAmount === undefined || !price
      ? {}
      : { shipping_amount: money(overrides.shippingAmount, price.currency) }),
    ...(overrides.customId ? { custom_id: overrides.customId } : {}),
    subscriber: {
      email_address: email,
      name: { given_name: "Test", surname: "Subscriber" },
      // Which PayPal system holds the payer's account. Present from the
      // create, unlike the payer id, which only exists once they approve.
      tenant: "PAYPAL",
      ...(approved ? { payer_id: payerIdFor(email) } : {}),
      // Stored exactly as the patch delivered it — PayPal's shipping_detail
      // object, which the emulator echoes and never reads inside.
      ...(overrides.shippingAddress
        ? { shipping_address: overrides.shippingAddress }
        : {}),
    },
    ...(approved
      ? {
          billing_info: {
            ...(price
              ? {
                  outstanding_balance: money(
                    outstandingBalance,
                    price.currency,
                  ),
                }
              : {}),
            failed_payments_count: failedPaymentsCount,
            ...(nextBillingTime ? { next_billing_time: nextBillingTime } : {}),
            ...(price
              ? {
                  last_payment: {
                    amount: money(price.amount, price.currency),
                    time: statusUpdateTime,
                  },
                }
              : {}),
          },
        }
      : {}),
    create_time: createTime,
    ...(approved ? { update_time: updateTime } : {}),
    links,
  };
}

/** PayPal's transaction `status` for one subscription payment. */
export type SubscriptionTransactionStatus =
  "COMPLETED" | "PARTIALLY_REFUNDED" | "REFUNDED";

export interface SubscriptionTransactionInput {
  /** The sale's id — what a refund of it names in `sale_id`. */
  saleId: string;
  status: SubscriptionTransactionStatus;
  amount: number;
  currency: string;
  payerEmail: string;
  time: string;
}

/**
 * One entry of `GET /v1/billing/subscriptions/{id}/transactions`.
 *
 * Field set: the `transaction` schema of Subscriptions v1
 * (https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_transactions).
 * `amount_with_breakdown` is the documented home of the money — gross, the
 * PayPal fee, and the net the merchant keeps — and it is the reason this
 * endpoint is worth having offline: it is where a reconciliation job reads
 * fees from. The fee comes from the ONE fee function the captures use
 * (paypalFee), so a subscription's fee and an order's cannot disagree.
 */
export function buildSubscriptionTransaction(
  input: SubscriptionTransactionInput,
): Record<string, unknown> {
  const { saleId, status, amount, currency, payerEmail, time } = input;
  const fee = paypalFee(amount);

  return {
    status,
    id: saleId,
    amount_with_breakdown: {
      gross_amount: money(amount, currency),
      fee_amount: money(fee, currency),
      net_amount: money(roundMinorUnits(amount - fee), currency),
    },
    payer_name: { given_name: "Test", surname: "Subscriber" },
    payer_email: payerEmail,
    time,
  };
}

/**
 * The `transactions_list` body of `GET …/transactions`: the page, its totals
 * and the self link that reproduces it. One page always — the emulator's
 * subscription histories are cycles long, not pages long, and PayPal's own
 * response reports `total_pages: 1` in exactly that case.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_transactions
 */
export function buildSubscriptionTransactions(input: {
  subscriptionId: string;
  transactions: Array<Record<string, unknown>>;
  startTime: string;
  endTime: string;
}): Record<string, unknown> {
  const { subscriptionId, transactions, startTime, endTime } = input;
  const query = new URLSearchParams({
    start_time: startTime,
    end_time: endTime,
  });

  return {
    transactions,
    total_items: transactions.length,
    total_pages: transactions.length === 0 ? 0 : 1,
    links: [
      selfLink(
        `${getMockPublicUrl()}/v1/billing/subscriptions/${subscriptionId}/transactions?${query}`,
      ),
    ],
  };
}

// ─── Subscriptions v1: plans and billing cycles ──────────────────────────────

export interface BillingCycleInput {
  /** The REGULAR cycle's fixed price; null when the plan states none. */
  price: PayPalEmulatorMoney | null;
  interval: string;
  intervalCount: number;
  trial?: { price: number; days: number };
}

/**
 * A plan's `billing_cycles[]`: the TRIAL cycle first (sequence 1) when there
 * is one, then the REGULAR cycle, each with its own pricing scheme.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#plans_get
 *
 * A plan with no fixed price (one a sync read from a tiered plan, #890) gets
 * no `pricing_scheme` at all rather than one of 0 USD. Its trial, which a
 * synced plan never carries, would have no currency to be priced in either.
 */
export function buildBillingCycles(
  input: BillingCycleInput,
): Array<Record<string, unknown>> {
  const { price, interval, intervalCount, trial } = input;
  const cycles: Array<Record<string, unknown>> = [];
  if (trial) {
    cycles.push({
      tenure_type: "TRIAL",
      sequence: 1,
      total_cycles: 1,
      frequency: { interval_unit: "DAY", interval_count: trial.days },
      ...(price
        ? {
            pricing_scheme: { fixed_price: money(trial.price, price.currency) },
          }
        : {}),
    });
  }
  cycles.push({
    tenure_type: "REGULAR",
    sequence: trial ? 2 : 1,
    total_cycles: 0,
    frequency: { interval_unit: interval, interval_count: intervalCount },
    ...(price
      ? { pricing_scheme: { fixed_price: money(price.amount, price.currency) } }
      : {}),
  });
  return cycles;
}

export interface PlanInput {
  id: string;
  productId?: string;
  name: string;
  description?: string;
  status: string;
  /**
   * The plan's own currency, for the setup fee PayPal defaults to zero; null
   * for a plan that states no fixed price, which then names no setup fee
   * rather than zero of a currency nobody stated (#890).
   */
  currency: string | null;
  billingCycles: Array<Record<string, unknown>>;
  createTime: string;
  updateTime?: string;
  /**
   * This plan is an ELEMENT of `GET /v1/billing/plans`, which PayPal
   * decorates with two fields the single-plan read does not carry: the
   * plan's `version`, and the account's `payee`. Its own inconsistency,
   * observed in one run (issue #218 C) and mirrored rather than smoothed
   * over — an integration that reads `payee` out of a list and then re-reads
   * the plan finds it gone, and must cope offline too.
   */
  listed?: boolean;
}

/**
 * A Subscriptions v1 plan — the create 201 (with `Prefer:
 * return=representation`), `GET /v1/billing/plans/{id}`, and each entry of
 * `GET /v1/billing/plans`.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#plans_get
 *
 * The link set is PayPal's own oddity: on a create and a single read it is
 * `self GET`, `edit PATCH`, and then `self` AGAIN as a POST — the deactivate
 * call, which PayPal labels `self` rather than `deactivate`. Mirrored,
 * because a client that picks a link by `rel` alone gets the wrong one at
 * PayPal too and has to match on the method. A list element carries the read
 * alone. Every plan link carries `encType`, unlike an order's.
 */
export function buildPlan(input: PlanInput): Record<string, unknown> {
  const {
    id,
    productId,
    name,
    description,
    status,
    currency,
    billingCycles,
    createTime,
    updateTime = createTime,
    listed = false,
  } = input;
  const href = `${getMockPublicUrl()}/v1/billing/plans/${id}`;
  const json = { encType: "application/json" };

  return {
    id,
    // A list element carries the plan's own `version`; the single-plan read
    // observed on sandbox did not, so only the list one is mirrored.
    ...(listed ? { version: FIRST_VERSION } : {}),
    ...(productId ? { product_id: productId } : {}),
    name,
    status,
    ...(description === undefined ? {} : { description }),
    // LICENSED (access sold per subscriber, no quantity) is PayPal's default
    // and the only usage type PayPal Emulator's plan model has — a create that asks
    // for QUANTITY-based billing is not honoured offline, and a `quantity`
    // on the subscription would be refused, which is what
    // `quantity_supported: false` tells a client.
    usage_type: "LICENSED",
    billing_cycles: billingCycles.map(pricingSchemeOf(createTime, updateTime)),
    payment_preferences: {
      // PREPAID: the subscriber pays for the cycle before it runs, which is
      // what every plan created through this API is.
      service_type: "PREPAID",
      auto_bill_outstanding: true,
      // PayPal defaults an unset setup fee to zero rather than omitting it.
      ...(currency ? { setup_fee: money(0, currency) } : {}),
      setup_fee_failure_action: "CONTINUE",
      payment_failure_threshold: 3,
    },
    quantity_supported: false,
    ...(listed
      ? {
          payee: {
            merchant_id: MERCHANT_ID,
            display_data: {
              business_email: MERCHANT_EMAIL,
              business_phone: MERCHANT_PHONE,
            },
          },
        }
      : {}),
    create_time: createTime,
    update_time: updateTime,
    // A list element offers the read and nothing else; the create and the
    // single read offer the edit PATCH and PayPal's POST-shaped `self` (the
    // deactivate call, which it labels `self` rather than `deactivate`).
    links: listed
      ? [{ ...selfLink(href), ...json }]
      : [
          { ...selfLink(href), ...json },
          { ...selfLink(href, "edit", "PATCH"), ...json },
          { ...selfLink(`${href}/deactivate`, "self", "POST"), ...json },
        ],
  };
}

/**
 * The version a plan and its pricing schemes carry. PayPal increments a
 * plan's on every patch and a scheme's on every `update-pricing-schemes`
 * call; the emulator stores one name, one description and one price per plan
 * and keeps no history of any of them, so everything it emits is the first
 * version. An integration that watches the number for a change sees none
 * offline — the one thing this cannot teach.
 */
const FIRST_VERSION = 1;

/**
 * Stamp a billing cycle's pricing scheme with the metadata PayPal keeps on
 * it — a scheme is a versioned resource of its own there, and an integration
 * reading `pricing_scheme.version` to detect a price change must find it
 * offline. Applied here rather than in `buildBillingCycles` so the cycles a
 * CREATE echoes back carry it too, exactly as sandbox's do.
 */
function pricingSchemeOf(
  createTime: string,
  updateTime: string,
): (cycle: Record<string, unknown>) => Record<string, unknown> {
  return (cycle) => {
    const scheme = cycle.pricing_scheme;
    if (!scheme || typeof scheme !== "object") return cycle;
    return {
      ...cycle,
      pricing_scheme: {
        version: FIRST_VERSION,
        ...(scheme as Record<string, unknown>),
        create_time: createTime,
        update_time: updateTime,
      },
    };
  };
}

// ─── Catalog products v1 ─────────────────────────────────────────────────────

export interface ProductInput {
  id: string;
  name: string;
  description?: string;
  type?: string;
  category?: string;
  createTime: string;
  updateTime?: string;
}

/**
 * A catalog product — the create 201 and each entry of
 * `GET /v1/catalogs/products`.
 * https://developer.paypal.com/docs/api/catalog-products/v1/#products_get
 *
 * Two links, as sandbox sends: the product's own read, and the `edit` PATCH
 * that changes its description or category. The emulator serves both — a
 * link to a route it did not route was the drift this file exists to stop.
 */
export function buildProduct(input: ProductInput): Record<string, unknown> {
  const {
    id,
    name,
    description,
    type,
    category,
    createTime,
    updateTime = createTime,
  } = input;
  const href = `${getMockPublicUrl()}/v1/catalogs/products/${id}`;

  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    ...(type ? { type } : {}),
    ...(category ? { category } : {}),
    create_time: createTime,
    update_time: updateTime,
    links: [selfLink(href), selfLink(href, "edit", "PATCH")],
  };
}

// ─── Customer disputes v1 ────────────────────────────────────────────────────

/**
 * The `dispute_state` PayPal reports alongside a dispute's `status`: whose
 * move it is, rather than where the case has got to.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-dispute_state
 */
export function disputeStateFor(status: string): string {
  switch (status) {
    case "WAITING_FOR_SELLER_RESPONSE":
      return "REQUIRED_ACTION";
    case "WAITING_FOR_BUYER_RESPONSE":
      return "REQUIRED_OTHER_PARTY_ACTION";
    case "UNDER_REVIEW":
      return "UNDER_PAYPAL_REVIEW";
    case "RESOLVED":
      return "RESOLVED";
    default:
      return "OPEN_INQUIRIES";
  }
}

/**
 * How long PayPal gives a party to answer: 10 days for the merchant to
 * respond to an inquiry or a claim, and the same window for the buyer to
 * answer the merchant's message, evidence or offer. PayPal stamps the
 * deadline on whichever side must move — `seller_response_due_date` or
 * `buyer_response_due_date` — which is the clock an integration surfaces.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-dispute
 */
export const DISPUTE_RESPONSE_DAYS = 10;

export function disputeResponseDueDate(from: string): string {
  return new Date(
    Date.parse(from) + DISPUTE_RESPONSE_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
}

export interface DisputeMessageInput {
  postedBy: "BUYER" | "SELLER";
  content: string;
  timePosted: string;
  documents?: Array<{ name: string; size: number; contentType?: string }>;
}

/**
 * One entry of a dispute's `messages[]`.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-message
 */
export function buildDisputeMessage(
  input: DisputeMessageInput,
): Record<string, unknown> {
  const { postedBy, content, timePosted, documents } = input;
  return {
    posted_by: postedBy,
    time_posted: timePosted,
    content,
    ...(documents?.length ? { documents: documents.map(documentWire) } : {}),
  };
}

/**
 * A document attached to evidence or a message. PayPal returns the file's
 * name and size; PayPal Emulator stores exactly that and never the bytes.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-document
 */
function documentWire(doc: {
  name: string;
  size: number;
  contentType?: string;
}): Record<string, unknown> {
  return { name: doc.name, size: String(doc.size) };
}

export interface DisputeEvidenceInput {
  evidenceType: string;
  source: "SUBMITTED_BY_BUYER" | "SUBMITTED_BY_SELLER";
  date: string;
  lifeCycleStage: string;
  notes?: string;
  trackingInfo?: Array<{ carrierName: string; trackingNumber: string }>;
  refundIds?: string[];
  documents?: Array<{ name: string; size: number; contentType?: string }>;
}

/**
 * One entry of a dispute's `evidences[]`. `evidence_info` carries the
 * tracking numbers of a proof of fulfilment and the refund ids of a proof
 * of refund — the two evidence types PayPal documents structured info for.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-evidence
 */
export function buildDisputeEvidence(
  input: DisputeEvidenceInput,
): Record<string, unknown> {
  const {
    evidenceType,
    source,
    date,
    lifeCycleStage,
    notes,
    trackingInfo,
    refundIds,
    documents,
  } = input;

  const evidenceInfo = {
    ...(trackingInfo?.length
      ? {
          tracking_info: trackingInfo.map((t) => ({
            carrier_name: t.carrierName,
            tracking_number: t.trackingNumber,
          })),
        }
      : {}),
    ...(refundIds?.length
      ? { refund_ids: refundIds.map((refundId) => ({ refund_id: refundId })) }
      : {}),
  };

  return {
    evidence_type: evidenceType,
    ...(Object.keys(evidenceInfo).length
      ? { evidence_info: evidenceInfo }
      : {}),
    ...(documents?.length ? { documents: documents.map(documentWire) } : {}),
    ...(notes ? { notes } : {}),
    source,
    date,
    dispute_life_cycle_stage: lifeCycleStage,
  };
}

export interface DisputeOfferHistoryInput {
  offerTime: string;
  actor: "BUYER" | "SELLER";
  eventType: "PROPOSED" | "ACCEPTED" | "DENIED";
  offerType: string;
  amount?: number;
  currency: string;
  notes?: string;
  lifeCycleStage: string;
}

export interface DisputeOfferInput {
  /** What the buyer asked for — the disputed amount. */
  buyerRequestedAmount: number;
  currency: string;
  /** What the merchant offered, when an offer has been made. */
  sellerOfferedAmount?: number;
  offerType: string;
  history: DisputeOfferHistoryInput[];
}

/**
 * A dispute's `offer` object: what each side wants, and every offer event so
 * far. PayPal keeps the history rather than only the latest offer, so an
 * integration can tell a denied offer from a fresh one.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-offer
 */
export function buildDisputeOffer(
  input: DisputeOfferInput,
): Record<string, unknown> {
  const {
    buyerRequestedAmount,
    currency,
    sellerOfferedAmount,
    offerType,
    history,
  } = input;

  return {
    buyer_requested_amount: money(buyerRequestedAmount, currency),
    ...(sellerOfferedAmount === undefined
      ? {}
      : { seller_offered_amount: money(sellerOfferedAmount, currency) }),
    offer_type: offerType,
    history: history.map((entry) => ({
      offer_time: entry.offerTime,
      actor: entry.actor,
      event_type: entry.eventType,
      offer_type: entry.offerType,
      ...(entry.amount === undefined
        ? {}
        : { offer_amount: money(entry.amount, entry.currency) }),
      ...(entry.notes ? { notes: entry.notes } : {}),
      dispute_life_cycle_stage: entry.lifeCycleStage,
    })),
  };
}

export interface DisputeInput {
  id: string;
  /** The disputed capture. */
  transactionId: string;
  reason: string;
  status: string;
  lifeCycleStage: string;
  outcome?: string;
  /** dispute_outcome.amount_refunded — what a resolution actually refunded. */
  refundedAmount?: number;
  amount: number;
  currency: string;
  customer: string;
  createTime: string;
  updateTime?: string;
  /** The dispute's history, built by the three builders above. */
  messages?: Array<Record<string, unknown>>;
  evidences?: Array<Record<string, unknown>>;
  offer?: Record<string, unknown>;
  /**
   * True while the merchant's offer is awaiting the buyer — the one state in
   * which accept-offer is a call the dispute will accept, so the one state
   * that link is offered in.
   */
  offerPending?: boolean;
}

/**
 * The action links a dispute offers, which are how PayPal tells a caller
 * what it may do next: its own reference says to USE the `send-message`,
 * `provide-evidence` and `make-offer` links, and that a call whose link is
 * absent is a call the dispute will refuse. So the link set is derived from
 * the same conditions the handlers enforce, never listed unconditionally.
 *
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_get
 */
function disputeLinks(input: DisputeInput): Link[] {
  const base = `${getMockPublicUrl()}/v1/customer/disputes/${input.id}`;
  const links: Link[] = [selfLink(base)];
  if (input.status === "RESOLVED") return links;

  const inquiry = input.lifeCycleStage === "INQUIRY";
  const action = (rel: string) => selfLink(`${base}/${rel}`, rel, "POST");

  // The merchant can always concede while the case is open.
  links.push(action("accept-claim"));
  // Evidence is the merchant's move, and only while it is their turn.
  if (input.status === "WAITING_FOR_SELLER_RESPONSE") {
    links.push(action("provide-evidence"));
  }
  // Messages and offers are inquiry-only — in a claim the parties talk to
  // PayPal, not to each other.
  if (inquiry) {
    links.push(action("send-message"));
    if (!input.offerPending) links.push(action("make-offer"));
    links.push(action("escalate"));
  }
  // The buyer's side of an outstanding offer, which PayPal Emulator simulates.
  if (input.offerPending) links.push(action("accept-offer"));

  return links;
}

/**
 * A Customer Disputes v1 dispute — `GET /v1/customer/disputes/{id}`, each
 * entry of the list, and the `resource` of every CUSTOMER.DISPUTE.* event.
 *
 * Field set: https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_get
 * The dispute is keyed by `dispute_id` — there is no `id` field on PayPal's
 * dispute, and the emulator used to add one so PayPal Emulator's own event feed could
 * find a resource id. That crutch is gone; the feed reads `dispute_id`
 * (lib/event-mapping.ts), exactly as a real integration must.
 *
 * `messages`, `evidences` and `offer` appear once the dispute has any, like
 * production: an inquiry nobody has answered carries none of them.
 */
export function buildDispute(input: DisputeInput): Record<string, unknown> {
  const {
    id,
    transactionId,
    reason,
    status,
    lifeCycleStage,
    outcome,
    refundedAmount,
    amount,
    currency,
    customer,
    createTime,
    updateTime = createTime,
    messages,
    evidences,
    offer,
  } = input;

  // PayPal stamps the deadline on whichever party has to move next; a
  // resolved dispute has neither.
  const due = disputeResponseDueDate(updateTime);

  return {
    dispute_id: id,
    create_time: createTime,
    update_time: updateTime,
    disputed_transactions: [
      { seller_transaction_id: transactionId, buyer: { email: customer } },
    ],
    reason,
    status,
    dispute_state: disputeStateFor(status),
    dispute_amount: money(amount, currency),
    dispute_life_cycle_stage: lifeCycleStage,
    // The buyer filed with PayPal rather than with their card issuer; an
    // EXTERNAL dispute is a bank chargeback, which PayPal Emulator does not simulate.
    dispute_channel: "INTERNAL",
    ...(status === "WAITING_FOR_SELLER_RESPONSE"
      ? { seller_response_due_date: due }
      : {}),
    ...(status === "WAITING_FOR_BUYER_RESPONSE"
      ? { buyer_response_due_date: due }
      : {}),
    ...(messages?.length ? { messages } : {}),
    ...(evidences?.length ? { evidences } : {}),
    ...(offer ? { offer } : {}),
    ...(outcome
      ? {
          dispute_outcome: {
            outcome_code: outcome,
            ...(refundedAmount === undefined
              ? {}
              : { amount_refunded: money(refundedAmount, currency) }),
          },
        }
      : {}),
    links: disputeLinks(input),
  };
}

// ─── Webhooks v1: endpoints and the event envelope ───────────────────────────

/**
 * What PayPal says each event an endpoint is subscribed to means, keyed by
 * the name — the `description` its Webhooks v1 responses decorate
 * `event_types[]` with, and what PayPal Emulator's UI would otherwise have to invent.
 *
 * Every sentence is PayPal's, copied from the Trigger column of
 * https://developer.paypal.com/api/rest/webhooks/event-names/ — punctuation
 * included, which is why CHECKOUT.ORDER.APPROVED has no full stop. Two of
 * them (`PAYMENT.CAPTURE.COMPLETED`, `BILLING.SUBSCRIPTION.ACTIVATED`) were
 * confirmed byte-for-byte against sandbox in the first credentialed contract
 * run (issue #218).
 *
 * Where PayPal publishes one name under two tables with different wording,
 * the BILLING.SUBSCRIPTION.* family follows the "billing agreement" phrasing
 * of its deprecated table rather than the "subscription" phrasing of the
 * Subscriptions one: that is the wording sandbox actually answered for
 * ACTIVATED, so it is evidently what the API's own catalogue holds. The two
 * names that table does not list keep the Subscriptions wording, which is
 * the only one published for them.
 *
 * A name PayPal publishes no sentence for is deliberately ABSENT rather than
 * described by PayPal Emulator — see CHECKOUT.PAYMENT-APPROVAL.REVERSED below.
 * `tests/unit/emulator-wire.test.ts` holds this map to every name in
 * `WEBHOOK_EVENTS`, so a new event type cannot be added without a decision.
 */
export const WEBHOOK_EVENT_DESCRIPTIONS: Partial<
  Record<WebhookEventType, string>
> = {
  "PAYMENT.CAPTURE.COMPLETED": "A payment capture completes.",
  "PAYMENT.CAPTURE.DECLINED": "A payment capture is declined.",
  "PAYMENT.CAPTURE.DENIED": "A payment capture is denied.",
  "PAYMENT.CAPTURE.REFUNDED": "A merchant refunds a payment capture.",
  "PAYMENT.CAPTURE.REVERSED": "PayPal reverses a payment capture.",
  "PAYMENT.CAPTURE.PENDING":
    "The state of a payment capture changes to pending.",
  "CHECKOUT.ORDER.APPROVED": "A buyer approved a checkout order",
  // PayPal's trigger sentence alone. Its "For use by marketplaces and
  // platforms only." note is a difference, recorded in
  // lib/emulator/compatibility-matrix.ts, not part of the trigger.
  "CHECKOUT.ORDER.COMPLETED": "A checkout order is processed.",
  // CHECKOUT.PAYMENT-APPROVAL.REVERSED is absent on purpose: what PayPal
  // publishes for it is a paragraph of guidance ("A problem occurred after
  // the buyer approved the order but before you captured the payment. Refer
  // to Handle uncaptured payments…"), not the one-sentence trigger every
  // other row carries, and a catalogue description cannot be a doc
  // cross-reference. Trimming it here would be PayPal Emulator inventing PayPal's
  // wording, which is the drift this table exists to avoid.
  "PAYMENT.AUTHORIZATION.CREATED":
    "A payment authorization is created, approved, executed, or a future payment authorization is created.",
  "PAYMENT.AUTHORIZATION.VOIDED": "A payment authorization is voided.",
  "BILLING.SUBSCRIPTION.CREATED": "A billing agreement is created.",
  "BILLING.SUBSCRIPTION.UPDATED": "A billing agreement is updated.",
  "BILLING.SUBSCRIPTION.ACTIVATED": "A billing agreement is activated.",
  "BILLING.SUBSCRIPTION.EXPIRED": "A subscription expires.",
  "BILLING.SUBSCRIPTION.CANCELLED": "A billing agreement is canceled.",
  "BILLING.SUBSCRIPTION.SUSPENDED": "A billing agreement is suspended.",
  "BILLING.SUBSCRIPTION.PAYMENT.FAILED": "Payment failed on subscription.",
  "PAYMENT.SALE.COMPLETED": "A sale completes.",
  "PAYMENT.SALE.REFUNDED": "A merchant refunds a sale.",
  "PAYMENT.SALE.REVERSED": "PayPal reverses a sale.",
  "CUSTOMER.DISPUTE.CREATED": "A dispute is created.",
  "CUSTOMER.DISPUTE.UPDATED": "A dispute is updated.",
  "CUSTOMER.DISPUTE.RESOLVED": "A dispute is resolved.",
  "INVOICING.INVOICE.CREATED": "An invoice is created.",
  "INVOICING.INVOICE.UPDATED": "An invoice is updated.",
  "INVOICING.INVOICE.PAID":
    "An invoice is paid, partially paid, or payment is made and is pending.",
  "INVOICING.INVOICE.CANCELLED": "A merchant or customer cancels an invoice.",
  "PAYMENT.PAYOUTSBATCH.PROCESSING":
    "The state of a batch payout payment changes to processing.",
  "PAYMENT.PAYOUTSBATCH.SUCCESS":
    "A batch payout payment completes successfully.",
  "PAYMENT.PAYOUTSBATCH.DENIED": "A batch payout payment is denied.",
  "PAYMENT.PAYOUTS-ITEM.SUCCEEDED": "A payouts item succeeds.",
  "PAYMENT.PAYOUTS-ITEM.FAILED": "A payouts item fails.",
  "PAYMENT.PAYOUTS-ITEM.BLOCKED": "A payouts item is blocked.",
  "PAYMENT.PAYOUTS-ITEM.UNCLAIMED": "A payouts item is unclaimed.",
  "PAYMENT.PAYOUTS-ITEM.CANCELED": "A payouts item is canceled.",
  "VAULT.PAYMENT-TOKEN.CREATED":
    "A payment token is created to save a payment method.",
  "VAULT.PAYMENT-TOKEN.DELETED":
    "A payment token is deleted. The payer's payment method is no longer saved to the PayPal vault.",
};

export interface WebhookEndpointInput {
  id: string;
  url: string;
  events: string[];
  /**
   * This endpoint is being READ — `GET /v1/notifications/webhooks` or
   * `GET /v1/notifications/webhooks/{id}`, the two responses in which PayPal
   * decorates each `event_types[]` entry with its `status`. The create and
   * the PATCH omit it (issue #218, both runs), so a client that reads
   * `status` back from a create is wrong offline for the same reason it is
   * wrong at PayPal.
   */
  read?: boolean;
}

/**
 * A registered webhook endpoint — the create 201, `GET
 * /v1/notifications/webhooks/{id}`, the patch 200, and each entry of
 * `GET /v1/notifications/webhooks`.
 * https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_get
 *
 * No `create_time`: PayPal does not report when an endpoint was registered,
 * so neither does this. PayPal Emulator still stores its own (the Webhooks page shows
 * it), which is exactly why it must not be put on the wire — an integration
 * reading `create_time` offline would find nothing there in sandbox.
 */
export function buildWebhookEndpoint(
  input: WebhookEndpointInput,
): Record<string, unknown> {
  const href = `${getMockPublicUrl()}/v1/notifications/webhooks/${input.id}`;
  return {
    id: input.id,
    url: input.url,
    event_types: input.events.map((name) => ({
      name,
      ...(WEBHOOK_EVENT_DESCRIPTIONS[name as WebhookEventType]
        ? { description: WEBHOOK_EVENT_DESCRIPTIONS[name as WebhookEventType] }
        : {}),
      // ENABLED is the only status an endpoint PayPal holds can have: a
      // subscription it is not delivering is a subscription it has removed.
      ...(input.read ? { status: "ENABLED" } : {}),
    })),
    links: [
      selfLink(href),
      selfLink(href, "update", "PATCH"),
      selfLink(href, "delete", "DELETE"),
    ],
  };
}

/**
 * A complete webhook event notification, as PayPal POSTs it.
 * https://developer.paypal.com/docs/api/webhooks/v1/#definition-event
 */
export interface WebhookEnvelope {
  id: string;
  event_version: string;
  create_time: string;
  resource_type: string;
  event_type: string;
  summary: string;
  /** Only for resources PayPal versions — see resourceVersionFor. */
  resource_version?: string;
  resource: Record<string, unknown>;
  links: Link[];
}

/**
 * The `resource_version` PayPal stamps a delivery with, or undefined.
 *
 * Its own Payments v2 callback samples carry `"2.0"` on capture, refund and
 * authorization deliveries (openapi/payments_payment_v2.json,
 * components.callbacks — every example there). Nothing documents a version for
 * the v1 resources (subscription, sale, dispute) or for checkout-order, so the
 * emulator omits the field there rather than inventing one.
 *
 * The event type is part of the answer, not decoration: "refund" names TWO
 * resources. PAYMENT.CAPTURE.REFUNDED carries the Payments v2 refund (2.0);
 * PAYMENT.SALE.REFUNDED and PAYMENT.SALE.REVERSED carry the v1 refund of a
 * sale, which PayPal versions no more than it versions the sale itself.
 */
export function resourceVersionFor(
  resourceType: string,
  eventType: string,
): string | undefined {
  if (eventType.startsWith("PAYMENT.SALE.")) return undefined;
  return resourceType === "capture" ||
    resourceType === "refund" ||
    resourceType === "authorization"
    ? "2.0"
    : undefined;
}

export interface EventEnvelopeInput {
  eventId: string;
  eventType: string;
  resourceType: string;
  resource: Record<string, unknown>;
  createTime: string;
  summary: string;
}

/**
 * Wrap a resource in PayPal's event envelope.
 *
 * The links are the two PayPal sends with every delivery: `self`, and the
 * `resend` that re-delivers it. Both are served by this emulator
 * (`GET /v1/notifications/webhooks-events/{id}` and its `/resend`), so a
 * handler can follow them offline — which is the whole point of emitting
 * them.
 */
export function buildEventEnvelope(input: EventEnvelopeInput): WebhookEnvelope {
  const { eventId, eventType, resourceType, resource, createTime, summary } =
    input;
  const href = `${getMockPublicUrl()}/v1/notifications/webhooks-events/${eventId}`;
  const resourceVersion = resourceVersionFor(resourceType, eventType);

  return {
    id: eventId,
    event_version: "1.0",
    create_time: createTime,
    resource_type: resourceType,
    ...(resourceVersion ? { resource_version: resourceVersion } : {}),
    event_type: eventType,
    summary,
    resource,
    links: [selfLink(href), selfLink(`${href}/resend`, "resend", "POST")],
  };
}

// ─── Invoicing v2 ────────────────────────────────────────────────────────────

/**
 * The invoice statuses that still accept a payment. Both are "sent and
 * unsettled": PARTIALLY_PAID differs from SENT only in how much is left.
 * https://developer.paypal.com/docs/api/invoicing/v2/#definition-invoice_status
 */
const INVOICE_PAYABLE: Record<string, true> = {
  SENT: true,
  PARTIALLY_PAID: true,
};

/**
 * Only a DRAFT has not gone out yet, so only a DRAFT can be sent. PayPal also
 * documents SCHEDULED as sendable, but nothing in the Invoicing v2 API
 * schedules an invoice — that is a dashboard action — so the emulator never
 * puts one in that state and does not pretend to.
 */
const INVOICE_SENDABLE: Record<string, true> = { DRAFT: true };

export interface InvoiceItemInput {
  name: string;
  quantity: number;
  unitAmount: number;
}

export interface InvoicePaymentInput {
  paymentId: string;
  type: "PAYPAL" | "EXTERNAL";
  method: string;
  amount: number;
  /** `payment_date` — a date with no time, as PayPal reports it. */
  date: string;
  note?: string;
}

export interface InvoiceInput {
  id: string;
  number: string;
  status: string;
  currency: string;
  recipient: string;
  recipientName?: string;
  items: InvoiceItemInput[];
  /** The invoice total — `amount.value` and the item total behind it. */
  amount: number;
  paidAmount: number;
  payments: InvoicePaymentInput[];
  note?: string;
  /** `detail.invoice_date`, a date with no time. */
  invoiceDate: string;
  /** `detail.payment_term.due_date`, a date with no time. */
  dueDate: string;
  createTime: string;
  updateTime?: string;
  /** `detail.metadata.first_sent_time` — set once the invoice went out. */
  firstSentTime?: string;
  /** `detail.metadata.cancel_time` — set when the invoicer cancelled it. */
  cancelTime?: string;
}

/**
 * A STORED invoice as this builder's input.
 *
 * The REST handlers and the webhook engine both answer with an invoice, and
 * both start from the same row, so the row → wire mapping is written once
 * here. `first_sent_time` and `cancel_time` are derived rather than stored:
 * an invoice that has left DRAFT went out, a CANCELLED one was cancelled, and
 * the moment either happened is the row's own update time.
 */
export function invoiceWireInput(invoice: Invoice): InvoiceInput {
  return {
    id: invoice.id,
    number: invoice.number,
    status: invoice.status,
    currency: invoice.currency,
    recipient: invoice.recipient,
    ...(invoice.recipientName ? { recipientName: invoice.recipientName } : {}),
    items: invoice.items,
    amount: invoice.amount,
    paidAmount: invoice.paidAmount,
    payments: invoice.payments.map((payment) => ({
      paymentId: payment.id,
      type: payment.type,
      method: payment.method,
      amount: payment.amount,
      date: payment.date,
      ...(payment.note ? { note: payment.note } : {}),
    })),
    ...(invoice.note ? { note: invoice.note } : {}),
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
    createTime: invoice.createdAt,
    updateTime: invoice.updatedAt,
    ...(invoice.status === "DRAFT" ? {} : { firstSentTime: invoice.updatedAt }),
    ...(invoice.status === "CANCELLED"
      ? { cancelTime: invoice.updatedAt }
      : {}),
  };
}

/**
 * An Invoicing v2 invoice — the create 201, `GET /v2/invoicing/invoices/{id}`,
 * each entry of the list, and the `resource` of every INVOICING.INVOICE.*
 * event.
 *
 * Field set: https://developer.paypal.com/docs/api/invoicing/v2/#invoices_get
 * The invoice is keyed by `id` and carries its human-readable number down in
 * `detail.invoice_number` — two different identifiers, exactly as in
 * production, so an integration that reconciles on the number cannot get away
 * with reading the id.
 *
 * `due_amount` is derived (amount − paid) rather than stored: PayPal
 * documents it as read-only, and a second stored copy of a subtraction is a
 * second thing to get wrong.
 *
 * The action links follow the state, like every other builder here: a DRAFT
 * offers `send`, a SENT invoice offers `record-payment` and `cancel`, and a
 * settled or cancelled one offers neither. `self` is PayPal's own relation
 * name; the action relations are the action names PayPal gives the endpoints
 * (https://developer.paypal.com/api/rest/responses/#hateoas-links).
 */
export function buildInvoice(input: InvoiceInput): Record<string, unknown> {
  const {
    id,
    number,
    status,
    currency,
    recipient,
    recipientName,
    items,
    amount,
    paidAmount,
    payments,
    note,
    invoiceDate,
    dueDate,
    createTime,
    updateTime = createTime,
    firstSentTime,
    cancelTime,
  } = input;

  const base = `${getMockPublicUrl()}/v2/invoicing/invoices/${id}`;
  const links: Link[] = [selfLink(base)];
  if (INVOICE_SENDABLE[status]) {
    links.push(selfLink(`${base}/send`, "send", "POST"));
  }
  if (INVOICE_PAYABLE[status]) {
    links.push(selfLink(`${base}/payments`, "record-payment", "POST"));
    links.push(selfLink(`${base}/cancel`, "cancel", "POST"));
  }

  return {
    id,
    status,
    detail: {
      invoice_number: number,
      invoice_date: invoiceDate,
      currency_code: currency,
      ...(note ? { note } : {}),
      // DUE_ON_DATE_SPECIFIED is the term that MATCHES a stored due date;
      // NET_30 would claim a term the emulator never computed.
      payment_term: { term_type: "DUE_ON_DATE_SPECIFIED", due_date: dueDate },
      metadata: {
        create_time: createTime,
        last_update_time: updateTime,
        ...(firstSentTime ? { first_sent_time: firstSentTime } : {}),
        ...(cancelTime ? { cancel_time: cancelTime } : {}),
      },
    },
    // Real PayPal copies the invoicer out of the account's own profile, which
    // offline is the one stand-in merchant declared at the top of this file.
    invoicer: {
      email_address: MERCHANT_EMAIL,
      business_name: MERCHANT_BUSINESS_NAME,
    },
    // An invoice that names nobody stores `recipient: ""`; it is sent back
    // with no `primary_recipients` rather than one with an empty address,
    // which would be a recipient nobody sent (#265).
    ...(recipient
      ? {
          primary_recipients: [
            {
              billing_info: {
                email_address: recipient,
                ...(recipientName
                  ? { name: { full_name: recipientName } }
                  : {}),
              },
            },
          ],
        }
      : {}),
    items: items.map((item, index) => ({
      // PayPal mints an item id; deriving it from the position keeps it
      // stable across reads of the same invoice.
      id: `ITEM-${index + 1}`,
      name: item.name,
      // A string, like PayPal's — `quantity` is not a number on the wire.
      quantity: item.quantity.toFixed(0),
      unit_amount: money(item.unitAmount, currency),
      unit_of_measure: "QUANTITY",
    })),
    amount: {
      ...money(amount, currency),
      breakdown: { item_total: money(amount, currency) },
    },
    due_amount: money(Math.max(amount - paidAmount, 0), currency),
    payments: {
      paid_amount: money(paidAmount, currency),
      transactions: payments.map((payment) => ({
        payment_id: payment.paymentId,
        type: payment.type,
        method: payment.method,
        payment_date: payment.date,
        amount: money(payment.amount, currency),
        ...(payment.note ? { note: payment.note } : {}),
      })),
    },
    links,
  };
}

// ─── Payouts v1 ──────────────────────────────────────────────────────────────

/**
 * PayPal's payouts fee: 2% of the amount, capped at $20 per item for a
 * domestic PayPal-wallet payout. Populated only once a batch reaches
 * PROCESSING — before that PayPal reports 0, which the batch builder honours.
 * https://developer.paypal.com/docs/payouts/standard/reference/fees/
 */
export function payoutFee(amount: number): number {
  return Math.min(roundMinorUnits(amount * 0.02), 20);
}

/** The item statuses that are still in flight, so `cancel` is offered. */
const PAYOUT_ITEM_CANCELLABLE: Record<string, true> = { UNCLAIMED: true };

export interface PayoutItemInput {
  itemId: string;
  batchId: string;
  status: string;
  amount: number;
  currency: string;
  receiver: string;
  recipientType: string;
  senderItemId: string;
  note?: string;
  /** Only once the item has been processed. */
  transactionId?: string;
  /** PayPal's own error name, for a FAILED / BLOCKED / RETURNED item. */
  errorName?: string;
  errorMessage?: string;
  /** `time_processed` — absent while the item is still PENDING. */
  timeProcessed?: string;
}

/**
 * A Payouts v1 payout item — `GET /v1/payments/payouts-item/{id}`, each entry
 * of a batch's `items[]`, the cancel 200, and the `resource` of every
 * PAYMENT.PAYOUTS-ITEM.* event.
 *
 * Field set: https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#definition-payout_item
 * Note the nesting PayPal actually uses: the SENDER's instruction sits in the
 * `payout_item` sub-object, while the status, ids and fee are on the item
 * itself. An emulator that flattened it would teach an integration to read
 * `receiver` off the wrong level.
 *
 * `payout_item_fee` appears only once the item has been processed, matching
 * PayPal's "initially, the fee is 0; the fee is populated after the item
 * moves to the PENDING state" — offline the item is created PENDING with no
 * fee and gains one when the batch processes it.
 */
export function buildPayoutItem(
  input: PayoutItemInput,
): Record<string, unknown> {
  const {
    itemId,
    batchId,
    status,
    amount,
    currency,
    receiver,
    recipientType,
    senderItemId,
    note,
    transactionId,
    errorName,
    errorMessage,
    timeProcessed,
  } = input;

  const base = getMockPublicUrl();
  const links: Link[] = [
    selfLink(`${base}/v1/payments/payouts-item/${itemId}`),
  ];
  if (PAYOUT_ITEM_CANCELLABLE[status]) {
    links.push(
      selfLink(
        `${base}/v1/payments/payouts-item/${itemId}/cancel`,
        "cancel",
        "POST",
      ),
    );
  }
  links.push(selfLink(`${base}/v1/payments/payouts/${batchId}`, "batch"));

  return {
    payout_item_id: itemId,
    payout_batch_id: batchId,
    ...(transactionId ? { transaction_id: transactionId } : {}),
    transaction_status: status,
    ...(timeProcessed
      ? {
          payout_item_fee: money(payoutFee(amount), currency),
          time_processed: timeProcessed,
        }
      : {}),
    payout_item: {
      recipient_type: recipientType,
      amount: money(amount, currency),
      ...(note ? { note } : {}),
      receiver,
      sender_item_id: senderItemId,
    },
    ...(errorName
      ? {
          errors: {
            name: errorName,
            message: errorMessage ?? errorName,
            debug_id: debugId(),
            information_link: informationLink(errorName).href,
          },
        }
      : {}),
    links,
  };
}

/**
 * A STORED payout item as this builder's input — written once, because an
 * item appears on its own (`GET /payouts-item/{id}`, the cancel 200), inside
 * its batch, and as the `resource` of every PAYMENT.PAYOUTS-ITEM.* event.
 *
 * `time_processed` is derived: PayPal reports it once the item has left
 * PENDING, and the row's own update time is when that happened.
 */
export function payoutItemWireInput(item: PayoutItem): PayoutItemInput {
  return {
    itemId: item.id,
    batchId: item.batchId,
    status: item.status,
    amount: item.amount,
    currency: item.currency,
    receiver: item.receiver,
    recipientType: item.recipientType,
    senderItemId: item.senderItemId,
    ...(item.note ? { note: item.note } : {}),
    ...(item.transactionId ? { transactionId: item.transactionId } : {}),
    ...(item.errorName ? { errorName: item.errorName } : {}),
    ...(item.status === "PENDING" ? {} : { timeProcessed: item.updatedAt }),
  };
}

/**
 * The batch as a whole. `PayoutBatchHeaderInput` (below) is the sender's
 * header plus the PayPal-generated status; a batch READ is that plus its
 * items, so it extends rather than restates it.
 */
export interface PayoutBatchInput extends PayoutBatchHeaderInput {
  items: PayoutItemInput[];
}

/**
 * A Payouts v1 batch — `GET /v1/payments/payouts/{id}` and the `resource` of
 * every PAYMENT.PAYOUTSBATCH.* event.
 *
 * Field set: https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#definition-payout_batch
 * `total_items` / `total_pages` are the paging figures PayPal reports beside
 * the header; the emulator answers a batch in one page, so total_pages is 1
 * whenever there is anything to page over.
 */
export function buildPayoutBatch(
  input: PayoutBatchInput,
): Record<string, unknown> {
  const { items } = input;

  return {
    batch_header: buildPayoutBatchHeader(input),
    total_items: items.length,
    total_pages: items.length === 0 ? 0 : 1,
    items: items.map(buildPayoutItem),
    links: [
      selfLink(`${getMockPublicUrl()}/v1/payments/payouts/${input.batchId}`),
    ],
  };
}

export interface PayoutBatchHeaderInput {
  batchId: string;
  status: string;
  senderBatchId: string;
  emailSubject?: string;
  amount: number;
  currency: string;
  fees: number;
  createTime: string;
  completedTime?: string;
}

/**
 * A STORED batch as the header builder's input — the create 201, a batch
 * read, and the `resource` of every PAYMENT.PAYOUTSBATCH.* event all start
 * from this row, so the mapping is written once.
 */
export function payoutBatchHeaderWireInput(
  batch: PayoutBatch,
): PayoutBatchHeaderInput {
  return {
    batchId: batch.id,
    status: batch.status,
    senderBatchId: batch.senderBatchId,
    ...(batch.emailSubject ? { emailSubject: batch.emailSubject } : {}),
    amount: batch.amount,
    currency: batch.currency,
    fees: batch.fees,
    createTime: batch.createdAt,
    ...(batch.completedAt ? { completedTime: batch.completedAt } : {}),
  };
}

/**
 * A Payouts v1 batch HEADER on its own — the create 201's whole body (PayPal
 * answers the create with the header and a link, not with the items) and the
 * header nested inside a batch read.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#definition-payout_batch_header
 */
export function buildPayoutBatchHeader(
  input: PayoutBatchHeaderInput,
): Record<string, unknown> {
  const {
    batchId,
    status,
    senderBatchId,
    emailSubject,
    amount,
    currency,
    fees,
    createTime,
    completedTime,
  } = input;

  return {
    payout_batch_id: batchId,
    batch_status: status,
    time_created: createTime,
    ...(completedTime ? { time_completed: completedTime } : {}),
    sender_batch_header: {
      sender_batch_id: senderBatchId,
      ...(emailSubject ? { email_subject: emailSubject } : {}),
    },
    amount: money(amount, currency),
    fees: money(fees, currency),
  };
}

/** The create 201: the batch header plus the link that reads it back. */
export function buildPayoutCreated(
  input: PayoutBatchHeaderInput,
): Record<string, unknown> {
  return {
    batch_header: buildPayoutBatchHeader(input),
    links: [
      selfLink(`${getMockPublicUrl()}/v1/payments/payouts/${input.batchId}`),
    ],
  };
}

// ─── Payment Method Tokens v3: the vault ─────────────────────────────────────
//
// Two resources, one shape: a SETUP token is a temporary hold on an
// instrument, and the PAYMENT token it is exchanged for is the saved
// instrument itself. Both answer with `id`, `customer`, `payment_source` and
// `links`; only the setup token carries a `status`, because only it has a
// state a caller must wait on.
// https://developer.paypal.com/docs/api/payment-tokens/v3/

/** Where the vault's own resources live. */
const VAULT_PATH = "v3/vault";

/**
 * The customer id PayPal would have minted for this buyer: `customer_` and
 * twelve digits derived from the email, so the same buyer keeps the same
 * customer id across restarts and a second saved method lands in the same
 * vault as the first. 21 characters, inside the 22 PayPal's own
 * `merchant_partner_customer_id` allows — its real ids read
 * `customer_4029352051`, and a derived one has to look like one.
 */
export function vaultCustomerIdFor(email: string): string {
  // FNV-1a, then digits — the same derivation payerIdFor uses, over a
  // numeric alphabet because PayPal's customer ids are numeric.
  let hash = 0x811c9dc5;
  for (let i = 0; i < email.length; i++) {
    hash ^= email.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  let out = "";
  for (let i = 0; i < 12; i++) {
    out += String(hash % 10);
    hash = Math.imul(hash ^ (i + 1), 0x01000193) >>> 0;
  }
  return `customer_${out}`;
}

/**
 * A vaulted instrument as the wire reports it. Cards report the brand, the
 * last four digits and the expiry — never the number; a PayPal wallet
 * reports the agreement's usage and the payer it belongs to.
 */
export interface VaultSourceInput {
  type: "CARD" | "PAYPAL";
  brand?: string;
  lastDigits?: string;
  expiry?: string;
  name?: string;
  email?: string;
  usageType?: string;
  usagePattern?: string;
  description?: string;
}

/**
 * `payment_source` for a vault response.
 * https://developer.paypal.com/api/payment-tokens/save-without-purchase/cards
 * https://developer.paypal.com/api/payment-tokens/save-without-purchase/paypal
 */
function vaultSource(input: VaultSourceInput): Record<string, unknown> {
  if (input.type === "CARD") {
    return {
      card: {
        ...(input.name ? { name: input.name } : {}),
        ...(input.lastDigits ? { last_digits: input.lastDigits } : {}),
        ...(input.brand ? { brand: input.brand } : {}),
        ...(input.expiry ? { expiry: input.expiry } : {}),
      },
    };
  }
  return {
    paypal: {
      ...(input.description ? { description: input.description } : {}),
      ...(input.usagePattern ? { usage_pattern: input.usagePattern } : {}),
      ...(input.usageType ? { usage_type: input.usageType } : {}),
      ...(input.email ? { email_address: input.email } : {}),
      ...(input.email ? { payer_id: payerIdFor(input.email) } : {}),
    },
  };
}

/** `customer`, which every vault response carries once a token exists. */
function vaultCustomer(input: {
  customerId: string;
  merchantCustomerId?: string;
}): Record<string, unknown> {
  return {
    id: input.customerId,
    ...(input.merchantCustomerId
      ? { merchant_customer_id: input.merchantCustomerId }
      : {}),
  };
}

export interface VaultSetupTokenInput {
  id: string;
  /** PAYER_ACTION_REQUIRED until the buyer approves, then APPROVED. */
  status: "PAYER_ACTION_REQUIRED" | "APPROVED";
  customerId: string;
  merchantCustomerId?: string;
  source: VaultSourceInput;
}

/**
 * A setup token — the 201 of `POST /v3/vault/setup-tokens` and the body of
 * `GET /v3/vault/setup-tokens/{id}`.
 *
 * The links follow the token's state, exactly as PayPal's own samples do:
 * `approve` while the buyer still has to consent (a card with a 3D Secure
 * contingency, or any PayPal wallet), `confirm` once it is approved and can
 * be exchanged for a payment token, and `self` always. A caller that follows
 * links alone can therefore never be offered an exchange the vault would
 * refuse.
 * https://developer.paypal.com/api/payment-tokens/save-without-purchase/paypal
 */
export function buildVaultSetupToken(
  input: VaultSetupTokenInput,
): Record<string, unknown> {
  const base = getMockPublicUrl();
  const href = `${base}/${VAULT_PATH}/setup-tokens/${input.id}`;
  const links: Link[] = [];
  if (input.status === "PAYER_ACTION_REQUIRED") {
    // Real PayPal sends the buyer to paypal.com; offline the approval page
    // PayPal Emulator serves is the same leg, reached by the same rel.
    links.push(selfLink(`${base}/approve?token=${input.id}`, "approve", "GET"));
  } else {
    links.push(
      selfLink(`${base}/${VAULT_PATH}/payment-tokens`, "confirm", "POST"),
    );
  }
  links.push(selfLink(href));

  return {
    id: input.id,
    customer: vaultCustomer(input),
    status: input.status,
    payment_source: vaultSource(input.source),
    links,
  };
}

export interface VaultPaymentTokenInput {
  id: string;
  customerId: string;
  merchantCustomerId?: string;
  source: VaultSourceInput;
}

/**
 * A STORED token as this builder's input — written once, because a create
 * 201, a vault read, an entry of a customer's vault and the `resource` of
 * every VAULT.PAYMENT-TOKEN.* event all start from the same row.
 */
export function vaultTokenWireInput(token: VaultToken): VaultPaymentTokenInput {
  return {
    id: token.id,
    customerId: token.customerId,
    ...(token.merchantCustomerId
      ? { merchantCustomerId: token.merchantCustomerId }
      : {}),
    source: {
      type: token.sourceType,
      ...(token.cardBrand ? { brand: token.cardBrand } : {}),
      ...(token.cardLastDigits ? { lastDigits: token.cardLastDigits } : {}),
      ...(token.cardExpiry ? { expiry: token.cardExpiry } : {}),
      ...(token.cardName ? { name: token.cardName } : {}),
      ...(token.email ? { email: token.email } : {}),
      ...(token.usageType ? { usageType: token.usageType } : {}),
      ...(token.usagePattern ? { usagePattern: token.usagePattern } : {}),
      ...(token.description ? { description: token.description } : {}),
    },
  };
}

/**
 * A payment token — the saved payment method. The 201 of
 * `POST /v3/vault/payment-tokens`, the body of
 * `GET /v3/vault/payment-tokens/{id}`, each entry of a customer's vault, and
 * the `resource` of VAULT.PAYMENT-TOKEN.CREATED / DELETED.
 *
 * No `status`: a payment token that exists IS vaulted, which is why PayPal's
 * own sample response has no status field at all.
 * https://developer.paypal.com/api/payment-tokens/save-without-purchase/paypal
 */
export function buildVaultPaymentToken(
  input: VaultPaymentTokenInput,
): Record<string, unknown> {
  const href = `${getMockPublicUrl()}/${VAULT_PATH}/payment-tokens/${input.id}`;
  return {
    id: input.id,
    customer: vaultCustomer(input),
    payment_source: vaultSource(input.source),
    links: [selfLink(href), selfLink(href, "delete", "DELETE")],
  };
}

/**
 * One customer's vault — `GET /v3/vault/payment-tokens?customer_id=…`.
 *
 * `total_items` and `total_pages` appear only when the caller asked for them
 * with `total_required`, which is what PayPal documents that parameter to
 * mean: an integration that reads the totals unconditionally must learn here
 * that it has to request them.
 * https://developer.paypal.com/docs/api/payment-tokens/v3/#customer-payment-tokens_get
 */
export function buildVaultTokenList(input: {
  customerId: string;
  tokens: VaultPaymentTokenInput[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalRequired: boolean;
}): Record<string, unknown> {
  const base = getMockPublicUrl();
  const query = (page: number) =>
    `${base}/${VAULT_PATH}/payment-tokens?customer_id=${encodeURIComponent(
      input.customerId,
    )}&page=${page}&page_size=${input.pageSize}&total_required=${input.totalRequired}`;
  const totalPages = Math.max(1, Math.ceil(input.totalItems / input.pageSize));
  // PayPal's own sample answers with `self`, `first` and `last` — the three
  // that let a caller walk the vault without counting pages itself.
  const links: Link[] = [
    selfLink(query(input.page)),
    selfLink(query(1), "first", "GET"),
    selfLink(query(totalPages), "last", "GET"),
  ];

  return {
    customer: { id: input.customerId },
    payment_tokens: input.tokens.map(buildVaultPaymentToken),
    ...(input.totalRequired
      ? { total_items: input.totalItems, total_pages: totalPages }
      : {}),
    links,
  };
}
