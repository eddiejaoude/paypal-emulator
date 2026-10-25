/**
 * Request validation for the emulator — PayPal's `400 INVALID_REQUEST`.
 *
 * Real PayPal refuses a malformed request before it ever touches state, and
 * says exactly which field is wrong in `details[]`. An emulator that accepts
 * `POST /v2/checkout/orders {}` and invents a $10.00 order teaches an
 * integration a request shape sandbox rejects — so every endpoint that has
 * required fields runs them through `validate()` first.
 *
 * The rule builders each return one detail or null, so a handler lists its
 * whole contract in one call and the caller gets every problem at once,
 * exactly like production.
 *
 * One rule here is not a 400: `unsupportedPatchOperation` at the foot of the
 * file. It lives beside the others because it is the JSON-patch vocabulary's
 * rule and three handlers share it, and it answers 422 because that is the
 * status PayPal was measured answering it with (#418).
 */

import {
  asObject,
  debugId,
  informationLink,
  unprocessable,
  type EmulatorResponse,
  type LinkDecoration,
} from "@/lib/emulator/wire";
import { CURRENCY_CODE } from "@/lib/money";

/**
 * The schema-level issues PayPal reports on a 400. Every name here is one
 * PayPal documents and returns; nothing is invented.
 *
 * The first three are the hand rules' vocabulary. Then come the ones
 * validating against PayPal's published OpenAPI documents produces
 * (lib/emulator/openapi) — a length, an array bound, or a field the spec
 * refuses outright. `INVALID_CAPTURE_TYPE` is the one name that belongs to a
 * single request TYPE rather than to a shape; TYPE_ISSUES in
 * lib/emulator/openapi/schema.ts says why it is not a handler's.
 * `INVALID_CAPTURE_AMOUNT` is the other capture-only name, and its rule is
 * `captureAmount` below: no schema rule can see that a value is not greater
 * than zero, so lib/emulator/handlers/subscriptions.ts runs it, and the
 * pre-dispatch gate runs it beside its own refusal of the field. The last
 * four name a JSON-PATCH failure. Three of them belong to
 * `PATCH /v2/checkout/orders/{id}`, whose request IS a document edit, so
 * "you cannot patch that field" and "that operation cannot be honored" are
 * schema failures there rather than business ones; `INVALID_PATCH_PATH` is
 * the Billing and Catalog v1 patch families' (see below).
 *
 * Sources: the 400 examples in PayPal's own specs (`create_400_bad_request`
 * in openapi/checkout_orders_v2.json, `capture_refund_400_invalid_request` in
 * openapi/payments_payment_v2.json), the per-operation INVALID_REQUEST
 * tables at https://developer.paypal.com/api/rest/reference/orders/v2/errors/
 * and the "Patch order" table at
 * https://developer.paypal.com/api/orders/v2/error-messages
 *
 * `INVALID_STRING_MAX_LENGTH` and `INVALID_CAPTURE_TYPE` come from neither:
 * they were MEASURED against real sandbox on
 * `POST /v1/billing/subscriptions/{id}/capture` (issue #228). A `note` longer
 * than its documented 128 characters is `INVALID_STRING_MAX_LENGTH` there,
 * and a `capture_type` outside its enum is `INVALID_CAPTURE_TYPE` — not the
 * `INVALID_STRING_LENGTH` and `INVALID_PARAMETER_VALUE` the published shapes
 * imply. A measurement of the runtime outranks an example in a document,
 * because the runtime is what an integration meets. The same endpoint sends
 * `/amount/value INVALID_CAPTURE_AMOUNT` for every amount that is not
 * greater than zero (#318 measured it for a negative, #718 for the rest).
 *
 * `INVALID_PATCH_PATH` is measured too, on the v1 patch routes (issue #418,
 * credentialed, three probe rounds): a patch `path` that is not a string
 * answers `400 /0/path INVALID_PATCH_PATH` on plans, subscriptions and
 * products, where the walker's own shape name would say
 * `INVALID_PARAMETER_SYNTAX`. It is the family's name and not the walker's,
 * so it travels in `IssueVocabulary` below rather than in a table keyed by
 * the vendored type: the same `patch` schema shape is vendored into four
 * documents, and two of them answer that mistake in another vocabulary
 * entirely. Orders v2 says 422 `path` INVALID_JSON_POINTER_FORMAT, from
 * lib/emulator/handlers/orders.ts. Webhook endpoints said
 * INVALID_PATCH_PATH in #418 and no longer do: #613 measured the legacy
 * `400 INVALID_WEBHOOK_PATCH_REQUEST` for a scalar and
 * `/0/path MALFORMED_REQUEST_JSON` for a structure, from
 * lib/emulator/handlers/webhooks.ts.
 */
export type ValidationIssue =
  | "MISSING_REQUIRED_PARAMETER"
  | "INVALID_PARAMETER_SYNTAX"
  | "INVALID_PARAMETER_VALUE"
  | "INVALID_STRING_LENGTH"
  | "INVALID_STRING_MAX_LENGTH"
  | "INVALID_ARRAY_MIN_ITEMS"
  | "INVALID_ARRAY_MAX_ITEMS"
  | "NOT_SUPPORTED"
  | "INVALID_CAPTURE_TYPE"
  | "INVALID_CAPTURE_AMOUNT"
  | "FIELD_NOT_PATCHABLE"
  | "INVALID_PATCH_OPERATION"
  | "INVALID_PATCH_PATH"
  | "MALFORMED_REQUEST_JSON";

export interface ValidationDetail {
  /**
   * JSON-pointer-style path, as PayPal writes it: `/purchase_units`, or
   * `/purchase_units/@reference_id=='default'/amount` for an array member
   * PayPal addresses by identity. A parameter is named without the slash
   * (`page_size`), which is how PayPal reports one.
   *
   * Optional because a refusal can be about the request rather than a field
   * in it — PayPal's own `MALFORMED_REQUEST_JSON` example carries no `field`.
   */
  field?: string;
  /** The offending value, echoed back for everything but a missing field. */
  value?: string;
  /**
   * Where the offending value came from. PayPal names all four; `header` is
   * the `Prefer` refusal (lib/emulator/prefer.ts).
   */
  location: "body" | "query" | "path" | "header";
  issue: ValidationIssue;
  description: string;
}

/** Absent, or a string with nothing in it. */
function isBlank(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === "string" && value.trim() === "";
}

/**
 * One failing rule, in PayPal's `details[]` shape. Exported because the
 * patch-shaped 400s are decided by the caller rather than by a rule builder
 * below: whether an `add` targets a field that is already set is a fact about
 * the order, not about the request's syntax.
 */
export function invalid(
  issue: ValidationIssue,
  field: string | undefined,
  description: string,
  value?: unknown,
): ValidationDetail {
  return {
    ...(field === undefined ? {} : { field }),
    ...(value === undefined ? {} : { value: String(value) }),
    location: "body",
    issue,
    description,
  };
}

/** A field that must be present (and, for a string, not blank). */
export function required(
  field: string,
  value: unknown,
  description: string,
): ValidationDetail | null {
  return isBlank(value)
    ? invalid("MISSING_REQUIRED_PARAMETER", field, description)
    : null;
}

/** A field that must be a non-empty array. */
export function requiredList(
  field: string,
  value: unknown,
  description: string,
): ValidationDetail | null {
  return Array.isArray(value) && value.length > 0
    ? null
    : invalid("MISSING_REQUIRED_PARAMETER", field, description);
}

/**
 * A field whose value must come from a fixed set. Absent values are left to
 * `required` so one missing field never reports twice.
 */
export function oneOf(
  field: string,
  value: unknown,
  allowed: readonly string[],
  description: string,
): ValidationDetail | null {
  if (isBlank(value)) return null;
  return allowed.includes(value as string)
    ? null
    : invalid("INVALID_PARAMETER_VALUE", field, description, value);
}

/**
 * A field whose string value must satisfy `isValid` — PayPal's
 * INVALID_PARAMETER_SYNTAX. Absent values are left to `required`, so one
 * missing field never reports twice.
 */
export function conforms(
  field: string,
  value: unknown,
  isValid: (value: string) => boolean,
  description: string,
): ValidationDetail | null {
  if (isBlank(value)) return null;
  return typeof value === "string" && isValid(value)
    ? null
    : invalid("INVALID_PARAMETER_SYNTAX", field, description, value);
}

/** `conforms` for the common case: the value must match a pattern. */
export function matches(
  field: string,
  value: unknown,
  pattern: RegExp,
  description: string,
): ValidationDetail | null {
  return conforms(field, value, (text) => pattern.test(text), description);
}

/**
 * The `details[].issue` names ONE API FAMILY answers — the vocabulary, not
 * the rules.
 *
 * PayPal's families are served by different validators, and this repo has
 * measured them disagreeing twice over. Issue #218 found the 400's
 * information link decorated `encType` on Orders v2 and `method` on every v1
 * family, which `specValidationFailure` already routes per family. #228 found
 * the same axis in the `issue` NAMES, in both directions:
 *
 *   Subscriptions v1  `/amount/currency_code` is INVALID_PARAMETER_VALUE for
 *                     `"usd"` (case), `"USDD"` (length) and `"   "` (blank)
 *                     alike, `/amount/value` is INVALID_PARAMETER_VALUE for
 *                     `""`, `-29.00` and `29.000`, and a `note` past its 128
 *                     characters is INVALID_STRING_MAX_LENGTH. Measured on
 *                     `POST /v1/billing/subscriptions/{id}/capture`.
 *   Orders v2         `currency_code: "US"` is INVALID_STRING_LENGTH — the
 *                     SHAPE that caught it, not the domain it missed. Measured
 *                     by this repo's own contract suite: the `create an order
 *                     with a two-letter currency code` step compares the
 *                     `field`+`issue` set exactly and carries no `knownDrift`,
 *                     and PR #219's credentialed runs passed it 31/31 while
 *                     the emulator emitted INVALID_STRING_LENGTH. A passing
 *                     comparison is a measurement.
 *
 * So a domain is a fact about the FIELD, and the name a refusal earns is a
 * fact about the family. `domain: null` says this family names the shape, and
 * every unprobed family gets that — the shape names are what it answered
 * before anyone measured anything, and the one family measured on this axis
 * measured that way.
 */
export interface IssueVocabulary {
  /**
   * What this family calls a PRESENT value outside its field's domain,
   * whichever shape rule noticed — or null where the shape's own name stands.
   */
  readonly domain: ValidationIssue | null;
  /** What this family calls a string past its documented maximum. */
  readonly tooLong: ValidationIssue;
  /**
   * What this family calls a JSON-patch `path` that is not a string — or null
   * where the walker's own shape name stands, which is every family that
   * publishes no `patch` schema, plus Orders v2 and Webhooks v1, whose
   * handlers own the field (#418, #613).
   */
  readonly patchPath: ValidationIssue | null;
}

/**
 * Subscriptions v1, measured end to end on the capture endpoint (#228). The
 * document carries the plan and subscription PATCH routes too, and both were
 * probed on the patch-path axis in #418.
 */
export const SUBSCRIPTIONS_V1_ISSUES: IssueVocabulary = {
  domain: "INVALID_PARAMETER_VALUE",
  tooLong: "INVALID_STRING_MAX_LENGTH",
  patchPath: "INVALID_PATCH_PATH",
};

/**
 * Catalog Products v1: shape names for everything #228 measured on
 * Subscriptions v1, because it was not probed on that axis, plus the
 * patch-path name #418 measured on it.
 *
 * Webhooks Management v1 shared this constant until #613 measured its
 * patch-path answer apart (lib/emulator/handlers/webhooks.ts owns it now),
 * which left it nothing the shape names do not already say, so it is absent
 * from FAMILY_ISSUES (lib/emulator/openapi/index.ts).
 */
export const V1_PATCH_ISSUES: IssueVocabulary = {
  domain: null,
  tooLong: "INVALID_STRING_LENGTH",
  patchPath: "INVALID_PATCH_PATH",
};

/**
 * Every other family: the rule that caught the value names the refusal.
 * Measured for Orders v2 (above); unmeasured for the rest, which keep the
 * names they have always answered rather than borrowing another family's.
 *
 * `patchPath: null` is a measured answer rather than an absence on the two
 * families whose handler owns the field: sandbox refuses a non-string patch
 * `path` on Orders v2 with `422 path INVALID_JSON_POINTER_FORMAT` (#418)
 * and on Webhooks v1 with the legacy `400 INVALID_WEBHOOK_PATCH_REQUEST`
 * (#613), envelopes this gate cannot send, so the field is `handlerOwned`
 * in both slices and lib/emulator/handlers/orders.ts and webhooks.ts answer
 * it.
 */
export const SHAPE_NAMED_ISSUES: IssueVocabulary = {
  domain: null,
  tooLong: "INVALID_STRING_LENGTH",
  patchPath: null,
};

/**
 * A field whose value must lie in a DOMAIN rather than merely have a shape:
 * an ISO-4217 currency code, a money value. Whichever way a present value
 * misses it, the refusal is one name — the family's, from `vocabulary`.
 *
 * Presence belongs to this rule too, so one field still reports once:
 * `required` counts `""` and `"   "` as absent and sandbox does not — it
 * answered a blank `value` with INVALID_PARAMETER_VALUE and a blank
 * `capture_type` with INVALID_CAPTURE_TYPE, value refusals rather than
 * missing-field ones. So absent (or null) is MISSING_REQUIRED_PARAMETER here
 * and everything present that is not in the domain — a blank, a number, an
 * object — is the family's refusal. A caller hands the whole field to one of
 * these instead of pairing `required` with `matches`, which is what let
 * `"   "` through both gates before #224.
 *
 * A family that names the shape gets INVALID_PARAMETER_SYNTAX here, because
 * that is the shape this rule checks: these values are wrong in FORMAT, and
 * the length rules that would say otherwise belong to the pre-dispatch gate.
 *
 * That gate answers the same names for the same fields from the same
 * vocabulary: DOMAIN_TYPES in lib/emulator/openapi/schema.ts says which
 * vendored types are domains, and lib/emulator/openapi/index.ts gives each
 * slice its family's names.
 */
function inDomain(
  field: string,
  value: unknown,
  isValid: (value: string) => boolean,
  description: string,
  vocabulary: IssueVocabulary,
): ValidationDetail | null {
  if (value === undefined || value === null) {
    return invalid("MISSING_REQUIRED_PARAMETER", field, description);
  }
  return typeof value === "string" && isValid(value)
    ? null
    : invalid(
        vocabulary.domain ?? "INVALID_PARAMETER_SYNTAX",
        field,
        description,
        value,
      );
}

/**
 * The ISO-4217 code a money object carries, as a domain.
 *
 * `pattern` defaults to PayPal's upper-case form. A field measured taking
 * another case passes its own, the way `moneyValue` takes the caller's:
 * Invoicing v2's `detail.currency_code` (PR #259, #265) and the Orders v2
 * breakdown and item money (#741) answer 201 to `"usd"`, where
 * Subscriptions v1 refuses the same value. Those pass
 * CURRENCY_CODE_ANY_CASE from lib/money.ts, and the Orders v2 unit's own
 * amount the wider CURRENCY_CODE_ANY_TEXT (#763).
 */
export function currencyCode(
  field: string,
  value: unknown,
  description: string,
  vocabulary: IssueVocabulary,
  pattern: RegExp = CURRENCY_CODE,
): ValidationDetail | null {
  return inDomain(
    field,
    value,
    (text) => pattern.test(text),
    description,
    vocabulary,
  );
}

/**
 * A money value, as a domain. The PATTERN stays the caller's: Orders v2 takes
 * a negative money value syntactically and refuses it at 422
 * (MONEY_VALUE in lib/emulator/order-amount.ts), while the subscription
 * capture endpoint refuses `-29.00` outright at 400 (AMOUNT_VALUE). The
 * measurement names the ISSUE; it does not move the shape.
 *
 * A value must also parse to a finite number, because every handler that
 * calls this then reads the field with a bare `Number(value)` (#526). The
 * patterns carry no length cap, and the Payouts v1 slice is ungated with no
 * `maxLength` on `value`, so a 400-digit payout amount matched AMOUNT_VALUE,
 * parsed to Infinity, and failed the store write. Where a gate does cap the
 * length (32 characters on Orders v2 and Invoicing v2), this never fires.
 */
export function moneyValue(
  field: string,
  value: unknown,
  pattern: RegExp,
  description: string,
  vocabulary: IssueVocabulary,
): ValidationDetail | null {
  return inDomain(
    field,
    value,
    (text) => pattern.test(text) && Number.isFinite(Number(text)),
    description,
    vocabulary,
  );
}

/**
 * The subscription capture's own word for an amount it cannot collect:
 * `/amount/value INVALID_CAPTURE_AMOUNT` for a present value that does not
 * parse to an amount greater than zero.
 *
 * Measured credentialed against sandbox on 2026-10-02, on
 * `POST /v1/billing/subscriptions/{id}/capture` (#318 recorded the negative
 * pair, #611 re-probed it, #718 probed the rest; every value twice):
 *
 *   `-29.00`, `-0.01`, `-5`, `-.5`,   INVALID_PARAMETER_VALUE and
 *   `-29.000`, `-0`, `-1e3`, `abc`,   INVALID_CAPTURE_AMOUNT
 *   `""`, `"   "`
 *   `0`, `0.00`                       INVALID_CAPTURE_AMOUNT alone
 *   `29.000`, `1e3`                   INVALID_PARAMETER_VALUE alone
 *
 * So the rule is "not greater than zero", and a blank or non-numeric value
 * is not, while a positive value that is only badly formatted is not this
 * rule's. `Number` reads `""` and `"   "` as 0 and `abc` as NaN, and
 * `!(n > 0)` is true for both, which is the measured answer. Each detail
 * echoes the value. Sandbox's ORDER between the two details is not stable
 * (the same `-29.00` came back in both orders across six identical
 * requests), so callers list this rule after the value's own, which keeps
 * INVALID_PARAMETER_VALUE at `details[0]`, where it was before this rule
 * existed.
 *
 * Two callers, one rule. The handler runs it on every value the published
 * `money.value` pattern lets through (`0`, `-0`, `-29.00`); the pattern
 * refuses `abc`, blanks and exponent notation before dispatch, so the gate
 * runs it too, beside that refusal (CAPTURE_SUBSCRIPTION in
 * lib/emulator/openapi/index.ts).
 *
 * A value that is not a string is left alone: absence is
 * MISSING_REQUIRED_PARAMETER's, a number arrives as its text (the handler
 * reads the walker's `declaredString` output in
 * lib/emulator/openapi/schema.ts, and the gate turns a number into the same
 * text before calling), and what sandbox pairs with a boolean's text was
 * not measured.
 *
 * The description is PayPal Emulator's: sandbox sends the message key
 * `subscription.capture.amount.invalid`, and nothing branches on it.
 */
export function captureAmount(value: unknown): ValidationDetail | null {
  return typeof value === "string" && !(Number(value) > 0)
    ? invalid(
        "INVALID_CAPTURE_AMOUNT",
        "/amount/value",
        "The capture amount must be greater than zero.",
        value,
      )
    : null;
}

/**
 * PayPal's `400 INVALID_REQUEST` for a list of details, or null when the list
 * is empty and the request may proceed.
 *
 * De-duplicated on (field, issue), first mention winning. Two rule sets now
 * look at the same request — the published OpenAPI schema
 * (lib/emulator/openapi) and the hand rules below, which stay for everything
 * the schema is looser about — and a request can break both with the same
 * field. Production names a field once; so does this.
 *
 * The same (field, issue) with a different description is still one problem;
 * a different issue on the same field is not (a value can be both the wrong
 * length and the wrong shape, and PayPal reports each).
 */
export function validationError(
  details: ValidationDetail[],
  decoration: LinkDecoration = "method",
): EmulatorResponse | null {
  const seen: Record<string, true> = {};
  const unique = details.filter((d) => {
    const key = `${d.field ?? ""} ${d.issue}`;
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
  if (unique.length === 0) return null;

  return invalidRequest(unique, decoration);
}

/**
 * The envelope itself, around details that are already unique.
 *
 * `decoration: null` sends `links: []`, which is what a v1 family answers
 * when its request DESERIALIZER refused the body (#264, #662, #707, #732): see
 * `LinkDecoration` in lib/emulator/wire.ts. Two callers pass null, both
 * standing in for that deserializer: `deserializerRefusal` in
 * lib/emulator/openapi/index.ts for the slice's own checks, and
 * `malformedMember` in lib/emulator/handlers/webhooks.ts for the webhook
 * patch fields the slice hands to the handler (#692).
 */
export function invalidRequest(
  details: ValidationDetail[],
  decoration: LinkDecoration | null,
): EmulatorResponse {
  return {
    status: 400,
    body: {
      name: "INVALID_REQUEST",
      message:
        "Request is not well-formed, syntactically incorrect, or violates schema.",
      debug_id: debugId(),
      details,
      // Which decoration the link carries is PayPal's own inconsistency, and
      // it goes by API FAMILY: Orders v2's 400 sends `encType`, every v1 400
      // sends `method` (issue #218, both runs), and Payments v2 splits by
      // route (#732). `LinkDecoration` in lib/emulator/wire.ts documents the
      // map.
      links:
        decoration === null
          ? []
          : [informationLink("INVALID_REQUEST", decoration)],
    },
  };
}

/**
 * The 400 for ONE rule that has already failed — a refusal that is DECIDED
 * rather than derived: a body that is not JSON at all, an operation a field
 * does not accept, a field PayPal refuses to patch.
 *
 * `validationError` is nullable because an empty detail list means "nothing
 * failed and the handler may run". A single detail can never de-duplicate
 * away, so this is its non-null form, and a handler can return it directly.
 */
export function validationFailure(detail: ValidationDetail): EmulatorResponse {
  return invalidRequest([detail], "method");
}

/**
 * The two JSON-patch operations PayPal never honors on its v1 patch routes,
 * and the 422 it refuses them with — the one rule in this file that is not a
 * 400, because this is where PayPal answers it.
 *
 * Measured credentialed on `PATCH /v1/billing/plans/{id}` (#257 and #418,
 * three probe rounds): `[{"op":"move","path":"/description","from":"/name"}]`
 * answers `422 UNPROCESSABLE_ENTITY`, field `/0/op`, issue
 * `UNSUPPORTED_PATCH_OPERATION`, and `copy` answers the same whatever `from`
 * holds, including when it is absent. That is what makes `patch.from`
 * unreadable at PayPal on this vocabulary, which is why the slices hand the
 * field to the handlers (`handlerOwned` in scripts/vendor-openapi.mjs).
 *
 * The pointer carries the member's INDEX, so a caller sending four
 * operations knows which one it was. The first offending member ends the
 * request: a JSON Patch is atomic, so there is nothing to report about the
 * rest of a document that will not be applied.
 *
 * The detail echoes the refused operation as `value` (`"move"`, `"copy"`):
 * the credentialed run of 2026-10-01 (at 3e2daec, the #318 run that #612
 * records) showed sandbox sending it on the plan's `move` and `copy` and the
 * product's `move`, where earlier runs compared clean without it.
 *
 * Shared by the plan, subscription and product handlers because the name is
 * the FAMILY's and those three publish the same `patch` schema in two
 * documents. The plan route was probed (above), and the product route is
 * measured by the contract step `patch a product with move, refused by name
 * and by pointer` (tests/contract/support/scenarios.ts), run credentialed for
 * #318 at 3e2daec and for #612 at 35c974e. The subscription route is the
 * one where the family answer is inferred: no contract step reaches an
 * ACTIVE subscription with a `move`, so its refusal is that measurement
 * applied to the vocabulary it belongs to, the same reasoning
 * `handlerOwned` rests on.
 *
 * Webhooks v1 is deliberately not a caller: it publishes the same `patch`
 * schema but answers its own refusals in the legacy gateway envelope
 * (`WEBHOOK_PATCH_REQUEST_NO_CHANGE` in #418, `INVALID_WEBHOOK_PATCH_REQUEST`
 * in #613), and #692's probe found it APPLYING `move` and `copy` rather
 * than refusing them by name: a `move` of `/url` onto itself is a
 * no-change there. Its handler applies all four of `remove`, `test`, `move`
 * and `copy` as RFC 6902 does (#760), rather than borrowing this name from
 * a route that answers them differently.
 */
export function unsupportedPatchOperation(
  operations: readonly unknown[],
): EmulatorResponse | null {
  const index = operations.findIndex((raw) => {
    const op = asObject(raw).op;
    return op === "move" || op === "copy";
  });
  if (index === -1) return null;
  const op = asObject(operations[index]).op;
  return unprocessable(
    "UNSUPPORTED_PATCH_OPERATION",
    `The operation cannot be honored: PayPal does not support "${String(op)}" ` +
      "on this resource. Send the change as a replace, add or remove.",
    { field: `/${index}/op`, value: String(op), location: "body" },
  );
}

/**
 * The same two refusals for ORDERS V2, whose 400 is the one PayPal decorates
 * the information link with `encType` instead of `method` — including the
 * shipment-tracking routes, which hang off an order.
 *
 * Payments v2's gated routes (captures, authorizations, refunds) are decided
 * per route in `specValidationFailure` (lib/emulator/openapi/index.ts, #732).
 * `find-eligible-methods` is ungated (#619): its handler-owned
 * `INVALID_REQUEST` 400s keep `validationFailure`'s unmeasured `method`
 * decoration, while its measured `VALIDATION_ERROR` 400 carries a bare
 * `information_link` and no `links` array.
 */
export function validateOrdersV2(
  details: Array<ValidationDetail | null>,
): EmulatorResponse | null {
  return validationError(
    details.filter((d): d is ValidationDetail => d !== null),
    "encType",
  );
}

export function ordersV2ValidationFailure(
  detail: ValidationDetail,
): EmulatorResponse {
  return invalidRequest([detail], "encType");
}

/**
 * Collect the failing rules into PayPal's 400, or return null when the
 * request is well-formed and the handler may run.
 */
export function validate(
  details: Array<ValidationDetail | null>,
): EmulatorResponse | null {
  return validationError(
    details.filter((d): d is ValidationDetail => d !== null),
  );
}

/** PayPal's money pattern: a string of digits with at most two decimals. */
export const AMOUNT_VALUE = /^\d+(\.\d{1,2})?$/;
