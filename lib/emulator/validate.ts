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
 */

import {
  debugId,
  informationLink,
  type EmulatorResponse,
} from "@/lib/emulator/wire";

/**
 * The schema-level issues PayPal reports on a 400. Every name here is one
 * PayPal documents and returns; nothing is invented.
 *
 * The first three are the hand rules' vocabulary. The rest are what
 * validating against PayPal's published OpenAPI documents produces
 * (lib/emulator/openapi) — a length, an array bound, or a field the spec
 * refuses outright.
 *
 * Sources: the 400 examples in PayPal's own specs (`create_400_bad_request`
 * in openapi/checkout_orders_v2.json, `capture_refund_400_invalid_request` in
 * openapi/payments_payment_v2.json) and the per-operation INVALID_REQUEST
 * tables at https://developer.paypal.com/api/rest/reference/orders/v2/errors/
 */
export type ValidationIssue =
  | "MISSING_REQUIRED_PARAMETER"
  | "INVALID_PARAMETER_SYNTAX"
  | "INVALID_PARAMETER_VALUE"
  | "INVALID_STRING_LENGTH"
  | "INVALID_ARRAY_MIN_ITEMS"
  | "INVALID_ARRAY_MAX_ITEMS"
  | "NOT_SUPPORTED";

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
  /** Where the offending value came from. PayPal names all three. */
  location: "body" | "query" | "path";
  issue: ValidationIssue;
  description: string;
}

/** Absent, or a string with nothing in it. */
function isBlank(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === "string" && value.trim() === "";
}

function detail(
  issue: ValidationIssue,
  field: string,
  description: string,
  value?: unknown,
): ValidationDetail {
  return {
    field,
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
    ? detail("MISSING_REQUIRED_PARAMETER", field, description)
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
    : detail("MISSING_REQUIRED_PARAMETER", field, description);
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
    : detail("INVALID_PARAMETER_VALUE", field, description, value);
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
    : detail("INVALID_PARAMETER_SYNTAX", field, description, value);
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
): EmulatorResponse | null {
  const seen: Record<string, true> = {};
  const unique = details.filter((d) => {
    const key = `${d.field ?? ""} ${d.issue}`;
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
  if (unique.length === 0) return null;

  return {
    status: 400,
    body: {
      name: "INVALID_REQUEST",
      message:
        "Request is not well-formed, syntactically incorrect, or violates schema.",
      debug_id: debugId(),
      details: unique,
      links: [informationLink("INVALID_REQUEST")],
    },
  };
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

/** ISO-4217: three upper-case letters. */
export const CURRENCY_CODE = /^[A-Z]{3}$/;
