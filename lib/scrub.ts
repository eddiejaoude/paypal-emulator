/**
 * `scrub()` — remove anything credential- or person-shaped from a string.
 *
 * A pure leaf on purpose: no `server-only`, no database, no environment. Two
 * very different consumers need this rule and neither may drag the other's
 * dependencies in — the diagnostic bundle (lib/diagnostics.ts), which scrubs
 * every string it emits, and the sandbox contract suite
 * (tests/contract/support/redact.ts), whose failure messages print PayPal
 * responses.
 *
 * It is the SECOND gate, not the first. Credentials in a recorded exchange are
 * masked by key in lib/redact.ts, which knows the difference between
 * `payment_source.card.number` and any other `number`. This one is shape-based
 * and deliberately blunt: it runs over text that has already been through that
 * gate (or was never a body at all — a URL, an error message, a header) and
 * removes what looks like a secret or a person regardless of where it sits.
 * Blunt is correct here: the output is for a human reading a bug report, so a
 * false positive costs a masked identifier and a false negative costs a leaked
 * one.
 */

/** What a removed value looks like. One marker, so it is greppable. */
export const REDACTED = "[redacted]";

/**
 * `https://user:pass@host/…` — credentials in a URL's authority. Run first:
 * the pair rule below would otherwise leave the userinfo intact.
 */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

/**
 * `Bearer eyJ…`, `Basic dXNlcjpwdw==`. The scheme word goes too — a bundle
 * that still says "Bearer" invites a reader to wonder what followed it.
 */
const AUTH_SCHEME = /\b(?:bearer|basic|digest)[ \t]+[\w.~+/=-]+/gi;

/**
 * A sensitive value named next to its key, in a query string, a form body, a
 * JSON fragment or a header echoed into an error message: `client_secret=shh`,
 * `"access_token": "…"`, `Cookie: session=…`, `address="221B Baker Street"`.
 *
 * Two groups, one rule, because they leak the same way: credentials, and the
 * payer identity fields PayPal's payloads use. The KEY is replaced along with
 * the value — leaving `client_secret=[redacted]` behind tells a reader exactly
 * what to go looking for elsewhere.
 *
 * `phone` does NOT cover `business_phone` or `national_number`: `_` is a word
 * character, so `\bphone\b` never matches inside `business_phone`, and PayPal
 * spells the digits `national_number`. Both are named here for the reason
 * every other key is — this gate also runs over text that never went through
 * lib/redact.ts, where the same two keys are masked by key (issue #218).
 */
const SECRET_PAIR =
  /["']?\b(?:client[_-]?secret|client[_-]?id|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|auth[_-]?token|authorization|cookie|set-cookie|secret|token|password|passwd|pwd|security[_-]?code|cvv|cvc|card[_-]?number|account[_-]?number|pan|address|address[_-]?line[_-]?\d|line[12]|postal[_-]?code|admin[_-]?area[_-]?\d|phone|phone[_-]?number|business[_-]?phone|national[_-]?number|given[_-]?name|surname|full[_-]?name)\b["']?[ \t]*[=:][ \t]*(?:"[^"]*"|'[^']*'|[^\s&;,"'}\])]+)/gi;

/**
 * Any address that identifies a person. Never useful for debugging Studio.
 *
 * The lookbehind starts a match only where a local part can start. Without
 * it a long run of local-part characters with no `@` (a 200 kB webhook
 * field) is rescanned from every one of its positions, which is quadratic:
 * the debugging session export measured minutes on one such payload.
 */
const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** 13–19 digits, optionally grouped — a card number's shape. */
const PAN = /\b(?:\d[ -]?){13,19}\b/g;

/**
 * A long unbroken opaque run: a JWT, a minted access token, a session id.
 * Deliberately above every identifier Studio itself emits (a UUID
 * transmission id is 36 characters, a PayPal debug id 13, an order id far
 * less), so this catches what leaked, not what the bundle is for.
 */
const LONG_OPAQUE = /[A-Za-z0-9+/=_-]{40,}/g;

/**
 * Remove anything credential- or person-shaped from one string.
 *
 * Exported for the adversarial tests: they assert on this directly as well as
 * through the whole bundle, so a rule can be pinned to the shape it defends.
 */
export function scrub(value: string): string {
  return value
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(AUTH_SCHEME, REDACTED)
    .replace(SECRET_PAIR, REDACTED)
    .replace(EMAIL, REDACTED)
    .replace(PAN, REDACTED)
    .replace(LONG_OPAQUE, REDACTED);
}
