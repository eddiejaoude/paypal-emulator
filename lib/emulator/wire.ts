/**
 * Wire-format helpers shared by the emulator's handlers: id minting, HATEOAS
 * links, and PayPal's error envelopes.
 *
 * The envelopes are copied from real PayPal responses on purpose. An
 * integration that branches on `details[0].issue` or follows the
 * `information_link` offline must find the same fields, with the same values,
 * when it runs against sandbox — otherwise the emulator teaches error
 * handling that production breaks.
 */

export interface EmulatorResponse {
  status: number;
  body: unknown;
  /** Extra response headers (e.g. Retry-After on a simulated 429). */
  headers?: Record<string, string>;
}

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

export function randomId(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
  }
  return out;
}

/**
 * PayPal stamps every error with a debug id and asks for it in support
 * tickets. The emulator's are `mock-` prefixed, so one glance at a log line
 * says which side answered.
 */
export function debugId(): string {
  return `mock-${randomId(12)}`;
}

export function selfLink(href: string, rel = "self", method = "GET") {
  return { href, rel, method };
}

/** PayPal's cross-API error reference — every `name` and `issue` below. */
const ERROR_DOCS = "https://developer.paypal.com/api/rest/responses/";

/**
 * The `information_link` PayPal attaches to an error body. Real responses
 * point at the per-API anchor for the issue; the emulator points at the
 * shared error reference, which documents the same names.
 */
export function informationLink(issue: string) {
  return {
    href: `${ERROR_DOCS}#error-${issue}`,
    rel: "information_link",
    method: "GET",
  };
}

/** PayPal's own wording when an id names nothing. */
const INVALID_RESOURCE_ID_DESCRIPTION =
  "Specified resource ID does not exist. Please check the resource ID and try again.";

/**
 * PayPal-shaped 404. `message` says which id was wrong (more useful than
 * PayPal's generic sentence); `details[].issue` carries the machine-readable
 * INVALID_RESOURCE_ID an integration actually branches on.
 */
export function notFound(
  message: string,
  description: string = INVALID_RESOURCE_ID_DESCRIPTION,
): EmulatorResponse {
  return {
    status: 404,
    body: {
      name: "RESOURCE_NOT_FOUND",
      message,
      debug_id: debugId(),
      details: [{ issue: "INVALID_RESOURCE_ID", description }],
      links: [informationLink("INVALID_RESOURCE_ID")],
    },
  };
}

/**
 * PayPal-shaped 422 business-validation error. `field` and `location` are
 * carried when the failure is attributable to one input (PayPal sends them
 * for those, and omits them for state-machine refusals like
 * ORDER_ALREADY_CAPTURED).
 */
export function unprocessable(
  issue: string,
  description: string,
  attribution: { field?: string; location?: "body" | "path" | "query" } = {},
): EmulatorResponse {
  return {
    status: 422,
    body: {
      name: "UNPROCESSABLE_ENTITY",
      details: [
        {
          ...(attribution.field ? { field: attribution.field } : {}),
          ...(attribution.location ? { location: attribution.location } : {}),
          issue,
          description,
        },
      ],
      message:
        "The requested action could not be performed, semantically incorrect, or failed business validation.",
      debug_id: debugId(),
      links: [informationLink(issue)],
    },
  };
}

/** PayPal-shaped 429, including the Retry-After header real PayPal sends. */
export function rateLimited(): EmulatorResponse {
  return {
    status: 429,
    headers: { "Retry-After": "1" },
    body: {
      name: "RATE_LIMIT_REACHED",
      message:
        "Too many requests. Blocked due to rate limiting. (Simulated by the " +
        "magic amount ending .29 — retry with backoff; the retry will succeed.)",
      debug_id: debugId(),
    },
  };
}

/** PayPal-shaped 500. */
export function serverError(): EmulatorResponse {
  return {
    status: 500,
    body: {
      name: "INTERNAL_SERVER_ERROR",
      message:
        "An internal server error has occurred. (Simulated by the magic " +
        "amount ending .59 — retry; the retry will succeed.)",
      debug_id: debugId(),
    },
  };
}
