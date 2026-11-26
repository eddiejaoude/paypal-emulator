/**
 * A HAND-MAINTAINED list of the routes `lib/emulator/handlers/router.ts` is
 * believed to serve. Nothing here is read from the router, parsed out of it,
 * or generated: every row was typed by a person, and a route added to the
 * router and to no list is still unheld by anything. That limitation is the
 * openapi census's own (issue #222), and moving the list has not removed it.
 *
 * What one list does buy: a route recorded for one census cannot be missing
 * from the other, because both read these rows.
 *
 *   • tests/unit/emulator-openapi.test.ts — every gated route resolves to a
 *     vendored operation, every ungated one resolves to none, and the gated
 *     count matches the vendored operations one for one.
 *   • tests/unit/emulator-replay-table.test.ts — every POST and PATCH route
 *     has a row in the per-operation replay table, and every row of that table
 *     is a route (issue #283).
 *   • tests/unit/emulator-compatibility-matrix.test.ts — every route has a
 *     row in the compatibility evidence matrix, and every row of that matrix
 *     is a route (issue #283 item 13). That guard also dispatches each row
 *     against the router itself, which is the one consumer that does not take
 *     these rows on trust.
 *
 * Path segments carry sample ids (`ORD-1`), because both consumers match a
 * concrete request path rather than a template.
 */

export interface RouterRoute {
  readonly method: string;
  /** Mutable element type only because `findOperation` takes `string[]`. */
  readonly segments: string[];
  /**
   * Why the spec gate does not validate this route, or null when it does.
   * `findOperation` returning null IS what ungated means: the request reaches
   * its handler with nothing but that handler's own rules between it and the
   * store.
   */
  readonly ungated: string | null;
}

function gated(method: string, segments: string[]): RouterRoute {
  return { method, segments, ungated: null };
}

function ungatedRoute(
  method: string,
  segments: string[],
  why: string,
): RouterRoute {
  return { method, segments, ungated: why };
}

/** The reasons, named once so a family's rows cannot disagree about why. */
const DISPUTES_UNGATED = "Disputes v1 is ungated";
const PAYOUTS_UNGATED =
  "Payouts v1 is ungated: sandbox answers VALIDATION_ERROR";

export const HAND_MAINTAINED_ROUTES: readonly RouterRoute[] = [
  // ── Gated: PayPal publishes a contract, and the emulator validates
  // against the vendored slice before dispatch. ─────────────────────────
  gated("POST", ["v2", "checkout", "orders"]),
  gated("GET", ["v2", "checkout", "orders", "ORD-1"]),
  gated("POST", ["v2", "checkout", "orders", "ORD-1", "capture"]),
  gated("POST", ["v2", "checkout", "orders", "ORD-1", "authorize"]),
  gated("PATCH", ["v2", "checkout", "orders", "ORD-1"]),
  gated("POST", ["v2", "checkout", "orders", "ORD-1", "track"]),
  gated("PATCH", ["v2", "checkout", "orders", "ORD-1", "trackers", "TRK-1"]),
  gated("POST", ["v2", "payments", "captures", "CAP-1", "refund"]),
  gated("POST", ["v2", "payments", "authorizations", "AUTH-1", "capture"]),
  gated("POST", ["v2", "payments", "authorizations", "AUTH-1", "void"]),
  gated("GET", ["v2", "payments", "captures", "CAP-1"]),
  gated("GET", ["v2", "payments", "authorizations", "AUTH-1"]),
  gated("GET", ["v2", "payments", "refunds", "REF-1"]),
  gated("POST", ["v1", "billing", "subscriptions"]),
  gated("GET", ["v1", "billing", "subscriptions", "I-1"]),
  gated("PATCH", ["v1", "billing", "subscriptions", "I-1"]),
  gated("POST", ["v1", "billing", "subscriptions", "I-1", "suspend"]),
  gated("POST", ["v1", "billing", "subscriptions", "I-1", "cancel"]),
  gated("POST", ["v1", "billing", "subscriptions", "I-1", "activate"]),
  gated("POST", ["v1", "billing", "subscriptions", "I-1", "revise"]),
  gated("POST", ["v1", "billing", "subscriptions", "I-1", "capture"]),
  gated("GET", ["v1", "billing", "subscriptions", "I-1", "transactions"]),
  gated("GET", ["v1", "billing", "plans"]),
  gated("POST", ["v1", "billing", "plans"]),
  gated("GET", ["v1", "billing", "plans", "P-1"]),
  gated("PATCH", ["v1", "billing", "plans", "P-1"]),
  gated("POST", ["v1", "billing", "plans", "P-1", "activate"]),
  gated("POST", ["v1", "billing", "plans", "P-1", "deactivate"]),
  gated("POST", ["v1", "billing", "plans", "P-1", "update-pricing-schemes"]),
  gated("POST", ["v1", "catalogs", "products"]),
  gated("GET", ["v1", "catalogs", "products"]),
  gated("GET", ["v1", "catalogs", "products", "PROD-1"]),
  gated("PATCH", ["v1", "catalogs", "products", "PROD-1"]),
  gated("POST", ["v1", "notifications", "webhooks"]),
  gated("GET", ["v1", "notifications", "webhooks"]),
  gated("GET", ["v1", "notifications", "webhooks", "WH-1"]),
  gated("PATCH", ["v1", "notifications", "webhooks", "WH-1"]),
  gated("DELETE", ["v1", "notifications", "webhooks", "WH-1"]),
  gated("GET", ["v1", "notifications", "webhooks-events", "EV-1"]),
  gated("POST", ["v1", "notifications", "webhooks-events", "EV-1", "resend"]),
  gated("POST", ["v1", "notifications", "verify-webhook-signature"]),
  gated("POST", ["v3", "vault", "setup-tokens"]),
  gated("GET", ["v3", "vault", "setup-tokens", "SETUP-1"]),
  gated("POST", ["v3", "vault", "payment-tokens"]),
  gated("GET", ["v3", "vault", "payment-tokens"]),
  gated("GET", ["v3", "vault", "payment-tokens", "VT-1"]),
  gated("DELETE", ["v3", "vault", "payment-tokens", "VT-1"]),
  gated("GET", ["v1", "reporting", "balances"]),
  gated("POST", ["v2", "invoicing", "generate-next-invoice-number"]),
  gated("POST", ["v2", "invoicing", "invoices"]),
  gated("GET", ["v2", "invoicing", "invoices"]),
  gated("GET", ["v2", "invoicing", "invoices", "INV2-1"]),
  gated("PUT", ["v2", "invoicing", "invoices", "INV2-1"]),
  gated("POST", ["v2", "invoicing", "invoices", "INV2-1", "send"]),
  gated("POST", ["v2", "invoicing", "invoices", "INV2-1", "cancel"]),
  gated("POST", ["v2", "invoicing", "invoices", "INV2-1", "payments"]),
  gated("POST", ["v2", "invoicing", "invoices", "INV2-1", "generate-qr-code"]),

  // ── Ungated, no contract exists to validate against. ──────────────────
  ungatedRoute(
    "POST",
    ["v1", "oauth2", "token"],
    "form-encoded; no OpenAPI document",
  ),
  ungatedRoute(
    "GET",
    ["v1", "identity", "openidconnect", "userinfo"],
    "Identity v1 is not vendored; the handler checks the login token",
  ),
  ungatedRoute(
    "GET",
    ["v1", "identity", "oauth2", "userinfo"],
    "Identity v1 is not vendored; the handler checks the login token",
  ),
  ungatedRoute(
    "GET",
    ["approve"],
    "PayPal Emulator's buyer-approval leg; PayPal's is paypal.com",
  ),
  ungatedRoute(
    "GET",
    ["v1", "notifications", "certs", "CERT-1"],
    "PayPal Emulator serves the verification certificate; Webhooks Management publishes no such operation",
  ),

  // ── Disputes v1: vendored, gate deliberately off. That API answers
  // validation with VALIDATION_ERROR, not INVALID_REQUEST (the slices'
  // README says so at length, and handlers/disputes.ts sends it), so
  // gating it would put the wrong envelope name on a real API. Every
  // dispute route the router serves is vendored, so the Explorer's catalog
  // marks each one served (#695). ──────────────────────────────────────
  ungatedRoute("GET", ["v1", "customer", "disputes"], DISPUTES_UNGATED),
  ungatedRoute(
    "GET",
    ["v1", "customer", "disputes", "PP-D-1"],
    DISPUTES_UNGATED,
  ),
  ...(
    [
      "accept-claim",
      "adjudicate",
      "provide-evidence",
      "send-message",
      "make-offer",
      "accept-offer",
      "escalate",
    ] as const
  ).map((action) =>
    ungatedRoute(
      "POST",
      ["v1", "customer", "disputes", "PP-D-1", action],
      DISPUTES_UNGATED,
    ),
  ),

  // ── Payouts v1: vendored by #227, gate deliberately off. NOT a gap and
  // NOT blocked on an issue — a decision, in the Disputes shape. Sandbox
  // answers a payout schema violation
  // `VALIDATION_ERROR / "Invalid request - see details"` with prose
  // `details[].issue` strings ("size must be between 1 and 15000") and
  // `items[0].receiver` field paths, so gating the slice would put
  // `INVALID_REQUEST` on an API that answers something else (PR #259,
  // credentialed; the slice's comment in scripts/vendor-openapi.mjs quotes
  // the run). lib/emulator/handlers/payouts.ts owns every payout refusal,
  // as it did before #227. ──────────────────────────────────────────────
  ungatedRoute("POST", ["v1", "payments", "payouts"], PAYOUTS_UNGATED),
  ungatedRoute(
    "GET",
    ["v1", "payments", "payouts", "PAYOUT-1"],
    PAYOUTS_UNGATED,
  ),
  ungatedRoute(
    "GET",
    ["v1", "payments", "payouts-item", "ITEM-1"],
    PAYOUTS_UNGATED,
  ),
  ungatedRoute(
    "POST",
    ["v1", "payments", "payouts-item", "ITEM-1", "cancel"],
    PAYOUTS_UNGATED,
  ),

  // ── Payments v2 find-eligible-methods: vendored with its own gate off
  // inside the gated Payments v2 slice. Sandbox answers field rules without
  // account details VALIDATION_ERROR and with account details INVALID_REQUEST.
  // Both use dotted fields, and the latter uses per-detail links instead of
  // the gate's JSON pointers and information_link, so the handler owns both
  // envelopes (#619 and #706, measured). ───────────────────────────────────
  ungatedRoute(
    "POST",
    ["v2", "payments", "find-eligible-methods"],
    "Payments v2 find-eligible-methods: sandbox uses distinct dotted-path envelopes",
  ),
];

/** The rows recorded as gated, i.e. validated before dispatch. */
export const GATED_ROUTES: readonly RouterRoute[] =
  HAND_MAINTAINED_ROUTES.filter((route) => route.ungated === null);

/** The rows recorded as ungated, each with its reason. */
export const UNGATED_ROUTES: readonly RouterRoute[] =
  HAND_MAINTAINED_ROUTES.filter((route) => route.ungated !== null);
