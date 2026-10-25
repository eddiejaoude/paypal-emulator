/**
 * Spec-driven request validation — the emulator's pre-dispatch gate.
 *
 * Every "works offline, 400s in sandbox" bug is a hand-ported validation
 * rule that drifted. PayPal publishes the real contracts as OpenAPI documents
 * (github.com/paypal/paypal-rest-api-specifications), so the emulator
 * validates against those instead of against someone's memory of them: the
 * request body, the query parameters and the path parameters of the matching
 * operation, before any handler runs. A refusal is PayPal's own
 * `400 INVALID_REQUEST` envelope, with PayPal's own `details[].issue` names.
 *
 * The vendored slices live in ./specs (see their README for what is kept, and
 * what is deliberately not). Adding a route to
 * lib/emulator/handlers/router.ts means adding its operation to
 * scripts/vendor-openapi.mjs and re-running it, or recording the route as a
 * deliberate exception in the census in tests/unit/emulator-openapi.test.ts.
 * The one route that does both is an operation of a gated slice that sandbox
 * refuses in another envelope: it is vendored with `gate: false`
 * (`ungatedOperations` in scripts/vendor-openapi.mjs), so the Explorer
 * catalog marks it served, this gate skips it, and the census records it as
 * an exception. `POST /v2/payments/find-eligible-methods` is that route
 * (#619). A route in none of these places is unvalidated and nothing fails:
 * that census is hand-maintained, not read from the router, which is how the
 * capture and the transaction list went ungated (issue #222).
 *
 * What stays hand-written, in lib/emulator/validate.ts and the per-API
 * handlers, is everything the published schema is LOOSER about than PayPal's
 * runtime. Two examples the emulator would otherwise stop catching:
 *
 *   • `amount.value` — the schema's pattern is
 *     `^((-?[0-9]+)|(-?([0-9]+)?[.][0-9]+))$`, which accepts `-5` and
 *     `12.345`. Orders v2 lets both through its 400 rules too and refuses
 *     them at 422 (#748); the handlers that check a value against the
 *     two-decimal, non-negative AMOUNT_VALUE in lib/emulator/validate.ts
 *     (Subscriptions v1, Invoicing v2, Payouts v1, Disputes v1) refuse
 *     them at 400.
 *   • `amount.currency_code` — the schema is `minLength: 3, maxLength: 3`
 *     with the catch-all pattern `^[\S\s]*$`, so `usd` and `€€€` pass it.
 *     PayPal wants the ISO-4217 code, upper case, except on the fields
 *     sandbox was measured taking `usd` on: Invoicing v2's
 *     `detail.currency_code` (PR #259) and the Orders v2 breakdown and item
 *     money (#741). Those pass CURRENCY_CODE_ANY_CASE from lib/money.ts,
 *     which refuses only digits, symbols and blanks. An Orders v2 unit's own
 *     `amount` passes CURRENCY_CODE_ANY_TEXT, which refuses only blanks:
 *     sandbox answers a digit or a symbol there at 422 (#763).
 *
 * A request that breaks both a schema rule and a hand rule never reports the
 * same field twice: `validationError` de-duplicates on (field, issue).
 */

import {
  captureAmount,
  invalidRequest,
  SHAPE_NAMED_ISSUES,
  SUBSCRIPTIONS_V1_ISSUES,
  V1_PATCH_ISSUES,
  validationError,
  type IssueVocabulary,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  bodyVerdict,
  documentedOnly,
  parameterViolations,
} from "@/lib/emulator/openapi/schema";
import type {
  BodyVerdict,
  MisplacedValue,
  MistypedBody,
  Schema,
  Schemas,
} from "@/lib/emulator/openapi/schema";
import {
  asObject,
  debugId,
  type EmulatorResponse,
  type Json,
  type LinkDecoration,
} from "@/lib/emulator/wire";
import ordersV2 from "@/lib/emulator/openapi/specs/checkout_orders_v2.json";
import paymentsV2 from "@/lib/emulator/openapi/specs/payments_payment_v2.json";
import subscriptionsV1 from "@/lib/emulator/openapi/specs/billing_subscriptions_v1.json";
import productsV1 from "@/lib/emulator/openapi/specs/catalogs_products_v1.json";
import disputesV1 from "@/lib/emulator/openapi/specs/customer_disputes_v1.json";
import webhooksV1 from "@/lib/emulator/openapi/specs/notifications_webhooks_v1.json";
import vaultV3 from "@/lib/emulator/openapi/specs/vault_payment_tokens_v3.json";
import reportingV1 from "@/lib/emulator/openapi/specs/reporting_transactions_v1.json";
import invoicingV2 from "@/lib/emulator/openapi/specs/invoicing_v2.json";
import payoutsV1 from "@/lib/emulator/openapi/specs/payments_payouts_batch_v1.json";

interface VendoredParameter {
  name: string;
  in: "query" | "path";
  required?: boolean;
  schema: Schema;
}

/**
 * The body an operation publishes: the JSON schema this gate validates
 * against, or the media types PayPal publishes instead when none of them is
 * `application/json`. Three vendored operations carry media types at this
 * pin, all `multipart/form-data` and all in the ungated Disputes v1 slice:
 * accept-claim, provide-evidence and send-message.
 *
 * `null` is reserved for an operation that publishes NO body. It used to mean
 * that or "the vendoring script could not read the body", which is how two
 * gated PATCH routes reached their handlers with this gate holding nothing
 * (#257). A slice that names media types instead of a schema is only ever an
 * ungated one: scripts/vendor-openapi.mjs fails the refresh rather than let a
 * gated family publish a body this module would skip.
 */
type VendoredBody =
  | { required?: boolean; schema: Schema }
  | { required?: boolean; mediaTypes: string[] };

interface VendoredOperation {
  parameters: VendoredParameter[];
  requestBody: VendoredBody | null;
  /**
   * `false` on an operation a gated slice vendors and this gate must leave to
   * its handler, because sandbox refuses it in another envelope than the one
   * the rest of its document pins. `POST /v2/payments/find-eligible-methods`
   * is the one (#619): see its note in scripts/vendor-openapi.mjs.
   */
  gate?: false;
}

export interface VendoredSpec {
  source: string;
  commit: string;
  title: string;
  version: string;
  /**
   * The 400 envelope this API's own document pins for a schema violation, or
   * null when it pins none — see the slices' README. Only a slice that pins
   * one is gated: putting `INVALID_REQUEST` on an API PayPal answers with
   * something else would be the same guesswork this whole module removes.
   */
  invalidRequest: { name: string; message: string } | null;
  paths: Record<string, Record<string, VendoredOperation>>;
  components: { schemas: Schemas };
}

/** The vendored slices, in the order they appear in scripts/vendor-openapi.mjs. */
export const VENDORED_SPECS = [
  ordersV2,
  paymentsV2,
  subscriptionsV1,
  productsV1,
  disputesV1,
  webhooksV1,
  vaultV3,
  reportingV1,
  invoicingV2,
  payoutsV1,
] as unknown as VendoredSpec[];

export interface Operation {
  /** `POST /v2/checkout/orders/{id}/capture`, for messages and tests. */
  id: string;
  /** The path template, split — `"{id}"` marks a parameter. */
  template: string[];
  parameters: VendoredParameter[];
  requestBody: VendoredBody | null;
  /** The `$ref` table of the slice this operation came from. */
  schemas: Schemas;
  /** The `details[].issue` names this operation's API family answers. */
  issues: IssueVocabulary;
}

/**
 * The issue vocabulary each slice's family answers, keyed by the slice's own
 * `source` — the upstream path, which is the one field that names the family
 * and cannot drift out of step with the file.
 *
 * Two axes have been measured. On the DOMAIN axis only Subscriptions v1
 * (#228, the capture endpoint): Orders v2 has been measured the OTHER way, by
 * this repo's own contract suite — `create an order with a two-letter
 * currency code` compares the `field`+`issue` set exactly, carries no
 * `knownDrift`, and passed 31/31 on PR #219's credentialed runs while the
 * emulator answered INVALID_STRING_LENGTH. So a family absent from this table
 * is not merely unprobed — for Orders v2 it is probed and disagrees, and for
 * the rest the shape names are what they have always answered.
 *
 * On the PATCH-PATH axis, the slices that publish a `patch` schema and
 * answer `400 /0/path INVALID_PATCH_PATH` (#418, credentialed): the two
 * Billing v1 patch routes live in billing_subscriptions_v1.json and are
 * carried by the row that was already here, and Catalog Products v1 needs a
 * row of its own, which is what it has. Orders v2 and Webhooks Management
 * v1 publish a `patch` too and are absent for the reason above: each is
 * probed and answers something this gate cannot send, Orders v2 a 422
 * `path` INVALID_JSON_POINTER_FORMAT (#418) and Webhooks v1 the legacy
 * `400 INVALID_WEBHOOK_PATCH_REQUEST` (#613, where #418 had measured
 * INVALID_PATCH_PATH), so each handler owns the field.
 *
 * Invoicing v2 arrived here gated (#227) and is absent for that second
 * reason: nobody has probed it on the issue-name axis, and the shape names
 * are what its handler answered before the gate existed. A row for it would
 * be an inference dressed as a measurement, which is what PR #237 was
 * reverted for.
 *
 * tests/unit/emulator-openapi.test.ts resolves every key against the vendored
 * slices, so a re-vendored document cannot leave a row pointing at nothing.
 */
export const FAMILY_ISSUES: Record<string, IssueVocabulary> = {
  "openapi/billing_subscriptions_v1.json": SUBSCRIPTIONS_V1_ISSUES,
  "openapi/catalogs_products_v1.json": V1_PATCH_ISSUES,
};

/**
 * Operations bucketed by method and segment count, which is all the
 * discrimination a PayPal path needs: within one bucket the literal segments
 * decide, and no two PayPal templates differ only by a parameter name.
 */
const BY_SHAPE: Record<string, Operation[]> = {};

/**
 * The slices the pre-dispatch gate speaks for: the eight whose documents pin
 * `INVALID_REQUEST` and the message `validationError` emits. Customer
 * Disputes v1 and Payouts v1 pin neither and both answer with
 * `VALIDATION_ERROR` — measured, #218 and PR #259 — so their requests stay
 * with their handlers. tests/unit/emulator-openapi.test.ts asserts that
 * every gated slice really does pin the envelope this emulator sends.
 */
export const GATED_SPECS = VENDORED_SPECS.filter(
  (spec) => spec.invalidRequest !== null,
);

for (const spec of GATED_SPECS) {
  const issues = FAMILY_ISSUES[spec.source] ?? SHAPE_NAMED_ISSUES;
  for (const [template, methods] of Object.entries(spec.paths)) {
    const segments = template.replace(/^\//, "").split("/");
    for (const [method, operation] of Object.entries(methods)) {
      if (operation.gate === false) continue;
      const shape = `${method.toUpperCase()} ${segments.length}`;
      (BY_SHAPE[shape] ??= []).push({
        id: `${method.toUpperCase()} ${template}`,
        template: segments,
        parameters: operation.parameters,
        requestBody: operation.requestBody,
        schemas: spec.components.schemas,
        issues,
      });
    }
  }
}

/**
 * Every operation this gate validates: the gated slices' operations, less the
 * ones vendored with `gate: false`. The tests audit the router against it.
 */
export const ALL_OPERATIONS: Operation[] = Object.values(BY_SHAPE).flat();

/**
 * The gated operation `segments` addresses, or null when this gate validates
 * none: PayPal publishes no contract for it (the token exchange, PayPal Emulator's
 * approve leg, and every path the router answers with a 404), its slice is
 * ungated (Disputes v1, Payouts v1), or the operation itself is vendored
 * with `gate: false` (find-eligible-methods), so its handler owns its
 * refusals.
 */
export function findOperation(
  method: string,
  segments: string[],
): Operation | null {
  const candidates = BY_SHAPE[`${method.toUpperCase()} ${segments.length}`];
  if (!candidates) return null;
  return (
    candidates.find((operation) =>
      operation.template.every(
        (part, index) => part.startsWith("{") || part === segments[index],
      ),
    ) ?? null
  );
}

/** The value a path parameter takes in a matched request. */
function pathValue(
  operation: Operation,
  name: string,
  segments: string[],
): string | undefined {
  const index = operation.template.indexOf(`{${name}}`);
  return index === -1 ? undefined : segments[index];
}

/**
 * Every way `segments`/`body`/`query` breaks the published contract, as
 * PayPal's `details[]` entries. Empty when the request conforms — or when
 * PayPal publishes no contract for the route. `body` is any parsed JSON
 * value: a scalar is a body too, and the contract refuses it.
 */
export function specViolations(
  method: string,
  segments: string[],
  body: unknown,
  query: URLSearchParams,
): ValidationDetail[] {
  const operation = findOperation(method, segments);
  return operation ? verdictOf(operation, segments, body, query).details : [];
}

/**
 * The one operation whose refusal of a field carries a second detail that
 * no schema rule can name: the subscription capture, where sandbox adds
 * `/amount/value INVALID_CAPTURE_AMOUNT` to every amount that is not
 * greater than zero (`captureAmount` in lib/emulator/validate.ts has the
 * measurements, #718).
 *
 * The handler runs that rule on every value the published `money.value`
 * pattern lets through. The values the pattern refuses (`abc`, `""`,
 * `"   "`, `-1e3`) never reach it, because this gate answers first, so the
 * gate runs the same rule beside its own `/amount/value` refusal and the
 * answer does not depend on which of the two caught the value. Only beside
 * that refusal: a request this gate refuses for another field alone keeps
 * the answer it had, because no probe sent a bad amount with a second
 * broken field.
 */
const CAPTURE_SUBSCRIPTION = "POST /v1/billing/subscriptions/{id}/capture";

function verdictOf(
  operation: Operation,
  segments: string[],
  body: unknown,
  query: URLSearchParams,
): BodyVerdict {
  const details: ValidationDetail[] = [];

  // A body published in some other media type carries no schema to walk. Only
  // an ungated slice can hold one, so this branch is not a silent skip: see
  // VendoredBody.
  if (operation.requestBody && "schema" in operation.requestBody) {
    const verdict = bodyVerdict(
      operation.requestBody.schema,
      body,
      operation.schemas,
      operation.issues,
    );
    // The deserializer's refusal is the whole answer: sandbox reports no
    // other field in the body and no path parameter beside it (#264, #662,
    // #707).
    if (verdict.misplaced !== null || verdict.mistyped !== null) {
      return verdict;
    }
    details.push(...verdict.details);
    if (
      operation.id === CAPTURE_SUBSCRIPTION &&
      verdict.details.some((detail) => detail.field === "/amount/value")
    ) {
      // The walker validated a JSON number as its text (`declaredString` in
      // ./schema.ts), so this rule reads that same text: `-1e-7` is refused
      // by the pattern as "-1e-7" and is not greater than zero either.
      // Numbers only; a boolean's pairing was never measured.
      const value = asObject(asObject(body).amount).value;
      const amount = captureAmount(
        typeof value === "number" ? String(value) : value,
      );
      if (amount) details.push(amount);
    }
  }

  for (const parameter of operation.parameters) {
    const raw =
      parameter.in === "path"
        ? pathValue(operation, parameter.name, segments)
        : (query.get(parameter.name) ?? undefined);

    // This gate validates the parameter values it was GIVEN. Presence is
    // deliberately not its business: a parameter's `required` is recorded
    // in the vendored slice — `start_time` and `end_time` on the
    // subscription transaction list, `customer_id` on
    // GET /v3/vault/payment-tokens — and it is the handler that refuses a
    // request that omits one, because the handler is also where the
    // parameter's other rules live (the RFC-3339 shape of a window, which
    // `parametersOf` drops with every other `pattern`). Splitting one
    // parameter's refusals across two gates would report the same field
    // twice for two different reasons, so each parameter is owned end to
    // end by one of them.
    //
    // An empty query value is absent for the same reason it is at PayPal:
    // a filter spelled out but left blank (`?dispute_state=`) is a filter
    // that was not applied, and PayPal's documents say nothing about empty
    // parameter values.
    if (raw === undefined || (parameter.in === "query" && raw === "")) {
      continue;
    }

    details.push(
      ...parameterViolations(
        parameter.schema,
        raw,
        parameter.name,
        parameter.in,
        operation.schemas,
        operation.issues,
      ),
    );
  }

  return { details, misplaced: null, mistyped: null };
}

/**
 * The `400 INVALID_REQUEST` this request earns against PayPal's published
 * contract, or null when it may proceed. One call, at the top of
 * `handleEmulatorRequest`, before dispatch.
 */
export function specValidationFailure(
  method: string,
  segments: string[],
  body: unknown,
  query: URLSearchParams,
): EmulatorResponse | null {
  const operation = findOperation(method, segments);
  if (!operation) return null;
  // By family otherwise: Orders v2's 400 is decorated with `encType`, every
  // v1 family's with `method` (issue #218). Payments v2 is route-specific
  // (#732). See the LinkDecoration comment in lib/emulator/wire.ts (#264),
  // and `deserializerRefusal` below for the v1 deserializer's `links: []`.
  //
  // Two measured deserializer classes bypass ordinary validation: a value
  // the declared field type cannot read (#662, #732), and a body of the
  // wrong JSON type (#707). A scalar where a structure belongs inside the
  // body remains with the walker. See the LinkDecoration comment.
  const decoration = operationLinkDecoration(operation);
  const { details, misplaced, mistyped } = verdictOf(
    operation,
    segments,
    body,
    query,
  );
  const refused = misplaced ?? mistyped;
  return refused === null
    ? validationError(details, decoration)
    : deserializerRefusal(operation, refused, details, decoration);
}

/** The one Payments v2 route whose deserializer answers in its own envelope. */
const CAPTURE_REFUND = "POST /v2/payments/captures/{capture_id}/refund";

/**
 * The decoration on a gated 400's `information_link` where it goes by
 * ROUTE rather than by family. Payments v2 is split, measured for #732
 * (credentialed, on ids that name nothing):
 *
 *   the authorization     `encType`, like Orders v2: `invoice_id: []`
 *   capture               (MALFORMED_REQUEST_JSON) and `final_capture:
 *                         "notbool"` (INVALID_PARAMETER_VALUE).
 *   the capture refund    no `method` and no `encType`: `amount.value:
 *                         "BOGUS"` (INVALID_PARAMETER_SYNTAX),
 *                         `invoice_id` and `note_to_payer` past their
 *                         length (INVALID_STRING_LENGTH), and an amount
 *                         with no `currency_code`
 *                         (MISSING_REQUIRED_PARAMETER).
 *
 * This gate itself answers the two schema 400 rows above. A body of the
 * wrong top-level JSON type can also make the void earn the router's fallback
 * 400 (#707). That fallback uses this same route map, so the unmeasured answer
 * carries `none`, by inference from the route's measured 404 and 422s. The
 * three GET rows complete the family's route map but cannot reach the body
 * fallback because `readBody` does not parse GET bodies. Sandbox's own answer
 * to an authorization capture's pattern, length and required refusals is a
 * different layer altogether (`INVALID_ARGUMENT` with Java field names and
 * no decoration either), which #795 tracks; until then the gate answers
 * them in the shape that route's deserializer refusals take.
 */
const ROUTE_DECORATION: Record<string, LinkDecoration> = {
  "GET /v2/payments/authorizations/{authorization_id}": "none",
  "POST /v2/payments/authorizations/{authorization_id}/capture": "encType",
  "POST /v2/payments/authorizations/{authorization_id}/void": "none",
  "GET /v2/payments/captures/{capture_id}": "none",
  [CAPTURE_REFUND]: "none",
  "GET /v2/payments/refunds/{refund_id}": "none",
};

/**
 * The information-link decoration for an operation's ordinary refusal.
 * Exported for the router's wrong-top-level-body fallback, which runs after
 * the spec gate but must answer with the same route decoration.
 */
export function operationLinkDecoration(operation: Operation): LinkDecoration {
  return (
    ROUTE_DECORATION[operation.id] ??
    (operation.id.includes("/v2/checkout/orders") ? "encType" : "method")
  );
}

/**
 * The deserializer's refusal, of a value the declared field type could not
 * read or of the body's own JSON type, in the envelope each family answers
 * it with. `MisplacedValue` and `MistypedBody` in
 * lib/emulator/openapi/schema.ts carry the measured classes. A misplaced
 * field is MALFORMED_REQUEST_JSON for a structure or fraction where a
 * boolean belongs, or INVALID_PARAMETER_VALUE for text no boolean is read
 * from; a mistyped body is MALFORMED_REQUEST_JSON.
 *
 *   v1 families           `400 INVALID_REQUEST` with `links: []`, on every
 *                         probe for #662 (Catalog Products, Subscriptions,
 *                         Webhooks), #707 (the same three and their patch
 *                         routes), as #264 measured on the deserializer's
 *                         other refusals, and for a plan's
 *                         `quantity_supported: "notbool"` (#732).
 *   Orders v2, Payments   `400 INVALID_REQUEST` KEEPING its
 *   v2                    `information_link`, measured on both for #662,
 *                         #707 and #732, with the route's usual decoration.
 *   the capture refund    `400 VALIDATION_ERROR`, Jackson's own message
 *                         verbatim from sandbox (`refundIssue`), and a
 *                         bare-string `information_link`. A field-level
 *                         structure names its dotted path (#662); a body of
 *                         the wrong JSON type names what Jackson met (#707).
 *                         The authorization capture on the same family
 *                         answers the INVALID_REQUEST above, so this is the
 *                         route's and not the family's. The refund declares
 *                         no boolean, so it has no boolean refusal here.
 *
 * Invoicing v2 and Vault v3 refuse the sandbox account 403 before
 * validation; they keep their link by inference from the other v2 family.
 */
function deserializerRefusal(
  operation: Operation,
  refused: MisplacedValue | MistypedBody,
  details: ValidationDetail[],
  decoration: LinkDecoration,
): EmulatorResponse {
  const refund = operation.id === CAPTURE_REFUND ? refundIssue(refused) : null;
  if (refund !== null) {
    return {
      status: 400,
      body: {
        name: "VALIDATION_ERROR",
        details: [refund],
        message: "Invalid request. See details.",
        information_link:
          "https://developer.paypal.com/docs/api/payments/#errors",
        debug_id: debugId(),
      },
    };
  }
  return invalidRequest(
    details,
    operation.template[0] === "v1" ? null : decoration,
  );
}

/** The refund's request type, as Jackson names it. */
const REFUND_REQUEST = "`com.paypal.merchant.payment.model.v2.RefundRequest`";

/**
 * The capture refund's one `VALIDATION_ERROR` detail: Jackson's message,
 * verbatim from sandbox, and the field as a dotted path.
 *
 * A misplaced structure (#662: `note_to_payer: []`, `custom_id: []`,
 * `amount.currency_code: []` and a platform fee's `currency_code: {}`)
 * names its field with an array index spelled `null`
 * (`payment_instruction.platform_fees.null.amount.currency_code`). A
 * mistyped body (#707) names the empty field and says what it met: `[]`
 * and `[1]` are an Array value; `"x"`, `"it's"` and `"a\"b"` a String
 * value quoted as decoded; `""` and `"  "` the same empty-String coercion;
 * `true` and `false` a boolean value; `1` and `-3` an int, `9999999999` a
 * long, `100000000000000000000` a BigInteger and `1.5` a double.
 *
 * Null when there is no measured message for it, and the caller sends the
 * family's own envelope instead: an object or `null` as the whole body
 * (the refund's body IS an object, and app/api/mock reads a `null` body as
 * an absent one).
 */
function refundIssue(
  refused: MisplacedValue | MistypedBody,
): { field: string; issue: string } | null {
  if ("path" in refused) {
    if (refused.sent !== "array" && refused.sent !== "object") return null;
    const token =
      refused.sent === "array"
        ? "Array value (token `JsonToken.START_ARRAY`)"
        : "Object value (token `JsonToken.START_OBJECT`)";
    return {
      field: refused.path
        .map((step) => (typeof step === "number" ? "null" : step))
        .join("."),
      issue: `Cannot deserialize value of type \`java.lang.String\` from ${token}`,
    };
  }
  const { sent } = refused;
  if (Array.isArray(sent)) {
    return {
      field: "",
      issue: `Cannot deserialize value of type ${REFUND_REQUEST} from Array value (token \`JsonToken.START_ARRAY\`)`,
    };
  }
  if (typeof sent === "string" && sent.trim() === "") {
    return {
      field: "",
      issue: `Cannot coerce empty String ("") to ${REFUND_REQUEST} value (but could if coercion was enabled using \`CoercionConfig\`)`,
    };
  }
  const met = jacksonScalar(sent);
  if (met === null) return null;
  return {
    field: "",
    issue: `Cannot construct instance of ${REFUND_REQUEST} (although at least one Creator exists): no ${met.argument}-argument constructor/factory method to deserialize from ${met.value}`,
  };
}

/**
 * How Jackson names a JSON scalar it could not build an object from: the
 * constructor argument it looked for, and the value as it prints it. A
 * number is an `int` when it fits 32 bits, a `long` when it fits 64, a
 * `BigInteger` beyond that, and a `double` when it has a fraction, which
 * Java prints its own way (see javaDouble).
 *
 * Measured on the refund (#707), except where JSON.parse cannot see the
 * text Jackson reads, so the emulator answers from the parsed value:
 *
 *   • A whole number Jackson reads as a double from its text is an
 *     integer to JSON.parse. `1.0` and `1e2` are doubles to Jackson
 *     (`1.0`, `100.0`, measured) and are named int here; `1e23` and
 *     `1.7976931348623157e308` are doubles to Jackson (`1.0E23`,
 *     `1.7976931348623157E308`, measured) and are named BigInteger here,
 *     printed in full (`100000000000000000000000` and 309 digits).
 *   • An integer past 2^53 arrives already rounded to a double. Sandbox
 *     prints the digits sent (`9007199254740993`, and `9223372036854775807`
 *     as a long, both measured). Here the first prints `9007199254740992`,
 *     and Long.MAX_VALUE rounds up to 2^63, so it is named BigInteger and
 *     prints `9223372036854776000` (toLocaleString prints the shortest
 *     round-trip digits and pads with zeros). The digits below are the
 *     double's, not the request's.
 */
function jacksonScalar(
  sent: unknown,
): { argument: string; value: string } | null {
  if (typeof sent === "string") {
    return { argument: "String", value: `String value ('${sent}')` };
  }
  if (typeof sent === "boolean") {
    return {
      argument: "boolean/Boolean",
      value: `boolean value (${String(sent)})`,
    };
  }
  if (typeof sent !== "number") return null;
  if (!Number.isInteger(sent)) {
    return {
      argument: "double/Double",
      value: `Number value (${javaDouble(sent)})`,
    };
  }
  const argument =
    sent >= -(2 ** 31) && sent < 2 ** 31
      ? "int/Int"
      : sent >= -(2 ** 63) && sent < 2 ** 63
        ? "long/Long"
        : "BigInteger";
  // The parsed double written out in full, where String() would switch to
  // `1e+21` past 10^21: its shortest round-trip digits padded with zeros
  // (the request's digits only up to 2^53, see above).
  const digits = sent.toLocaleString("en-US", { useGrouping: false });
  return { argument, value: `Number value (${digits})` };
}

/**
 * Java's `Double.toString` for a number with a fraction: plain decimal from
 * 10^-3 up to 10^7, and otherwise its scientific form, which always carries
 * a fraction digit and writes the exponent without a `+`. Measured on the
 * refund (#707): `0.0001` is `1.0E-4`, `-0.0001` is `-1.0E-4`, `12345678.5`
 * is `1.23456785E7`, `2e-7` is `2.0E-7`, and `0.002`, `0.1` stay plain.
 * A whole number in scientific form never reaches this (see jacksonScalar).
 *
 * The digits are JavaScript's shortest round-trip digits, which matched
 * every value measured; that Java's are the same everywhere is inferred
 * (only JDK 19 and later guarantee shortest digits, JDK-4511638). One
 * measured case differs: Java's minimum of two digits picks the closer
 * two-digit value for Double.MIN_VALUE, so sandbox prints `5e-324` as
 * `4.9E-324` where this prints `5.0E-324`.
 */
function javaDouble(value: number): string {
  const magnitude = Math.abs(value);
  if (magnitude >= 1e-3 && magnitude < 1e7) return String(value);
  const [mantissa = "", exponent = ""] = value.toExponential().split("e");
  const digits = mantissa.includes(".") ? mantissa : `${mantissa}.0`;
  return `${digits}E${exponent.replace("+", "")}`;
}

/**
 * The top-level fields an operation hands its handler exactly as sent,
 * because narrowing them would break what the handler does with them.
 * Keyed by `Operation.id`.
 *
 *   • `POST /v1/billing/plans` `id`: undeclared, and PayPal Emulator's own. The
 *     deterministic `P-OFFLINE-…` plan id catalog-as-code sends when it
 *     applies offline (lib/catalog/apply.ts), which handleCreatePlan
 *     honours in that reserved namespace alone and ignores otherwise, so an
 *     integration's own `id` is still neither stored nor echoed.
 *   • `POST /v1/notifications/verify-webhook-signature` `webhook_event`:
 *     declared, but it is the delivery being verified, and the signature
 *     covers its bytes (the certificate scheme signs the CRC32 of the body,
 *     re-serialized from this object in handleVerifyWebhookSignature). Any
 *     member the `event` schema does not declare, removed from it, would
 *     turn an untampered delivery into FAILURE, where PayPal's instruction
 *     is to pass the event unmodified.
 */
const VERBATIM_FIELDS: Record<string, readonly string[]> = {
  "POST /v1/billing/plans": ["id"],
  "POST /v1/notifications/verify-webhook-signature": ["webhook_event"],
};

/**
 * The body a handler is given once the gate has accepted it: the request
 * with every field PayPal's document does not declare removed, because
 * that is what sandbox does with one (see `documentedOnly`), apart from the
 * VERBATIM_FIELDS above. Called in `handleEmulatorRequest`, right after
 * `specValidationFailure`, so every request body the gate validates is
 * narrowed and no handler has to do it again. A route PayPal publishes no
 * body schema for is passed through as sent.
 *
 * A JSON Patch `value` is free-form in every patch document, so it arrives
 * whole. The three handlers that store an object from one (an order's
 * purchase unit, a tracker's items, a subscriber's shipping address) call
 * this again with the value placed where the create request declares it, so
 * a patch keeps what a create keeps (#378).
 */
export function documentedBody(
  method: string,
  segments: string[],
  body: Json,
): Json {
  const operation = findOperation(method, segments);
  const requestBody = operation?.requestBody;
  if (!operation || !requestBody || !("schema" in requestBody)) return body;
  const kept = asObject(
    documentedOnly(requestBody.schema, body, operation.schemas),
  );
  const verbatim = (VERBATIM_FIELDS[operation.id] ?? []).filter(
    (name) => body[name] !== undefined,
  );
  return verbatim.length === 0
    ? kept
    : {
        ...kept,
        ...Object.fromEntries(verbatim.map((name) => [name, body[name]])),
      };
}
