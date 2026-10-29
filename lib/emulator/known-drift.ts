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
 * What sandbox adds to a card order that is not the order's: the issuer's
 * BIN details, the account's soft descriptor and the risk engine's verdict.
 * The same line on every card order step that answers with the order.
 */
const CARD_ORDER_ACCOUNT_OUTPUT =
  "only sandbox: payment_source.card.bin_details, " +
  "purchase_units[].soft_descriptor, " +
  "purchase_units[].supplementary_data, " +
  "purchase_units[].supplementary_data.risk, " +
  "purchase_units[].supplementary_data.risk.risk_level_indicator";

/**
 * One card AUTHORIZE create asking for the representation, sent by three
 * steps (one authorization is captured whole, one in parts, one voided), so
 * one copy of what it measured.
 */
const CARD_AUTHORIZE_CREATE_DRIFT: readonly KnownDrift[] = [
  {
    field: "keyPaths",
    sandbox:
      "only sandbox: payment_source.card.bin_details, " +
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
      "The card CAPTURE create's old differences, on the authorization: " +
      "`buildAuthorization` in lib/emulator/wire.ts sends no " +
      "`network_transaction_reference` or `processor_response` on a " +
      "successful card (sandbox answers A, M, 0000), answers seller " +
      "protection PARTIALLY_ELIGIBLE with `dispute_categories` where " +
      "sandbox answers NOT_ELIGIBLE, and puts the order id in " +
      "`supplementary_data`, which sandbox's authorization inside the " +
      "order omits. `bin_details` and `soft_descriptor` are account " +
      "output, as on the capture create. Measured the same in each create " +
      "of the credentialed runs of 2026-10-02 (#691); `intent` and the " +
      "amount, which those runs also found missing, are on the order since " +
      "#693. Not deliberate. What would close it: #791.",
  },
];

/**
 * The same card AUTHORIZE create with no `Prefer` (#847). The minimal order
 * keeps each unit's payments, so the authorization's differences above come
 * with it; `soft_descriptor` goes, because sandbox's minimal unit carries
 * only its reference and its payments.
 */
const CARD_AUTHORIZE_MINIMAL_CREATE_DRIFT: readonly KnownDrift[] = [
  {
    field: "keyPaths",
    sandbox:
      "only sandbox: payment_source.card.bin_details, " +
      "purchase_units[].payments.authorizations[].network_transaction_reference, " +
      "purchase_units[].payments.authorizations[].network_transaction_reference.id, " +
      "purchase_units[].payments.authorizations[].network_transaction_reference.network, " +
      "purchase_units[].payments.authorizations[].processor_response, " +
      "purchase_units[].payments.authorizations[].processor_response.avs_code, " +
      "purchase_units[].payments.authorizations[].processor_response.cvv_code, " +
      "purchase_units[].payments.authorizations[].processor_response.response_code",
    emulator:
      "only emulator: " +
      "purchase_units[].payments.authorizations[].seller_protection.dispute_categories, " +
      "purchase_units[].payments.authorizations[].seller_protection.dispute_categories[], " +
      "purchase_units[].payments.authorizations[].supplementary_data, " +
      "purchase_units[].payments.authorizations[].supplementary_data.related_ids, " +
      "purchase_units[].payments.authorizations[].supplementary_data.related_ids.order_id",
    note:
      "The representation's differences on the authorization, carried " +
      "into the minimal order with the payments that hold it, and nothing " +
      "else: the order around them compared exact in the credentialed run " +
      "of 2026-10-09 (#847). `bin_details` is account output. Not " +
      "deliberate. What would close it: #791.",
  },
];

/**
 * The void asking for the representation (#847): the VOIDED authorization,
 * which sandbox answers without the read's `network_transaction_reference`,
 * `payee` and `processor_response`, and with seller protection NOT_ELIGIBLE.
 */
const AUTHORIZATION_VOID_REPRESENTATION_DRIFT: readonly KnownDrift[] = [
  {
    field: "keyPaths",
    sandbox: "only sandbox: (nothing extra)",
    emulator:
      "only emulator: seller_protection.dispute_categories, " +
      "seller_protection.dispute_categories[]",
    note:
      "`buildAuthorization` in lib/emulator/wire.ts answers seller " +
      "protection PARTIALLY_ELIGIBLE with `dispute_categories` where " +
      "sandbox answers NOT_ELIGIBLE, as on the authorization read; every " +
      "other key path compared exact in the credentialed run of " +
      "2026-10-09 (#847). Not deliberate. What would close it: #791.",
  },
];

/**
 * The link every read of a card authorization lacks, whatever its status:
 * open, partially captured, captured or voided.
 */
const AUTHORIZATION_REAUTHORIZE_LINK: KnownDrift = {
  field: "links",
  sandbox: "only sandbox: reauthorize POST",
  emulator: "only emulator: (nothing extra)",
  note:
    "Deliberate: PayPal Emulator does not serve " +
    "`POST /v2/payments/authorizations/{id}/reauthorize` (listed as " +
    "not served on /docs/emulator), and `buildAuthorization` in " +
    "lib/emulator/wire.ts offers only links to calls the emulator " +
    "answers. Measured in the credentialed runs of 2026-10-02 (#691), " +
    "on a PARTIALLY_CAPTURED authorization on 2026-10-09 (#848), and on " +
    "a CAPTURED and a VOIDED one on 2026-10-29 (#917), which keep " +
    "`capture` and `void` on both surfaces. What would close it: " +
    "serving reauthorize.",
};

/**
 * What a read of a card authorization adds or lacks, open, partially
 * captured or captured: the same two lines on each read.
 */
const AUTHORIZATION_READ_DRIFT: readonly KnownDrift[] = [
  AUTHORIZATION_REAUTHORIZE_LINK,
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
      "(credentialed runs of 2026-10-02, #691; the same on a " +
      "PARTIALLY_CAPTURED authorization on 2026-10-09, #848, and on a " +
      "CAPTURED one on 2026-10-29, #917). Not deliberate. What would " +
      "close it: #791.",
  },
];

/**
 * A read of a voided card authorization: the read's differences above,
 * but sandbox's VOIDED authorization carries no
 * `network_transaction_reference`.
 */
const AUTHORIZATION_VOIDED_READ_DRIFT: readonly KnownDrift[] = [
  AUTHORIZATION_REAUTHORIZE_LINK,
  {
    field: "keyPaths",
    sandbox:
      "only sandbox: payee, payee.email_address, payee.merchant_id, " +
      "processor_response, processor_response.avs_code, " +
      "processor_response.cvv_code, processor_response.response_code",
    emulator:
      "only emulator: seller_protection.dispute_categories, " +
      "seller_protection.dispute_categories[]",
    note:
      "The authorization read's differences, less the network's " +
      "reference: sandbox's read of an authorization voided with no " +
      "capture carries `payee` and `processor_response` and no " +
      "`network_transaction_reference`, and answers seller protection " +
      "NOT_ELIGIBLE where `buildAuthorization` answers " +
      "PARTIALLY_ELIGIBLE with `dispute_categories` (credentialed run of " +
      "2026-10-29, #917). Not deliberate. What would close it: #791.",
  },
];

/**
 * A card authorization's capture read on its own (#916): its parent and
 * `related_ids` agree, and sandbox adds one field.
 */
const AUTHORIZATION_CAPTURE_READ_DRIFT: readonly KnownDrift[] = [
  {
    field: "keyPaths",
    sandbox: "only sandbox: disbursement_mode",
    emulator: "only emulator: (nothing extra)",
    note:
      "Sandbox's read of a card authorization's capture carries " +
      '`disbursement_mode: "INSTANT"`, which `buildCapture` in ' +
      "lib/emulator/wire.ts sends on no capture; the `up` link to the " +
      "authorization and `related_ids` naming the order and the " +
      "authorization agree (credentialed run of 2026-10-29, #916). Not " +
      "deliberate. What would close it: #1310.",
  },
];

/** Every successful capture of a card authorization, whole or in parts. */
const AUTHORIZATION_CAPTURE_EXCHANGE_RATE: KnownDrift = {
  field: "keyPaths",
  sandbox: "only sandbox: seller_receivable_breakdown.exchange_rate",
  emulator: "only emulator: (nothing extra)",
  note:
    "Sandbox's capture of a card authorization carries an empty " +
    "`seller_receivable_breakdown.exchange_rate` (credentialed runs " +
    "of 2026-10-02, #691; on each partial and final capture on " +
    "2026-10-09, #848). Not deliberate. What would close it: #791.",
};

/**
 * The keys of one Orders v2 amount 422 detail, the same on every amount
 * refusal step: sandbox echoes `value` and sends no `location`, the emulator
 * the reverse. One entry so #810 retires it once.
 */
const ORDER_AMOUNT_DETAIL_DRIFT: readonly KnownDrift[] = [
  {
    field: "keyPaths",
    sandbox: "only sandbox: details[].value",
    emulator: "only emulator: details[].location",
    note:
      "Both surfaces answer 422 UNPROCESSABLE_ENTITY with one detail, " +
      "DECIMAL_PRECISION or DECIMALS_NOT_SUPPORTED, on the same field, and " +
      "sandbox's detail echoes the `value` as sent and carries no " +
      "`location` (credentialed runs on 2026-10-02, #748, and 2026-10-09, " +
      "#811). Sandbox answered every Orders v2 amount 422 measured on " +
      "those days with the same four keys, while `amountIssues` in " +
      'lib/emulator/order-amount.ts writes `location: "body"` and ' +
      "`unprocessableAll` in lib/emulator/wire.ts carries no `value`. Not " +
      "deliberate. What would close it: #810.",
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
  ...[
    "create an order with a three-decimal amount",
    "create an order with a decimal JPY amount",
    "create an order with a three-decimal JPY amount",
    "create an order with three USD places ending in zero",
    "create an order whose item_total has three places ending in zero",
    "create an order in a currency with no minor unit",
    "create an order in an unsupported currency with three decimals",
  ].map((step): KnownDriftRecord => ({
    scenario: ORDERS,
    step,
    operation: "POST /v2/checkout/orders",
    entries: ORDER_AMOUNT_DETAIL_DRIFT,
  })),
  {
    scenario: ORDERS,
    step: "create a CAPTURE order paid with a card",
    operation: "POST /v2/checkout/orders",
    entries: [
      {
        field: "keyPaths",
        sandbox: CARD_ORDER_ACCOUNT_OUTPUT,
        emulator: "only emulator: (nothing extra)",
        note:
          "Deliberate. What is left once #693 closed the rest is output " +
          "of the sandbox account and of PayPal's risk engine, not of the " +
          "order (credentialed runs on 2026-10-01 and 2026-10-02, the same " +
          "each time). `payment_source.card.bin_details` is the issuer's " +
          "BIN record and arrives empty (`{}`) for this card, so copying it " +
          "would teach nothing and a real card's contents would be " +
          "invented. `soft_descriptor` is the account's own setting (the " +
          "contract app's reads `TEST STORE`); the emulator echoes the one " +
          "a request sets and has no account default to report. " +
          "`supplementary_data.risk.risk_level_indicator` is the risk " +
          "engine's verdict (`HIGH_RISK` on every run), and a value the " +
          "emulator made up would read as a judgment about the buyer. What " +
          "would close it: an account setting for the soft descriptor and " +
          "a deliberate choice to model risk, neither of which this " +
          "emulator has.",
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
        sandbox: CARD_ORDER_ACCOUNT_OUTPUT,
        emulator: "only emulator: (nothing extra)",
        note:
          "Deliberate, and the create's entry above says why: the BIN " +
          "details, the account's soft descriptor and the risk verdict " +
          "are account and risk-engine output (credentialed runs on " +
          "2026-10-01 and 2026-10-02).",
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
        sandbox: CARD_ORDER_ACCOUNT_OUTPUT,
        emulator: "only emulator: (nothing extra)",
        note:
          "Deliberate. The track call answers with the order as a read " +
          "reports it (`orderReadBody` in " +
          "lib/emulator/handlers/orders.ts, #693), so what remains is the " +
          "read's own entry above: account and risk-engine output " +
          "(credentialed runs on 2026-10-01 and 2026-10-02).",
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
          "deliberate: #612 echoes the refused input on the order, plan " +
          "and product patch refusals, and the tracker's `pathRefusal` in " +
          "lib/emulator/handlers/tracking.ts does not pass one yet. What " +
          "would close it: #819.",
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
    entries: AUTHORIZATION_READ_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "read the authorization's capture",
    operation: "GET /v2/payments/captures/{id}",
    entries: AUTHORIZATION_CAPTURE_READ_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "read a captured authorization",
    operation: "GET /v2/payments/authorizations/{id}",
    entries: AUTHORIZATION_READ_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "create an AUTHORIZE order paid with a card, to capture in parts",
    operation: "POST /v2/checkout/orders",
    entries: CARD_AUTHORIZE_CREATE_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "capture part of the authorization",
    operation: "POST /v2/payments/authorizations/{id}/capture",
    entries: [AUTHORIZATION_CAPTURE_EXCHANGE_RATE],
  },
  {
    scenario: ORDERS,
    step: "read a partially captured authorization",
    operation: "GET /v2/payments/authorizations/{id}",
    entries: AUTHORIZATION_READ_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "capture the rest of the authorization as the final capture",
    operation: "POST /v2/payments/authorizations/{id}/capture",
    entries: [AUTHORIZATION_CAPTURE_EXCHANGE_RATE],
  },
  {
    scenario: ORDERS,
    step: "create a second AUTHORIZE order paid with a card, to void",
    operation: "POST /v2/checkout/orders",
    entries: CARD_AUTHORIZE_CREATE_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "read a voided authorization",
    operation: "GET /v2/payments/authorizations/{id}",
    entries: AUTHORIZATION_VOIDED_READ_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "create an AUTHORIZE order paid with a card with no Prefer header, to void",
    operation: "POST /v2/checkout/orders",
    entries: CARD_AUTHORIZE_MINIMAL_CREATE_DRIFT,
  },
  {
    scenario: ORDERS,
    step: "void an authorization asking for the representation",
    operation: "POST /v2/payments/authorizations/{id}/void",
    entries: AUTHORIZATION_VOID_REPRESENTATION_DRIFT,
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
