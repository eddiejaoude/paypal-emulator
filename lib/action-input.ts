import "server-only";

/**
 * What a Server Action is allowed to be SENT.
 *
 * A Server Action is a public POST endpoint. `assertLocalRequest`
 * (app/actions/result.ts) decides who may call one; until #173 nothing decided
 * what they may pass, so an `amount` travelled verbatim into an Orders v2 body
 * and `amount.toFixed(2)` could put the string "NaN" — or a negative — in a
 * refund. These are the checks the money- and id-carrying actions apply to
 * their own arguments before a value reaches a request body or a request path.
 *
 * Two sibling modules validate the same vocabulary at other layers, and
 * neither can serve this one, because the three differ in how they REFUSE:
 *
 *   lib/emulator/validate.ts  answers a wire request with PayPal's own
 *                             `400 INVALID_REQUEST` envelope.
 *   lib/mcp/validate.ts       throws, because an MCP tool reports failure as
 *                             an exception (`isError`).
 *   here                      returns "valid or not" and leaves the refusal to
 *                             the caller, which returns `fail(message)` — a
 *                             Server Action that throws shows the developer a
 *                             Next.js digest, not a reason.
 *
 * Server-only: `isTrackedEventType` reads Studio's subscription catalogue
 * (lib/webhook-subscriptions.ts), which is itself server-only. Nothing here
 * needs a DOM or a request context, so the unit tests import it directly.
 */

import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";

/**
 * PayPal money: digits, optionally two decimals, no sign and no exponent.
 *
 * Thirteen integer digits is the ceiling, and it is a real one rather than a
 * round number: 10^13 in CENTS is 10^15, still inside the 2^53 range where a
 * double holds every cent exactly. Past that a "value" is a number this code
 * could not promise to send back unchanged — and ten trillion is already far
 * past any payment, well inside the `maxLength: 32` PayPal declares for
 * `money.value`. A formatted result that still matches this is a value the
 * API will read as the number that was meant.
 */
const MONEY = /^[0-9]{1,13}(\.[0-9]{1,2})?$/;

/** ISO-4217 as PayPal wants it: three upper-case letters. */
const CURRENCY = /^[A-Z]{3}$/;

/**
 * An id that can be interpolated into a request path as ONE segment.
 *
 * Deliberately a shape, not a catalogue. It has to accept every id the
 * emulator mints (`ORD-4KJ2M9`, `CAP-8F3K2P`, `AUTH-…`, `REF-…-0-1000`,
 * `I-JRNY…`, `PP-D-SAMPLE-01`, `INV2-SAMPLE-0001`, `PAYOUT-SAMPLE-03-1` —
 * lib/sample-ids.ts, lib/emulator/wire.ts) AND every shape real PayPal
 * returns, whose own specs declare `^[A-Z0-9]+$` for an order and
 * `^[0-9A-Z_]+$` for a disputed transaction. What it refuses is what an id
 * never contains and a path traversal always does: a slash, a dot, a space, a
 * `?`, a `%`, nothing at all, or more than 64 characters of it — the longest
 * id in either family (a webhook's `WH-…-…`) is under 40.
 *
 * Case is not enforced. Every id Studio mints or PayPal returns today is
 * upper-case, but refusing a lower-case one would invent a rule PayPal does
 * not publish, and the risk this check exists for does not depend on case.
 */
const PAYPAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;

/**
 * A PayPal enum value — `PROOF_OF_FULFILLMENT`, `REFUND_WITH_RETURN`.
 * Applied where PayPal publishes a long and growing list (dispute evidence
 * types) that Studio would only get wrong by copying: the shape refuses free
 * text and anything path- or JSON-shaped without pinning a vocabulary.
 */
const ENUM_TOKEN = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * An email address, checked to the extent an address can be: one `@`, no
 * spaces, and a dotted domain. Bounded 3–254 characters, which is what
 * PayPal's `email_address` schema declares.
 */
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

/**
 * PayPal's cap on dispute free text: "The maximum length of notes can be 2000
 * characters" (Disputes integration guide). Shared by the message, the
 * evidence notes and both notes on an offer.
 * https://developer.paypal.com/docs/disputes/integration-guide/
 */
export const MAX_DISPUTE_TEXT = 2000;

/** PayPal's `name.given_name` / `name.surname` maximum. */
export const MAX_NAME = 140;

/**
 * A money amount as the string PayPal's `value` field takes, or null when it
 * is not one. Accepts what the two callers actually hold — a form's string and
 * a component's parsed number — and normalises both to two decimals, so
 * "10" and 10 are one request body.
 *
 * Refused: NaN, ±Infinity, negative, zero, more precision than a cent, and
 * anything (`1e21`) whose formatted form is not a plain decimal.
 */
export function parseMoney(amount: unknown): string | null {
  let value: number;
  if (typeof amount === "number") {
    value = amount;
  } else if (typeof amount === "string" && MONEY.test(amount.trim())) {
    value = Number(amount.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(value) || value <= 0) return null;

  // Cent precision. The tolerance absorbs the float error in a total the
  // client added up — 10.1 + 20.2 is 30.299999999999997 — while still
  // refusing an amount that genuinely names a fraction of a cent (10.005),
  // which PayPal would reject and `toFixed` would silently round.
  const cents = value * 100;
  if (Math.abs(cents - Math.round(cents)) > 1e-6) return null;

  const formatted = (Math.round(cents) / 100).toFixed(2);
  // `toFixed` gives up on large numbers ((1e21).toFixed(2) is "1e+21"), so the
  // FORMATTED string — the one that would go over the wire — is checked too.
  return MONEY.test(formatted) ? formatted : null;
}

/**
 * A three-letter upper-case currency code. Not a supported-currency list:
 * PayPal's own `currency_code` schema is three characters and nothing more,
 * the set differs per API and per account, and refusing a code PayPal accepts
 * would be worse than forwarding one it rejects with its own message.
 */
export function isCurrencyCode(value: unknown): boolean {
  return typeof value === "string" && CURRENCY.test(value);
}

/**
 * True when `value` can be a PayPal resource id. `prefix` additionally
 * requires the emulator prefix the caller is about to derive an id from
 * (`captureIdFor` only means something for an `ORD-` id).
 */
export function isPayPalId(value: unknown, prefix?: string): boolean {
  if (typeof value !== "string" || !PAYPAL_ID.test(value)) return false;
  return prefix === undefined || value.startsWith(prefix);
}

/** True when `value` is one of the event types Studio subscribes to. */
export function isTrackedEventType(value: unknown): boolean {
  return typeof value === "string" && TRACKED_EVENT_TYPES.includes(value);
}

/** True when `value` has the shape of a PayPal enum member. */
export function isEnumToken(value: unknown): boolean {
  return typeof value === "string" && ENUM_TOKEN.test(value);
}

/** True when `value` can be an email address PayPal will accept. */
export function isEmail(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length >= 3 &&
    value.length <= 254 &&
    EMAIL.test(value)
  );
}

/**
 * A required free-text field: the trimmed string when there is one inside
 * `maxLength`, or null. Trimming is the point as much as the cap — a note of
 * three spaces is an empty note, and PayPal answers a blank required field
 * with a 400 that says nothing about which field.
 */
export function parseText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 && text.length <= maxLength ? text : null;
}

/**
 * An optional free-text field, three-valued because absent and invalid are
 * different answers: `undefined` when the caller sent nothing (or nothing but
 * whitespace — the empty input the dashboard's optional fields submit), the
 * trimmed string when it is usable, and null when it is present and too long
 * to send. The caller refuses only on null.
 */
export function parseOptionalText(
  value: unknown,
  maxLength: number,
): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  return parseText(value, maxLength);
}
