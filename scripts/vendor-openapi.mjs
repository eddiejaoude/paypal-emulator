#!/usr/bin/env node
/**
 * vendor-openapi — refresh the pinned PayPal OpenAPI slices the emulator
 * validates requests against.
 *
 *   npm run paypal:vendor    # rewrite lib/emulator/openapi/specs and the catalog
 *   npm run paypal:check     # fail if the vendored files drifted from the pin
 *
 * PayPal publishes its REST contracts as OpenAPI 3 documents in
 * github.com/paypal/paypal-rest-api-specifications. Those documents are the
 * only honest source for "what does sandbox reject?" — every hand-ported
 * validation rule is a guess that rots. So the emulator validates against
 * them directly.
 *
 * The upstream documents are 2.4 MB of JSON, most of it responses, prose and
 * examples for endpoints the emulator does not serve. Shipping that in the
 * server bundle to read `required: ["intent"]` would be silly, so this script
 * vendors a SLICE: for the operations the emulator actually routes, the
 * request body schema and the query/path parameters, plus the transitive
 * `$ref` closure of those schemas — copied verbatim, key for key. Nothing is
 * rewritten, reworded or invented; keys that carry no validation meaning
 * (`description`, `title`, `example`, `x-*`) are dropped, and which ones are
 * dropped is listed in the generated README.
 *
 * Refreshing is a deliberate, reviewed commit: bump SPEC_COMMIT, run this,
 * read the diff. `--check` in CI would need the network, so it is a local
 * tool — `tests/unit/emulator-openapi.test.ts` is what guards the vendored
 * files' shape offline, and `tests/unit/vendor-openapi.test.ts` is what holds
 * the generated slices and catalog READMEs to their templates (`readmeOf`,
 * `catalogReadmeOf`).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
// The upstream repository and the blob-id helper the freshness check compares
// against, imported rather than repeated: a second copy of "how git names a
// blob" is a second thing that can be subtly wrong, and a second spelling of
// the repository is a baseline that can claim provenance it does not have
// (#338, review of #406).
import { blobSha, UPSTREAM_REPO } from "./openapi-drift.mjs";

// ─── Configuration ──────────────────────────────────────────────────────────

/**
 * The pinned upstream commit. Bump it, re-run, review the diff — never let a
 * spec change arrive silently, because a tightened `required` becomes a 400
 * for every user of the emulator.
 */
const SPEC_COMMIT = "90e8041ffe02d80c452d2b476bedd59a8d219bdc";

/** Upstream's tree at the pin. Its `openapi/` holds the documents. */
const RAW_ROOT = `https://raw.githubusercontent.com/${UPSTREAM_REPO}/${SPEC_COMMIT}`;
const RAW = `${RAW_ROOT}/openapi`;

/**
 * The emulated surface, spec by spec: every (method, path template) that
 * `lib/emulator/handlers/router.ts` routes and PayPal publishes a contract
 * for. Adding a route to the router means adding it here. `operations` is
 * what is SERVED: the Explorer catalog marks those operations emulated.
 * `operations` less `ungatedOperations`, on a slice that is not
 * `gate: false` as a whole, is what is VALIDATED: the vendored slice is what
 * the pre-dispatch gate checks a request against.
 *
 * Be precise about what guards that, because the imprecise version is what
 * issue #222 was: `tests/unit/emulator-openapi.test.ts` holds TWO lists —
 * the routes it expects to be gated and the routes it expects not to be —
 * and checks each row against `findOperation` plus the total against
 * `ALL_OPERATIONS`. It fails on a row that disagrees with the vendored
 * slices. It CANNOT fail on a route added to the router and to neither
 * list: that route simply nulls, silently. The lists are maintained by
 * hand against this file and the router, and nothing but review keeps them
 * honest.
 *
 * Not listed, deliberately:
 *   POST /v1/oauth2/token   PayPal publishes no OpenAPI document for the
 *                           token exchange (it is form-encoded, not JSON);
 *                           lib/emulator/handlers/oauth.ts owns its rules.
 *   GET  /approve           PayPal Emulator's own buyer-approval leg. At real PayPal
 *                           this happens on paypal.com, so there is no
 *                           contract to validate against.
 *   GET  /v1/notifications/certs/{id}
 *                           The certificate the signature-verification
 *                           chain reads. Webhooks Management publishes no
 *                           such operation at all — the cert is served from
 *                           PayPal's REST host outside that document.
 *
 * The five further dispute actions the router serves (provide-evidence,
 * send-message, make-offer, accept-offer, escalate) ARE listed, in the
 * Disputes v1 slice below. That slice is ungated wholesale, so vendoring
 * them buys no validation; what it buys is the Explorer catalog's
 * `emulated: true`, which `catalogOf` reads from this same list. Leaving
 * them out told the Explorer the emulator could not serve routes it does
 * (#695).
 *
 * tests/unit/emulator-openapi.test.ts lists every ungated route one by one,
 * with the reason on each row, so the operation count above cannot imply a
 * coverage it does not have — which is exactly how the subscription capture
 * and transaction list stayed ungated for as long as they did (issue #222).
 */
const SLICES = [
  {
    file: "checkout_orders_v2.json",
    out: "checkout_orders_v2",
    docs: "https://developer.paypal.com/api/orders/v2",
    // `order_tracker_request.capture_id` keeps `required` and `type` and
    // loses its width and prefix rules — `minLength: 1`, `maxLength: 50`,
    // `pattern: ^[a-zA-Z0-9]*$` — for the reason PARAM_KEEP drops every
    // parameter pattern: PayPal's own capture ids are bare alphanumerics
    // and PayPal Emulator's are `CAP-8F3K2P` (lib/sample-ids.ts,
    // lib/emulator/wire.ts `captureIdFor`), so the document's pattern would
    // refuse the very capture id the emulator just handed out and no
    // shipment could ever be tracked. Presence and blankness stay with
    // lib/emulator/handlers/tracking.ts, which is where they have to be once
    // `minLength` goes with the pattern.
    relaxIds: [["order_tracker_request", "capture_id"]],
    // `patch.from` and `patch.path` keep NO validation keywords, the same
    // relaxation the three v1 patch families carry (see below) and for the
    // same reason: a rule the gate enforces and PayPal does not is a refusal
    // this emulator invents. Measured credentialed on
    // `PATCH /v2/checkout/orders/{id}` (#418, three probe rounds):
    //
    //   • a `replace` carrying `from: 42` answers 204, where the vendored
    //     `string` type made this gate answer
    //     `400 /0/from INVALID_PARAMETER_SYNTAX`. #257 relaxed the three v1
    //     families on this field and left Orders v2 alone deliberately,
    //     because its patch vocabulary is its own; this is that measurement
    //     for this family.
    //   • `path: 42` answers `422 UNPROCESSABLE_ENTITY`, field `path`, issue
    //     `INVALID_JSON_POINTER_FORMAT`, which is a STATUS a pre-dispatch
    //     400 cannot carry. lib/emulator/handlers/orders.ts already answered
    //     exactly that (`applyOperation`, the non-string `path` branch) and
    //     the gate's type check was shadowing it. The Billing and Catalog v1
    //     families answer the same mistake `400 /0/path INVALID_PATCH_PATH`
    //     from the gate, and Webhooks v1 (since #613) from its own handler,
    //     so no reading is copied onto another family.
    //
    // `path` loses its bounds and its pattern with the type, which is what
    // `handlerOwned` means, and no rule moves with them on the route that
    // was measured: the document writes `minLength: 0`,
    // `maxLength: 2147483647` and `pattern: ^[\S\s]*$`, so the type check
    // was the only one of the four that could ever fire. An ABSENT `path`
    // is untouched too, because `patch.required` is `["op"]` alone: the
    // handler's own PATCH_PATH_REQUIRED 422 answered that before this
    // change and answers it after.
    //
    // IT REACHES TWO ROUTES, not one, and that is the entry's real blast
    // radius (review of PR #436). `handlerOwned` deletes keywords from the
    // COMPONENT, and both operations in this document that vendor
    // `patch_request` reach the same `patch` component: the order patch,
    // which #418 measured, and
    // `PATCH /v2/checkout/orders/{id}/trackers/{tracker_id}`. Three answers
    // moved on the tracker route as a consequence: a wrong-typed `from` is
    // applied with a 204 (its handler never reads the field either), a
    // wrong-typed `path` reaches its handler instead of the gate's type
    // name, and a non-object member follows MISMATCH_ISSUES to
    // MALFORMED_REQUEST_JSON. #433 measured all three against sandbox on
    // 2026-10-01: the `from` and the non-object answers match, and sandbox
    // answers the wrong-typed `path` 500 INTERNAL_SERVICE_ERROR, which the
    // emulator deliberately does not copy. The handler answers it
    // `422 UNPROCESSABLE_ENTITY path NOT_PATCHABLE` (#623), the answer
    // sandbox gives a string `path` outside the three a tracker patch can
    // address, so a client is told not to retry rather than handed a 500.
    // All three are pinned in tests/unit/emulator-tracking.test.ts.
    //
    // The alternative was narrowing the strip to the one measured route,
    // and it was rejected: `patch` is one component in PayPal's own
    // document, so narrowing means this script copying it per operation,
    // which makes the slice a shape upstream does not have and makes every
    // future `handlerOwned` entry ambiguous about which copy it hits. The
    // relaxation is also the honest answer on the tracker route by the same
    // argument #257 made: `move` and `copy` are refused on every patch
    // route PayPal publishes, so no operation there can read a `from`.
    handlerOwned: [
      ["patch", "from"],
      ["patch", "path"],
    ],
    operations: [
      ["post", "/v2/checkout/orders"],
      ["get", "/v2/checkout/orders/{id}"],
      ["patch", "/v2/checkout/orders/{id}"],
      ["post", "/v2/checkout/orders/{id}/capture"],
      ["post", "/v2/checkout/orders/{id}/authorize"],
      ["post", "/v2/checkout/orders/{id}/track"],
      ["patch", "/v2/checkout/orders/{id}/trackers/{tracker_id}"],
    ],
  },
  {
    file: "payments_payment_v2.json",
    out: "payments_payment_v2",
    docs: "https://developer.paypal.com/api/payments/v2",
    // `find-eligible-methods` is vendored for the record, served, and NOT
    // gated (`ungatedOperations`), because the gate cannot reproduce either
    // response envelope. Measured credentialed against
    // api-m.sandbox.paypal.com on 2026-10-01 (#619, #706):
    //
    //   include_account_details absent, customer.country_code "USA"
    //     → 400 VALIDATION_ERROR at `customer.country_code`
    //   include_account_details true, customer.country_code "USA"
    //     → 400 INVALID_REQUEST at `customer.country_code`, with `links: []`
    //       on each detail and no top-level `information_link`
    //   purchase_units "x"
    //     → 400 INVALID_REQUEST `purchase_units` MALFORMED_REQUEST_JSON
    //
    // Both field-rule paths use dotted fields (including
    // `eligibility_purchase_unit_requests` without account details) rather
    // than the document's JSON pointers. Gating would answer every case
    // `INVALID_REQUEST` with `/customer/country_code` style pointers and an
    // `information_link`, so lib/emulator/handlers/payments.ts owns both
    // envelopes. Vendoring the operation still marks it served in the API
    // Explorer catalog, which reads this list.
    ungatedOperations: [["post", "/v2/payments/find-eligible-methods"]],
    operations: [
      ["get", "/v2/payments/authorizations/{authorization_id}"],
      ["post", "/v2/payments/authorizations/{authorization_id}/capture"],
      ["post", "/v2/payments/authorizations/{authorization_id}/void"],
      ["get", "/v2/payments/captures/{capture_id}"],
      ["post", "/v2/payments/captures/{capture_id}/refund"],
      ["get", "/v2/payments/refunds/{refund_id}"],
      ["post", "/v2/payments/find-eligible-methods"],
    ],
  },
  {
    file: "billing_subscriptions_v1.json",
    out: "billing_subscriptions_v1",
    docs: "https://developer.paypal.com/api/subscriptions/v1",
    // The two ids a caller echoes back into a Subscriptions request keep
    // their `required` and `type`, and lose their width and prefix rules —
    // `minLength`, `maxLength`, `pattern`.
    //
    // The document fixes `product_id` at exactly 22 characters matching
    // `^PROD-[A-Z0-9]*$` (`PROD-6XB24663H4980961P`) and `plan_id` at exactly
    // 26 matching `^P-[A-Z0-9]*$` (`P-5ML4271244454362WXNWU5NQ`). Both
    // describe an id PayPal itself minted, and neither survives contact with
    // a legal request:
    //
    //   • PayPal's OWN Catalog document types a caller-supplied product id as
    //     6–50 characters with no pattern at all, and PayPal honours it — so
    //     the product `TIER2_PRO` that Catalog accepts is a product this
    //     pattern says no plan may reference. The two documents disagree;
    //     the looser one is the one PayPal enforces.
    //   • Plan ids are generated by PayPal, so a real integration cannot get
    //     this wrong — while the emulator honours a caller-supplied plan id
    //     on purpose, which is what makes PayPal Emulator's offline catalog
    //     reproducible (`P-OFFLINE-PRO_MONTHLY-USD`, lib/catalog/ids.ts).
    //   • The emulator mints `PROD-<12>` and `P-<10>`, readable and short by
    //     design (lib/sample-ids.ts), so PayPal's widths would refuse the
    //     very id the emulator just handed out and no integration could get
    //     past its first plan.
    //
    // Nothing else is relaxed. Every other length rule stands, including the
    // ones PayPal's own 400 examples demonstrate — `country_code: "USA"` is
    // an INVALID_STRING_LENGTH in openapi/payments_payment_v2.json.
    relaxIds: [
      ["plan_request_POST", "product_id"],
      ["subscription_request_post", "plan_id"],
      ["subscription_revise_request", "plan_id"],
    ],
    // `patch.from` keeps NO validation keywords. The document types it
    // `string`; PayPal never reads it on this family, so the type is a rule
    // that cannot fire there and does fire here — a refusal the API does not
    // make, which is the divergence this gate exists to prevent, pointing the
    // wrong way.
    //
    // Measured, not read (#257's credentialed runs, sandbox):
    // `PATCH /v1/billing/plans/{id}` answers 204 to a `replace` carrying
    // `from: 42` and to one carrying `from: ""`, and 204 to an `add`
    // carrying `from: 42`. The two ops that would USE a `from` never get
    // that far: `move` and `copy` are refused `422 /0/op
    // UNSUPPORTED_PATCH_OPERATION` whatever `from` holds, including when it
    // is absent. So no op on this family reaches the field.
    //
    // The type goes alone: `from` carries no other keyword, and the walker
    // switches on `type`, so removing it leaves nothing that can never fire.
    //
    // No handler reads `from` either. `handlePatchPlan`,
    // `handlePatchSubscription` and the products and webhooks patch handlers
    // never touch the field, so it is unvalidated on BOTH surfaces, by
    // design: `handlerOwned` says whose the whole rule set is, and here that
    // rule set is empty because neither surface has a rule to apply. "Handed
    // to the handlers" in #257 means that and nothing more, so nobody goes
    // looking in plans.ts for a rule that is not there.
    handlerOwned: [["patch", "from"]],
    operations: [
      ["post", "/v1/billing/plans"],
      ["get", "/v1/billing/plans"],
      ["get", "/v1/billing/plans/{id}"],
      ["patch", "/v1/billing/plans/{id}"],
      ["post", "/v1/billing/plans/{id}/activate"],
      ["post", "/v1/billing/plans/{id}/deactivate"],
      ["post", "/v1/billing/plans/{id}/update-pricing-schemes"],
      ["post", "/v1/billing/subscriptions"],
      ["get", "/v1/billing/subscriptions/{id}"],
      ["patch", "/v1/billing/subscriptions/{id}"],
      ["post", "/v1/billing/subscriptions/{id}/revise"],
      ["post", "/v1/billing/subscriptions/{id}/suspend"],
      ["post", "/v1/billing/subscriptions/{id}/cancel"],
      ["post", "/v1/billing/subscriptions/{id}/activate"],
      ["post", "/v1/billing/subscriptions/{id}/capture"],
      ["get", "/v1/billing/subscriptions/{id}/transactions"],
    ],
  },
  {
    file: "catalogs_products_v1.json",
    out: "catalogs_products_v1",
    docs: "https://developer.paypal.com/api/catalog-products/v1",
    // `patch.from`, for the reason Subscriptions v1 relaxes it: sandbox
    // answers 204 to `PATCH /v1/catalogs/products/{product_id}` carrying
    // `from: 42` and `from: ""` (#257, credentialed). Its `patch` schema is
    // this document's own copy of the same shape, so the same measurement
    // decides it.
    handlerOwned: [["patch", "from"]],
    operations: [
      ["post", "/v1/catalogs/products"],
      ["get", "/v1/catalogs/products"],
      ["get", "/v1/catalogs/products/{product_id}"],
      ["patch", "/v1/catalogs/products/{product_id}"],
    ],
  },
  {
    file: "customer_disputes_v1.json",
    out: "customer_disputes_v1",
    docs: "https://developer.paypal.com/api/customer-disputes/v1",
    // Vendored, but NOT gated pre-dispatch — `invalidRequest: null`.
    //
    // Disputes v1 is the one API here whose 400 responses do not reference
    // its `error_400` component: every one of them returns the generic
    // `error` schema, whose `name` is free text, under the description "The
    // request failed due to a validation error." PayPal answers dispute
    // validation with `VALIDATION_ERROR`, not `INVALID_REQUEST`, and
    // lib/emulator/handlers/disputes.ts already does (tests/unit/
    // dispute-store.test.ts asserts it). Gating this slice would put the
    // wrong envelope name on a real API, so dispute requests stay validated
    // by their handlers and the slice is here for the record, for the day
    // PayPal wires `error_400` into these responses, and for the Explorer:
    // every action the router serves is listed so the catalog marks it
    // `emulated`, the same list deciding both (#695). provide-evidence and
    // send-message publish multipart bodies, which an ungated slice may
    // vendor (see `sliceOf`).
    gate: false,
    operations: [
      ["get", "/v1/customer/disputes"],
      ["get", "/v1/customer/disputes/{id}"],
      ["post", "/v1/customer/disputes/{id}/accept-claim"],
      ["post", "/v1/customer/disputes/{id}/adjudicate"],
      ["post", "/v1/customer/disputes/{id}/provide-evidence"],
      ["post", "/v1/customer/disputes/{id}/send-message"],
      ["post", "/v1/customer/disputes/{id}/make-offer"],
      ["post", "/v1/customer/disputes/{id}/accept-offer"],
      ["post", "/v1/customer/disputes/{id}/escalate"],
    ],
  },
  {
    file: "notifications_webhooks_v1.json",
    out: "notifications_webhooks_v1",
    docs: "https://developer.paypal.com/api/webhooks/v1",
    // `verify_webhook_signature.webhook_id` keeps `required` and `type` and
    // loses `pattern` (`^[a-zA-Z0-9]+$`) for the same reason as the
    // Subscriptions ids: PayPal's own webhook ids are bare alphanumerics, and
    // PayPal Emulator's are `WH-2VB21910VR872723N` / `WH-MOCK-EP-…` on purpose
    // (lib/sample-ids.ts, lib/emulator/handlers/webhooks.ts). A verification
    // call quoting the endpoint id the emulator issued must not be refused
    // for quoting it correctly.
    relaxIds: [["verify_webhook_signature", "webhook_id"]],
    // `patch.from`, for the reason the other two v1 patch families relax it.
    // Measured twice here, because the first answer could not be read as
    // evidence: a `replace` of `/url` carrying `from: 42` earned
    // `400 WEBHOOK_PATCH_REQUEST_NO_CHANGE`, which is a BUSINESS refusal (the
    // url sent was the one already stored) and would have masked a type
    // refusal. Sending a fresh url on every call answers 200 to `from: 42`
    // and to `from: ""` (#257, credentialed).
    //
    // `patch.path` too, since #613. #418 measured `path: 42` here as the
    // other v1 families' `400 /0/path INVALID_PATCH_PATH`, which the gate
    // answered through this family's vocabulary. Sandbox no longer does
    // (credentialed, 2026-10-01, three probe rounds, the same answer every
    // round): it splits the mistake by JSON type, a scalar or a missing
    // `path` being the LEGACY `400 INVALID_WEBHOOK_PATCH_REQUEST` with an
    // empty `details[]`, an envelope this gate cannot send, and a structure
    // being `400 /0/path MALFORMED_REQUEST_JSON`. The type was the only
    // keyword `path` carries in this document, so nothing else moves, and
    // `handlePatchWebhookEndpoint` in lib/emulator/handlers/webhooks.ts
    // answers both readings. Unlike the Orders v2 entry above, this one
    // reaches one route: the endpoint patch is the only operation in this
    // document that vendors `patch_request`.
    //
    // `patch.op` too, since #692. The gate answered an `op` outside the
    // enum (`42`, `"banana"`, `"Replace"`) `/0/op INVALID_PARAMETER_VALUE`
    // with an information link; sandbox answers every one of them
    // `400 /0/op MALFORMED_REQUEST_JSON` with `links: []`, the
    // deserializer's refusal, and checks it on every member before applying
    // any (credentialed, 2026-10-02: `42` in three probe rounds, the two
    // strings in one, the same answer every time). The type and the
    // enum go, and the handler re-states both.
    //
    // `patch.op`'s presence too, since #760. `required: ["op"]` sits on the
    // `patch` object rather than on the property, so `handlerOwned` left it,
    // and a member with no `op` was the gate's `/0/op
    // MISSING_REQUIRED_PARAMETER`. Sandbox answers that member the legacy
    // `400 INVALID_WEBHOOK_PATCH_REQUEST` with an empty `details[]`
    // (credentialed, 2026-10-02, #692's probe), an envelope this gate cannot
    // send, so `handlerOwnedPresence` drops `op` from `required` and
    // `handlePatchWebhookEndpoint` answers it. `op` was the only name in
    // that list, so the list goes with it.
    handlerOwned: [
      ["patch", "from"],
      ["patch", "path"],
      ["patch", "op"],
    ],
    handlerOwnedPresence: [["patch", "op"]],
    operations: [
      ["post", "/v1/notifications/webhooks"],
      ["get", "/v1/notifications/webhooks"],
      ["get", "/v1/notifications/webhooks/{webhook_id}"],
      ["patch", "/v1/notifications/webhooks/{webhook_id}"],
      ["delete", "/v1/notifications/webhooks/{webhook_id}"],
      ["get", "/v1/notifications/webhooks-events/{event_id}"],
      ["post", "/v1/notifications/webhooks-events/{event_id}/resend"],
      ["post", "/v1/notifications/verify-webhook-signature"],
    ],
  },
  {
    file: "vault_payment_tokens_v3.json",
    out: "vault_payment_tokens_v3",
    docs: "https://developer.paypal.com/api/payment-tokens/v3",
    // Nothing relaxed. The vault's id rules describe ids PayPal minted
    // (`customer_4029352051`, `5C991763VB2781612`) and, unlike the
    // Subscriptions and Webhooks ones, they are wide enough for the readable
    // ids the emulator mints: `^[0-9a-zA-Z_-]+$` allows the hyphen every
    // PayPal Emulator id carries, and the customer id's 22-character ceiling is
    // exactly what lib/emulator/handlers/vault.ts mints within.
    operations: [
      ["post", "/v3/vault/setup-tokens"],
      ["get", "/v3/vault/setup-tokens/{id}"],
      ["post", "/v3/vault/payment-tokens"],
      ["get", "/v3/vault/payment-tokens"],
      ["get", "/v3/vault/payment-tokens/{id}"],
      ["delete", "/v3/vault/payment-tokens/{id}"],
    ],
  },
  {
    file: "reporting_transactions_v1.json",
    out: "reporting_transactions_v1",
    docs: "https://developer.paypal.com/api/transaction-search/v1",
    // Balances only. The transaction SEARCH is not emulated — offline there
    // is no reporting pipeline behind it, and PayPal Emulator's payments come from the
    // emulator's own Orders v2 captures rather than from a report about them
    // (lib/emulator/handlers/reporting.ts says so at greater length).
    operations: [["get", "/v1/reporting/balances"]],
  },
  {
    file: "invoicing_v2.json",
    out: "invoicing_v2",
    docs: "https://developer.paypal.com/api/invoicing/v2",
    // Gated. TWENTY of the twenty 400 responses in this document reference
    // its own `error_400` component — `INVALID_REQUEST` and the message
    // `validationError` sends. Nineteen do it under `application/json`;
    // `generate-qr-code` does it under `multipart/mixed`, which is why an
    // earlier count of this said "nineteen, and one with no 400 body".
    //
    // Measured, not read: sandbox answers `{}` with
    // `INVALID_REQUEST /detail MISSING_REQUIRED_PARAMETER`, a blank
    // `qr_config.action` with `INVALID_REQUEST /action
    // INVALID_PARAMETER_SYNTAX`, and a 100-pixel width with `INVALID_REQUEST
    // /width INVALID_INTEGER_MIN_VALUE` (PR #259's credentialed run).
    //
    // `qr_config.width`, `qr_config.height` and `item.quantity` keep NO
    // validation keywords. On the two dimensions the document's type is
    // stricter than the API: sandbox answers 200 to `width: "200"` and to
    // `width: 200.5`, so `type: integer` would refuse two requests PayPal
    // accepts, which is the divergence this gate exists to prevent,
    // pointing the wrong way. The bounds go with the type: without a `type`
    // the walker never reaches them, and a keyword that cannot fire is
    // exactly the dead rule the pattern guard below refuses to ship.
    //
    // `item.quantity` is no longer handed over for its type. Sandbox answers
    // 201 to `quantity: 2`, storing it as `"2"` (PR #259), and since #313
    // the walker reads a number in a `type: string` field as that same text
    // (`declaredString` in lib/emulator/openapi/schema.ts), so the type
    // alone would refuse nothing PayPal takes. What keeps the entry is the
    // document's `maxLength: 14`: handing the property back restores it,
    // and nothing has measured a fifteen-character quantity, so
    // INVALID_STRING_MAX_LENGTH on one would be a refusal invented from the
    // document alone (#475 records the divergence and the request that
    // settles it).
    //
    // What the entry costs on `item.quantity`, and where the cost is paid
    // (#266): the entry took the document's `pattern: \d+(.\d{1,5})?$`
    // with the rest, and nothing replaced it at first, so `"abc"` was a 201
    // here where sandbox answers `/items/0/quantity INVALID_PARAMETER_SYNTAX`.
    // ITEM_QUANTITY in lib/emulator/handlers/invoicing.ts is that pattern,
    // character for character, applied to the value's wire text so
    // `quantity: 2` still passes.
    //
    // lib/emulator/handlers/invoicing.ts owns all three, and says rule by
    // rule which of these keywords it stands in for.
    handlerOwned: [
      ["qr_config", "width"],
      ["qr_config", "height"],
      ["item", "quantity"],
    ],
    operations: [
      ["post", "/v2/invoicing/generate-next-invoice-number"],
      ["post", "/v2/invoicing/invoices"],
      ["get", "/v2/invoicing/invoices"],
      ["get", "/v2/invoicing/invoices/{invoice_id}"],
      ["put", "/v2/invoicing/invoices/{invoice_id}"],
      ["post", "/v2/invoicing/invoices/{invoice_id}/send"],
      ["post", "/v2/invoicing/invoices/{invoice_id}/cancel"],
      ["post", "/v2/invoicing/invoices/{invoice_id}/payments"],
      ["post", "/v2/invoicing/invoices/{invoice_id}/generate-qr-code"],
    ],
  },
  {
    file: "payments_payouts_batch_v1.json",
    out: "payments_payouts_batch_v1",
    docs: "https://developer.paypal.com/api/payments.payouts-batch/v1",
    // NOT gated — `invalidRequest: null`, for the reason Customer Disputes
    // v1 is not gated, and the reason is a measurement rather than a reading.
    //
    // Its two 400 responses reference the generic `error` schema rather than
    // its `error_400` component, exactly as Disputes v1's fourteen do. An
    // earlier revision of this slice gated it anyway, on the grounds that
    // both 400s are DESCRIBED "Request is not well-formed, syntactically
    // incorrect, or violates schema." — the `error_400` text — and that
    // handlers/payouts.ts already answered that pair. Both halves were
    // wrong: a 400's description is boilerplate prose and binds nothing, and
    // the handler's envelope had never been measured either, so the
    // corroboration was the same assumption twice.
    //
    // Sandbox, `api-m.sandbox.paypal.com`, PR #259's credentialed run:
    //
    //   POST /v1/payments/payouts  {"sender_batch_header":{…},"items":[]}
    //   → 400 {"name":"VALIDATION_ERROR",
    //          "message":"Invalid request - see details",
    //          "information_link":"…/payments.payouts-batch/#errors",
    //          "details":[{"field":"items","location":"body",
    //                      "issue":"size must be between 1 and 15000"}]}
    //
    // `{}` answers the same envelope with `sender_batch_header` "may not be
    // null", and a blank receiver with `items[0].receiver` "Receiver is
    // invalid or does not match with type". The issue strings are PROSE, not
    // the `details[].issue` vocabulary the gate emits, and the field paths
    // are `items[0].receiver` rather than `/items/0/receiver`. Gating this
    // slice would put `INVALID_REQUEST` on an API that answers
    // `VALIDATION_ERROR`, which is precisely the mistake the Disputes note
    // exists to prevent. The slice is vendored for the record and for the
    // day PayPal wires `error_400` into these responses.
    //
    // handlers/payouts.ts still answers `INVALID_REQUEST`, which the same
    // run shows is also wrong. Moving it is a change to a family's whole
    // refusal envelope and is tracked separately, not smuggled in here.
    gate: false,
    operations: [
      ["post", "/v1/payments/payouts"],
      ["get", "/v1/payments/payouts/{id}"],
      ["get", "/v1/payments/payouts-item/{payout_item_id}"],
      ["post", "/v1/payments/payouts-item/{payout_item_id}/cancel"],
    ],
  },
];

/**
 * The JSON-Schema keywords the vendored slice keeps — the ones
 * lib/emulator/openapi/schema.ts can act on. Everything else is prose,
 * response-shape metadata or a keyword the validator deliberately ignores
 * (see the generated README).
 */
const KEEP = new Set([
  "$ref",
  "type",
  "required",
  "properties",
  "items",
  "enum",
  "pattern",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "allOf",
  "anyOf",
  "not",
]);

/**
 * Parameters — path AND query — keep `type`, `enum` and the numeric bounds,
 * and drop `pattern`, `minLength` and `maxLength`.
 *
 * Every string parameter in these documents is an id, a page token or a
 * timestamp, and PayPal's patterns for those reject the ids the emulator
 * mints on purpose: Orders v2 declares `id: ^[A-Z0-9]+$` and Disputes
 * declares `disputed_transaction_id: ^[0-9A-Z_]+$`, while PayPal Emulator's are
 * `ORD-4KJ2M9` and `CAP-8F3K2P` — readable, with a dash, so a log line says
 * what it is (lib/sample-ids.ts). Enforcing the patterns would refuse the
 * emulator's own ids and teach nobody anything: PayPal's real ids satisfy
 * PayPal's own patterns, and a client that passes back an id it was handed
 * cannot get the shape wrong.
 *
 * What is left is what actually catches an integration bug in a parameter:
 * `page_size=abc` (type), `page_size=0` (minimum), `page_size=99`
 * (maximum) and `anchor_type=BOGUS` (enum). Request BODIES keep every
 * keyword, patterns included.
 */
const PARAM_KEEP = new Set(["type", "enum", "minimum", "maximum"]);

/**
 * The keywords the API Explorer catalog keeps: every validation keyword
 * above, plus `oneOf` and the documentation keywords the slices drop.
 *
 * The two artifacts want opposite things from the same document. The slice is
 * a request gate, so it keeps only what can refuse a request and drops 2.4 MB
 * of prose to stay out of the emulator's hot path. The catalog is what a
 * developer reads while authoring one, so the prose IS the payload:
 * `description` is the field help, `example` seeds a draft, `enum` becomes a
 * select, `format` names PayPal's own type beside the input, and `readOnly`
 * is how the form knows not to offer a response-only field.
 */
const CATALOG_KEEP = new Set([
  ...KEEP,
  "oneOf",
  "title",
  "description",
  "format",
  "default",
  "example",
  "readOnly",
  "deprecated",
  "additionalProperties",
]);

/** The methods the Explorer can author, which is what `/api/paypal` forwards. */
const CATALOG_METHODS = ["get", "post", "put", "patch", "delete"];

/**
 * PayPal's live authorities, and the sandbox one that replaces them in an
 * example.
 *
 * Assembled from labels rather than written out, for the reason
 * `tests/unit/no-live-host.test.ts` assembles them: PayPal Emulator has no live target,
 * that guard proves the string appears in no tracked file, and a generator
 * that spelled it would be the one file the guard could never pass.
 *
 * The substitution is the catalog's only rewrite of PayPal's bytes. It is
 * confined to EXAMPLE values, and it is there because an example is exactly
 * what a developer copies: Webhooks Management v1 publishes a
 * verify-webhook-signature example whose `resource.links` name the live host,
 * and shipping it would put that host one "Use example" press away from a
 * developer's clipboard. Dropping the example instead would cost the one
 * operation whose body nobody wants to type by hand.
 */
const LIVE_HOSTS = [
  ["api-m", "paypal", "com"].join("."),
  ["api", "paypal", "com"].join("."),
];
const SANDBOX_HOST = ["api-m", "sandbox", "paypal", "com"].join(".");
const SANDBOX_ALIAS = ["api", "sandbox", "paypal", "com"].join(".");

/** `value` with every live authority inside it replaced by the sandbox one. */
function sandboxed(value) {
  if (typeof value === "string") {
    return value
      .replaceAll(LIVE_HOSTS[0], SANDBOX_HOST)
      .replaceAll(LIVE_HOSTS[1], SANDBOX_ALIAS);
  }
  if (Array.isArray(value)) return value.map(sandboxed);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, sandboxed(inner)]),
  );
}

// ─── Plumbing ───────────────────────────────────────────────────────────────

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "lib", "emulator", "openapi", "specs");
const CATALOG_DIR = join(ROOT, "lib", "explorer", "catalog");

/** Resolve a local `#/components/…` pointer against its document. */
function pointer(doc, ref) {
  if (!ref.startsWith("#/")) throw new Error(`non-local $ref: ${ref}`);
  let node = doc;
  for (const raw of ref.slice(2).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    node = node?.[key];
    if (node === undefined) throw new Error(`unresolvable $ref: ${ref}`);
  }
  return node;
}

/**
 * Copy `node`, keeping only the keywords in `keep`, and record every
 * `#/components/schemas/…` it references in `needed`.
 *
 * `keep` carries through the recursion, which is what lets the catalog reuse
 * this with `CATALOG_KEEP`. Nothing changes for the slices: `PARAM_KEEP` is
 * `type`, `enum` and two numeric bounds, whose values are scalars and arrays
 * of scalars, so the recursion never reaches a keyword either set disagrees
 * about — verified by running `--check` against the committed slices.
 *
 * `example` and `default` are the two keywords whose value is DATA rather
 * than a schema, so they are copied whole instead of recursed into. Pruning
 * them with the keyword filter would ship an object-valued example as `{}`
 * (every key it holds is a field name, not a schema keyword) and would throw
 * on an example that happens to carry a key named `$ref`. `example` goes
 * through `sandboxed()` on the way, which is what makes the generated
 * README's "the one rewrite" true of every example rather than only of the
 * ones hanging off a request body. `default` does not: a live authority in a
 * published default is a document that changed shape, and the byte guard
 * below is meant to fail the refresh on it.
 */
function prune(node, needed, keep = KEEP) {
  if (Array.isArray(node)) return node.map((item) => prune(item, needed, keep));
  if (node === null || typeof node !== "object") return node;

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref") {
      if (!value.startsWith("#/components/schemas/")) {
        throw new Error(`unexpected $ref target: ${value}`);
      }
      needed.add(value.slice("#/components/schemas/".length));
      out.$ref = value;
      continue;
    }
    if (!keep.has(key)) continue;
    if (key === "example") {
      out[key] = sandboxed(value);
      continue;
    }
    if (key === "default") {
      out[key] = value;
      continue;
    }
    // `properties` keys are field names, not keywords: recurse into the
    // values with the keyword filter, never filter the keys themselves.
    out[key] =
      key === "properties"
        ? Object.fromEntries(
            Object.entries(value).map(([name, schema]) => [
              name,
              prune(schema, needed, keep),
            ]),
          )
        : prune(value, needed, keep);
  }
  return out;
}

/** The transitive `#/components/schemas` closure of `needed`, pruned. */
function closure(doc, needed, keep = KEEP) {
  const schemas = {};
  const queue = [...needed];
  while (queue.length > 0) {
    const name = queue.shift();
    if (schemas[name]) continue;
    const source = doc.components?.schemas?.[name];
    if (!source) throw new Error(`missing component schema: ${name}`);
    const found = new Set();
    schemas[name] = prune(source, found, keep);
    for (const next of found) if (!schemas[next]) queue.push(next);
  }
  return Object.fromEntries(
    Object.keys(schemas)
      .sort()
      .map((name) => [name, schemas[name]]),
  );
}

/** Every `pattern` string anywhere inside a pruned schema. */
function walkPatterns(node, visit) {
  if (Array.isArray(node)) {
    for (const item of node) walkPatterns(item, visit);
    return;
  }
  if (node === null || typeof node !== "object") return;
  if (typeof node.pattern === "string") visit(node.pattern);
  for (const value of Object.values(node)) walkPatterns(value, visit);
}

/**
 * The schema a component declares for one property, wherever it declares it.
 *
 * `properties` first, then the `allOf` branches — PayPal composes a request
 * type out of a shared type plus the fields only that request has
 * (`order_tracker_request` is `shipment_tracker` plus `capture_id`), and a
 * lookup that only read the top level would silently find nothing there.
 * `$ref` is not followed: a rule relaxed for one request must not be relaxed
 * for every other request that shares the referenced type.
 */
function declaredProperty(schema, property) {
  if (schema === null || typeof schema !== "object") return undefined;
  const direct = schema.properties?.[property];
  if (direct !== undefined) return direct;
  for (const branch of schema.allOf ?? []) {
    if (branch.$ref !== undefined) continue;
    const found = declaredProperty(branch, property);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The operation's query + path parameters, pruned. Headers are not ours. */
function parametersOf(doc, pathItem, operation, needed) {
  const declared = [
    ...(pathItem.parameters ?? []),
    ...(operation.parameters ?? []),
  ];
  const out = [];
  for (const raw of declared) {
    const parameter = raw.$ref ? pointer(doc, raw.$ref) : raw;
    if (parameter.in !== "query" && parameter.in !== "path") continue;
    out.push({
      name: parameter.name,
      in: parameter.in,
      ...(parameter.required ? { required: true } : {}),
      schema: prune(parameter.schema ?? {}, needed, PARAM_KEEP),
    });
  }
  return out;
}

/**
 * A `#/components/requestBodies/…` pointer resolved to the Request Body
 * Object it names, following a chain of them.
 *
 * The target is checked rather than trusted, for the reason `prune` checks a
 * schema `$ref`'s target: a pointer somewhere else in the document is a
 * document that changed shape, and vendoring whatever it happened to address
 * would put a shape nobody read into the gate. A chain that closes on itself
 * would spin here instead of answering, so the pointers already followed are
 * remembered and a repeat fails.
 */
function requestBodyComponent(doc, ref) {
  const followed = new Set();
  let node = { $ref: ref };
  while (node !== null && typeof node === "object" && node.$ref !== undefined) {
    const target = node.$ref;
    if (!target.startsWith("#/components/requestBodies/")) {
      throw new Error(
        `unexpected requestBody $ref target: ${target}. A request body is ` +
          `either inline on the operation or a pointer into ` +
          `#/components/requestBodies`,
      );
    }
    if (followed.has(target)) {
      throw new Error(`circular requestBody $ref: ${target}`);
    }
    followed.add(target);
    node = pointer(doc, target);
  }
  return node;
}

/**
 * The operation's request body, resolved and read once, or null when the
 * operation declares none.
 *
 * `null` means one thing: this operation publishes no body, so both
 * artifacts are right to record nothing. It used to mean that OR "this
 * script could not read the body it has", because the two callers below read
 * `operation.requestBody.content` directly and PayPal writes a body two
 * ways: inline, and as a `$ref` into `#/components/requestBodies`. Four
 * operations use the second spelling. The gate half shipped the two
 * Subscriptions v1 PATCH routes with nothing to validate (#257) and the
 * Explorer offered no body to author on the same two (#419).
 *
 * Five things throw here rather than being guessed at: a `$ref` that does
 * not resolve, one that points outside `#/components/requestBodies`, a chain
 * that closes on itself, a body that declares no content at all, and an
 * `application/json` entry that carries no `schema`. The last one is the
 * subtle one, and it is decided before either caller answers the media-type
 * branch: the media types are read here first, because the no-content
 * refusal needs them, but neither caller reaches its `mediaTypes` answer
 * until this function has thrown. An `application/json` entry with no schema
 * is not a non-JSON body, and answering the media-type branch for it would
 * put two meanings back into the one value this function exists to keep
 * single. The slice would say "there is a body here and it is not JSON"
 * about a body the document publishes as JSON, and the catalog would draw a
 * form with no fields.
 *
 * This is one function rather than two because the callers kept the same
 * five failures by hand: an edit to one no-content check did not reach the
 * other, so "the same failures throw on both artifacts" was a promise in a
 * comment instead of a property of the code (#419 review). What is left to
 * the callers is what genuinely differs: `prune`'s keyword set, the vendored
 * shape, and the prose and examples only the Explorer keeps.
 */
function resolvedRequestBody(doc, operation, id) {
  const declared = operation.requestBody;
  if (declared === undefined) return null;

  const body =
    declared.$ref === undefined
      ? declared
      : requestBodyComponent(doc, declared.$ref);
  const json = body?.content?.["application/json"];
  const schema = json?.schema;
  const mediaTypes = Object.keys(body?.content ?? {}).sort();

  if (mediaTypes.length === 0) {
    throw new Error(
      `${id} declares a requestBody with no content: either PayPal publishes ` +
        `a body here and this script cannot read it, or the document changed ` +
        `shape. Answering null would say the operation takes no body at all, ` +
        `on the gate's slice and on the Explorer's catalog alike`,
    );
  }
  if (json !== undefined && !schema) {
    throw new Error(
      `${id} publishes an application/json body that carries no schema: ` +
        `either PayPal moved the schema somewhere this script does not read, ` +
        `or the document changed shape. Recording its media type would say ` +
        `the body is not JSON, so the gate would validate nothing on a route ` +
        `that reports as gated and the Explorer would draw a form with no ` +
        `fields`,
    );
  }

  return { body, json, schema, mediaTypes };
}

/**
 * The operation's `application/json` request body for the emulator's slice,
 * or null when the operation declares none.
 *
 * `resolvedRequestBody` above owns what `null` means and what throws. What is
 * decided here is the vendored shape: a schema pruned to the gate's keyword
 * set, or the media types themselves for a body PayPal publishes only in
 * another one. Disputes v1 accepts `multipart/form-data` and nothing else on
 * accept-claim, provide-evidence and send-message, so the slice says "there
 * is a body here and it is not JSON" where it used to say "there is no
 * body". The gate validates JSON, so `sliceOf` refuses that answer on a
 * GATED slice rather than skipping the body quietly.
 */
export function requestBodyOf(doc, operation, needed, id) {
  const resolved = resolvedRequestBody(doc, operation, id);
  if (resolved === null) return null;

  const { body, schema, mediaTypes } = resolved;
  const required = body?.required ? { required: true } : {};
  if (schema) return { ...required, schema: prune(schema, needed) };
  return { ...required, mediaTypes };
}

/**
 * The document's exact bytes.
 *
 * Bytes rather than a string because the freshness record below pins each
 * document by its git blob id, which is computed over the bytes upstream
 * stores. Decoding to UTF-8 and re-encoding would agree for every document
 * PayPal publishes today and would go silently wrong the day one of them
 * carries a sequence that does not round-trip.
 */
async function download(file, base = RAW) {
  const response = await fetch(`${base}/${file}`);
  if (!response.ok) {
    throw new Error(`GET ${base}/${file} → ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * The `name` and `message` this API answers a schema violation with, exactly
 * as its own document pins them.
 *
 * The v1 documents (Subscriptions, Catalog, Webhooks, Disputes) declare an
 * `error_400` component — "Bad Request Error" — whose `name` and `message`
 * are `enum`s of one value. The v2 documents (Orders, Payments) type their
 * 400 as the generic `error` schema and pin the envelope in their 400
 * examples instead. Either way the document says what its 400 looks like, and
 * that is where the emulator's envelope comes from rather than from a
 * constant someone typed.
 *
 * Neither present means the upstream document changed shape: fail the refresh
 * instead of guessing, and instead of letting a slice go quietly un-gated.
 */
function envelopeOf(doc, slice) {
  const pinned = doc.components?.schemas?.error_400?.properties;
  if (pinned?.name?.enum?.[0] && pinned?.message?.enum?.[0]) {
    return { name: pinned.name.enum[0], message: pinned.message.enum[0] };
  }

  for (const [method, template] of slice.operations) {
    const examples =
      doc.paths?.[template]?.[method]?.responses?.["400"]?.content?.[
        "application/json"
      ]?.examples ?? {};
    for (const example of Object.values(examples)) {
      if (example?.value?.name && example?.value?.message) {
        return { name: example.value.name, message: example.value.message };
      }
    }
  }

  throw new Error(`${slice.file} pins no 400 envelope`);
}

export function sliceOf(doc, slice) {
  const needed = new Set();
  const paths = {};
  // An operation the router serves inside a gated family whose sandbox answers
  // refuse it in another envelope. It is vendored, so the Explorer catalog
  // marks it served, and it carries `gate: false`, so
  // lib/emulator/openapi/index.ts leaves it to its handler. Each slice's note
  // says what was measured.
  const ungated = new Set(
    (slice.ungatedOperations ?? []).map(
      ([method, template]) => `${method} ${template}`,
    ),
  );
  for (const key of ungated) {
    if (
      !slice.operations.some(
        ([method, template]) => `${method} ${template}` === key,
      )
    ) {
      throw new Error(
        `${slice.file}: ungated ${key} is not one of the slice's operations`,
      );
    }
  }
  for (const [method, template] of slice.operations) {
    const pathItem = doc.paths?.[template];
    const operation = pathItem?.[method];
    if (!operation) {
      throw new Error(
        `${slice.file} has no ${method.toUpperCase()} ${template}`,
      );
    }
    const id = `${slice.file}: ${method.toUpperCase()} ${template}`;
    const requestBody = requestBodyOf(doc, operation, needed, id);
    // The gate speaks JSON, so a gated operation whose body is published in
    // some other media type would be dispatched with nothing validating it —
    // the same hole a null body was (#257), one media type along. Disputes
    // v1's accept-claim, provide-evidence and send-message are the three such
    // operations, and their slice is not gated; a gated family that grows
    // one fails the refresh here, where a person decides whether the handler
    // owns that body or the route leaves the emulated surface.
    const gated = slice.gate !== false && !ungated.has(`${method} ${template}`);
    if (requestBody?.mediaTypes !== undefined && gated) {
      throw new Error(
        `${id} publishes its body as ${requestBody.mediaTypes.join(", ")} ` +
          `and this operation is gated, but the pre-dispatch gate validates ` +
          `application/json, so the route would report as gated with nothing ` +
          `checking its body`,
      );
    }
    paths[template] ??= {};
    paths[template][method] = {
      parameters: parametersOf(doc, pathItem, operation, needed),
      requestBody,
      ...(slice.gate !== false && !gated ? { gate: false } : {}),
    };
  }

  const schemas = closure(doc, needed);
  for (const [schemaName, property] of slice.relaxIds ?? []) {
    const target = declaredProperty(schemas[schemaName], property);
    const relaxable =
      target?.minLength !== undefined ||
      target?.maxLength !== undefined ||
      target?.pattern !== undefined;
    if (!relaxable) {
      throw new Error(
        `${slice.file}: ${schemaName}.${property} has no id-shape rule to relax`,
      );
    }
    delete target.minLength;
    delete target.maxLength;
    delete target.pattern;
  }

  // A property whose whole rule set is the handler's, because the document
  // is stricter than the API it describes. Every validation keyword goes,
  // not a chosen one: an entry here empties the property object, so `type`
  // goes and with it `pattern`, `format`, `enum`, `minLength` /
  // `maxLength` and `minimum` / `maximum`, whichever of them the document
  // wrote. That is not tidiness. The walker switches on `type`, so a
  // property left without one carries its `minimum`, `pattern` and friends
  // as rules that can never fire — and a rule that looks enforced and is
  // not is the defect the pattern guard below exists to prevent.
  //
  // The price, because #266 paid it: an entry CANNOT express "relax the
  // type, keep the pattern", and the field that needed exactly that is
  // where the gap showed. `item.quantity` in invoicing_v2 was handed over
  // for its `type: string`, lost `\d+(.\d{1,5})?$` in the same move, and
  // `"abc"` became a 201 where sandbox answers
  // `/items/0/quantity INVALID_PARAMETER_SYNTAX`. So adding an entry is
  // taking on every keyword it deletes: the handler re-states the ones
  // that were right and leaves the rest on the record rather than by
  // omission. Each slice's note above says which keywords its entry
  // deletes and which handler stands in for them, or points at the note
  // that says it: the Products v1 entry defers to the earlier v1 patch
  // notes rather than repeating them, and so does the Webhooks Management
  // v1 entry for `patch.from`, while its `patch.path` and `patch.op` carry
  // notes of their own (#613, #692).
  for (const [schemaName, property] of slice.handlerOwned ?? []) {
    const target = declaredProperty(schemas[schemaName], property);
    if (target === undefined || Object.keys(target).length === 0) {
      throw new Error(
        `${slice.file}: ${schemaName}.${property} has no rules to hand over`,
      );
    }
    for (const keyword of Object.keys(target)) delete target[keyword];
  }

  // A property the document requires whose ABSENCE the handler answers,
  // because sandbox refuses it in an envelope the gate cannot send. Separate
  // from `handlerOwned` on purpose: that entry empties the property and
  // leaves `required` alone, and invoicing's `item.quantity` relies on
  // that, so folding presence into it would stop the gate requiring a
  // quantity. The name leaves the object's `required` list, and an emptied
  // list leaves the object.
  for (const [schemaName, property] of slice.handlerOwnedPresence ?? []) {
    const target = schemas[schemaName];
    const index = target?.required?.indexOf(property) ?? -1;
    if (index === -1) {
      throw new Error(
        `${slice.file}: ${schemaName} does not require ${property}, so there ` +
          `is no presence rule to hand over`,
      );
    }
    target.required.splice(index, 1);
    if (target.required.length === 0) delete target.required;
  }

  // Every pattern that survives has to be one
  // lib/emulator/openapi/schema.ts can run, because `compilePattern` answers
  // null for one it cannot and a rule that is silently not enforced is worse
  // than no rule at all. The one translation that module makes is made here
  // too: PayPal writes `qr_config.action` as `(?i)^(pay|details)$`, and a
  // leading PCRE `(?i)` is the `i` flag, so the pattern ships and is
  // enforced rather than being dropped. Anything else JavaScript cannot
  // compile fails the refresh instead of going quietly dead.
  for (const [schemaName, schema] of Object.entries(schemas)) {
    walkPatterns(schema, (pattern) => {
      const inline = /^\(\?i\)/.test(pattern);
      try {
        new RegExp(inline ? pattern.slice(4) : pattern, inline ? "i" : "");
      } catch (error) {
        throw new Error(
          `${slice.file}: ${schemaName} carries a pattern JavaScript cannot ` +
            `compile: ${pattern} (${error.message}). Either teach ` +
            `compilePattern in lib/emulator/openapi/schema.ts to translate ` +
            `it, or hand the property to its handler with handlerOwned and ` +
            `say why. The emulator must not look like it enforces a rule ` +
            `it ignores.`,
        );
      }
    });
  }

  return {
    $comment:
      "Vendored slice of a PayPal OpenAPI document, modified: only the routed operations and the keywords README.md lists are kept. Upstream is PayPal's, under the Apache License 2.0 in LICENSE beside this file. Generated by scripts/vendor-openapi.mjs. Do not hand-edit.",
    source: `openapi/${slice.file}`,
    commit: SPEC_COMMIT,
    title: doc.info?.title ?? slice.out,
    version: doc.info?.version ?? "",
    invalidRequest: slice.gate === false ? null : envelopeOf(doc, slice),
    paths,
    components: { schemas },
  };
}

// ─── The API Explorer catalog ───────────────────────────────────────────────

/**
 * A parameter, resolved and pruned for the catalog.
 *
 * Header parameters are kept here where `parametersOf` drops them: the
 * emulator's HTTP layer owns `Prefer` and `PayPal-Request-Id`, but a
 * developer authoring a request has to be able to set them, and the three
 * names these documents declare are exactly the three `/api/paypal` forwards.
 */
function catalogParametersOf(doc, pathItem, operation, needed) {
  const declared = [
    ...(pathItem.parameters ?? []),
    ...(operation.parameters ?? []),
  ];
  const out = [];
  for (const raw of declared) {
    const parameter = raw.$ref ? pointer(doc, raw.$ref) : raw;
    if (!["path", "query", "header"].includes(parameter.in)) continue;
    out.push({
      name: parameter.name,
      in: parameter.in,
      required: parameter.required === true,
      ...(parameter.description ? { description: parameter.description } : {}),
      ...(parameter.deprecated === true ? { deprecated: true } : {}),
      ...(parameter.example === undefined
        ? {}
        : { example: String(parameter.example) }),
      schema: prune(parameter.schema ?? {}, needed, CATALOG_KEEP),
    });
  }
  return out;
}

/**
 * The body the Explorer can author, or a named refusal.
 *
 * `resolvedRequestBody` above owns what `null` means and which five failures
 * throw, so a body the script cannot read never reaches this form as silence
 * (#419). What is decided here is what a developer sees.
 *
 * `kind: "json"` carries the schema pruned to the catalog's wider keyword set
 * plus the examples the document publishes, which is what the form draws
 * from. `kind: "unsupported"` carries the media types instead: PayPal
 * publishes `multipart/related`, `multipart/form-data` and `multipart/mixed`
 * for the evidence and document-upload operations, and the catalog records
 * those rather than dropping them so the operation stays in the picker and
 * says why Send is disabled. A missing row reads as "PayPal does not have
 * this", which is the wrong thing to teach.
 *
 * That refusal is decided after the JSON branch, so a `$ref`'d body
 * published as multipart lands there rather than as `kind: "json"` with an
 * empty schema, which would draw a form with no fields and a Send button
 * that could not work. Disputes v1's `provide-evidence` and `appeal` are
 * exactly that case: both point at the multipart-only `evidences` component.
 */
export function catalogRequestBodyOf(doc, operation, needed, id) {
  const resolved = resolvedRequestBody(doc, operation, id);
  if (resolved === null) return null;

  const { body, json, schema, mediaTypes } = resolved;
  // OpenAPI 3 replaces the whole object a `$ref` sits on, so `required` and
  // `description` come off the resolved component rather than off the pointer
  // site, the same way the gate reads them.
  const required = body?.required === true;

  if (schema) {
    const examples = [];
    for (const [name, example] of Object.entries(json.examples ?? {})) {
      if (example?.value === undefined) continue;
      examples.push({
        name,
        ...(example.summary ? { summary: example.summary } : {}),
        value: sandboxed(example.value),
      });
    }
    if (examples.length === 0 && json.example !== undefined) {
      examples.push({ name: "example", value: sandboxed(json.example) });
    }

    return {
      kind: "json",
      required,
      ...(body.description ? { description: body.description } : {}),
      schema: prune(schema, needed, CATALOG_KEEP),
      examples,
    };
  }

  return { kind: "unsupported", required, mediaTypes };
}

/**
 * Every operation in `doc`, with the prose, examples, headers and responses
 * the emulator's slice leaves behind — including the operations the emulator
 * does not route, which is most of the point.
 *
 * `emulated` comes from the slice's own `operations` list, the list of what
 * the emulator serves, so the Explorer's "this one needs the PayPal sandbox"
 * cannot drift from what the emulator actually serves. That list less
 * `ungatedOperations` (and nothing on a `gate: false` slice) is what the
 * pre-dispatch gate validates; an operation can be served without being
 * validated, never the other way round.
 */
function catalogOf(doc, slice) {
  const routed = new Set(
    slice.operations.map(([method, template]) => `${method} ${template}`),
  );
  const needed = new Set();
  const operations = [];

  for (const [template, pathItem] of Object.entries(doc.paths ?? {})) {
    for (const method of CATALOG_METHODS) {
      const operation = pathItem[method];
      if (!operation) continue;
      const operationId = operation.operationId;
      if (!operationId) {
        throw new Error(
          `${slice.file}: ${method.toUpperCase()} ${template} has no operationId, ` +
            `so there is no PayPal reference page to link it to`,
        );
      }
      const id = `${method.toUpperCase()} ${template}`;
      operations.push({
        id,
        family: slice.out,
        method: method.toUpperCase(),
        path: template,
        operationId,
        summary: operation.summary ?? "",
        ...(operation.description
          ? { description: operation.description }
          : {}),
        tags: operation.tags ?? [],
        ...(operation.deprecated === true ? { deprecated: true } : {}),
        emulated: routed.has(`${method} ${template}`),
        // PayPal's reference page per operation is the family page plus the
        // operationId with its dot as a dash: `orders.create` is
        // /api/orders/v2/orders-create. Verified against the nav of all ten
        // family pages when the catalog was added (#357).
        docs: `${slice.docs}/${operationId.replaceAll(".", "-")}`,
        parameters: catalogParametersOf(doc, pathItem, operation, needed),
        requestBody: catalogRequestBodyOf(
          doc,
          operation,
          needed,
          `${slice.file}: ${id}`,
        ),
        responses: Object.entries(operation.responses ?? {}).map(
          ([status, response]) => ({
            status,
            ...(response?.description
              ? { description: response.description }
              : {}),
          }),
        ),
      });
    }
  }

  operations.sort((a, b) => a.id.localeCompare(b.id));

  return {
    $comment:
      "API Explorer catalog for one PayPal OpenAPI document, modified as README.md describes. Upstream is PayPal's, under the Apache License 2.0 in lib/emulator/openapi/specs/LICENSE. Generated by scripts/vendor-openapi.mjs. Do not hand-edit.",
    source: `openapi/${slice.file}`,
    commit: SPEC_COMMIT,
    key: slice.out,
    title: doc.info?.title ?? slice.out,
    version: doc.info?.version ?? "",
    docs: slice.docs,
    operations,
    schemas: closure(doc, needed, CATALOG_KEEP),
  };
}

/**
 * The file as `npm run format` would write it.
 *
 * `--check` compares bytes and `npm run format:check` covers this directory,
 * so the script has to write what prettier writes or one of the two is
 * permanently red. It used to be `--check`: it compared its own
 * `JSON.stringify` against the prettier-formatted files that were committed,
 * and reported drift on five slices and the README in a clean tree (#227).
 * Formatting here rather than teaching `--check` to ignore whitespace is
 * deliberate — a drift check that stops comparing bytes is the defect this
 * repo keeps paying for.
 */
async function formatted(text, target) {
  return await format(text, {
    ...(await resolveConfig(target)),
    filepath: target,
  });
}

const README = (
  rows,
) => `<!-- Generated by scripts/vendor-openapi.mjs. Do not hand-edit. -->

# Vendored PayPal OpenAPI slices

The request contracts \`lib/emulator/openapi/\` validates emulated requests
against, sliced out of PayPal's published OpenAPI documents. Not every
emulated request meets one: two of the families below are vendored with their
gate off, one operation is vendored with its own gate off (see Deliberate
omissions), and some routes the emulator serves have
no slice here at all, because PayPal publishes no contract for them.
\`tests/unit/emulator-openapi.test.ts\` lists every ungated route with its
reason.

**Upstream:** [paypal/paypal-rest-api-specifications](https://github.com/paypal/paypal-rest-api-specifications)
**Pinned commit:** [\`${SPEC_COMMIT}\`](https://github.com/paypal/paypal-rest-api-specifications/tree/${SPEC_COMMIT}/openapi)

| Slice | Upstream document | API version | Operations | Bytes | Upstream SHA-256 |
| ----- | ----------------- | ----------- | ---------: | ----: | ---------------- |
${rows}

Refresh with \`npm run paypal:vendor\` after bumping \`SPEC_COMMIT\`
in that script, then read the diff: a newly \`required\` field becomes a 400
for everyone using the emulator, so a spec bump is a reviewed change, not a
lockfile refresh.

\`upstream.json\` beside these slices is the same snapshot addressed the way
GitHub addresses it: the git blob id of each document at the pinned commit.
That is what \`npm run paypal:drift\` compares against \`main\`, so
"the slices match the pin" (\`npm run paypal:check\`) and "the pin matches
upstream" (\`npm run paypal:drift\`) stay two separate claims. Both need the
network: \`paypal:check\` downloads the documents at the pinned commit, so it
is deterministic but not offline. The offline guard is the unit suite:
\`tests/unit/emulator-openapi.test.ts\` checks the shape of these slices, and
\`tests/unit/vendor-openapi.test.ts\` holds this README to its template
(\`readmeOf\`).

## What a slice contains

For the operations \`lib/emulator/handlers/router.ts\` serves: the
\`application/json\` request body schema, the query and path parameters, and
the transitive \`$ref\` closure of those schemas, copied verbatim from
upstream. Responses, prose, examples and unrouted operations are left behind;
that is the whole 2.4 MB the emulator does not need.

Keys kept: \`$ref\`, \`type\`, \`required\`, \`properties\`, \`items\`,
\`enum\`, \`pattern\`, \`minLength\`, \`maxLength\`, \`minItems\`,
\`maxItems\`, \`minimum\`, \`maximum\`, \`allOf\`, \`anyOf\`, \`not\`.

Everything else is dropped, and nothing is added: no key in these files was
written by hand.

Each operation's \`requestBody\` is one of three things, so nothing has to be
inferred from a missing key: \`null\` when the operation publishes no body at
all, \`{ schema }\` for the \`application/json\` schema this gate validates
against, and \`{ mediaTypes }\` for a body PayPal publishes only in some
other type. The third answer belongs to an ungated slice alone, and
\`POST /v1/customer/disputes/{id}/accept-claim\`, \`…/provide-evidence\` and
\`…/send-message\` (\`multipart/form-data\`) are the only operations with it
at this pin: \`npm run paypal:vendor\` fails rather than let a gated family
vendor a body the gate would skip, and it fails the same way on an
\`application/json\` entry that carries no schema, because a route cannot
report as gated while nothing checks its body.

The API Explorer's catalog records the same fact in its own vocabulary,
\`requestBody.kind: "json" | "unsupported"\` with the media types named
(\`lib/explorer/catalog/README.md\`). The two shapes are not merged on
purpose: the picker has to tell a developer why Send is disabled, where this
gate only has to know whether there is a schema to walk.

## Deliberate omissions

- **Parameter \`pattern\` and length**, on path and query alike. Orders v2
  declares \`id: ^[A-Z0-9]+$\` and Disputes declares
  \`disputed_transaction_id: ^[0-9A-Z_]+$\`; PayPal Emulator's ids are \`ORD-4KJ2M9\`
  and \`CAP-8F3K2P\`: readable, with a dash, on purpose
  (\`lib/sample-ids.ts\`). Enforcing the patterns would refuse the emulator's
  own ids and teach nobody anything: PayPal's real ids satisfy PayPal's own
  patterns, and a client that passes back an id it was handed cannot get the
  shape wrong. Parameters keep \`required\`, \`type\`, \`enum\` and the
  numeric bounds, which is what catches \`page_size=abc\`, \`page_size=0\`
  and \`anchor_type=BOGUS\`. Request bodies keep every keyword.
- **Headers.** None is schema-validated. \`Authorization\` is the router's
  auth gate (\`lib/emulator/auth.ts\`), \`PayPal-Request-Id\` is the route's
  replay cache (\`app/api/mock/[...path]/route.ts\`, by the table in
  \`lib/emulator/idempotent-replay.ts\`), and \`Prefer\` is read and, on
  Orders v2 and the authorization capture, refused by
  \`lib/emulator/prefer.ts\` in the grammar sandbox answers it in (#847).
  That grammar is not the published schema: \`Prefer\` is documented as a
  string of at most 25 characters matching \`^[a-zA-Z=,-]*$\`, and sandbox
  accepts \`return=representation, respond-async\`, which breaks both.
- **Customer Disputes v1 and Payouts v1, wholesale.** Both slices carry
  \`invalidRequest: null\`. Every 400 response in either document returns the
  generic \`error\` schema, whose \`name\` is free text (not the
  \`error_400\` component the other eight pin \`INVALID_REQUEST\` with), and
  sandbox confirms neither answers \`INVALID_REQUEST\`:

  | Family | Sandbox 400 | Measured |
  | ------ | ----------- | -------- |
  | Disputes v1 | \`VALIDATION_ERROR\` | issue #218 |
  | Payouts v1 | \`VALIDATION_ERROR\`, "Invalid request - see details", prose \`details[].issue\` ("size must be between 1 and 15000") and \`items[0].receiver\` field paths | PR #259 |

  Gating either would put the wrong envelope name on a real API, so their
  requests stay with their handlers and the slices are here for the record,
  and for the day PayPal wires \`error_400\` into those responses. Payouts v1
  was briefly gated on the strength of its 400 responses' *description*
  matching \`error_400\`'s; a description is boilerplate prose and binds
  nothing, and the credentialed run above is what settled it.
  \`POST /v1/customer/disputes/{id}/accept-claim\`, \`…/provide-evidence\`
  and \`…/send-message\` have no body schema here for a second reason:
  PayPal publishes only \`multipart/form-data\` for them.
- **\`POST /v2/payments/find-eligible-methods\`, on its own.** It sits in
  the gated Payments v2 slice with \`gate: false\` on the operation, so the
  Explorer catalog marks it served while the pre-dispatch gate leaves it to
  \`lib/emulator/handlers/payments.ts\`. Without
  \`include_account_details: true\`, sandbox answers field rules
  \`VALIDATION_ERROR\`; with it, sandbox answers them \`INVALID_REQUEST\`.
  Both paths use dotted field paths instead of the gate's JSON pointers, and
  the account-details path carries \`links: []\` on each detail instead of the
  gate's \`information_link\` (#619 and #706, measured 2026-10-01).
- **\`order_tracker_request.capture_id\`'s width and prefix.** It keeps
  \`required\` and \`type\` and loses \`minLength: 1\`, \`maxLength: 50\` and
  \`^[a-zA-Z0-9]*$\`, for the reason parameter patterns go: the emulator's
  own capture ids are \`CAP-8F3K2P\`, and a document that refuses the id the
  emulator just minted would make tracking unreachable. Sandbox does enforce
  it: \`capture_id: "CAP-PAYPAL-EMULATOR-1"\` is \`INVALID_REQUEST /capture_id
  INVALID_PARAMETER_SYNTAX\` there (PR #259). So this is a deliberate
  divergence in favor of PayPal Emulator's readable ids, not an oversight. Presence
  and blank values stay with \`lib/emulator/handlers/tracking.ts\`.
- **\`qr_config.width\`, \`qr_config.height\` and \`item.quantity\`, every
  keyword.** On the two dimensions the document is stricter than the API
  it describes: sandbox answers \`200\` to \`width: "200"\` and to
  \`width: 200.5\`, where \`type: integer\` would be a refusal (PR #259,
  credentialed). The bounds go with the type, because the walker switches
  on \`type\` and a keyword it cannot reach is a rule that only looks
  enforced. \`item.quantity\` is not handed over for its type: sandbox
  answers \`201\` to \`quantity: 2\` and stores \`"2"\`, and the walker reads
  a number in a string field as that same text (#313). It is handed over
  for its \`maxLength: 14\`, which no measurement backs (#475); the pattern
  that went with it is restated in the handler (#266).
  \`lib/emulator/handlers/invoicing.ts\` owns all three.
- **\`format\`, \`default\`, \`readOnly\`, \`deprecated\`, \`uniqueItems\`.**
  PayPal's \`format\` values are internal type names
  (\`ppaas_common_currency_code_v2\`), not JSON-Schema formats, and carry no
  machine-checkable rule; the rest describe responses or documentation, not
  request validity.
- **\`additionalProperties\`.** No request schema in any of these slices sets
  \`additionalProperties: false\`, and PayPal publishes no 400 issue name for
  an unrecognized field, so the emulator accepts unknown fields rather than
  inventing a rejection. It does not keep them either: sandbox answers
  \`201\` to an undeclared key on a product, a plan, a billing cycle, its
  \`pricing_scheme\`, an order and a purchase unit, and no response or later
  read carries it (#378, measured 2026-10-01), so the router hands each
  handler the body with every field these slices do not declare removed
  (\`documentedBody\` in \`lib/emulator/openapi/index.ts\`, which passes on
  as sent only the two top-level fields its \`VERBATIM_FIELDS\` names, each
  with its reason). That relies on \`properties\` plus \`allOf\` being every
  way a request schema here declares a field: no request schema at this pin
  uses \`oneOf\`, \`anyOf\` outside a \`not\`, or \`additionalProperties\` beside
  \`properties\`, and \`tests/unit/emulator-openapi.test.ts\` fails if a
  re-vendor brings one.
  Fields PayPal explicitly refuses are refused: the specs express those as
  \`not: { anyOf: [{ required: [...] }] }\`, which maps to the documented
  \`NOT_SUPPORTED\` issue.

## License

The JSON slices in this directory are modified copies of PayPal's documents,
which PayPal publishes under the Apache License 2.0.
[\`LICENSE\`](LICENSE) beside them is upstream's own license file at the
pinned commit, written by the same \`npm run paypal:vendor\` pass, so it
follows the pin and \`npm run paypal:check\` reports it as drift when it
changes. The changes are the ones this README describes: a slice keeps only
the operations the emulator routes and only the keywords listed under What a
slice contains, and adds the fields that record where it came from
(\`$comment\`, \`source\`, \`commit\`) and the envelope its gate answers with
(\`invalidRequest\`). Each slice's \`$comment\` says so as well.
`;

/**
 * The slices README byte for byte as this script writes it, from the
 * slice table's rows (one string per vendored document).
 *
 * Exported so `tests/unit/vendor-openapi.test.ts` can render it offline from
 * the rows already committed. Every other line of the file is the template
 * above, and `--check` needs the network, so a hand edit to the generated
 * README that never reached the template went unnoticed until someone
 * re-vendored and their regeneration reverted it (#973, #1004).
 *
 * @param {string[]} rows
 * @returns {Promise<string>}
 */
export async function readmeOf(rows) {
  return await formatted(README(rows.join("\n")), join(OUT_DIR, "README.md"));
}

const CATALOG_README = (
  rows,
  summaries,
) => `<!-- Generated by scripts/vendor-openapi.mjs. Do not hand-edit. -->

# API Explorer catalog

What \`/dashboard/explorer\` renders: every operation in the same ten PayPal
OpenAPI documents the slices next door come from, with the prose, examples,
headers and responses those slices drop. \`lib/explorer/catalog.ts\` loads it,
\`lib/explorer/types.ts\` types it.

**Upstream:** [paypal/paypal-rest-api-specifications](https://github.com/paypal/paypal-rest-api-specifications)
**Pinned commit:** [\`${SPEC_COMMIT}\`](https://github.com/paypal/paypal-rest-api-specifications/tree/${SPEC_COMMIT}/openapi)

| Family | Title | API version | Operations | Emulated | Bytes |
| ------ | ----- | ----------- | ---------: | -------: | ----: |
${rows}

${summaries.length} operations in total, ${summaries.filter((one) => one.emulated).length} of them served by the local
emulator. The rest need the PayPal sandbox: the Explorer keeps them selectable
and says so rather than hiding them, because a missing operation reads as
"PayPal does not publish this".

## Why this is a second artifact

\`lib/emulator/openapi/specs/\` is a request GATE. It keeps the keywords that
can refuse a request and drops prose, examples, headers, responses and every
operation the emulator does not route, which is how it stays small enough to
sit in front of every emulated call.

An explorer needs exactly the four things that gate throws away. Widening the
slices in place would put this much documentation inside the emulator's hot
path to no purpose, so both artifacts come out of one pass over the same
pinned documents instead, and neither can describe a different PayPal than
the other.

## What a catalog file contains

Per operation: \`summary\`, \`description\`, \`tags\`, \`deprecated\`, PayPal's
own \`operationId\`, a link to its reference page, the path, query AND header
parameters, the \`application/json\` request body schema with its published
examples, and one row per documented response status. Plus the transitive
\`$ref\` closure of everything above, in \`schemas\`.

\`requestBody\` takes three values and each says one thing.
\`kind: "json"\` carries the schema and the published examples the form draws
from. \`kind: "unsupported"\` carries the media types PayPal publishes
instead, so the operation stays in the picker and says why Send is disabled.
\`null\` means the operation publishes no body at all. The body is resolved the
same way whichever of the two spellings a document uses, inline on the
operation or a \`$ref\` into \`#/components/requestBodies\`, because reading
only the first left \`null\` also meaning "this script could not read the
body", which is how two Subscriptions v1 PATCH operations reached the Explorer
with no body to author (#419). A body this script cannot turn into a schema or
a media type now fails the refresh rather than recording \`null\`.

Keys kept on a schema node: the slices' validation set (\`$ref\`, \`type\`,
\`required\`, \`properties\`, \`items\`, \`enum\`, \`pattern\`,
\`minLength\`, \`maxLength\`, \`minItems\`, \`maxItems\`, \`minimum\`,
\`maximum\`, \`allOf\`, \`anyOf\`, \`not\`) plus \`oneOf\`, \`title\`,
\`description\`, \`format\`, \`default\`, \`example\`, \`readOnly\`,
\`deprecated\` and \`additionalProperties\`. Nothing is reworded and nothing
is invented.

\`emulated\` is the one derived field, and it is derived from the \`operations\`
list in \`scripts/vendor-openapi.mjs\`, the list of what the emulator serves,
so it cannot claim coverage the emulator does not have. Being served is not
being validated: the pre-dispatch gate checks that list less a slice's
\`ungatedOperations\`, and nothing on a slice that is \`gate: false\` as a whole.

## What is deliberately not here

- **Response schemas.** Only the status and its description. The Explorer
  shows what the target actually answered; a published response schema would
  be a second, larger closure describing something the developer is already
  looking at.
- **A body for a multipart-only operation.** PayPal publishes
  \`multipart/related\`, \`multipart/form-data\` and \`multipart/mixed\` for
  the evidence and upload endpoints. Those carry
  \`requestBody.kind: "unsupported"\` with the media types named, so the
  operation stays in the picker and says why it cannot be sent from here.
- **Security schemes.** Every operation in these documents is OAuth 2, and
  PayPal Emulator mints the token itself: nothing in the Explorer asks a developer for
  a credential, so there is nothing to render.

## The one rewrite

Every field above is copied verbatim, with one exception: inside an EXAMPLE
value, PayPal's live REST authority is replaced by the sandbox one. Webhooks
Management v1 publishes a verify-webhook-signature example whose
\`resource.links\` name the live host, and an example is exactly what gets
copied: \`tests/unit/no-live-host.test.ts\` exists because a host nobody dials
is still a host the next reader pastes. PayPal Emulator has no live target, so the
string has no business in the tree.

Nothing else is rewritten, and the generator proves it: after a catalog file
is built it is scanned for a live authority, and one found anywhere other
than an example value fails the refresh rather than shipping.

## License

These files are modified copies of PayPal's documents, which PayPal publishes
under the Apache License 2.0. The license text is
[\`lib/emulator/openapi/specs/LICENSE\`](../../emulator/openapi/specs/LICENSE),
upstream's own file at the pinned commit. The changes are the ones this README
describes: the keys kept under What a catalog file contains, the derived
\`emulated\` field, the one rewrite of example hosts above, and the fields that
record where each file came from. Each catalog file's \`$comment\` says so as
well.
`;

/**
 * One row of the catalog README's table, as this script writes it, for one
 * vendored document.
 *
 * Every cell comes from something committed: the family's `key`, `title` and
 * `version` are in `catalog/index.json` `families`, `operations` and
 * `emulated` count its `operations` for that family, and `bytes` is the size
 * of the committed `catalog/<key>.json`, which is exactly the text `main()`
 * measures and writes. So `tests/unit/vendor-openapi.test.ts` builds the rows
 * from those files rather than reading them back out of the README it is
 * checking.
 *
 * Takes counts rather than the operations themselves so `main()` measures
 * each once and its log line reports the same numbers the row does.
 *
 * @param {{ key: string, title: string, version: string }} family
 * @param {{ operations: number, emulated: number, bytes: number }} counts
 *   `bytes` is the UTF-8 byte length of the family's catalog file
 * @returns {string}
 */
export function catalogRowOf(family, { operations, emulated, bytes }) {
  return `| \`${family.key}\` | ${family.title} | ${family.version} | ${operations} | ${emulated} | ${bytes.toLocaleString("en-US")} |`;
}

/**
 * The catalog README byte for byte as this script writes it, from the
 * catalog table's rows (one `catalogRowOf` string per vendored document) and
 * the operation summaries `catalog/index.json` lists.
 *
 * Exported for the same reason as `readmeOf`, with one difference: nothing in
 * this README needs the network, so `tests/unit/vendor-openapi.test.ts`
 * renders all of it, table included, from the committed catalog files, and a
 * hand edit anywhere in the generated file that never reached
 * `CATALOG_README` or `catalogRowOf` fails the unit suite instead of being
 * reverted by the next re-vendor (#1083).
 *
 * @param {string[]} rows
 * @param {ReadonlyArray<{ emulated: boolean }>} summaries
 * @returns {Promise<string>}
 */
export async function catalogReadmeOf(rows, summaries) {
  return await formatted(
    CATALOG_README(rows.join("\n"), summaries),
    join(CATALOG_DIR, "README.md"),
  );
}

// ─── Run ────────────────────────────────────────────────────────────────────

/**
 * Refresh (or, with `--check`, compare) every generated artifact, and answer
 * the exit code the CLI reports.
 *
 * A function rather than top-level statements because the pure helpers above
 * are what `tests/unit/vendor-openapi.test.ts` drives, and importing this
 * module used to mean downloading eleven documents: a test would have had to
 * choose between the network and no test at all. Same split, same guard, as
 * scripts/openapi-drift.mjs and scripts/check-docs.mjs.
 */
export async function main(argv = process.argv) {
  const check = argv.includes("--check");
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(CATALOG_DIR, { recursive: true });

  const rows = [];
  /** `document -> git blob id` at SPEC_COMMIT: the freshness check's baseline. */
  const documents = {};
  const catalogRows = [];
  const families = [];
  const summaries = [];
  let drifted = false;

  /**
   * Write `text` to `target`, or report it as drift under `--check`.
   *
   * Several artifacts come out of one pass, and the write-or-compare around
   * each of them is the same three lines. One of them getting the comparison
   * subtly wrong is exactly how a drift check stops meaning anything.
   */
  function emit(target, text, label) {
    if (!check) {
      writeFileSync(target, text);
      return;
    }
    const current = existsSync(target) ? readFileSync(target, "utf8") : "";
    if (current === text) return;
    console.error(`drift: ${label}`);
    drifted = true;
  }

  for (const slice of SLICES) {
    const bytes = await download(slice.file);
    const text = bytes.toString("utf8");
    const doc = JSON.parse(text);
    const sha = createHash("sha256").update(bytes).digest("hex");
    documents[slice.file] = blobSha(bytes);

    const target = join(OUT_DIR, `${slice.out}.json`);
    const vendored = await formatted(
      `${JSON.stringify(sliceOf(doc, slice), null, 2)}\n`,
      target,
    );
    emit(target, vendored, `${slice.out}.json`);

    const catalogTarget = join(CATALOG_DIR, `${slice.out}.json`);
    const catalog = catalogOf(doc, slice);
    const catalogText = await formatted(
      `${JSON.stringify(catalog, null, 2)}\n`,
      catalogTarget,
    );
    // The one thing that must never reach a tracked file, checked on the bytes
    // rather than on the branch that was supposed to prevent it. `sandboxed`
    // covers example values; a live host anywhere else — a description, an
    // enum, a default — is a document that changed shape, and it fails the
    // refresh instead of shipping a string
    // `tests/unit/no-live-host.test.ts` would then find in CI.
    for (const host of LIVE_HOSTS) {
      if (!catalogText.includes(host)) continue;
      throw new Error(
        `${slice.out}: the catalog still names a live PayPal authority. ` +
          `Only example VALUES are rewritten to the sandbox host, so this one ` +
          `is somewhere else in the document. Find it, and either widen ` +
          `sandboxed() to cover that position or drop the field, and say which ` +
          `in the generated README.`,
      );
    }
    emit(catalogTarget, catalogText, `catalog/${slice.out}.json`);

    families.push({
      key: catalog.key,
      title: catalog.title,
      version: catalog.version,
      source: catalog.source,
      docs: catalog.docs,
    });
    for (const operation of catalog.operations) {
      summaries.push({
        id: operation.id,
        family: operation.family,
        method: operation.method,
        path: operation.path,
        summary: operation.summary,
        tags: operation.tags,
        emulated: operation.emulated,
        ...(operation.deprecated ? { deprecated: true } : {}),
      });
    }

    // The Bytes columns and the log lines count UTF-8 bytes, what `wc -c`
    // reports for the file on disk. `String#length` counts UTF-16 code units
    // and undercounts every non-ASCII character a document carries.
    const vendoredBytes = Buffer.byteLength(vendored, "utf8").toLocaleString(
      "en-US",
    );
    const catalogByteCount = Buffer.byteLength(catalogText, "utf8");
    const catalogBytes = catalogByteCount.toLocaleString("en-US");
    rows.push(
      `| \`${slice.out}\` | \`openapi/${slice.file}\` | ${doc.info?.version ?? "?"} | ${slice.operations.length} | ${vendoredBytes} | \`${sha.slice(0, 16)}…\` |`,
    );
    const emulated = catalog.operations.filter((one) => one.emulated).length;
    catalogRows.push(
      catalogRowOf(catalog, {
        operations: catalog.operations.length,
        emulated,
        bytes: catalogByteCount,
      }),
    );
    console.log(
      `${check ? "checked" : "wrote"} ${slice.out}.json (${vendoredBytes} bytes, ${slice.operations.length} operations) ` +
        `and catalog/${slice.out}.json (${catalogBytes} bytes, ${catalog.operations.length} operations, ${emulated} emulated)`,
    );
  }

  const duplicates = summaries
    .map((one) => one.id)
    .filter((id, index, all) => all.indexOf(id) !== index);
  if (duplicates.length > 0) {
    throw new Error(
      `two families publish the same operation id: ${duplicates.join(", ")}. ` +
        `The Explorer addresses an operation by id alone, so they have to be unique`,
    );
  }
  summaries.sort((a, b) => a.id.localeCompare(b.id));

  const indexTarget = join(CATALOG_DIR, "index.json");
  const indexText = await formatted(
    `${JSON.stringify({ $comment: "API Explorer operation index, derived from PayPal's OpenAPI documents and modified as README.md describes. Upstream is PayPal's, under the Apache License 2.0 in lib/emulator/openapi/specs/LICENSE. Generated by scripts/vendor-openapi.mjs. Do not hand-edit.", commit: SPEC_COMMIT, families, operations: summaries }, null, 2)}\n`,
    indexTarget,
  );
  emit(indexTarget, indexText, "catalog/index.json");
  console.log(
    `${check ? "checked" : "wrote"} catalog/index.json (${Buffer.byteLength(indexText, "utf8").toLocaleString("en-US")} bytes, ${summaries.length} operations)`,
  );

  // ─── The freshness baseline ─────────────────────────────────────────────────
  // What upstream's ten documents WERE at SPEC_COMMIT, named the way GitHub's
  // trees API names them, so scripts/openapi-drift.mjs can ask "are these still
  // what `main` serves?" in one ~7 kB request instead of re-downloading ~3 MB.
  //
  // It is written here, in the same pass that writes the slices, because the
  // baseline and the slices have to describe the same snapshot: a record built
  // by a separate script could pin a commit the committed slices never came
  // from, and the freshness check would then be measuring nothing.
  const upstreamTarget = join(OUT_DIR, "upstream.json");
  const upstreamText = await formatted(
    `${JSON.stringify({ $comment: "Upstream provenance of the vendored slices: the git blob id of every PayPal document this snapshot came from. Generated by scripts/vendor-openapi.mjs. Do not hand-edit. Compared against upstream main by scripts/openapi-drift.mjs.", repository: UPSTREAM_REPO, commit: SPEC_COMMIT, documents }, null, 2)}\n`,
    upstreamTarget,
  );
  emit(upstreamTarget, upstreamText, "upstream.json");
  console.log(
    `${check ? "checked" : "wrote"} upstream.json (${Object.keys(documents).length} documents at ${SPEC_COMMIT.slice(0, 8)})`,
  );

  // Apache-2.0 section 4(a): whoever receives the slices and the catalog
  // receives a copy of the license with them. Upstream's own file at the pin,
  // written as decoded UTF-8 (it is ASCII today) by the same pass, so a bump
  // that changes it shows up as drift here rather than leaving a stale copy
  // beside documents it no longer describes (#1424).
  const licenseText = (await download("LICENSE", RAW_ROOT)).toString("utf8");
  emit(join(OUT_DIR, "LICENSE"), licenseText, "LICENSE");
  console.log(
    `${check ? "checked" : "wrote"} LICENSE (upstream's at ${SPEC_COMMIT.slice(0, 8)})`,
  );

  emit(join(OUT_DIR, "README.md"), await readmeOf(rows), "README.md");

  emit(
    join(CATALOG_DIR, "README.md"),
    await catalogReadmeOf(catalogRows, summaries),
    "catalog/README.md",
  );

  if (check) {
    if (drifted) return 1;
    console.log("vendored slices and the Explorer catalog are up to date");
    return 0;
  }
  console.log("wrote README.md and catalog/README.md");
  return 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exit(await main());
}
