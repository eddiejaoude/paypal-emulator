import "server-only";

import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { isRecord } from "@/lib/type-guards";

const DEFAULT_STUDIO_API_BASE = "http://127.0.0.1:2999/api/paypal";
const DEFAULT_DEMO_APP_URL = "http://127.0.0.1:2998";
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RATE_LIMIT_DELAY_MS = 500;
const MAX_RATE_LIMIT_DELAY_MS = 5_000;
const MAX_RATE_LIMIT_RETRIES = 1;

const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1_000;
export type PayPalCapture = {
  id: string;
  status: string;
  amount: {
    currencyCode: string;
    value: string;
  };
};

export type PayPalOrder = {
  id: string;
  status: string;
  approveUrl: string | null;
  captures: PayPalCapture[];
};

export type PayPalResult<T> =
  { ok: true; value: T } | { ok: false; message: string };

type RequestResult =
  { ok: true; value: unknown } | { ok: false; message: string };

type TokenCacheEntry = {
  token: string;
  expiresAt: number;
};

const globalForToken = globalThis as unknown as {
  __nextjsCheckoutTokenCache?: Map<string, TokenCacheEntry>;
  __nextjsCheckoutTokenRequests?: Map<string, Promise<PayPalResult<string>>>;
};

function tokenCacheKey(
  apiBase: string,
  clientId: string,
  clientSecret: string,
): string {
  const secretHash = createHash("sha256").update(clientSecret).digest("hex");
  return `${apiBase}|${clientId}|${secretHash}`;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function envValue(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

function isLoopbackHostname(hostname: string): boolean {
  const address =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  if (address === "localhost" || address === "::1") return true;
  if (isIP(address) !== 4) return false;
  return address.split(".", 1)[0] === "127";
}

function isLocalHttpUrl(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    url.username === "" &&
    url.password === "" &&
    isLoopbackHostname(url.hostname)
  );
}

function studioApiBase(): URL {
  const value = envValue("PAYPAL_API_BASE", DEFAULT_STUDIO_API_BASE);
  const url = new URL(value);

  if (!isLocalHttpUrl(url)) {
    throw new Error(
      "PAYPAL_API_BASE must use HTTP and point to a loopback Studio server without embedded credentials. Production PayPal access is not supported by this demo.",
    );
  }

  return url;
}

export function demoAppUrl(): URL {
  const value = envValue("DEMO_APP_URL", DEFAULT_DEMO_APP_URL);
  const url = new URL(value);

  if (!isLocalHttpUrl(url)) {
    throw new Error(
      "DEMO_APP_URL must use HTTP and a loopback address without embedded credentials.",
    );
  }

  return url;
}

function apiUrl(path: string): URL {
  const base = studioApiBase().toString().replace(/\/$/, "");
  return new URL(`${base}${path}`);
}
function paypalIssue(value: unknown): string | null {
  if (!isRecord(value)) return null;

  if (value.name === "INSTRUMENT_DECLINED") return value.name;
  if (!Array.isArray(value.details)) return null;

  for (const detail of value.details) {
    if (!isRecord(detail)) continue;
    const issue = nonEmptyString(detail.issue);
    if (issue) return issue;
  }

  return null;
}

function retryAfterMs(value: string | null): number {
  if (!value) return DEFAULT_RATE_LIMIT_DELAY_MS;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, MAX_RATE_LIMIT_DELAY_MS);
  }

  const retryAt = Date.parse(value);
  if (Number.isNaN(retryAt)) return DEFAULT_RATE_LIMIT_DELAY_MS;
  return Math.min(Math.max(retryAt - Date.now(), 0), MAX_RATE_LIMIT_DELAY_MS);
}

function paypalFailureMessage(response: Response, value: unknown): string {
  const errorName = isRecord(value) ? nonEmptyString(value.name) : null;
  const issue = paypalIssue(value);
  const debugId = isRecord(value) ? nonEmptyString(value.debug_id) : null;

  if (debugId) {
    console.error({
      event: "paypal_api_error",
      status: response.status,
      errorName,
      issue,
      debugId,
    });
  }

  if (issue === "INSTRUMENT_DECLINED") {
    return "PayPal declined the selected payment method. Return to the shop and start checkout again to choose another payment method.";
  }

  if (response.status === 429) {
    return "PayPal is receiving too many requests. Wait a moment, then retry this payment.";
  }

  if (response.status >= 500) {
    return "PayPal could not complete the request. Retry this payment with the same checkout reference.";
  }

  return "Studio did not accept the PayPal request. Inspect API Requests in Studio, then try again.";
}

async function requestJson(
  path: string,
  init: RequestInit,
): Promise<RequestResult> {
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;

    try {
      response = await fetch(apiUrl(path), {
        ...init,
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      const timedOut =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");

      return {
        ok: false,
        message: timedOut
          ? "Studio took too long to answer. Check that it is running on port 2999, then try again."
          : "Studio could not be reached on port 2999. Start Studio offline, then try again.",
      };
    }

    const body = await response.text();
    let value: unknown = null;

    if (body) {
      try {
        value = JSON.parse(body) as unknown;
      } catch {
        return {
          ok: false,
          message:
            "Studio returned an unreadable response. Inspect API Requests in Studio, then try again.",
        };
      }
    }

    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, retryAfterMs(response.headers.get("retry-after")));
      await promise;
      continue;
    }

    if (!response.ok) {
      return {
        ok: false,
        message: paypalFailureMessage(response, value),
      };
    }

    return { ok: true, value };
  }
}

async function exchangeAccessToken(
  clientId: string,
  clientSecret: string,
  cacheKey: string,
): Promise<PayPalResult<string>> {
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString(
    "base64",
  );
  const result = await requestJson("/v1/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!result.ok) return result;
  if (!isRecord(result.value)) {
    return {
      ok: false,
      message:
        "Studio returned an unexpected authentication response. Inspect API Requests in Studio, then try again.",
    };
  }

  const token = nonEmptyString(result.value.access_token);
  if (!token) {
    return {
      ok: false,
      message:
        "Studio returned an authentication response without a token. Inspect API Requests in Studio, then try again.",
    };
  }

  const expiresIn = result.value.expires_in;
  if (
    typeof expiresIn === "number" &&
    Number.isSafeInteger(expiresIn) &&
    expiresIn > 0
  ) {
    const ttlMs = expiresIn * 1_000 - TOKEN_EXPIRY_MARGIN_MS;
    if (ttlMs > 0) {
      const tokens = (globalForToken.__nextjsCheckoutTokenCache ??= new Map());
      tokens.set(cacheKey, { token, expiresAt: Date.now() + ttlMs });
    }
  }

  return { ok: true, value: token };
}

async function accessToken(): Promise<PayPalResult<string>> {
  const clientId = envValue("PAYPAL_CLIENT_ID", "studio-mock");
  const clientSecret = envValue("PAYPAL_CLIENT_SECRET", "studio-mock");
  const cacheKey = tokenCacheKey(
    studioApiBase().toString(),
    clientId,
    clientSecret,
  );
  const tokens = (globalForToken.__nextjsCheckoutTokenCache ??= new Map());
  const cached = tokens.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { ok: true, value: cached.token };
  }
  if (cached) tokens.delete(cacheKey);

  const requests = (globalForToken.__nextjsCheckoutTokenRequests ??= new Map());
  const pending = requests.get(cacheKey);
  if (pending) return pending;

  const request = exchangeAccessToken(clientId, clientSecret, cacheKey);
  requests.set(cacheKey, request);
  void request.then(
    () => {
      if (requests.get(cacheKey) === request) requests.delete(cacheKey);
    },
    () => {
      if (requests.get(cacheKey) === request) requests.delete(cacheKey);
    },
  );
  return request;
}

function parseOrder(value: unknown): PayPalResult<PayPalOrder> {
  if (!isRecord(value)) {
    return {
      ok: false,
      message:
        "Studio returned an unexpected order response. Inspect API Requests in Studio, then try again.",
    };
  }

  const id = nonEmptyString(value.id);
  const status = nonEmptyString(value.status);
  if (!id || !status) {
    return {
      ok: false,
      message:
        "Studio returned an incomplete order response. Inspect API Requests in Studio, then try again.",
    };
  }

  let approveUrl: string | null = null;
  if (Array.isArray(value.links)) {
    for (const link of value.links) {
      if (!isRecord(link) || link.rel !== "approve") continue;
      approveUrl = nonEmptyString(link.href);
      if (approveUrl) break;
    }
  }

  const captures: PayPalCapture[] = [];
  if (Array.isArray(value.purchase_units)) {
    for (const purchaseUnit of value.purchase_units) {
      if (!isRecord(purchaseUnit) || !isRecord(purchaseUnit.payments)) continue;
      const paymentCaptures = purchaseUnit.payments.captures;
      if (!Array.isArray(paymentCaptures)) continue;
      for (const capture of paymentCaptures) {
        if (!isRecord(capture) || !isRecord(capture.amount)) {
          return {
            ok: false,
            message:
              "Studio returned incomplete capture details. Inspect API Requests in Studio, then try again.",
          };
        }

        const captureId = nonEmptyString(capture.id);
        const captureStatus = nonEmptyString(capture.status);
        const currencyCode = nonEmptyString(capture.amount.currency_code);
        const amountValue = nonEmptyString(capture.amount.value);
        if (!captureId || !captureStatus || !currencyCode || !amountValue) {
          return {
            ok: false,
            message:
              "Studio returned incomplete capture details. Inspect API Requests in Studio, then try again.",
          };
        }

        captures.push({
          id: captureId,
          status: captureStatus,
          amount: { currencyCode, value: amountValue },
        });
      }
    }
  }

  return { ok: true, value: { id, status, approveUrl, captures } };
}

async function authorizedRequest(
  path: string,
  init: RequestInit,
): Promise<RequestResult> {
  const token = await accessToken();
  if (!token.ok) return token;

  return requestJson(path, {
    ...init,
    headers: {
      ...init.headers,
      Authorization: `Bearer ${token.value}`,
    },
  });
}

export async function createOrder(input: {
  amountMinor: number;
  currency: string;
  requestId: string;
}): Promise<PayPalResult<PayPalOrder>> {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    return { ok: false, message: "The product price is not valid." };
  }
  if (!isValidRequestId(input.requestId)) {
    return {
      ok: false,
      message: "The checkout request reference is not valid.",
    };
  }

  const appUrl = demoAppUrl();
  const result = await authorizedRequest("/v2/checkout/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "PayPal-Request-Id": input.requestId,
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: {
            currency_code: input.currency,
            value: (input.amountMinor / 100).toFixed(2),
          },
        },
      ],
      application_context: {
        return_url: new URL("/checkout/complete", appUrl).toString(),
        cancel_url: new URL("/checkout/cancel", appUrl).toString(),
      },
    }),
  });

  return result.ok ? parseOrder(result.value) : result;
}

export async function getOrder(
  orderId: string,
): Promise<PayPalResult<PayPalOrder>> {
  if (!isValidOrderId(orderId)) {
    return { ok: false, message: "The checkout reference is not valid." };
  }

  const result = await authorizedRequest(
    `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
    { method: "GET" },
  );
  return result.ok ? parseOrder(result.value) : result;
}

export async function captureOrder(
  orderId: string,
  requestId: string,
): Promise<PayPalResult<PayPalOrder>> {
  if (!isValidOrderId(orderId)) {
    return { ok: false, message: "The checkout reference is not valid." };
  }
  if (!isValidRequestId(requestId)) {
    return {
      ok: false,
      message: "The capture request reference is not valid.",
    };
  }

  const result = await authorizedRequest(
    `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PayPal-Request-Id": requestId,
      },
    },
  );
  return result.ok ? parseOrder(result.value) : result;
}

export function isValidRequestId(value: string): boolean {
  return (
    value.length > 0 && value.length <= 38 && /^[A-Za-z0-9._~-]+$/.test(value)
  );
}

export function isValidOrderId(value: string): boolean {
  return (
    value.length > 0 && value.length <= 127 && /^[A-Za-z0-9._~-]+$/.test(value)
  );
}

export function approvalUrl(order: PayPalOrder): PayPalResult<string> {
  if (!order.approveUrl) {
    return {
      ok: false,
      message:
        "Studio created the order without an approval link. Inspect API Requests in Studio, then try again.",
    };
  }

  let url: URL;
  try {
    url = new URL(order.approveUrl);
  } catch {
    return {
      ok: false,
      message: "Studio returned an approval link that is not a valid URL.",
    };
  }

  const studio = studioApiBase();
  const hasNoCredentials = url.username === "" && url.password === "";
  // Studio's emulator builds its HATEOAS links from `localhost` while this
  // demo's default base is `127.0.0.1` (both are Studio, on one machine), so
  // the check is "loopback host on Studio's port" rather than string-equal
  // origins — the latter refused the emulator's own approve link.
  const localApproval =
    hasNoCredentials && isLocalHttpUrl(url) && url.port === studio.port;
  const sandboxApproval =
    hasNoCredentials &&
    url.protocol === "https:" &&
    url.hostname === "www.sandbox.paypal.com" &&
    url.port === "";
  return localApproval || sandboxApproval
    ? { ok: true, value: url.toString() }
    : {
        ok: false,
        message:
          "Studio returned an approval link outside the expected local or sandbox hosts.",
      };
}

// One home for the signature inputs: the verification call and the route's
// rejection diagnostics must never disagree about what PayPal requires.
const WEBHOOK_SIGNATURE_SOURCES = [
  ["auth_algo", "paypal-auth-algo"],
  ["cert_url", "paypal-cert-url"],
  ["transmission_id", "paypal-transmission-id"],
  ["transmission_sig", "paypal-transmission-sig"],
  ["transmission_time", "paypal-transmission-time"],
  ["webhook_id", "PAYPAL_WEBHOOK_ID or x-studio-webhook-id"],
] as const;

type WebhookSignatureField = (typeof WEBHOOK_SIGNATURE_SOURCES)[number][0];
type WebhookSignatureSourceName = (typeof WEBHOOK_SIGNATURE_SOURCES)[number][1];

export type WebhookSignatureDiagnostics = {
  webhookIdSource: "environment" | "forwarded_header" | "missing";
  missingSignatureMetadata: WebhookSignatureSourceName[];
};

function webhookSignatureInputs(headers: Headers): {
  values: Record<WebhookSignatureField, string | null>;
  webhookIdSource: WebhookSignatureDiagnostics["webhookIdSource"];
} {
  const configuredWebhookId = process.env.PAYPAL_WEBHOOK_ID?.trim() ?? "";
  const forwardedWebhookId = headers.get("x-studio-webhook-id");

  return {
    values: {
      auth_algo: headers.get("paypal-auth-algo"),
      cert_url: headers.get("paypal-cert-url"),
      transmission_id: headers.get("paypal-transmission-id"),
      transmission_sig: headers.get("paypal-transmission-sig"),
      transmission_time: headers.get("paypal-transmission-time"),
      webhook_id: configuredWebhookId || forwardedWebhookId,
    },
    webhookIdSource: configuredWebhookId
      ? "environment"
      : forwardedWebhookId
        ? "forwarded_header"
        : "missing",
  };
}

/**
 * Names the signature inputs a delivery is missing, by header or configuration
 * name. Values stay here: a caller logs the names, never the secrets behind
 * them.
 */
export function webhookSignatureDiagnostics(
  headers: Headers,
): WebhookSignatureDiagnostics {
  const { values, webhookIdSource } = webhookSignatureInputs(headers);
  const missingSignatureMetadata: WebhookSignatureSourceName[] = [];

  for (const [field, name] of WEBHOOK_SIGNATURE_SOURCES) {
    if (!values[field]) missingSignatureMetadata.push(name);
  }

  return { webhookIdSource, missingSignatureMetadata };
}

export async function verifyWebhookDelivery(input: {
  eventJson: string;
  headers: Headers;
}): Promise<PayPalResult<true>> {
  const { values } = webhookSignatureInputs(input.headers);

  if (Object.values(values).some((value) => !value)) {
    return {
      ok: false,
      message: "Required PayPal signature headers are missing.",
    };
  }

  const result = await authorizedRequest(
    "/v1/notifications/verify-webhook-signature",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `${JSON.stringify(values).slice(
        0,
        -1,
      )},"webhook_event":${input.eventJson}}`,
    },
  );

  if (!result.ok) return result;
  if (
    !isRecord(result.value) ||
    result.value.verification_status !== "SUCCESS"
  ) {
    return { ok: false, message: "The PayPal signature was not valid." };
  }

  return { ok: true, value: true };
}
