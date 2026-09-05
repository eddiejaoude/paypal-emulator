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
  ValidationDetail,
  ValidationIssue,
} from "@/lib/emulator/validate";

/** The keyword subset the vendored slices contain. */
export interface Schema {
  $ref?: string;
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean";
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
 * `MISSING_REQUIRED_PARAMETER` in production reads the same. Studio's own
 * teaching text lives on the rules that are Studio's (lib/emulator/validate.ts
 * and the per-API handlers), where it is not pretending to be PayPal's.
 *
 * The last two entries are the exception, and are labelled as such: the
 * sandbox probe behind DOMAIN_ISSUES (issue #228) recorded `details[].issue`
 * NAMES, not descriptions, so the wording of those two is Studio's. Nothing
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
};

/**
 * The `issue` sandbox answers for a value that is not in its TYPE's domain,
 * keyed by the vendored type the walker validated it against.
 *
 * This is the ONE place the pre-dispatch gate's domain vocabulary lives; the
 * hand rules answer the same names from `currencyCode` and `moneyValue` in
 * lib/emulator/validate.ts, so a field refused by either gate gets one name.
 * Every row was measured against real sandbox on
 * `POST /v1/billing/subscriptions/{id}/capture` (issue #228):
 *
 *   currency_code   `"usd"`, `"USDD"` and `"   "` are all
 *                   INVALID_PARAMETER_VALUE. The published
 *                   `minLength/maxLength: 3` is what caught `USDD`, and
 *                   sandbox names no length: a code is a membership. This is
 *                   repo-wide by construction — every money object in every
 *                   vendored slice reaches its code through this one `$ref`.
 *   money/value     `""`, `-29.00` and `29.000` are all
 *                   INVALID_PARAMETER_VALUE, not the
 *                   INVALID_PARAMETER_SYNTAX the schema's `pattern` implies.
 *                   Keyed by the TYPE and not by the pattern on purpose:
 *                   `percentage` in billing_subscriptions_v1.json carries the
 *                   same pattern and is not money.
 *   subscription_capture_request/capture_type
 *                   `""` is INVALID_CAPTURE_TYPE — an endpoint-specific name
 *                   a generic walker cannot derive. It lives here rather than
 *                   in the handler because the request TYPE is what carries
 *                   it: the walker stays generic, the name stays measured,
 *                   and the handler grows no second copy of a refusal this
 *                   gate already makes. A handler rule could not be reached
 *                   anyway — the gate runs first, and returns.
 *
 * Each key is resolved against the vendored slices by
 * tests/unit/emulator-openapi.test.ts, so a re-vendored document that renames
 * a type fails loudly instead of silently dropping the name.
 */
export const DOMAIN_ISSUES: Record<string, ValidationIssue> = {
  currency_code: "INVALID_PARAMETER_VALUE",
  "money/value": "INVALID_PARAMETER_VALUE",
  "subscription_capture_request/capture_type": "INVALID_CAPTURE_TYPE",
};

/** How PayPal echoes an offending value back in `details[].value`. */
function echo(value: unknown): string {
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
    ...(value === undefined ? {} : { value: echo(value) }),
    location,
    issue,
    description: DESCRIPTIONS[issue] ?? "The value of a field is invalid.",
  };
}

/**
 * A compiled `pattern`, cached — the same handful run on every request.
 *
 * No `u` flag: five of the 178 patterns in the vendored slices are invalid
 * under it (PayPal's email pattern spells `{|}` unescaped inside a character
 * class, which unicode mode forbids), and JSON Schema's `pattern` is ECMA-262
 * without it. A pattern that cannot compile at all is not enforced rather
 * than crashing the request — and cannot happen unnoticed in this tree,
 * because tests/unit/emulator-openapi.test.ts compiles every one of them.
 */
const patterns = new Map<string, RegExp | null>();

function compiled(pattern: string): RegExp | null {
  if (patterns.has(pattern)) return patterns.get(pattern) ?? null;
  let regex: RegExp | null = null;
  try {
    regex = new RegExp(pattern);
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
}

/**
 * Walk `value` against `schema`, appending a detail per violation.
 *
 * `type` is the vendored TYPE this value is validated against, which is what
 * DOMAIN_ISSUES is keyed by: a schema's own `$ref` name where it has one
 * (`money`, `currency_code`), otherwise the enclosing type and the property
 * that reached it (`subscription_capture_request/capture_type`). It is
 * threaded rather than derived from `field`, because a field PATH is the
 * request's shape (`/purchase_units/@reference_id=='default'/amount/value`)
 * while a type is PayPal's own name for the thing being validated, and one
 * type is reached by many paths.
 */
function walk(
  schema: Schema,
  value: unknown,
  field: string,
  context: Context,
  type?: string,
): void {
  const resolved = deref(schema, context.schemas);
  const { out, schemas } = context;
  const here =
    schema.$ref === undefined
      ? type
      : schema.$ref.slice(schema.$ref.lastIndexOf("/") + 1);
  const domain = here === undefined ? undefined : DOMAIN_ISSUES[here];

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
        domain ?? "INVALID_PARAMETER_VALUE",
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
          detail("INVALID_PARAMETER_SYNTAX", field, context.location, value),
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
      if (typeof value !== "string") {
        out.push(
          detail(
            domain ?? "INVALID_PARAMETER_SYNTAX",
            field,
            context.location,
            value,
          ),
        );
        break;
      }
      // Over-long is its OWN name at sandbox: a `note` past its documented
      // 128 characters answers INVALID_STRING_MAX_LENGTH, not the
      // INVALID_STRING_LENGTH PayPal's published `capture_refund_400_…`
      // example shows (#228, measured). Under-long keeps the documented name
      // for want of a measurement — sandbox's pre-lookup layer let every
      // blank the probe sent through to resource lookup, so the one input
      // that would have told us what it calls a too-SHORT string never
      // earned a 400. Changing it on the strength of the max case would be
      // inventing a name, which is what the vocabulary above exists to stop.
      if (
        resolved.maxLength !== undefined &&
        value.length > resolved.maxLength
      ) {
        out.push(
          detail(
            domain ?? "INVALID_STRING_MAX_LENGTH",
            field,
            context.location,
            value,
          ),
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
      const regex = resolved.pattern ? compiled(resolved.pattern) : null;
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

    case "boolean": {
      if (value === undefined) break;
      if (typeof value !== "boolean") {
        out.push(
          detail("INVALID_PARAMETER_SYNTAX", field, context.location, value),
        );
      }
      break;
    }
  }
}

/**
 * Validate a request body against a slice's schema. `field` starts empty, so
 * every path reads as PayPal writes it: `/intent`, not `intent`.
 */
export function bodyViolations(
  schema: Schema,
  body: unknown,
  schemas: Schemas,
): ValidationDetail[] {
  const out: ValidationDetail[] = [];
  walk(schema, body, "", { schemas, location: "body", out });
  return out;
}

/**
 * Validate one parameter value. Everything on a URL is a string, so a
 * parameter the spec types `integer` or `boolean` is checked as the wire
 * spelling of one — `page_size=abc` is a syntax error, `page_size=0` is a
 * value error.
 */
export function parameterViolations(
  schema: Schema,
  raw: string,
  name: string,
  location: "query" | "path",
  schemas: Schemas,
): ValidationDetail[] {
  const resolved = deref(schema, schemas);
  const out: ValidationDetail[] = [];
  const context: Context = { schemas, location, out };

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
      out.push(detail("INVALID_PARAMETER_SYNTAX", name, location, raw));
      return out;
    }
    walk(resolved, raw === "true", name, context);
    return out;
  }

  walk(resolved, raw, name, context);
  return out;
}
