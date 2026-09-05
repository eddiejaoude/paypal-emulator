/**
 * What the contract suite is allowed to PRINT.
 *
 * Every failure message this suite produces quotes a real PayPal response, so
 * the printing path is a credential- and PII-egress path: a maintainer pastes
 * a drift diff into a pull request, and a CI run uploads the report as an
 * artifact. Both must be safe to read.
 *
 * There is no new masking rule here, deliberately — a second implementation
 * beside Studio's own is exactly how a credential escapes (lib/redact.ts says
 * so, and it is right). This module only COMPOSES the two gates Studio
 * already ships, in the order they were designed to run:
 *
 *   1. `redactForStorage` (lib/redact.ts) — by KEY, on a JSON body, with the
 *      context to know that `number` is a secret under `payment_source.card`
 *      and data anywhere else, and that the token response is masked by
 *      allow-list rather than deny-list.
 *   2. `scrub` (lib/scrub.ts) — by SHAPE, over the resulting text: an email,
 *      a card number, a bearer token, `given_name`/`surname`/`address`/
 *      `phone` next to their keys. This is the payer-identity half, and it is
 *      the one that catches a field PayPal adds to a payload next quarter.
 *
 * Both are idempotent, so running them over an already-masked body is free
 * and cannot disagree with what the first pass produced.
 */

import { maskHeaderValue, redactForStorage } from "@/lib/redact";
import { scrub } from "@/lib/scrub";

/**
 * A response body, redacted and pretty-printed for a human.
 *
 * `path` is what tells gate 1 whether this is the OAuth token response (which
 * is masked by allow-list), so pass the request path the body came from.
 *
 * Order matters. Gate 1 needs the body as JSON, and gate 2 rewrites `"key":
 * "value"` pairs wholesale — including the quotes and the comma's neighbours —
 * so text that has been through it is no longer parseable. Indent between the
 * two: masked JSON in, pretty text out, and the `[redacted]` markers land in
 * a body a reader can still follow.
 */
export function redactBody(path: string, body: unknown): string {
  const { responseBody } = redactForStorage({
    path,
    requestBody: "",
    responseBody:
      typeof body === "string" ? body : JSON.stringify(body ?? null),
  });
  let pretty = responseBody;
  try {
    pretty = JSON.stringify(JSON.parse(responseBody) as unknown, null, 2);
  } catch {
    // Not JSON — a text/html error page, a truncated body, or a body that has
    // already been through this function. Printed as it came.
  }
  return scrub(pretty);
}

/**
 * One value inside a diff line — a status, an error name, a link rel, an id.
 *
 * Gate 1 works on bodies, not scalars, so a bare value goes through gate 2
 * only. That is the right gate for it: the values a diff prints are short
 * (`VALIDATION_ERROR`, `/purchase_units/@reference_id=='default'/amount`),
 * and what could hide in one is a token or an email, which is precisely what
 * `scrub` removes.
 */
export function redactValue(value: unknown): string {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return scrub(text ?? "null");
}

/**
 * Request headers as they may be logged: the Authorization value loses its
 * secret and keeps its scheme, and every other value is scrubbed by shape.
 */
export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = scrub(maskHeaderValue(name, value));
  }
  return out;
}
