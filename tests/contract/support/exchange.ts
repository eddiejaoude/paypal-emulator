/**
 * The one request/response shape both surfaces speak.
 *
 * A contract scenario (tests/contract/support/scenarios.ts) is written once
 * and executed twice — against PayPal's sandbox and against PayPal Emulator's own
 * emulator — so neither side may leak its transport into the scenario. What
 * crosses that line is deliberately small: a method, an API path, a body, and
 * which credential to present.
 */

/** Which side answered. Printed in every drift failure. */
export type Surface = "sandbox" | "emulator";

export type ContractMethod = "GET" | "POST" | "PATCH" | "DELETE";

/**
 * Which credential the request carries.
 *
 * The `-invalid` variants exist because a contract suite that only ever sends
 * good credentials proves the door opens and never that it stays shut
 * (CONTRIBUTING.md → "Negative tests for every gate"). `basic-invalid` keeps
 * the real client id and corrupts the secret, which is what earns PayPal's
 * `invalid_client`; `bearer-invalid` sends a syntactically plausible token
 * that was never minted.
 */
export type ContractAuth =
  "bearer" | "bearer-invalid" | "basic" | "basic-invalid" | "none";

export interface ContractRequest {
  method: ContractMethod;
  /** API path with its leading slash, e.g. "/v2/checkout/orders". */
  path: string;
  /** Default "bearer". */
  auth?: ContractAuth;
  /** JSON payload — an object, or the array a JSON-Patch endpoint takes. */
  json?: unknown;
  /** Form-encoded payload; the OAuth token exchange is the only user. */
  form?: Record<string, string>;
  /** `PayPal-Request-Id`. Sent verbatim, so a replay can reuse one. */
  requestId?: string;
  /** Extra headers, e.g. `Prefer: return=representation`. */
  headers?: Record<string, string>;
}

export interface ContractExchange {
  surface: Surface;
  method: ContractMethod;
  path: string;
  status: number;
  /** Parsed JSON, or `null` for an empty body (204). */
  body: unknown;
  /** PayPal's correlation id, from the header or the error envelope. */
  debugId: string | null;
  /** The `PayPal-Request-Id` this call carried, if any. */
  requestId: string | null;
  /**
   * The request's headers, ALREADY REDACTED by the client that sent them
   * (tests/contract/support/redact.ts) — so an exchange can be printed whole
   * and cannot hold a credential even in memory. Printed with a failure, so a
   * PayPal support ticket is self-contained: which token type was presented,
   * which `PayPal-Request-Id`, which `Prefer`.
   */
  requestHeaders: Record<string, string>;
}

/** One surface, as a scenario sees it. */
export interface ContractClient {
  readonly surface: Surface;
  send(request: ContractRequest): Promise<ContractExchange>;
}

/**
 * A contract request as wire bytes: the headers to send, and the body.
 *
 * Shared by both clients so the two surfaces are driven by the SAME encoding
 * — the accept header, the form-vs-JSON choice, the `PayPal-Request-Id` — and
 * a difference between them can only come from PayPal or the emulator, never
 * from two copies of this function drifting apart. `authorization` is the
 * only part a client decides for itself, because only it knows what a
 * credential means.
 */
export function encodeRequest(
  request: ContractRequest,
  authorization: string | null,
): { headers: Record<string, string>; body: string | undefined } {
  const headers: Record<string, string> = { accept: "application/json" };
  if (authorization !== null) headers.authorization = authorization;
  if (request.requestId) headers["paypal-request-id"] = request.requestId;

  let body: string | undefined;
  if (request.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(request.form).toString();
  } else if (request.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(request.json);
  }

  // Last, so a step can override anything above (`prefer`, a content type).
  Object.assign(headers, request.headers ?? {});
  return { headers, body };
}

/**
 * A response body as a scenario sees it: parsed JSON, `null` for an empty
 * body (a 204), and the RAW TEXT when it is neither — a non-JSON body is a
 * contract violation in itself, and the assertion has to be able to say what
 * arrived instead.
 */
export function parseBody(rawText: string): unknown {
  if (rawText === "") return null;
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return rawText;
  }
}

/**
 * PayPal's correlation id for one response — the value a support ticket (or
 * an emulator bug report) has to quote.
 *
 * Two places carry it and neither is reliable alone: the `paypal-debug-id`
 * response header (the name lib/paypal-http.ts reads) is present on sandbox
 * responses but not on the emulator's, and the `debug_id` field is present on
 * an error envelope but not on a success. Header first, because on a sandbox
 * error the two agree and the header is the one PayPal's own support tooling
 * indexes.
 */
export function extractDebugId(
  headers: Headers | Record<string, string>,
  body: unknown,
): string | null {
  const header =
    headers instanceof Headers
      ? headers.get("paypal-debug-id")
      : (headers["paypal-debug-id"] ?? null);
  if (header !== null && header !== "") return header;
  if (typeof body === "object" && body !== null && "debug_id" in body) {
    const id: unknown = body.debug_id;
    if (typeof id === "string" && id !== "") return id;
  }
  return null;
}

/**
 * `GET /v2/checkout/orders/ORD-1 [sandbox] debug id 8a4f…` — the prefix every
 * assertion failure and every drift line starts with, so a message names the
 * call and the surface without the reader guessing.
 */
export function describeExchange(exchange: ContractExchange): string {
  return (
    `${exchange.method} ${exchange.path} [${exchange.surface}] ` +
    `→ ${exchange.status}` +
    (exchange.debugId ? ` (paypal debug id ${exchange.debugId})` : "") +
    (exchange.requestId ? ` (PayPal-Request-Id ${exchange.requestId})` : "")
  );
}
