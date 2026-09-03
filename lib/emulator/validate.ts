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

/** The three schema-level issues PayPal reports on a 400. */
export type ValidationIssue =
  | "MISSING_REQUIRED_PARAMETER"
  | "INVALID_PARAMETER_SYNTAX"
  | "INVALID_PARAMETER_VALUE";

export interface ValidationDetail {
  /** JSON-pointer-style path, as PayPal writes it: `/purchase_units`. */
  field: string;
  /** The offending value, echoed back for everything but a missing field. */
  value?: string;
  location: "body";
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
 * Collect the failing rules into PayPal's 400, or return null when the
 * request is well-formed and the handler may run.
 */
export function validate(
  details: Array<ValidationDetail | null>,
): EmulatorResponse | null {
  const failures = details.filter((d): d is ValidationDetail => d !== null);
  if (failures.length === 0) return null;

  return {
    status: 400,
    body: {
      name: "INVALID_REQUEST",
      message:
        "Request is not well-formed, syntactically incorrect, or violates schema.",
      debug_id: debugId(),
      details: failures,
      links: [informationLink("INVALID_REQUEST")],
    },
  };
}

/** PayPal's money pattern: a string of digits with at most two decimals. */
export const AMOUNT_VALUE = /^\d+(\.\d{1,2})?$/;

/** ISO-4217: three upper-case letters. */
export const CURRENCY_CODE = /^[A-Z]{3}$/;
