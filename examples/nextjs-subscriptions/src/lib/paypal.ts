import "server-only";

import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { isRecord } from "@/lib/type-guards";

const DEFAULT_PAYPAL_API_BASE = "http://127.0.0.1:2999/api/paypal";
const DEFAULT_DEMO_APP_URL = "http://127.0.0.1:2996";
const DEFAULT_CREDENTIAL = "paypal-emulator-mock";
const SANDBOX_APPROVAL_HOSTNAME = "www.sandbox.paypal.com";
const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1_000;

export type Money = {
  currencyCode: string;
  value: string;
};

/**
 * Why a call did not succeed. `status` is null when nothing answered at all.
 * `issue` is PayPal's machine-readable reason, the first `details[].issue`
 * (`ZERO_OUTSTANDING_BALANCE`), or the error `name` when PayPal sent no
 * detail. Callers turn the ones they expect into their own words; `message`
 * is the sentence for everything else.
 */
export type PayPalFailure = {
  ok: false;
  message: string;
  status: number | null;
  issue: string | null;
};

export type PayPalResult<T> = { ok: true; value: T } | PayPalFailure;

export type Subscription = {
  id: string;
  status: string;
  planId: string | null;
  approveUrl: string | null;
  nextBillingTime: string | null;
  outstandingBalance: Money | null;
  statusChangeNote: string | null;
};

type TokenCacheEntry = {
  token: string;
  expiresAt: number;
};

const globalForToken = globalThis as unknown as {
  __nextjsSubscriptionsTokenCache?: Map<string, TokenCacheEntry>;
};

function envValue(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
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

/**
 * The API this app talks to: PayPal Emulator's recording proxy, and nothing
 * else. It has to be a loopback HTTP server, so no setting can point the
 * example at production PayPal.
 */
export function paypalApiBase(): URL {
  const value = envValue("PAYPAL_API_BASE", DEFAULT_PAYPAL_API_BASE);
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !isLocalHttpUrl(url)) {
    throw new Error(
      "PAYPAL_API_BASE must use HTTP and point to a loopback PayPal Emulator server without embedded credentials. This example does not call PayPal directly.",
    );
  }
  return url;
}

/** A page of PayPal Emulator's dashboard, on the origin the API base names. */
export function paypalEmulatorPageUrl(path: string): string {
  return new URL(path, paypalApiBase().origin).toString();
}

export function demoAppUrl(): URL {
  const value = envValue("DEMO_APP_URL", DEFAULT_DEMO_APP_URL);
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !isLocalHttpUrl(url)) {
    throw new Error(
      "DEMO_APP_URL must use HTTP and a loopback address without embedded credentials.",
    );
  }
  return url;
}

export function isValidRequestId(value: string): boolean {
  return (
    value.length > 0 && value.length <= 38 && /^[A-Za-z0-9._~-]+$/.test(value)
  );
}

/** Plan and subscription ids are letters, digits, `-` and `_`: `P-…`, `I-…`. */
export function isValidPayPalId(value: string): boolean {
  return (
    value.length > 0 && value.length <= 64 && /^[A-Za-z0-9_-]+$/.test(value)
  );
}

/**
 * PayPal Emulator's marker for its own bundled examples. The recording proxy
 * stores it and leaves these calls out of what it counts as the developer's
 * own app (the Overview's Connect your app step and Health's API card),
 * because an example running is not proof that the reader's app is wired up.
 * Delete it when copying this file into a real integration, whose calls are
 * exactly the ones PayPal Emulator should count.
 */
const PAYPAL_EMULATOR_ORIGIN_HEADER = "x-paypal-emulator-origin";
const PAYPAL_EMULATOR_ORIGIN = "example-store";

function firstIssue(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (Array.isArray(value.details)) {
    for (const detail of value.details) {
      if (!isRecord(detail)) continue;
      const issue = nonEmptyString(detail.issue);
      if (issue) return issue;
    }
  }
  return nonEmptyString(value.name);
}

function failureMessage(status: number): string {
  if (status === 401) {
    return "PayPal Emulator refused this app's credentials. Check PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET, or leave both blank to use the emulator's documented pair, then try again.";
  }
  if (status === 429) {
    return "PayPal Emulator is receiving too many requests. Wait a moment, then try again.";
  }
  if (status >= 500) {
    return "PayPal Emulator could not complete the request. Try again, and open API Requests in PayPal Emulator if it keeps failing.";
  }
  return "PayPal Emulator did not accept the request. Open API Requests in PayPal Emulator to see its answer, then try again.";
}

/**
 * One call to PayPal Emulator. `requestId` is the caller's correlation id: it
 * is logged with every failure, and the caller sends it as
 * `PayPal-Request-Id` where the call has to be idempotent.
 */
async function requestJson(
  requestId: string,
  path: string,
  init: RequestInit,
): Promise<PayPalResult<unknown>> {
  const url = new URL(
    `${paypalApiBase().toString().replace(/\/$/, "")}${path}`,
  );
  const headers = new Headers(init.headers);
  headers.set(PAYPAL_EMULATOR_ORIGIN_HEADER, PAYPAL_EMULATOR_ORIGIN);

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    console.error({
      event: "paypal_request_failed",
      requestId,
      path,
      address: url.host,
      timedOut,
      error,
    });
    return {
      ok: false,
      status: null,
      issue: null,
      message: timedOut
        ? `PayPal Emulator took too long to answer at ${url.host}, the address PAYPAL_API_BASE resolves to. Check that PayPal Emulator is running there, then try again.`
        : `PayPal Emulator could not be reached at ${url.host}, the address PAYPAL_API_BASE resolves to. Start PayPal Emulator there, or point PAYPAL_API_BASE at the one you are running, then try again.`,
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
        status: response.status,
        issue: null,
        message:
          "PayPal Emulator returned an unreadable response. Open API Requests in PayPal Emulator to see it, then try again.",
      };
    }
  }

  if (!response.ok) {
    const issue = firstIssue(value);
    console.error({
      event: "paypal_api_error",
      requestId,
      path,
      status: response.status,
      issue,
      debugId: isRecord(value) ? nonEmptyString(value.debug_id) : null,
    });
    return {
      ok: false,
      status: response.status,
      issue,
      message: failureMessage(response.status),
    };
  }

  return { ok: true, value };
}

function tokenCacheKey(clientId: string, clientSecret: string): string {
  const secretHash = createHash("sha256").update(clientSecret).digest("hex");
  return `${paypalApiBase().toString()}|${clientId}|${secretHash}`;
}

async function accessToken(requestId: string): Promise<PayPalResult<string>> {
  const clientId = envValue("PAYPAL_CLIENT_ID", DEFAULT_CREDENTIAL);
  const clientSecret = envValue("PAYPAL_CLIENT_SECRET", DEFAULT_CREDENTIAL);
  const cacheKey = tokenCacheKey(clientId, clientSecret);
  const tokens = (globalForToken.__nextjsSubscriptionsTokenCache ??= new Map());
  const cached = tokens.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { ok: true, value: cached.token };
  }

  const encoded = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const result = await requestJson(requestId, "/v1/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${encoded}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!result.ok) return result;

  const token = isRecord(result.value)
    ? nonEmptyString(result.value.access_token)
    : null;
  if (!token || !isRecord(result.value)) {
    return {
      ok: false,
      status: null,
      issue: null,
      message:
        "PayPal Emulator answered the token request without a token. Open API Requests in PayPal Emulator to see its answer.",
    };
  }

  const expiresIn = result.value.expires_in;
  if (
    typeof expiresIn === "number" &&
    Number.isSafeInteger(expiresIn) &&
    expiresIn * 1_000 > TOKEN_EXPIRY_MARGIN_MS
  ) {
    tokens.set(cacheKey, {
      token,
      expiresAt: Date.now() + expiresIn * 1_000 - TOKEN_EXPIRY_MARGIN_MS,
    });
  }
  return { ok: true, value: token };
}

async function authorizedRequest(
  requestId: string,
  path: string,
  init: RequestInit,
): Promise<PayPalResult<unknown>> {
  const token = await accessToken(requestId);
  if (!token.ok) return token;

  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token.value}`);
  return requestJson(requestId, path, { ...init, headers });
}

function unexpected(what: string): PayPalFailure {
  return {
    ok: false,
    status: null,
    issue: null,
    message: `PayPal Emulator returned ${what} this app could not read. Open API Requests in PayPal Emulator to see it.`,
  };
}

export function parseMoney(value: unknown): Money | null {
  if (!isRecord(value)) return null;
  const currencyCode = nonEmptyString(value.currency_code);
  const amount = nonEmptyString(value.value);
  return currencyCode && amount ? { currencyCode, value: amount } : null;
}

export function parseSubscription(value: unknown): Subscription | null {
  if (!isRecord(value)) return null;
  const id = nonEmptyString(value.id);
  const status = nonEmptyString(value.status);
  if (!id || !status) return null;

  let approveUrl: string | null = null;
  if (Array.isArray(value.links)) {
    for (const link of value.links) {
      if (isRecord(link) && link.rel === "approve") {
        approveUrl = nonEmptyString(link.href);
        if (approveUrl) break;
      }
    }
  }

  const billingInfo = isRecord(value.billing_info) ? value.billing_info : {};
  return {
    id,
    status,
    planId: nonEmptyString(value.plan_id),
    approveUrl,
    nextBillingTime: nonEmptyString(billingInfo.next_billing_time),
    outstandingBalance: parseMoney(billingInfo.outstanding_balance),
    statusChangeNote: nonEmptyString(value.status_change_note),
  };
}

/** `GET /v1/billing/plans/{id}`: the raw plan, read by src/lib/plan.ts. */
export async function getPlan(
  planId: string,
  requestId: string,
): Promise<PayPalResult<unknown>> {
  return authorizedRequest(
    requestId,
    `/v1/billing/plans/${encodeURIComponent(planId)}`,
    { method: "GET" },
  );
}

/**
 * `POST /v1/billing/subscriptions`. The buyer comes back to `return_url` or
 * `cancel_url` with `subscription_id` in the query, which is how PayPal names
 * the subscription on the way back.
 */
export async function createSubscription(input: {
  planId: string;
  requestId: string;
}): Promise<PayPalResult<Subscription>> {
  const appUrl = demoAppUrl();
  const result = await authorizedRequest(
    input.requestId,
    "/v1/billing/subscriptions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PayPal-Request-Id": input.requestId,
      },
      body: JSON.stringify({
        plan_id: input.planId,
        application_context: {
          brand_name: "Acme Pro",
          shipping_preference: "NO_SHIPPING",
          user_action: "SUBSCRIBE_NOW",
          return_url: new URL("/subscribe/return", appUrl).toString(),
          cancel_url: new URL("/subscribe/cancel", appUrl).toString(),
        },
      }),
    },
  );
  if (!result.ok) return result;
  const subscription = parseSubscription(result.value);
  return subscription
    ? { ok: true, value: subscription }
    : unexpected("a subscription");
}

export async function getSubscription(
  subscriptionId: string,
  requestId: string,
): Promise<PayPalResult<Subscription>> {
  const result = await authorizedRequest(
    requestId,
    `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`,
    { method: "GET" },
  );
  if (!result.ok) return result;
  const subscription = parseSubscription(result.value);
  return subscription
    ? { ok: true, value: subscription }
    : unexpected("a subscription");
}

/** `POST /v1/billing/subscriptions/{id}/cancel`: `204` when PayPal accepts it. */
export async function cancelSubscription(
  subscriptionId: string,
  requestId: string,
): Promise<PayPalResult<true>> {
  const result = await authorizedRequest(
    requestId,
    `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PayPal-Request-Id": requestId,
      },
      body: JSON.stringify({
        reason: "Canceled by the customer from the account page",
      }),
    },
  );
  return result.ok ? { ok: true, value: true } : result;
}

/**
 * `POST /v1/billing/subscriptions/{id}/activate`: resume billing on a
 * `SUSPENDED` subscription. PayPal answers `204` and delivers
 * `BILLING.SUBSCRIPTION.ACTIVATED`. Collecting the balance does not do this
 * on its own: a suspended subscription is never billed again until it is
 * activated.
 */
export async function activateSubscription(
  subscriptionId: string,
  requestId: string,
): Promise<PayPalResult<true>> {
  const result = await authorizedRequest(
    requestId,
    `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/activate`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PayPal-Request-Id": requestId,
      },
      body: JSON.stringify({
        reason: "Outstanding balance paid from the account page",
      }),
    },
  );
  return result.ok ? { ok: true, value: true } : result;
}

/**
 * `POST /v1/billing/subscriptions/{id}/capture`: collect what a failed cycle
 * left as `billing_info.outstanding_balance`. PayPal answers `202` with no
 * body, and the money arrives later as `PAYMENT.SALE.COMPLETED`.
 */
export async function captureOutstandingBalance(input: {
  subscriptionId: string;
  amount: Money;
  requestId: string;
}): Promise<PayPalResult<true>> {
  const result = await authorizedRequest(
    input.requestId,
    `/v1/billing/subscriptions/${encodeURIComponent(input.subscriptionId)}/capture`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PayPal-Request-Id": input.requestId,
      },
      body: JSON.stringify({
        note: "Collecting the outstanding balance",
        capture_type: "OUTSTANDING_BALANCE",
        amount: {
          currency_code: input.amount.currencyCode,
          value: input.amount.value,
        },
      }),
    },
  );
  return result.ok ? { ok: true, value: true } : result;
}

/**
 * The approve link, checked before the buyer is sent to it: a loopback HTTP
 * host on PayPal Emulator's own port, or PayPal's sandbox approval host when
 * PayPal Emulator is proxying to the sandbox. Anything else is refused rather
 * than followed, because the link came from a response this app did not
 * write. PayPal Emulator builds its links from `localhost` while the default
 * base is `127.0.0.1`, so the test is "loopback on that port", not equal
 * origins.
 */
export function approvalUrl(subscription: Subscription): PayPalResult<string> {
  if (!subscription.approveUrl) {
    return {
      ok: false,
      status: null,
      issue: null,
      message:
        "PayPal Emulator created the subscription without an approval link. Open API Requests in PayPal Emulator to see the response.",
    };
  }
  const url = URL.canParse(subscription.approveUrl)
    ? new URL(subscription.approveUrl)
    : null;
  const local =
    url !== null && isLocalHttpUrl(url) && url.port === paypalApiBase().port;
  const sandbox =
    url !== null &&
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.hostname === SANDBOX_APPROVAL_HOSTNAME &&
    url.port === "";

  return url && (local || sandbox)
    ? { ok: true, value: url.toString() }
    : {
        ok: false,
        status: null,
        issue: null,
        message:
          "PayPal Emulator returned an approval link outside PayPal Emulator and PayPal's sandbox, so this app did not follow it.",
      };
}

// One home for the signature inputs: the verification call and the route's
// rejection log must never disagree about what PayPal requires.
const WEBHOOK_SIGNATURE_SOURCES = [
  ["auth_algo", "paypal-auth-algo"],
  ["cert_url", "paypal-cert-url"],
  ["transmission_id", "paypal-transmission-id"],
  ["transmission_sig", "paypal-transmission-sig"],
  ["transmission_time", "paypal-transmission-time"],
  ["webhook_id", "PAYPAL_WEBHOOK_ID or x-paypal-emulator-webhook-id"],
] as const;

type WebhookSignatureField = (typeof WEBHOOK_SIGNATURE_SOURCES)[number][0];
type WebhookSignatureSourceName = (typeof WEBHOOK_SIGNATURE_SOURCES)[number][1];

/**
 * The webhook id is `PAYPAL_WEBHOOK_ID` when it is set, which is PayPal's own
 * model, and otherwise the `x-paypal-emulator-webhook-id` header PayPal
 * Emulator states on every delivery it forwards. The id is inside the
 * signature, so a changed header only makes verification fail.
 */
function webhookSignatureInputs(
  headers: Headers,
): Record<WebhookSignatureField, string | null> {
  const configuredWebhookId = process.env.PAYPAL_WEBHOOK_ID?.trim() ?? "";
  return {
    auth_algo: headers.get("paypal-auth-algo"),
    cert_url: headers.get("paypal-cert-url"),
    transmission_id: headers.get("paypal-transmission-id"),
    transmission_sig: headers.get("paypal-transmission-sig"),
    transmission_time: headers.get("paypal-transmission-time"),
    webhook_id:
      configuredWebhookId || headers.get("x-paypal-emulator-webhook-id"),
  };
}

/** The signature inputs a delivery lacks, by name. Values are never logged. */
export function missingSignatureMetadata(
  headers: Headers,
): WebhookSignatureSourceName[] {
  const values = webhookSignatureInputs(headers);
  return WEBHOOK_SIGNATURE_SOURCES.filter(([field]) => !values[field]).map(
    ([, name]) => name,
  );
}

/**
 * What verification decided. `401` is the app's own verdict: the delivery
 * lacks the signature inputs, or PayPal answered that the signature is not
 * valid. `503` means nothing was verified at all (PayPal Emulator could not
 * be reached, refused the token, or failed the call), so PayPal's retry is
 * for the right reason and the delivery is not logged as a forgery.
 */
export type WebhookVerification =
  { ok: true } | { ok: false; status: 401 | 503; message: string };

/**
 * `POST /v1/notifications/verify-webhook-signature`, with the raw body as
 * `webhook_event`. The body is spliced in as received rather than parsed and
 * re-serialized, because the signature covers the exact bytes PayPal sent.
 */
export async function verifyWebhookSignature(input: {
  eventJson: string;
  headers: Headers;
  requestId: string;
}): Promise<WebhookVerification> {
  const values = webhookSignatureInputs(input.headers);
  if (Object.values(values).some((value) => !value)) {
    return {
      ok: false,
      status: 401,
      message: "Required PayPal signature headers are missing.",
    };
  }

  const result = await authorizedRequest(
    input.requestId,
    "/v1/notifications/verify-webhook-signature",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `${JSON.stringify(values).slice(0, -1)},"webhook_event":${input.eventJson}}`,
    },
  );
  if (!result.ok) {
    return { ok: false, status: 503, message: result.message };
  }
  return isRecord(result.value) &&
    result.value.verification_status === "SUCCESS"
    ? { ok: true }
    : {
        ok: false,
        status: 401,
        message: "The PayPal signature was not valid.",
      };
}
