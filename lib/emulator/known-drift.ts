/**
 * Every difference a credentialed contract run has measured and recorded
 * rather than failed, with the step that measured it.
 *
 * Moved here from the steps in tests/contract/support/scenarios.ts (#358),
 * which now read their entries back with `knownDriftFor`, so there is still
 * exactly one copy of each: the suite fails on a difference no entry
 * describes and on an entry that no longer describes anything, and the
 * dashboard's sandbox comparison (lib/emulator/contract-compare.ts) marks a
 * developer's own difference known only when one of these entries describes
 * it value for value. lib/ cannot import the scenarios (they assert through
 * vitest), which is the only reason the entries do not sit on the steps.
 *
 * `scenario` and `operation` are what the comparison cites. Neither is read
 * by the suite, so tests/unit/emulator-compatibility-matrix.test.ts holds
 * both against CONTRACT_SCENARIOS: every record names a step that exists, in
 * that scenario, whose request calls that operation, and every step that
 * carries entries carries these.
 */

import type { KnownDrift } from "@/lib/emulator/contract-drift";

/** One step's recorded differences. */
export interface KnownDriftRecord {
  /** The contract scenario the step belongs to, by the name it carries. */
  readonly scenario: string;
  /** The step's own name, unique across CONTRACT_SCENARIOS. */
  readonly step: string;
  /** Method and path template, as lib/emulator/compatibility-matrix.ts names it. */
  readonly operation: string;
  readonly entries: readonly KnownDrift[];
}

const ORDERS = "Orders v2";
const BILLING = "Catalog products, billing plans and subscriptions";

/**
 * One card AUTHORIZE create, sent by two steps (one authorization is
 * captured, the other voided), so one copy of what it measured.
 */
const CARD_AUTHORIZE_CREATE_DRIFT: readonly KnownDrift[] = [
  {
    field: "keyPaths",
    sandbox:
      "only sandbox: intent, payment_source.card.bin_details, " +
      "purchase_units[].amount, " +
      "purchase_units[].amount.currency_code, " +
      "purchase_units[].amount.value, " +
      "purchase_units[].payments.authorizations[].network_transaction_reference, " +
      "purchase_units[].payments.authorizations[].network_transaction_reference.id, " +
      "purchase_units[].payments.authorizations[].network_transaction_reference.network, " +
      "purchase_units[].payments.authorizations[].processor_response, " +
      "purchase_units[].payments.authorizations[].processor_response.avs_code, " +
      "purchase_units[].payments.authorizations[].processor_response.cvv_code, " +
      "purchase_units[].payments.authorizations[].processor_response.response_code, " +
      "purchase_units[].soft_descriptor",
    emulator:
      "only emulator: " +
      "purchase_units[].payments.authorizations[].seller_protection.dispute_categories, " +
      "purchase_units[].payments.authorizations[].seller_protection.dispute_categories[], " +
      "purchase_units[].payments.authorizations[].supplementary_data, " +
      "purchase_units[].payments.authorizations[].supplementary_data.related_ids, " +
      "purchase_units[].payments.authorizations[].supplementary_data.related_ids.order_id",
    note:
      "The card CAPTURE create's differences, on the authorization: " +
      "`chargeInCreateCall` in lib/emulator/handlers/orders.ts builds the " +
      "order without `intent` and the amount, and `buildAuthorization` in " +
      "lib/emulator/wire.ts sends no `network_transaction_reference` or " +
      "`processor_response` on a successful card (sandbox answers A, M, " +
      "0000), answers seller protection PARTIALLY_ELIGIBLE with " +
      "`dispute_categories` where sandbox answers NOT_ELIGIBLE, and puts " +
      "the order id in `supplementary_data`, which sandbox's authorization " +
      "inside the order omits. `bin_details` and `soft_descriptor` are " +
      "account output, as on the capture create. Measured the same in each " +
      "create of the credentialed runs of 2026-10-02 (#691). Not " +
      "deliberate. What would close it: #693.",
  },
];

export const KNOWN_DRIFT: readonly KnownDriftRecord[] = [
  {
    scenario: ORDERS,
    step: "patch an order with an op the document does not publish",
    operation: "PATCH /v2/checkout/orders/{id}",
    entries: [
      {
        field: "error.details",
        sandbox: "only sandbox: field=/op issue=INVALID_PARAMETER_VALUE",
        emulator: "only emulator: field=/0/op issue=INVALID_PARAMETER_VALUE",
        note:
          "Sandbox points at `/op` and the emulator at `/0/op` for an `op` " +
          "outside the document's six, under the same 400 INVALID_REQUEST " +
          "envelope and the same INVALID_PARAMETER_VALUE name (#418, " +
          "measured). The NAME is why this route is not the plan route's " +
          "twin: there sandbox says MALFORMED_REQUEST_JSON at `/0/op`, so " +
          "the two families disagree about the name AND the pointer, in " +
          "opposite directions. Not closed because the pointer comes from " +
          "the walker in lib/emulator/openapi/schema.ts, which addresses " +
          "every array member by index across every slice, and dropping the " +
          "index for this one type would need a per-type pointer rule " +
          "measured on more than one array. What would close it: that " +
          "measurement.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "patch an order with a member that is not an object",
    operation: "PATCH /v2/checkout/orders/{id}",
    entries: [
      {
        field: "keyPaths",
        sandbox: "only sandbox: (nothing extra)",
        emulator: "only emulator: details[].value",
        note:
          "The emulator echoes the offending member as `details[].value` " +
          "and sandbox's deserialization answer carries no `value`, as on " +
          "the plan route's identical body (measured, #318). This was " +
          "#418's prediction for this row, made with a `links` entry beside " +
          "it, and the first credentialed run kept only this half: sandbox " +
          "sends its `information_link` here, as the emulator does, so on " +
          "Orders v2 a deserialization refusal keeps the link where the " +
          "Subscriptions v1 routes drop it, and the `links` entry is gone. " +
          "What would close it: no `value` on the emulator's " +
          "deserialization refusals, which `detail()` in " +
          "lib/emulator/openapi/schema.ts attaches to every detail it is " +
          "handed a value for.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "create an order with a three-decimal amount",
    operation: "POST /v2/checkout/orders",
    entries: [
      {
        field: "keyPaths",
        sandbox: "only sandbox: details[].value",
        emulator: "only emulator: details[].location",
        note:
          "Both surfaces answer 422 UNPROCESSABLE_ENTITY " +
          "`/purchase_units/@reference_id=='default'/amount/value` " +
          "DECIMAL_PRECISION, and sandbox's detail echoes " +
          '`value: "12.345"` and carries no `location` (credentialed run ' +
          "on 2026-10-02, #748). Sandbox answers every Orders v2 amount " +
          "422 measured that day with the same four keys, while " +
          "`amountIssues` in lib/emulator/order-amount.ts writes " +
          '`location: "body"` on each and `unprocessableAll` in ' +
          "lib/emulator/wire.ts carries no `value`. Not deliberate. What " +
          "would close it: #810.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "create a CAPTURE order paid with a card",
    operation: "POST /v2/checkout/orders",
    entries: [
      {
        field: "keyPaths",
        sandbox:
          "only sandbox: intent, payment_source.card.bin_details, " +
          "purchase_units[].amount, " +
          "purchase_units[].amount.currency_code, " +
          "purchase_units[].amount.value, " +
          "purchase_units[].payments.captures[].network_transaction_reference, " +
          "purchase_units[].payments.captures[].network_transaction_reference.id, " +
          "purchase_units[].payments.captures[].network_transaction_reference.network, " +
          "purchase_units[].payments.captures[].processor_response, " +
          "purchase_units[].payments.captures[].processor_response.avs_code, " +
          "purchase_units[].payments.captures[].processor_response.cvv_code, " +
          "purchase_units[].payments.captures[].processor_response.response_code, " +
          "purchase_units[].soft_descriptor, " +
          "purchase_units[].supplementary_data, " +
          "purchase_units[].supplementary_data.risk, " +
          "purchase_units[].supplementary_data.risk.risk_level_indicator",
        emulator:
          "only emulator: " +
          "purchase_units[].payments.captures[].seller_protection.dispute_categories, " +
          "purchase_units[].payments.captures[].seller_protection.dispute_categories[], " +
          "purchase_units[].payments.captures[].supplementary_data, " +
          "purchase_units[].payments.captures[].supplementary_data.related_ids, " +
          "purchase_units[].payments.captures[].supplementary_data.related_ids.order_id",
        note:
          "Measured in four credentialed runs on 2026-10-01 (#624), the " +
          "same each time and with both cards the runs sent. Not " +
          "deliberate, and #693 holds the fixes. `chargeInCreateCall` in " +
          "lib/emulator/handlers/orders.ts builds the order without " +
          "`intent` and `purchase_units[].amount`, which the wallet " +
          "create carries. Sandbox puts `network_transaction_reference` " +
          "and `processor_response` on a successful card capture, where " +
          "the emulator sends `processor_response` only for a declined " +
          "card, and answers the capture's seller protection NOT_ELIGIBLE " +
          "with no `dispute_categories`, where the emulator answers " +
          "PARTIALLY_ELIGIBLE with them. The capture inside the order " +
          "carries no `supplementary_data` at sandbox, though the capture " +
          "read on its own does. `bin_details` (empty here), " +
          "`soft_descriptor` (the account's) and " +
          "`supplementary_data.risk` are account and risk-engine output. " +
          "What would close it: #693.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "read the card order back",
    operation: "GET /v2/checkout/orders/{id}",
    entries: [
      {
        field: "keyPaths",
        sandbox:
          "only sandbox: payment_source.card.bin_details, " +
          "purchase_units[].payments.captures[].network_transaction_reference, " +
          "purchase_units[].payments.captures[].network_transaction_reference.id, " +
          "purchase_units[].payments.captures[].network_transaction_reference.network, " +
          "purchase_units[].payments.captures[].processor_response, " +
          "purchase_units[].payments.captures[].processor_response.avs_code, " +
          "purchase_units[].payments.captures[].processor_response.cvv_code, " +
          "purchase_units[].payments.captures[].processor_response.response_code, " +
          "purchase_units[].soft_descriptor, " +
          "purchase_units[].supplementary_data, " +
          "purchase_units[].supplementary_data.risk, " +
          "purchase_units[].supplementary_data.risk.risk_level_indicator",
        emulator:
          "only emulator: payer, payer.email_address, " +
          "purchase_units[].payments.captures[].seller_protection.dispute_categories, " +
          "purchase_units[].payments.captures[].seller_protection.dispute_categories[], " +
          "purchase_units[].payments.captures[].supplementary_data, " +
          "purchase_units[].payments.captures[].supplementary_data.related_ids, " +
          "purchase_units[].payments.captures[].supplementary_data.related_ids.order_id",
        note:
          "The create's differences less `intent` and `amount`, which the " +
          "emulator's read carries (four credentialed runs on 2026-10-01 " +
          "(#624)). One more: the emulator reports a `payer` on a card " +
          "order, and sandbox reports none, because no PayPal account " +
          "paid. What would close it: #693.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "read the capture",
    operation: "GET /v2/payments/captures/{id}",
    entries: [
      {
        field: "keyPaths",
        sandbox:
          "only sandbox: network_transaction_reference, " +
          "network_transaction_reference.id, " +
          "network_transaction_reference.network, payee, " +
          "payee.email_address, payee.merchant_id, processor_response, " +
          "processor_response.avs_code, processor_response.cvv_code, " +
          "processor_response.response_code",
        emulator:
          "only emulator: seller_protection.dispute_categories, " +
          "seller_protection.dispute_categories[]",
        note:
          "Sandbox's capture read carries " +
          "`network_transaction_reference`, `payee` and " +
          "`processor_response`, and the emulator's carries " +
          "`seller_protection.dispute_categories`, which sandbox does not " +
          "send for a card capture (four credentialed runs on 2026-10-01 " +
          "(#624)). What would close it: #693.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "add a tracker to the captured order",
    operation: "POST /v2/checkout/orders/{id}/track",
    entries: [
      {
        field: "keyPaths",
        sandbox:
          "only sandbox: intent, payment_source, payment_source.card, " +
          "payment_source.card.bin_details, payment_source.card.brand, " +
          "payment_source.card.expiry, payment_source.card.last_digits, " +
          "payment_source.card.name, payment_source.card.type, " +
          "purchase_units[].amount, " +
          "purchase_units[].amount.currency_code, " +
          "purchase_units[].amount.value, " +
          "purchase_units[].payments.captures[].network_transaction_reference, " +
          "purchase_units[].payments.captures[].network_transaction_reference.id, " +
          "purchase_units[].payments.captures[].network_transaction_reference.network, " +
          "purchase_units[].payments.captures[].processor_response, " +
          "purchase_units[].payments.captures[].processor_response.avs_code, " +
          "purchase_units[].payments.captures[].processor_response.cvv_code, " +
          "purchase_units[].payments.captures[].processor_response.response_code, " +
          "purchase_units[].shipping.trackers[].notify_payer, " +
          "purchase_units[].soft_descriptor, " +
          "purchase_units[].supplementary_data, " +
          "purchase_units[].supplementary_data.risk, " +
          "purchase_units[].supplementary_data.risk.risk_level_indicator",
        emulator:
          "only emulator: payer, payer.email_address, " +
          "purchase_units[].payments.captures[].seller_protection.dispute_categories, " +
          "purchase_units[].payments.captures[].seller_protection.dispute_categories[], " +
          "purchase_units[].payments.captures[].supplementary_data, " +
          "purchase_units[].payments.captures[].supplementary_data.related_ids, " +
          "purchase_units[].payments.captures[].supplementary_data.related_ids.order_id, " +
          "purchase_units[].shipping.trackers[].create_time, " +
          "purchase_units[].shipping.trackers[].update_time",
        note:
          "The track call answers with the order, and `trackedOrderBody` " +
          "in lib/emulator/handlers/tracking.ts builds it without " +
          "`intent`, the amount or `payment_source`, with a `payer` no " +
          "account approved, and with tracker `create_time` and " +
          "`update_time` that sandbox does not send there; the capture's " +
          "differences are the create's (four credentialed runs on " +
          "2026-10-01 (#624)). What would close it: #693.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "patch the tracker's carrier, a path outside the three",
    operation: "PATCH /v2/checkout/orders/{id}/trackers/{tracker}",
    entries: [
      {
        field: "keyPaths",
        sandbox: "only sandbox: details[].value",
        emulator: "only emulator: (nothing extra)",
        note:
          "Both surfaces answer 422 UNPROCESSABLE_ENTITY `path` " +
          "NOT_PATCHABLE, and sandbox's detail echoes the refused path as " +
          '`value: "/carrier"` (credentialed run on 2026-10-02, #623). Not ' +
          "deliberate: it is the 422 patch refusals' missing `value` echo " +
          "#612 tracks on the order, plan and product routes, and " +
          "`unprocessable` in lib/emulator/wire.ts carries no `value` " +
          "until that lands. What would close it: #612, extended to the " +
          "tracker refusal in lib/emulator/handlers/tracking.ts.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "read the refund",
    operation: "GET /v2/payments/refunds/{id}",
    entries: [
      {
        field: "keyPaths",
        sandbox: "only sandbox: payer, payer.email_address, payer.merchant_id",
        emulator: "only emulator: (nothing extra)",
        note:
          "Sandbox's refund read carries a `payer` block " +
          "(`email_address`, `merchant_id`) the emulator does not send " +
          "(four credentialed runs on 2026-10-01 (#624)). What would " +
          "close it: #693.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "refund a capture that is already fully refunded",
    operation: "POST /v2/payments/captures/{id}/refund",
    entries: [
      {
        field: "keyPaths",
        sandbox: "only sandbox: (nothing extra)",
        emulator: "only emulator: links[].method",
        note:
          "Both surfaces answer 422 CAPTURE_FULLY_REFUNDED with an " +
          "`information_link`, and sandbox's link carries no `method` " +
          "(four credentialed runs on 2026-10-01 (#624)). The `links` " +
          "projection reads a missing method as GET, so only the key " +
          "paths differ. What would close it: no `method` on the " +
          "emulator's `information_link` for this refusal, measured on " +
          "other refusals first, because the other recorded Orders v2 " +
          "refusals carry one at sandbox (#693).",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "create an AUTHORIZE order paid with a card",
    operation: "POST /v2/checkout/orders",
    entries: CARD_AUTHORIZE_CREATE_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "read the authorization",
    operation: "GET /v2/payments/authorizations/{id}",
    entries: [
      {
        field: "links",
        sandbox: "only sandbox: reauthorize POST",
        emulator: "only emulator: (nothing extra)",
        note:
          "Deliberate: Studio does not serve " +
          "`POST /v2/payments/authorizations/{id}/reauthorize` (listed as " +
          "not served on /docs/emulator), and `buildAuthorization` in " +
          "lib/emulator/wire.ts offers only links to calls the emulator " +
          "answers. Measured in the credentialed runs of 2026-10-02 (#691). " +
          "What would close it: serving reauthorize.",
      },
      {
        field: "keyPaths",
        sandbox:
          "only sandbox: network_transaction_reference, " +
          "network_transaction_reference.id, " +
          "network_transaction_reference.network, payee, " +
          "payee.email_address, payee.merchant_id, processor_response, " +
          "processor_response.avs_code, processor_response.cvv_code, " +
          "processor_response.response_code",
        emulator:
          "only emulator: seller_protection.dispute_categories, " +
          "seller_protection.dispute_categories[]",
        note:
          "The capture read's differences on the authorization read: " +
          "sandbox carries `network_transaction_reference`, `payee` and " +
          "`processor_response`, and answers seller protection " +
          "NOT_ELIGIBLE with no `dispute_categories` where " +
          "`buildAuthorization` answers PARTIALLY_ELIGIBLE with them " +
          "(credentialed runs of 2026-10-02, #691). Not deliberate. What " +
          "would close it: #693.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "capture the authorization",
    operation: "POST /v2/payments/authorizations/{id}/capture",
    entries: [
      {
        field: "keyPaths",
        sandbox:
          "only sandbox: network_transaction_reference, " +
          "network_transaction_reference.id, " +
          "network_transaction_reference.network, " +
          "seller_receivable_breakdown.exchange_rate",
        emulator:
          "only emulator: seller_protection.dispute_categories, " +
          "seller_protection.dispute_categories[], supplementary_data, " +
          "supplementary_data.related_ids, " +
          "supplementary_data.related_ids.order_id",
        note:
          "Sandbox's capture of a card authorization carries " +
          "`network_transaction_reference` and an empty " +
          "`seller_receivable_breakdown.exchange_rate`, and no " +
          "`supplementary_data`, where `captureFor` sends the order id " +
          "there; seller protection differs as on the card capture " +
          "(credentialed runs of 2026-10-02, #691). Not deliberate. What " +
          "would close it: #693.",
      },
    ],
  },
  {
    scenario: ORDERS,
    step: "create a second AUTHORIZE order paid with a card, to void",
    operation: "POST /v2/checkout/orders",
    entries: CARD_AUTHORIZE_CREATE_DRIFT,
  },
  {
    scenario: BILLING,
    step: "patch a plan with an op the document does not publish",
    operation: "PATCH /v1/billing/plans/{id}",
    entries: [
      {
        field: "error.details",
        sandbox: "only sandbox: field=/0/op issue=MALFORMED_REQUEST_JSON",
        emulator: "only emulator: field=/0/op issue=INVALID_PARAMETER_VALUE",
        note:
          "Sandbox calls an `op` outside the enum MALFORMED_REQUEST_JSON and " +
          "the emulator calls it INVALID_PARAMETER_VALUE, both at `/0/op` " +
          "with the same 400 INVALID_REQUEST envelope (#257, measured). Not " +
          "closed here because the emulator answers INVALID_PARAMETER_VALUE " +
          "to EVERY enum violation on every family, and Orders v2 is measured " +
          "answering exactly that for the same mistake on its own patch " +
          "route (`/op INVALID_PARAMETER_VALUE`, same run): this is one " +
          "family's vocabulary, not a wrong answer, and renaming it globally " +
          "would break the family that is already right. What would close " +
          "it: a per-family name for an enum violation, measured on more " +
          "than one enum per family. #692 is a second v1 reading of the " +
          "same `op` enum: the webhook patch route answers `/0/op " +
          "MALFORMED_REQUEST_JSON` with `links: []` too. #692 answers it " +
          "per route, in the webhook handler (`patch.op` is `handlerOwned` " +
          "in the Webhooks v1 slice), not in the gate: it is still the one " +
          "enum, so the gate still says INVALID_PARAMETER_VALUE here.",
      },
      {
        field: "links",
        sandbox: "only sandbox: (nothing extra)",
        emulator: "only emulator: information_link GET",
        note:
          "Sandbox sends `links: []` here and the emulator attaches its " +
          "`information_link` (#257, measured). This is the discriminator " +
          "the subscription-capture entry below already names, corroborated " +
          "on a route it was not measured on: sandbox omits links exactly " +
          "when the request body failed DESERIALIZATION, and its own answer " +
          "here is MALFORMED_REQUEST_JSON, which is that layer saying so. " +
          "Not closed for the same reason as there, that the emulator drops " +
          "the class before the envelope, and closing it in one place would " +
          "close it in both.",
      },
      {
        field: "keyPaths",
        sandbox: "only sandbox: (nothing extra)",
        emulator:
          "only emulator: details[].value, links[].href, links[].method, " +
          "links[].rel",
        note:
          "The `links` difference one level down (`links[].href`, " +
          "`links[].method`, `links[].rel`), plus `details[].value`: the " +
          "emulator echoes the offending `banana` and sandbox's " +
          "deserialization answer carries no `value` at all. Recorded " +
          "separately because the projection compares key paths in their own " +
          "comparison, so recording the cause alone leaves the run red on " +
          "its consequence (#264).",
      },
    ],
  },
  {
    scenario: BILLING,
    step: "patch a plan with a member that is not an object",
    operation: "PATCH /v1/billing/plans/{id}",
    entries: [
      {
        field: "links",
        sandbox: "only sandbox: (nothing extra)",
        emulator: "only emulator: information_link GET",
        note:
          "Sandbox sends `links: []` here and the emulator attaches its " +
          "`information_link`, the same discriminator as the enum entry " +
          "above and on the same route: sandbox omits links exactly when " +
          "the request body failed DESERIALIZATION, and its own answer here " +
          "is MALFORMED_REQUEST_JSON, which is that layer saying so. " +
          "Closing it in one place closes it in both.",
      },
      {
        field: "keyPaths",
        sandbox: "only sandbox: (nothing extra)",
        emulator:
          "only emulator: details[].value, links[].href, links[].method, " +
          "links[].rel",
        note:
          "The `links` difference one level down (`links[].href`, " +
          "`links[].method`, `links[].rel`), plus `details[].value`: the " +
          "emulator echoes the offending member and sandbox's " +
          "deserialization answer carries no `value` at all. Recorded " +
          "separately because the projection compares key paths in their " +
          "own comparison, so recording the cause alone leaves the run red " +
          "on its consequence (#264).",
      },
    ],
  },
  {
    scenario: BILLING,
    step: "capture a subscription with amount sent as a string",
    operation: "POST /v1/billing/subscriptions/{id}/capture",
    entries: [
      {
        field: "error.details",
        sandbox: "only sandbox: field=/amount issue=INVALID_PARAMETER_VALUE",
        emulator: "only emulator: field=/amount issue=INVALID_PARAMETER_SYNTAX",
        note:
          'Sandbox answers `amount: ""` with INVALID_PARAMETER_VALUE and ' +
          '`amount: "29.00"` with MALFORMED_REQUEST_JSON: two answers to one ' +
          "mistake, a string where an object belongs, split by whether the " +
          "string is empty (#228, measured). Both name `/amount` (#228 " +
          "recorded no `field` on the non-empty answer and sandbox names one " +
          "today, re-measured in #264), and BOTH come from in front of the " +
          "REST validator: neither carries the malformed `subscription_id` " +
          "detail every other answer to this request has, which is why the " +
          "`links` entry below covers the empty-string case too. The " +
          "emulator names the field and calls both INVALID_PARAMETER_SYNTAX, " +
          "the answer it gives every wrong-typed object on every family. " +
          "Closing it would mean renaming every object-typed field from one " +
          "measurement of one field on one endpoint. What would close it: " +
          "the same probe over object-typed fields on several endpoints.",
      },
      {
        field: "links",
        sandbox: "only sandbox: (nothing extra)",
        emulator: "only emulator: information_link GET",
        note:
          "Sandbox sends `links: []` here and the emulator attaches its " +
          "`information_link` (#264, measured). Neither per endpoint nor a " +
          "change since #218: the same endpoint carries the link on four " +
          "other errors, two of which are the steps either side of this one. " +
          "The discriminator is the LAYER that answered, not the family and " +
          "not the issue name: sandbox omits links exactly when the request " +
          "body failed deserialization, here `amount` as a string and on " +
          "`POST /v1/billing/plans` `billing_cycles` as a string, and in " +
          "neither case did it reach path validation. A validator refusal " +
          "keeps the link: `POST /v1/billing/subscriptions` with " +
          "`plan_id: 123` answered `/plan_id INVALID_PARAMETER_SYNTAX` WITH " +
          "`information_link` (measured in the same probe). #313 measured " +
          '`plan_id: "123"` answering the same, so that was never a type ' +
          "refusal: sandbox reads a number into a string field as its text " +
          "and the id's format rule refused it (`declaredString` in " +
          "lib/emulator/openapi/schema.ts). The rule is a structure given a " +
          "non-structure, or the reverse. #662 threads the reverse (a " +
          "structure where a string belongs) through to `links: []`; this " +
          "step is the first direction, which the emulator still drops " +
          "before the envelope: the `object` and `array` cases in " +
          "lib/emulator/openapi/schema.ts know it and `detail()` does not " +
          "carry it. What would close it: thread the class from those cases " +
          "through to the link decoration, as `bodyVerdict` does for #662.",
      },
      {
        field: "keyPaths",
        sandbox: "only sandbox: (nothing extra)",
        emulator: "only emulator: links[].href, links[].method, links[].rel",
        note:
          "The `links` difference one level down: with no links array, " +
          "sandbox's body carries no `links[].href`, `links[].method` or " +
          "`links[].rel`. Recorded separately because the projection " +
          "compares key paths in their own comparison, so recording the " +
          "cause alone leaves the run red on its consequence (#264).",
      },
    ],
  },
];

/**
 * The entries one step records, by its name.
 *
 * Throws rather than answering an empty list for a name no record carries:
 * the scenarios call this at import, so a renamed step fails every file that
 * loads them, offline, instead of leaving the step with no entries until the
 * next credentialed run reports its recorded differences as new.
 */
export function knownDriftFor(step: string): readonly KnownDrift[] {
  const record = KNOWN_DRIFT.find((each) => each.step === step);
  if (record === undefined) {
    throw new Error(`No known-drift record names the step "${step}"`);
  }
  return record.entries;
}

/** Every record measured on one operation, in scenario order. */
export function knownDriftForOperation(
  operation: string,
): readonly KnownDriftRecord[] {
  return KNOWN_DRIFT.filter((record) => record.operation === operation);
}
