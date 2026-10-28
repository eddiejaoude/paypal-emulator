/**
 * The emulator's JSON-Schema walker — the small validator behind
 * lib/emulator/openapi/index.ts.
 *
 * It reads the keyword subset PayPal's OpenAPI documents actually use (see
 * lib/emulator/openapi/specs/README.md) and reports each violation as one of
 * PayPal's own `details[]` entries, with PayPal's own `issue` name and
 * `description`. No dependency: ajv would drag a compiler and a code cache
 * into the server bundle to evaluate `required`, `enum`, `pattern` and four
 * bounds over request bodies that are a dozen fields deep. This is that
 * subset, and nothing else — a keyword the specs do not contain is a keyword
 * this file does not know.
 *
 * Field paths follow PayPal's own convention, which the emulator already
 * spoke before the specs arrived: a purchase unit is addressed by its
 * reference id (`/purchase_units/@reference_id=='default'/amount/value`) and a
 * billing cycle by its sequence (`/billing_cycles/@sequence==1/sequence`),
 * because that is how PayPal points at an array member whose position is not
 * its identity. Anything else is indexed.
 */

import type {
  IssueVocabulary,
  ValidationDetail,
  ValidationIssue,
} from "@/lib/emulator/validate";

/** The keyword subset the vendored slices contain. */
export interface Schema {
  $ref?: string;
  /**
   * A single JSON-Schema type, or the LIST two documents publish. Catalog
   * Products v1 and Webhooks Management v1 both type a JSON-Patch `value` as
   * `["number","integer","string","boolean","null","array","object"]`, which
   * is "any JSON value" spelled out, and `scripts/vendor-openapi.mjs` copies
   * it verbatim like every other keyword. The walker below switches on the
   * string cases, so a list falls through and is not enforced, which is the
   * right answer for a field that accepts everything. The declaration says
   * so rather than claiming a string the data does not always hold.
   */
  type?:
    "object" | "array" | "string" | "number" | "integer" | "boolean" | string[];
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  allOf?: Schema[];
  anyOf?: Schema[];
  /** Only PayPal's "these fields may not appear" idiom is acted on. */
  not?: Schema;
}

/**
 * The description every `MALFORMED_REQUEST_JSON` refusal carries, PayPal's
 * own, verbatim from its `MALFORMED_REQUEST_JSON` example. Three places in
 * the gate send it:
 *
 *   app/api/mock/[...path]/route.ts   this exact text, for a body it could
 *                                     not parse.
 *   `bodyVerdict`                     for a body that parsed into the wrong
 *                                     JSON type (`field: "/"`), and for a
 *                                     structure where a string or a boolean
 *                                     belongs, at that field
 *                                     (`/description`,
 *                                     `/billing_cycles/0/tenure_type`; see
 *                                     `MisplacedValue`).
 *   the walker                        for a JSON-patch member that is not an
 *                                     object, at that member
 *                                     (MISMATCH_ISSUES).
 *
 * So the refusal can be about the body or about one field in it. Exported
 * for the one handler that answers the same issue itself: a webhook patch
 * `path` that is a structure (lib/emulator/handlers/webhooks.ts, #613).
 */
export const MALFORMED_BODY = "The request JSON is not well formed.";

/**
 * PayPal's descriptions for the issues a schema violation can raise, verbatim
 * from its own 400 examples and error tables:
 *
 *   MISSING_REQUIRED_PARAMETER  openapi/checkout_orders_v2.json, the
 *                               `confirm_400_bad_request_missing_required_parameter`
 *                               example
 *   INVALID_PARAMETER_SYNTAX    openapi/checkout_orders_v2.json, the
 *                               `patch_400_invalid_shipping_address` example
 *   INVALID_PARAMETER_VALUE     openapi/checkout_orders_v2.json, the
 *                               `trackers_patch_400_invalid_patch_value` example
 *   INVALID_STRING_LENGTH       openapi/payments_payment_v2.json, the
 *                               `capture_refund_400_invalid_request` example
 *   INVALID_ARRAY_MIN_ITEMS     openapi/checkout_orders_v2.json, the
 *                               `create_400_bad_request` example
 *   INVALID_ARRAY_MAX_ITEMS     https://developer.paypal.com/api/rest/reference/orders/v2/errors/
 *   NOT_SUPPORTED               same page, "Create order → INVALID_REQUEST"
 *
 * The description on a PayPal 400 describes the ISSUE, not the field — every
 * `MISSING_REQUIRED_PARAMETER` in production reads the same. PayPal Emulator's own
 * teaching text lives on the rules that are PayPal Emulator's (lib/emulator/validate.ts
 * and the per-API handlers), where it is not pretending to be PayPal's.
 *
 * Three entries are the exception, and are labelled as such: the sandbox
 * probe behind DOMAIN_TYPES and TYPE_ISSUES (issue #228) recorded
 * `details[].issue` NAMES, not descriptions, and so did the JSON-patch probe
 * behind MISMATCH_ISSUES (#418), so the wording of `INVALID_STRING_MAX_LENGTH`,
 * `INVALID_CAPTURE_TYPE` and `INVALID_PATCH_PATH` is PayPal Emulator's. Nothing
 * branches on a description — the contract suite compares `field` and `issue`
 * — but a comment claiming PayPal's authorship for text nobody measured
 * would be exactly the quiet infidelity that probe was run to find.
 */
const DESCRIPTIONS: Record<string, string> = {
  MISSING_REQUIRED_PARAMETER: "A required field or parameter is missing.",
  INVALID_PARAMETER_SYNTAX:
    "The value of a field does not conform to the expected format.",
  INVALID_PARAMETER_VALUE: "The value of a field is invalid.",
  INVALID_STRING_LENGTH:
    "The value of a field is either too short or too long.",
  INVALID_ARRAY_MIN_ITEMS:
    "The number of items in an array parameter is too small.",
  INVALID_ARRAY_MAX_ITEMS:
    "The number of items in an array parameter is too large.",
  NOT_SUPPORTED: "This field is not currently supported.",
  INVALID_STRING_MAX_LENGTH: "The value of a field is too long.",
  INVALID_CAPTURE_TYPE: "The value of a field is invalid.",
  INVALID_PATCH_PATH: "The patch path must be a JSON pointer string.",
  MALFORMED_REQUEST_JSON: MALFORMED_BODY,
};

/**
 * The vendored types whose value is a DOMAIN and not just a shape — a
 * membership question, where PayPal's answer may not name the rule that
 * caught it.
 *
 * Which types these are is a fact about the TYPES, so it lives here. What a
 * refusal of one is CALLED is a fact about the API family, so it does not:
 * `IssueVocabulary` in lib/emulator/validate.ts carries the names, and
 * lib/emulator/openapi/index.ts gives each slice its family's. Subscriptions
 * v1 answers INVALID_PARAMETER_VALUE for every way of missing one (#228,
 * measured); Orders v2 answers the shape that caught it (`currency_code:
 * "US"` is INVALID_STRING_LENGTH — measured by this repo's own contract
 * suite, PR #219's runs), so on that family these types change nothing.
 *
 * Keyed by the type and not by the pattern on purpose: `percentage` in
 * billing_subscriptions_v1.json carries the SAME pattern as a money value
 * and is not money. Every money object in every vendored slice reaches its
 * code through one `$ref` (`#/components/schemas/currency_code`), so these
 * two keys cover every gated slice that carries money.
 */
const DOMAIN_TYPES: Record<string, true> = {
  currency_code: true,
  "money/value": true,
};

/**
 * The `issue` a REQUEST TYPE's own field earns, where sandbox names it after
 * the field rather than after the rule.
 *
 * `capture_type: ""` is INVALID_CAPTURE_TYPE at sandbox (#228, measured), and
 * a generic walker cannot derive that. It lives here rather than in the
 * handler because the request TYPE is what carries it — the key names the
 * family too, so this needs no family scoping — and because a handler rule
 * could never be reached: the gate runs first, and returns.
 */
const TYPE_ISSUES: Record<string, ValidationIssue> = {
  "subscription_capture_request/capture_type": "INVALID_CAPTURE_TYPE",
};

/**
 * The `issue` a value of the WRONG JSON TYPE earns, where sandbox names the
 * request type rather than the shape the walker checked. Keyed like
 * TYPE_ISSUES above, and resolved against the slices by the same test.
 *
 * One entry, measured credentialed in #418 (three probe rounds): a JSON-patch
 * member that is not an object — `["not an object"]` — answers
 * `400 /0 MALFORMED_REQUEST_JSON` on all five patch routes the probe sent it
 * to, the four v1 families and `PATCH /v2/checkout/orders/{id}`, where the
 * walker's own name for a non-object is INVALID_PARAMETER_SYNTAX. Two
 * vocabularies answering one name is why this needs no family scoping: it is
 * a fact about the `patch` type, which four documents vendor the same way.
 *
 * It is NOT evidence about wrong-typed objects generally, which is the open
 * question the subscription-capture `knownDrift` entry records (a string
 * where a money object belongs, whose answer sandbox splits by whether the
 * string is empty). That entry stays open; this closes the patch-member row
 * of it alone.
 */
const MISMATCH_ISSUES: Record<string, ValidationIssue> = {
  patch: "MALFORMED_REQUEST_JSON",
};

/**
 * The one wrong-typed value whose name is the FAMILY's rather than the
 * type's, so it comes from `IssueVocabulary.patchPath` instead of the table
 * above: a patch `path` that is not a string. The Billing and Catalog v1
 * patch routes answer `400 /0/path INVALID_PATCH_PATH` (#418, measured).
 * Orders v2 answers `422 path INVALID_JSON_POINTER_FORMAT` and Webhooks v1
 * the legacy `400 INVALID_WEBHOOK_PATCH_REQUEST` (#418 and #613, measured),
 * both from their handlers; lib/emulator/validate.ts carries the readings.
 */
const PATCH_PATH_TYPE = "patch/path";

/**
 * Every key of every table above, for the test that resolves them against the
 * vendored slices — so a re-vendored document that renames a type fails
 * loudly instead of silently dropping a measured name.
 */
export const DOMAIN_KEYS: readonly string[] = [
  ...Object.keys(DOMAIN_TYPES),
  ...Object.keys(TYPE_ISSUES),
  ...Object.keys(MISMATCH_ISSUES),
  PATCH_PATH_TYPE,
];

/**
 * The text PayPal keeps of a JSON number or boolean sent where the document
 * declares a string, or `value` itself when it is anything else.
 *
 * PayPal's request deserializer coerces a scalar into a string field and
 * then validates the text, so `name: 123` is the name `"123"`: no
 * refusal, and the string's own rules (length, pattern, enum) still apply
 * to the text. Measured credentialed against sandbox for #313, each probe a
 * refusal kept alive by one other broken field so it created nothing, and
 * the field under test absent from `details[]` with a number and with a
 * boolean:
 *
 *   Catalog Products v1   `name`, `description`; `category: 123` is
 *                         `/category INVALID_PARAMETER_VALUE`, the coerced
 *                         text missing the enum; `home_url: 12.50` is
 *                         `/home_url INVALID_PARAMETER_SYNTAX` with
 *                         `value: "12.50"`, the text missing the URL rule.
 *                         `description: 123` with a valid body was a 201
 *                         that stored and read back `"description": "123"`.
 *   Subscriptions v1      plan `name` and `description`; subscription
 *                         `plan_id: 123` and `plan_id: true` answer exactly
 *                         what `plan_id: "123"` does.
 *   Orders v2             `purchase_units[].description`, and
 *                         `amount.value: 10` is accepted.
 *   Payments v2           refund `note_to_payer`.
 *   Webhooks v1           `url` and `event_types[].name` answer as their
 *                         text does.
 *   Invoicing v2          `items[].quantity: 2` is a 201 stored as `"2"`
 *                         (PR #259), recorded in lib/emulator/handlers/
 *                         invoicing.ts before this rule existed.
 *
 * Six families, both API generations, one answer, so it is the walker's
 * rule and not a family's. Vault v3 is the one gated family it is inferred
 * for: the sandbox account is refused 403 NOT_AUTHORIZED before
 * validation, so it cannot be probed. A structure where a string belongs is
 * NOT coerced: `name: []` and `name: {}` are refused (MALFORMED_REQUEST_JSON
 * at sandbox), by `misplacedValue` below, before the walker runs.
 *
 * `String()` spells a number the way JavaScript does, where PayPal keeps
 * the token as sent, because the body was parsed before the gate saw it.
 * So the text can differ from PayPal's: trailing zeros go (`12.50` is
 * `"12.5"` here and `"12.50"` there), an exponent is respelled (`1e3` is
 * `"1000"`), `-0` is `"0"`, and an integer past 2^53 has already lost
 * precision in `JSON.parse` (`12345678901234567890` is
 * `"12345678901234567000"`), so a long numeric reference sent as a number
 * is stored with different digits from the ones sent.
 */
function declaredString(value: unknown): unknown {
  return typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : value;
}

/**
 * How PayPal echoes an offending value back in `details[].value`. Exported
 * for the handler-owned refusals that echo one too (the Orders v2 pointer
 * type in lib/emulator/handlers/orders.ts, #612).
 */
export function echoValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return String(value);
  return JSON.stringify(value);
}

function detail(
  issue: ValidationIssue,
  field: string,
  location: "body" | "query" | "path",
  value?: unknown,
): ValidationDetail {
  return {
    field,
    ...(value === undefined ? {} : { value: echoValue(value) }),
    location,
    issue,
    description: DESCRIPTIONS[issue] ?? "The value of a field is invalid.",
  };
}

/**
 * A vendored `pattern` as a RegExp, or null when JavaScript cannot compile
 * it. Exported because tests/unit/emulator-openapi.test.ts asserts that
 * every pattern in every slice compiles — the guard that stops a rule going
 * quietly unenforced — and it has to ask the same compiler the walker uses.
 *
 * No `u` flag: five of the patterns in the vendored slices are invalid under
 * it (PayPal's email pattern spells `{|}` unescaped inside a character
 * class, which unicode mode forbids), and JSON Schema's `pattern` is
 * ECMA-262 without it.
 *
 * One translation: a leading `(?i)`. PayPal writes `qr_config.action` as
 * `(?i)^(pay|details)$`, and ECMA-262 has no inline-flag syntax, so
 * `new RegExp` throws `Invalid group` on it. The inline flag IS the `i`
 * flag, so it is applied rather than the pattern discarded — and the
 * difference is measurable: sandbox refuses `action: ""`, `"   "` and
 * `"bogus"` with `INVALID_REQUEST /action INVALID_PARAMETER_SYNTAX`, which
 * is what this pattern now answers, and accepts `"PAY"`, which it also
 * answers (PR #259, credentialed). Dropping the pattern instead left every
 * blank action accepted, because the handler rule that was supposed to own
 * it skips blanks by design.
 */
const patterns = new Map<string, RegExp | null>();

export function compilePattern(pattern: string): RegExp | null {
  const cached = patterns.get(pattern);
  if (cached !== undefined || patterns.has(pattern)) return cached ?? null;
  const inline = pattern.startsWith("(?i)");
  let regex: RegExp | null = null;
  try {
    regex = new RegExp(inline ? pattern.slice(4) : pattern, inline ? "i" : "");
  } catch {
    regex = null;
  }
  patterns.set(pattern, regex);
  return regex;
}

/**
 * A document's `#/components/schemas` table, so `$ref` resolves within the
 * slice it came from.
 */
export type Schemas = Record<string, Schema>;

function deref(schema: Schema, schemas: Schemas): Schema {
  let current = schema;
  // Chains are two deep at most in the vendored slices; the guard is for the
  // day one is longer, not for a cycle (a cyclic request schema could not be
  // satisfied by a finite request).
  for (let hop = 0; current.$ref && hop < 16; hop++) {
    const name = current.$ref.slice("#/components/schemas/".length);
    const target = schemas[name];
    if (!target) return {};
    current = target;
  }
  return current;
}

/**
 * The property names a schema declares, following `$ref` and `allOf` — used
 * to pick the field PayPal addresses an array member by.
 */
const propertyNames = new WeakMap<Schema, Set<string>>();

function namesOf(schema: Schema, schemas: Schemas): Set<string> {
  const cached = propertyNames.get(schema);
  if (cached) return cached;

  const names = new Set<string>();
  const resolved = deref(schema, schemas);
  for (const name of Object.keys(resolved.properties ?? {})) names.add(name);
  for (const branch of resolved.allOf ?? []) {
    for (const name of namesOf(branch, schemas)) names.add(name);
  }
  propertyNames.set(schema, names);
  return names;
}

/**
 * How PayPal points at member `index` of an array: by the member's identity
 * when it has one — a purchase unit's `reference_id`, a billing cycle's
 * `sequence` — and by position otherwise.
 * https://developer.paypal.com/api/rest/reference/orders/v2/errors/
 */
function memberKey(
  items: Schema | undefined,
  member: unknown,
  index: number,
  schemas: Schemas,
): string {
  if (!items) return String(index);
  const names = namesOf(items, schemas);
  const fields =
    member && typeof member === "object"
      ? (member as Record<string, unknown>)
      : {};

  if (names.has("reference_id")) {
    const reference =
      typeof fields.reference_id === "string" && fields.reference_id.trim()
        ? fields.reference_id.trim()
        : "default";
    return `@reference_id=='${reference}'`;
  }
  if (names.has("sequence")) {
    const sequence = fields.sequence;
    return `@sequence==${typeof sequence === "number" || typeof sequence === "string" ? sequence : index + 1}`;
  }
  return String(index);
}

/**
 * The fields a `not` forbids. PayPal writes "this field may not appear here"
 * as `not: { required: ["x"] }`, or as a `not` over an `anyOf` of those when
 * several fields are forbidden — that is the whole of `not` in the vendored
 * slices, and the only shape acted on. A `not` of any other shape is left
 * alone rather than guessed at.
 */
function forbiddenFields(not: Schema): string[] {
  if (not.required) return not.required;
  if (not.anyOf) {
    return not.anyOf.flatMap((branch) => branch.required ?? []);
  }
  return [];
}

interface Context {
  schemas: Schemas;
  location: "body" | "query" | "path";
  out: ValidationDetail[];
  /** The names this operation's API family answers. */
  vocabulary: IssueVocabulary;
}

/**
 * Walk `sent` against `schema`, appending a detail per violation.
 *
 * `type` is the vendored TYPE this value is validated against, which is what
 * DOMAIN_TYPES and TYPE_ISSUES are keyed by: a schema's own `$ref` name where
 * it has one (`money`, `currency_code`), otherwise the enclosing type and the
 * property that reached it (`subscription_capture_request/capture_type`). It
 * is threaded rather than derived from `field`, because a field PATH is the
 * request's shape (`/purchase_units/@reference_id=='default'/amount/value`)
 * while a type is PayPal's own name for the thing being validated, and one
 * type is reached by many paths.
 */
function walk(
  schema: Schema,
  sent: unknown,
  field: string,
  context: Context,
  type?: string,
): void {
  const resolved = deref(schema, context.schemas);
  const { out, schemas, vocabulary } = context;
  const here =
    schema.$ref === undefined
      ? type
      : schema.$ref.slice(schema.$ref.lastIndexOf("/") + 1);
  // A domain refusal, where this family names the domain rather than the
  // shape that caught it. `null`/undefined leaves every name below alone.
  const domain =
    here !== undefined && DOMAIN_TYPES[here] === true
      ? (vocabulary.domain ?? undefined)
      : undefined;
  // What a value of the wrong JSON TYPE is called here, which outranks the
  // shape name the branches below would send and is outranked by `domain`.
  // Only the two patch rows use it, so it is read at the `object` and
  // `string` mismatches alone: `patch` is an object and `patch/path` a
  // string, and threading it through the array and number branches
  // would be a parameter no key can reach.
  const mismatch =
    here === undefined
      ? undefined
      : here === PATCH_PATH_TYPE
        ? (vocabulary.patchPath ?? undefined)
        : MISMATCH_ISSUES[here];
  // A scalar where a string is declared is validated as the text PayPal
  // keeps of it (see `declaredString`). Not where this family names a
  // non-string by its own rule: a v1 patch `path` of `42` is
  // INVALID_PATCH_PATH at sandbox (#418), an answer the text `"42"` would
  // lose, because the slice puts no pattern on `path`.
  const value =
    resolved.type === "string" && mismatch === undefined
      ? declaredString(sent)
      : sent;

  for (const branch of resolved.allOf ?? []) {
    walk(branch, value, field, context, here);
  }

  if (resolved.not) {
    const fields =
      value && typeof value === "object"
        ? (value as Record<string, unknown>)
        : {};
    for (const name of forbiddenFields(deref(resolved.not, schemas))) {
      if (fields[name] !== undefined && fields[name] !== null) {
        out.push(
          detail(
            "NOT_SUPPORTED",
            `${field}/${name}`,
            context.location,
            fields[name],
          ),
        );
      }
    }
  }

  if (resolved.enum && value !== undefined && !resolved.enum.includes(value)) {
    out.push(
      detail(
        (here === undefined ? undefined : TYPE_ISSUES[here]) ??
          "INVALID_PARAMETER_VALUE",
        field,
        context.location,
        value,
      ),
    );
    return;
  }

  // Three schemas in the vendored slices carry `properties` or `required`
  // with no `type` (`subscriber_request`'s allOf branches,
  // `google_pay_decrypted_token_data.card`). An object is what they describe,
  // and a validator that skipped them would silently stop enforcing whatever
  // PayPal moves into one next.
  const kind =
    resolved.type ??
    (resolved.properties || resolved.required ? "object" : undefined);

  switch (kind) {
    case "object": {
      if (value === undefined) break;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        out.push(
          detail(
            mismatch ?? "INVALID_PARAMETER_SYNTAX",
            field,
            context.location,
            value,
          ),
        );
        break;
      }
      const fields = value as Record<string, unknown>;
      for (const name of resolved.required ?? []) {
        if (fields[name] === undefined || fields[name] === null) {
          out.push(
            detail(
              "MISSING_REQUIRED_PARAMETER",
              `${field}/${name}`,
              context.location,
            ),
          );
        }
      }
      for (const [name, property] of Object.entries(
        resolved.properties ?? {},
      )) {
        const present = fields[name];
        if (present === undefined || present === null) continue;
        walk(
          property,
          present,
          `${field}/${name}`,
          context,
          here === undefined ? name : `${here}/${name}`,
        );
      }
      break;
    }

    case "array": {
      if (value === undefined) break;
      if (!Array.isArray(value)) {
        out.push(
          detail("INVALID_PARAMETER_SYNTAX", field, context.location, value),
        );
        break;
      }
      if (resolved.minItems !== undefined && value.length < resolved.minItems) {
        out.push(
          detail("INVALID_ARRAY_MIN_ITEMS", field, context.location, value),
        );
        break;
      }
      if (resolved.maxItems !== undefined && value.length > resolved.maxItems) {
        out.push(
          detail("INVALID_ARRAY_MAX_ITEMS", field, context.location, value),
        );
        break;
      }
      value.forEach((member, index) => {
        walk(
          resolved.items ?? {},
          member,
          `${field}/${memberKey(resolved.items, member, index, schemas)}`,
          context,
          here === undefined ? undefined : `${here}[]`,
        );
      });
      break;
    }

    case "string": {
      if (value === undefined) break;
      // What still reaches this is a scalar the family names by its own
      // rule, a v1 patch `path` of `42` (INVALID_PATCH_PATH): any other
      // number or boolean became its text above, and a structure never gets
      // here from a body, because `bodyVerdict` answers it first (#662).
      if (typeof value !== "string") {
        out.push(
          detail(
            domain ?? mismatch ?? "INVALID_PARAMETER_SYNTAX",
            field,
            context.location,
            value,
          ),
        );
        break;
      }
      // Over-long is its own name on the family that was measured for it: a
      // `note` past its documented 128 characters answers
      // INVALID_STRING_MAX_LENGTH on Subscriptions v1 (#228), where PayPal's
      // published `capture_refund_400_…` example says INVALID_STRING_LENGTH.
      // Every other family keeps the documented name — Orders v2 is measured
      // answering the length vocabulary for a two-letter currency code, which
      // is counter-evidence rather than silence, so one `note` on one v1
      // family licenses nothing there.
      //
      // Under-long keeps INVALID_STRING_LENGTH everywhere: sandbox's
      // pre-lookup layer let every blank the probe sent through to resource
      // lookup, so the one input that would have named a too-SHORT string
      // never earned a 400, and a symmetrical guess would be invented.
      if (
        resolved.maxLength !== undefined &&
        value.length > resolved.maxLength
      ) {
        out.push(
          detail(domain ?? vocabulary.tooLong, field, context.location, value),
        );
        break;
      }
      if (
        resolved.minLength !== undefined &&
        value.length < resolved.minLength
      ) {
        out.push(
          detail(
            domain ?? "INVALID_STRING_LENGTH",
            field,
            context.location,
            value,
          ),
        );
        break;
      }
      const regex = resolved.pattern ? compilePattern(resolved.pattern) : null;
      if (regex && !regex.test(value)) {
        out.push(
          detail(
            domain ?? "INVALID_PARAMETER_SYNTAX",
            field,
            context.location,
            value,
          ),
        );
      }
      break;
    }

    case "integer":
    case "number": {
      if (value === undefined) break;
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (resolved.type === "integer" && !Number.isInteger(value))
      ) {
        out.push(
          detail("INVALID_PARAMETER_SYNTAX", field, context.location, value),
        );
        break;
      }
      if (
        (resolved.minimum !== undefined && value < resolved.minimum) ||
        (resolved.maximum !== undefined && value > resolved.maximum)
      ) {
        out.push(
          detail("INVALID_PARAMETER_VALUE", field, context.location, value),
        );
      }
      break;
    }

    // No `boolean` case: what a body sends where a boolean belongs is
    // decided before the walker runs (`misplacedValue`), because sandbox's
    // deserializer answers it (#732), and a query value is read by
    // `parameterViolations`. Whatever reaches here is one PayPal reads as a
    // boolean.
  }
}

/**
 * A value sandbox's request DESERIALIZER refuses, before its validator
 * reads anything else in the request: a JSON array or object where the
 * document declares a string or a boolean, or, where it declares a boolean,
 * a value no boolean is read from.
 *
 * Measured credentialed against sandbox for #662 (2026-10-01 and
 * 2026-10-02), each probe kept from creating anything by a second broken
 * field or by an id that names nothing:
 *
 *   Catalog Products v1   `{ name: [], type: "BOGUS" }` is `400
 *                         INVALID_REQUEST` with `/name
 *                         MALFORMED_REQUEST_JSON` ALONE: the `/type`
 *                         refusal is not reported. `name: {}` answers the
 *                         same. With `description: []` sent before
 *                         `name: []` the one detail is `/description`, so
 *                         the first structure in the BODY's member order
 *                         answers, not the first in the document's.
 *   Subscriptions v1      a plan `name`, a billing cycle's `tenure_type`
 *                         (`/billing_cycles/0/tenure_type`, an index where
 *                         the walker addresses a cycle `@sequence==1`), a
 *                         subscription `plan_id`, and a plan or product
 *                         patch member's `op` and `path` (`/0/op`,
 *                         `/0/path`).
 *   Webhooks v1           `event_types: [{ name: [] }]` is
 *                         `/event_types/0/name`.
 *   Orders v2             `intent`, and a purchase unit's `custom_id`,
 *                         `invoice_id`, `reference_id` and
 *                         `amount.currency_code`, and
 *                         `payment_source.paypal.email_address`, each alone
 *                         and indexed (`/purchase_units/0/custom_id`).
 *   Payments v2           an authorization capture's `invoice_id`.
 *
 * None of those answers echoes a `value`. The name is MALFORMED_REQUEST_JSON
 * everywhere the gate's envelope is sent; what differs by family is the
 * envelope around it, which lib/emulator/openapi/index.ts decides
 * (`deserializerRefusal`). Invoicing v2 and Vault v3 refuse the sandbox
 * account 403 NOT_AUTHORIZED before validation, so for them this is
 * inferred from the shared layer, as `declaredString` is.
 *
 * One measured answer is recorded rather than reproduced: Orders v2 reads a
 * structure in a purchase unit's `description`, `soft_descriptor` or item
 * `name` without refusing it, loses the members after it, and answers what
 * is then missing (`/purchase_units/0/amount MISSING_REQUIRED_PARAMETER`).
 * The row for `POST /v2/checkout/orders` in
 * lib/emulator/compatibility-matrix.ts says why.
 *
 * A JSON number or boolean is not a structure, it is its text
 * (`declaredString`), and `null` is an absent field.
 *
 * A boolean field is the same layer, measured credentialed for #732
 * (2026-10-02), each probe on an id that names nothing or with a second
 * broken field:
 *
 *   Payments v2           an authorization capture's `final_capture`:
 *                         `"notbool"`, `"tRuE"`, `"yes"`, `"1"` and `"0"`
 *                         are `INVALID_PARAMETER_VALUE` WITH the `value`
 *                         echoed; `1.5`, `[]` and `{}` are
 *                         MALFORMED_REQUEST_JSON with none; `true`,
 *                         `"TRUE"`, `"True"`, `"False"`, `"FALSE"`,
 *                         `" true"`, `""`, `"null"`, `0`, `1`, `2` and `-1`
 *                         passed to the id lookup (404). That is Jackson's
 *                         own reading: an integer is false at zero and true
 *                         otherwise, and text is trimmed and read as
 *                         `true`/`True`/`TRUE`, `false`/`False`/`FALSE`, or
 *                         null when it is empty or `null`.
 *   Orders v2             a tracker's `notify_payer: "notbool"`, and a
 *                         shipping option's `selected: "notbool"` sent
 *                         beside `intent: "BOGUS"`, which went unreported.
 *   Subscriptions v1      a plan's `quantity_supported` and
 *                         `payment_preferences.auto_bill_outstanding`, each
 *                         `"notbool"` with required fields missing that
 *                         went unreported; `quantity_supported: []` is
 *                         MALFORMED_REQUEST_JSON, and `"true"` and `2` are
 *                         accepted (the missing fields are then reported).
 *
 * Each was the only detail, and the first such value in the BODY's member
 * order answers whichever kind it is: `{ quantity_supported: "notbool",
 * name: [] }` names `/quantity_supported`, the reverse order names `/name`.
 * Catalog Products v1 and Webhooks v1 declare no boolean in a request
 * body; Invoicing v2 and Vault v3 refuse the sandbox account 403 first, so
 * for them it is inferred from the shared layer. A JavaScript number has no
 * fraction to tell `1.0` from `1`, so the first reads as true here where
 * Jackson refuses it. Required booleans sent as `""` or `"null"` are also
 * unmeasured: this gate sees the raw string as present before `declaredOnly`
 * stores the value Jackson read as null.
 *
 * A structure in an `integer` or `number` field (a cycle's
 * `total_cycles: []`) is the same direction on a non-string scalar, but it
 * is unmeasured, so it is still the walker's: `INVALID_PARAMETER_SYNTAX`,
 * the family's link kept, and the rest of the body reported beside it.
 */
export interface MisplacedValue {
  /** The member names and array indexes that reach it, outermost first. */
  readonly path: readonly (string | number)[];
  /**
   * What was sent: a structure, or where a boolean belongs a `number` with
   * a fraction or a `string` no boolean is read from. Payments v2's refund
   * names the structure, and declares no boolean.
   */
  readonly sent: "array" | "object" | "number" | "string";
  /** The value itself, which the `string` refusal echoes. */
  readonly value: unknown;
}

/** The first `MisplacedValue` in `body`, in its own member order. */
function misplacedValue(
  schema: Schema,
  body: unknown,
  schemas: Schemas,
): MisplacedValue | null {
  const path: (string | number)[] = [];
  const found = firstMisplaced([schema], body, path, schemas);
  return found === null ? null : { path, ...found };
}

/** Depth first; `path` is left pointing at the value it finds. */
function firstMisplaced(
  candidates: Schema[],
  value: unknown,
  path: (string | number)[],
  schemas: Schemas,
): Pick<MisplacedValue, "sent" | "value"> | null {
  if (value === null || value === undefined) return null;
  const branches = candidates.flatMap((schema) => branchesOf(schema, schemas));
  if (declaresString(branches)) {
    if (typeof value !== "object") return null;
    return { sent: Array.isArray(value) ? "array" : "object", value };
  }
  if (branches.some((branch) => branch.type === "boolean")) {
    if (readAsBoolean(value) !== undefined) return null;
    const sent = Array.isArray(value)
      ? "array"
      : typeof value === "object"
        ? "object"
        : typeof value === "string"
          ? "string"
          : "number";
    return { sent, value };
  }
  if (typeof value !== "object") return null;

  if (Array.isArray(value)) {
    const items = branches.flatMap((branch) =>
      branch.items ? [branch.items] : [],
    );
    if (items.length === 0) return null;
    for (let index = 0; index < value.length; index++) {
      path.push(index);
      const found = firstMisplaced(items, value[index], path, schemas);
      if (found !== null) return found;
      path.pop();
    }
    return null;
  }

  const declared = propertiesOf(branches);
  for (const [name, member] of Object.entries(value)) {
    const property = declared.get(name);
    if (property === undefined) continue;
    path.push(name);
    const found = firstMisplaced(property, member, path, schemas);
    if (found !== null) return found;
    path.pop();
  }
  return null;
}

/**
 * The boolean sandbox reads from a value sent where one is declared, `null`
 * for one it reads as absent, or `undefined` when it reads none and the
 * deserializer refuses the request. See `MisplacedValue` for the probes.
 */
function readAsBoolean(value: unknown): boolean | null | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isInteger(value) ? value !== 0 : undefined;
  }
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "true" || text === "True" || text === "TRUE") return true;
  if (text === "false" || text === "False" || text === "FALSE") return false;
  if (text === "" || text === "null") return null;
  return undefined;
}

/**
 * A body that parsed into a different JSON type from the one its document
 * declares: a scalar or an array where the request is an object, or an
 * object or a scalar where a JSON Patch array belongs. Like a
 * `MisplacedValue` it is the DESERIALIZER's refusal, so it is the whole
 * answer and it takes the same envelope (`deserializerRefusal` in
 * lib/emulator/openapi/index.ts).
 *
 * Measured credentialed against sandbox for #707 (2026-10-02), each probe
 * kept from creating anything by the refusal itself or by an id that names
 * nothing: `"x"`, `1`, `true`, `false` and `[]` as the whole body are
 * `400 INVALID_REQUEST` with `/ MALFORMED_REQUEST_JSON` alone and
 * `links: []` on `POST /v1/catalogs/products`, `POST /v1/billing/plans`,
 * `POST /v1/billing/subscriptions` and `POST /v1/notifications/webhooks`,
 * and so are `{}`, `"x"` and `1` on the product and plan PATCH routes. The
 * same bodies KEEP the `information_link` on `POST /v2/checkout/orders`,
 * its `capture`, `authorize` and PATCH, and
 * `POST /v2/payments/authorizations/{id}/capture`. The capture refund
 * answers in its own `VALIDATION_ERROR` envelope, as it does for a
 * misplaced value.
 *
 * A `null` body never gets here from a request: sandbox answers it exactly
 * as it answers no body at all, measured on every route above, so
 * app/api/mock/[...path]/route.ts reads it as one.
 */
export interface MistypedBody {
  /** The body as parsed: Payments v2's refund quotes it. */
  readonly sent: unknown;
}

/** What `bodyVerdict` found, and whether the deserializer answered it. */
export interface BodyVerdict {
  readonly details: ValidationDetail[];
  /**
   * Set when `details` is the deserializer's one refusal of a value it
   * could not read into the declared type, which is answered in its own
   * envelope.
   */
  readonly misplaced: MisplacedValue | null;
  /**
   * Set when `details` is the deserializer's refusal of the body's own JSON
   * type, answered in the same envelope.
   */
  readonly mistyped: MistypedBody | null;
}

/**
 * Validate a request body against a slice's schema. `field` starts empty, so
 * every path reads as PayPal writes it: `/intent`, not `intent`.
 *
 * `vocabulary` is the operation's API family's — lib/emulator/openapi/index.ts
 * picks it per slice, the way it already picks the 400's link decoration per
 * family.
 *
 * A body that is not the JSON TYPE the document declares — an object where
 * `patch_request` says array, a scalar where the request is an object — is
 * `MALFORMED_REQUEST_JSON` against the body itself, not a violation of a
 * field in it. The pointer is `"/"`, measured on the route whose vendoring
 * raised the question: sandbox answers `PATCH /v2/checkout/orders/{id}` with
 * an object body
 * `{"field":"/","location":"body","issue":"MALFORMED_REQUEST_JSON",
 * "description":"The request JSON is not well formed."}`, and Payouts v1
 * answers a `[]` body the same `"/"` under its own envelope (PR #259,
 * credentialed). Before #227 this tree had two answers for one condition:
 * `INVALID_PARAMETER_SYNTAX` with `field: ""` from the walker on the two
 * patch routes that were gated, and `MALFORMED_REQUEST_JSON` with no
 * `field` from lib/emulator/handlers/orders.ts. Neither pointer is the
 * measured one; all three routes now send it. #707 measured the scalar
 * bodies and the envelope: see `MistypedBody`.
 *
 * A structure where a string or a boolean belongs, and a value no boolean
 * is read from where one belongs, are the next answer, and the only one:
 * see `MisplacedValue`.
 *
 * The `knownDrift` note on the subscription capture is about a wrong-typed
 * FIELD (`amount: "29.00"`), a different condition from the body's own type
 * and not evidence about this one. Re-measured in #264: sandbox names
 * `/amount` on that answer (`MALFORMED_REQUEST_JSON`), where #228 recorded no
 * `field` at all, so the difference from this condition is the issue name
 * rather than the presence of a pointer.
 */
export function bodyVerdict(
  schema: Schema,
  body: unknown,
  schemas: Schemas,
  vocabulary: IssueVocabulary,
): BodyVerdict {
  const declared = deref(schema, schemas).type;
  if (body !== undefined && (declared === "array" || declared === "object")) {
    const sent =
      body === null || typeof body !== "object"
        ? "scalar"
        : Array.isArray(body)
          ? "array"
          : "object";
    if (sent !== declared) {
      return {
        details: [
          {
            field: "/",
            location: "body",
            issue: "MALFORMED_REQUEST_JSON",
            description: MALFORMED_BODY,
          },
        ],
        misplaced: null,
        mistyped: { sent: body },
      };
    }
  }

  const misplaced = misplacedValue(schema, body, schemas);
  if (misplaced !== null) {
    const field = `/${misplaced.path.join("/")}`;
    return {
      details: [
        misplaced.sent === "string"
          ? detail("INVALID_PARAMETER_VALUE", field, "body", misplaced.value)
          : {
              field,
              location: "body",
              issue: "MALFORMED_REQUEST_JSON",
              description: MALFORMED_BODY,
            },
      ],
      misplaced,
      mistyped: null,
    };
  }

  const out: ValidationDetail[] = [];
  walk(schema, body, "", { schemas, location: "body", out, vocabulary });
  return { details: out, misplaced: null, mistyped: null };
}

/** `bodyVerdict`'s details, for a caller that sends no envelope. */
export function bodyViolations(
  schema: Schema,
  body: unknown,
  schemas: Schemas,
  vocabulary: IssueVocabulary,
): ValidationDetail[] {
  return bodyVerdict(schema, body, schemas, vocabulary).details;
}

/**
 * `schema` and every `allOf` branch under it, each resolved: the schemas
 * whose `properties` and `items` together say what a value may hold.
 */
function branchesOf(schema: Schema, schemas: Schemas): Schema[] {
  const resolved = deref(schema, schemas);
  return [
    resolved,
    ...(resolved.allOf ?? []).flatMap((branch) => branchesOf(branch, schemas)),
  ];
}

/**
 * Whether a value lands in a string field: one answer for the coercion of a
 * scalar (`declaredOnly`) and the refusal of a value (`firstMisplaced`), so
 * the two cannot disagree about which fields are strings. Both ask it
 * before they ask whether the field is a boolean, so a field declaring
 * both is read as text by each.
 */
function declaresString(branches: Schema[]): boolean {
  return branches.some((branch) => branch.type === "string");
}

/**
 * Every property the branches declare. One declared in more than one branch
 * keeps every declaration, so a nested field either one names survives.
 */
function propertiesOf(branches: Schema[]): Map<string, Schema[]> {
  const declared = new Map<string, Schema[]>();
  for (const branch of branches) {
    for (const [name, property] of Object.entries(branch.properties ?? {})) {
      const seen = declared.get(name);
      if (seen) seen.push(property);
      else declared.set(name, [property]);
    }
  }
  return declared;
}

function declaredOnly(
  candidates: Schema[],
  value: unknown,
  schemas: Schemas,
): unknown {
  const branches = candidates.flatMap((schema) => branchesOf(schema, schemas));

  if (Array.isArray(value)) {
    const items = branches.flatMap((branch) =>
      branch.items ? [branch.items] : [],
    );
    return items.length === 0
      ? value
      : value.map((member) => declaredOnly(items, member, schemas));
  }
  if (value === null || typeof value !== "object") {
    if (declaresString(branches)) return declaredString(value);
    // What sandbox stores of `"TRUE"` or `1` is the boolean it read, and of
    // `""` an absent field; the gate has already refused anything it reads
    // none from.
    if (branches.some((branch) => branch.type === "boolean")) {
      const read = readAsBoolean(value);
      return read === undefined ? value : read;
    }
    return value;
  }

  const declared = propertiesOf(branches);
  // An object that declares no properties is free-form, the way PayPal
  // writes one (a Webhooks v1 `event.resource` is `{ type: "object" }`):
  // there is no list to hold its members to.
  if (declared.size === 0) return value;

  const kept: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(value)) {
    const property = declared.get(name);
    if (property) kept[name] = declaredOnly(property, member, schemas);
  }
  return kept;
}

/**
 * `body` with every member the schema does not declare removed, at every
 * depth: what PayPal keeps of a request it has accepted.
 *
 * PayPal's runtime neither refuses an undocumented field nor stores one.
 * Measured against sandbox on 2026-10-01 (#378): `POST
 * /v1/catalogs/products` with `junk: "kept?"` at the top level, and `POST
 * /v1/billing/plans` and `POST /v2/checkout/orders` with it at the top level
 * and inside a nested object (a billing cycle, its `pricing_scheme`, a
 * purchase unit), all answered 201, and neither the create nor a later read
 * carried `junk` anywhere. No request schema in the vendored slices sets
 * `additionalProperties: false`, so a refusal would be invented, and
 * refusing a field sandbox accepts is the opposite failure. Keeping it would
 * let a handler store it and serve it on every later read, which is how a
 * plan's billing cycle echoed an unknown key for its whole life (#378).
 *
 * Run on a body the gate accepted, or on a JSON Patch `value` a handler
 * places where the create request declares it. A number or boolean where a
 * string is declared becomes its text, because that is what PayPal stores
 * (`declaredString`, #313), so no handler sees `name: 123` where sandbox
 * keeps `"123"`. Any other member of the wrong type is returned as it is,
 * so narrowing never hides a mistake the handler's own checks would name.
 * `oneOf` is not in the vendored slices and no request schema in them uses
 * `anyOf` outside a `not`, so `properties` plus `allOf` is every way they
 * declare a field.
 */
export function documentedOnly(
  schema: Schema,
  body: unknown,
  schemas: Schemas,
): unknown {
  return declaredOnly([schema], body, schemas);
}

/**
 * Validate one parameter value. Everything on a URL is a string, so a
 * parameter the spec types `integer` or `boolean` is checked as the wire
 * spelling of one — `page_size=abc` is a syntax error, `page_size=0` is a
 * value error.
 *
 * A boolean that is not one is a value error, not a syntax error: sandbox
 * answered `total_required=notbool`, `=yes` and `=1` with `total_required
 * INVALID_PARAMETER_VALUE` on Catalog Products v1 and Subscriptions v1
 * (#732, credentialed), the name the body's deserializer gives the same
 * mistake (`MisplacedValue`). Which spellings sandbox reads as a boolean
 * here is wider than `true` and `false`, and is #797.
 */
export function parameterViolations(
  schema: Schema,
  raw: string,
  name: string,
  location: "query" | "path",
  schemas: Schemas,
  vocabulary: IssueVocabulary,
): ValidationDetail[] {
  const resolved = deref(schema, schemas);
  const out: ValidationDetail[] = [];
  const context: Context = { schemas, location, out, vocabulary };

  if (resolved.type === "integer" || resolved.type === "number") {
    const numeric = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(numeric)) {
      out.push(detail("INVALID_PARAMETER_SYNTAX", name, location, raw));
      return out;
    }
    walk(resolved, numeric, name, context);
    return out;
  }

  if (resolved.type === "boolean") {
    if (raw !== "true" && raw !== "false") {
      out.push(detail("INVALID_PARAMETER_VALUE", name, location, raw));
    }
    return out;
  }

  walk(resolved, raw, name, context);
  return out;
}
