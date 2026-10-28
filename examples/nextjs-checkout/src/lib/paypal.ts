import "server-only";

import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { isRecord } from "@/lib/type-guards";

const DEFAULT_PAYPAL_EMULATOR_API_BASE = "http://127.0.0.1:2999/api/paypal";
const SANDBOX_API_BASE = "https://api-m.sandbox.paypal.com";
const SANDBOX_APPROVAL_HOSTNAME = "www.sandbox.paypal.com";
const SANDBOX_DASHBOARD_URL = "https://developer.paypal.com/dashboard";
const DEFAULT_DEMO_APP_URL = "http://127.0.0.1:2998";
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RATE_LIMIT_DELAY_MS = 500;
const MAX_RATE_LIMIT_DELAY_MS = 5_000;
const MAX_RATE_LIMIT_RETRIES = 1;

const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1_000;

// The allow-list is the type: two targets, and a third cannot be named. The
// page selects between them, the webhook route derives one per delivery.
export const CHECKOUT_TARGETS = ["paypalEmulator", "sandbox"] as const;

export type CheckoutTarget = (typeof CHECKOUT_TARGETS)[number];

export const DEFAULT_CHECKOUT_TARGET: CheckoutTarget = "paypalEmulator";

/**
 * Why a request never produced a response. The address is the host the demo
 * really dialed, because copy naming a fixed port sends a developer to
 * inspect a port nothing was ever sent to.
 */
export type CheckoutRequestFailure = {
  address: string;
  timedOut: boolean;
};

export type CheckoutTargetCopy = {
  /** The target as a sentence subject: "PayPal Emulator returned ...". */
  name: string;
  /** The target as a control label and a status line. */
  label: string;
  activeNote: string;
  checkoutNote: string;
  /** The storefront's "behind this checkout" explanation of this target. */
  storyTitle: string;
  storySteps: readonly [string, string, string];
  /** Names the other target and where to switch to it. */
  otherTarget: string;
  dashboardLabel: string;
  inspect: string;
  rejected: string;
  captured: string;
  approvalHosts: string;
  /** Reachability copy, told the address the request was really sent to. */
  requestFailed: (failure: CheckoutRequestFailure) => string;
};

export const CHECKOUT_TARGET_COPY: Record<CheckoutTarget, CheckoutTargetCopy> =
  {
    paypalEmulator: {
      name: "PayPal Emulator",
      label: "PayPal Emulator recording proxy",
      activeNote:
        "Orders, captures, and webhook verification run through PayPal Emulator's recording proxy on this machine.",
      checkoutNote:
        "Runs through PayPal Emulator on your machine. No live payment is made.",
      storyTitle: "A separate app, connected locally",
      storySteps: [
        "This shop creates an order through PayPal Emulator's recording proxy on this machine.",
        "PayPal Emulator answers with an approval page: its own local one offline, or PayPal's while it proxies to the sandbox.",
        "Capture goes through PayPal Emulator, which records the payment and forwards the signed webhook to this app's webhook route.",
      ],
      otherTarget:
        "Switch the target at the top of the page to run the same flow against PayPal's sandbox API instead, using your own sandbox credentials.",
      dashboardLabel: "Open API Requests in PayPal Emulator",
      inspect: "Inspect API Requests in PayPal Emulator, then try again.",
      rejected:
        "PayPal Emulator did not accept the PayPal request. Inspect API Requests in PayPal Emulator, then try again.",
      captured:
        "The capture completed through PayPal Emulator. Open PayPal Emulator to inspect the order request, payment, and forwarded webhook.",
      approvalHosts: "the expected local or sandbox hosts",
      requestFailed: ({ address, timedOut }) =>
        timedOut
          ? `PayPal Emulator took too long to answer at ${address}, the address PAYPAL_API_BASE resolves to. Check that PayPal Emulator is running there, or point PAYPAL_API_BASE at the PayPal Emulator you are running, then try again.`
          : `PayPal Emulator could not be reached at ${address}, the address PAYPAL_API_BASE resolves to. Start PayPal Emulator offline there, or point PAYPAL_API_BASE at the PayPal Emulator you are running, then try again.`,
    },
    sandbox: {
      name: "PayPal sandbox",
      label: "PayPal sandbox",
      activeNote:
        "Orders and captures run against PayPal's sandbox API. PayPal delivers webhooks to a public URL, so a delivery reaches this app through a tunnel: PayPal Emulator's, or one you run yourself.",
      checkoutNote:
        "Runs against PayPal's sandbox API with your sandbox credentials. No live payment is made.",
      storyTitle: "The same app, against real sandbox",
      storySteps: [
        "This shop creates an order against PayPal's sandbox Orders v2 API.",
        "PayPal hosts the buyer approval page, and the buyer signs in with a sandbox account.",
        "Capture is a server call to PayPal. PayPal then delivers the signed webhook to the public URL registered for your app, so it reaches this app's webhook route through PayPal Emulator's tunnel, or through one you run yourself.",
      ],
      otherTarget:
        "Switch the target at the top of the page back to PayPal Emulator to run the same flow through the recording proxy on your machine, against its offline emulator or proxied to the sandbox.",
      dashboardLabel: "Open the PayPal developer dashboard",
      inspect:
        "Check the order in the PayPal developer dashboard, then try again.",
      rejected:
        "PayPal did not accept the request. Check the order in the PayPal developer dashboard, then try again.",
      captured:
        "The capture completed against PayPal's sandbox. Open the PayPal developer dashboard to inspect the order and payment.",
      approvalHosts: "PayPal's sandbox approval host",
      requestFailed: ({ timedOut }) =>
        timedOut
          ? "PayPal's sandbox API took too long to answer. Try this payment again with the same checkout reference."
          : "PayPal's sandbox API could not be reached. Check this machine's network connection, then try again.",
    },
  };

export function parseCheckoutTarget(value: unknown): CheckoutTarget | null {
  return CHECKOUT_TARGETS.find((target) => target === value) ?? null;
}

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

type Credentials = {
  clientId: string;
  clientSecret: string;
};

type PendingTokenExchange = {
  request: Promise<PayPalResult<string>>;
  requestId: string;
};

const globalForToken = globalThis as unknown as {
  __nextjsCheckoutTokenCache?: Map<string, TokenCacheEntry>;
  __nextjsCheckoutTokenRequests?: Map<string, PendingTokenExchange>;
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

/**
 * Resolves the API the demo talks to. Sandbox is a constant because the
 * selector, not an address, chooses it; PayPal Emulator stays configurable but has to
 * be a loopback HTTP server, so production PayPal cannot be reached either way.
 */
export function checkoutApiBase(target: CheckoutTarget): URL {
  if (target === "sandbox") return new URL(SANDBOX_API_BASE);

  // A value that is not a URL at all gets the same answer as one that is the
  // wrong URL: `new URL` alone would raise "Invalid URL", which names neither
  // the variable at fault nor what a valid one looks like.
  const value = envValue("PAYPAL_API_BASE", DEFAULT_PAYPAL_EMULATOR_API_BASE);
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !isLocalHttpUrl(url)) {
    throw new Error(
      "PAYPAL_API_BASE must use HTTP and point to a loopback PayPal Emulator server without embedded credentials. The demo reaches PayPal through its sandbox target only, and production PayPal is not supported.",
    );
  }

  return url;
}

/**
 * Where a developer inspects what just happened. PayPal Emulator's dashboard shares
 * the origin of its API base, so an overridden PAYPAL_API_BASE still links to
 * the PayPal Emulator the demo is actually talking to rather than to the default port.
 */
export function checkoutDashboardUrl(target: CheckoutTarget): string {
  return target === "sandbox"
    ? SANDBOX_DASHBOARD_URL
    : new URL("/dashboard/requests", checkoutApiBase(target).origin).toString();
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

function apiUrl(target: CheckoutTarget, path: string): URL {
  const base = checkoutApiBase(target).toString().replace(/\/$/, "");
  return new URL(`${base}${path}`);
}

/**
 * PayPal Emulator's marker for its own bundled store. PayPal Emulator's recording proxy stores
 * it and leaves these calls out of what it counts as the developer's own app
 * (the Overview's Connect your app step and Health's API card), because a
 * demo checkout is not proof that the reader's app is wired up. Sent to
 * PayPal Emulator only: PayPal's sandbox is never told. Delete it when copying this
 * file into a real integration, whose calls are exactly the ones PayPal Emulator
 * should count.
 */
const PAYPAL_EMULATOR_ORIGIN_HEADER = "x-paypal-emulator-origin";
const PAYPAL_EMULATOR_ORIGIN = "example-store";

function requestHeaders(
  target: CheckoutTarget,
  headers: HeadersInit | undefined,
): Headers {
  const merged = new Headers(headers);
  if (target === "paypalEmulator")
    merged.set(PAYPAL_EMULATOR_ORIGIN_HEADER, PAYPAL_EMULATOR_ORIGIN);
  return merged;
}

/**
 * PayPal Emulator answers for the emulator's documented pair, so the offline demo needs
 * no environment file. The sandbox answers for nobody, so it fails closed and
 * names the variable that is missing.
 */
function credentials(target: CheckoutTarget): PayPalResult<Credentials> {
  if (target === "paypalEmulator") {
    return {
      ok: true,
      value: {
        clientId: envValue("PAYPAL_CLIENT_ID", "paypal-emulator-mock"),
        clientSecret: envValue("PAYPAL_CLIENT_SECRET", "paypal-emulator-mock"),
      },
    };
  }

  const clientId = process.env.PAYPAL_CLIENT_ID?.trim() ?? "";
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET?.trim() ?? "";
  const missing: string[] = [];
  if (!clientId) missing.push("PAYPAL_CLIENT_ID");
  if (!clientSecret) missing.push("PAYPAL_CLIENT_SECRET");

  if (missing.length > 0) {
    return {
      ok: false,
      message: `PayPal sandbox needs your own sandbox credentials. Set ${missing.join(
        " and ",
      )} in .env.local, restart the demo, then try again. Switch back to PayPal Emulator to run the demo offline.`,
    };
  }

  return { ok: true, value: { clientId, clientSecret } };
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

/**
 * `requestId` is the caller's correlation id, passed down explicitly rather
 * than read from module scope, so two requests in flight at once can never
 * log each other's id. It is the field name the webhook route logs too.
 * `target` and `path` match `paypal_request_failed`: they name which call
 * failed, and an order lookup's path carries the order id its page was given.
 */
function paypalFailureMessage(
  target: CheckoutTarget,
  requestId: string,
  path: string,
  response: Response,
  value: unknown,
): string {
  const errorName = isRecord(value) ? nonEmptyString(value.name) : null;
  const issue = paypalIssue(value);
  const debugId = isRecord(value) ? nonEmptyString(value.debug_id) : null;

  if (debugId) {
    console.error({
      event: "paypal_api_error",
      requestId,
      target,
      path,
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

  return CHECKOUT_TARGET_COPY[target].rejected;
}

async function requestJson(
  target: CheckoutTarget,
  requestId: string,
  path: string,
  init: RequestInit,
): Promise<RequestResult> {
  const copy = CHECKOUT_TARGET_COPY[target];
  // Resolved once, outside the loop: a retry dials the same address, and the
  // failure copy has to name the address the request really went to. `host` is
  // the hostname and port and nothing else, so no credential, path, or query
  // string can reach the sentence a buyer reads.
  const url = apiUrl(target, path);

  for (let attempt = 0; ; attempt += 1) {
    let response: Response;

    try {
      response = await fetch(url, {
        ...init,
        headers: requestHeaders(target, init.headers),
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      const failure: CheckoutRequestFailure = {
        address: url.host,
        timedOut:
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError"),
      };

      // The returned sentence is the buyer's half. This is the other half:
      // without it the reason the socket failed leaves no trace anywhere,
      // and the error keeps its cause because it is logged whole.
      console.error({
        event: "paypal_request_failed",
        requestId,
        target,
        path,
        ...failure,
        error,
      });

      return { ok: false, message: copy.requestFailed(failure) };
    }

    const body = await response.text();
    let value: unknown = null;

    if (body) {
      try {
        value = JSON.parse(body) as unknown;
      } catch {
        return {
          ok: false,
          message: `${copy.name} returned an unreadable response. ${copy.inspect}`,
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
        message: paypalFailureMessage(target, requestId, path, response, value),
      };
    }

    return { ok: true, value };
  }
}

async function exchangeAccessToken(
  target: CheckoutTarget,
  requestId: string,
  { clientId, clientSecret }: Credentials,
  cacheKey: string,
): Promise<PayPalResult<string>> {
  const copy = CHECKOUT_TARGET_COPY[target];
  const encoded = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const result = await requestJson(target, requestId, "/v1/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${encoded}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!result.ok) return result;
  if (!isRecord(result.value)) {
    return {
      ok: false,
      message: `${copy.name} returned an unexpected authentication response. ${copy.inspect}`,
    };
  }

  const token = nonEmptyString(result.value.access_token);
  if (!token) {
    return {
      ok: false,
      message: `${copy.name} returned an authentication response without a token. ${copy.inspect}`,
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

async function accessToken(
  target: CheckoutTarget,
  requestId: string,
): Promise<PayPalResult<string>> {
  const identity = credentials(target);
  if (!identity.ok) return identity;

  // The base is part of the key, so a token minted by PayPal Emulator can never be
  // presented to PayPal, or the other way round.
  const cacheKey = tokenCacheKey(
    checkoutApiBase(target).toString(),
    identity.value.clientId,
    identity.value.clientSecret,
  );
  const tokens = (globalForToken.__nextjsCheckoutTokenCache ??= new Map());
  const cached = tokens.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { ok: true, value: cached.token };
  }
  if (cached) tokens.delete(cacheKey);

  // A request that joins a pending exchange shares its outcome, so a failed
  // exchange is logged once, under the id of the request that started it. The
  // joiner logs one line about the join, not the PayPal call, so searching its
  // own id leads to the starter's id and the error logged under it.
  const requests = (globalForToken.__nextjsCheckoutTokenRequests ??= new Map());
  const pending = requests.get(cacheKey);
  if (pending) {
    const result = await pending.request;
    if (!result.ok) {
      console.warn({
        event: "paypal_token_exchange_shared",
        requestId,
        sharedWith: pending.requestId,
        target,
      });
    }
    return result;
  }

  const request = exchangeAccessToken(
    target,
    requestId,
    identity.value,
    cacheKey,
  );
  const exchange = { request, requestId };
  requests.set(cacheKey, exchange);
  void request.then(
    () => {
      if (requests.get(cacheKey) === exchange) requests.delete(cacheKey);
    },
    () => {
      if (requests.get(cacheKey) === exchange) requests.delete(cacheKey);
    },
  );
  return request;
}

function parseOrder(
  target: CheckoutTarget,
  value: unknown,
): PayPalResult<PayPalOrder> {
  const copy = CHECKOUT_TARGET_COPY[target];

  if (!isRecord(value)) {
    return {
      ok: false,
      message: `${copy.name} returned an unexpected order response. ${copy.inspect}`,
    };
  }

  const id = nonEmptyString(value.id);
  const status = nonEmptyString(value.status);
  if (!id || !status) {
    return {
      ok: false,
      message: `${copy.name} returned an incomplete order response. ${copy.inspect}`,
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
            message: `${copy.name} returned incomplete capture details. ${copy.inspect}`,
          };
        }

        const captureId = nonEmptyString(capture.id);
        const captureStatus = nonEmptyString(capture.status);
        const currencyCode = nonEmptyString(capture.amount.currency_code);
        const amountValue = nonEmptyString(capture.amount.value);
        if (!captureId || !captureStatus || !currencyCode || !amountValue) {
          return {
            ok: false,
            message: `${copy.name} returned incomplete capture details. ${copy.inspect}`,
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
  target: CheckoutTarget,
  requestId: string,
  path: string,
  init: RequestInit,
): Promise<RequestResult> {
  const token = await accessToken(target, requestId);
  if (!token.ok) return token;

  return requestJson(target, requestId, path, {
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
  target: CheckoutTarget;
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
  // The idempotency key doubles as the correlation id: a retry with the same
  // key is the same operation, so its log lines belong together.
  const result = await authorizedRequest(
    input.target,
    input.requestId,
    "/v2/checkout/orders",
    {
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
    },
  );

  return result.ok ? parseOrder(input.target, result.value) : result;
}

/**
 * `requestId` only correlates this read's log lines: a GET is safe to repeat,
 * so it is not sent to PayPal as an idempotency key.
 */
export async function getOrder(
  orderId: string,
  requestId: string,
  target: CheckoutTarget,
): Promise<PayPalResult<PayPalOrder>> {
  if (!isValidOrderId(orderId)) {
    return { ok: false, message: "The checkout reference is not valid." };
  }

  const result = await authorizedRequest(
    target,
    requestId,
    `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
    { method: "GET" },
  );
  return result.ok ? parseOrder(target, result.value) : result;
}

export async function captureOrder(
  orderId: string,
  requestId: string,
  target: CheckoutTarget,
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
    target,
    requestId,
    `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PayPal-Request-Id": requestId,
      },
    },
  );
  return result.ok ? parseOrder(target, result.value) : result;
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

export function approvalUrl(
  order: PayPalOrder,
  target: CheckoutTarget,
): PayPalResult<string> {
  const copy = CHECKOUT_TARGET_COPY[target];

  if (!order.approveUrl) {
    return {
      ok: false,
      message: `${copy.name} created the order without an approval link. ${copy.inspect}`,
    };
  }

  let url: URL;
  try {
    url = new URL(order.approveUrl);
  } catch {
    return {
      ok: false,
      message: `${copy.name} returned an approval link that is not a valid URL.`,
    };
  }

  const hasNoCredentials = url.username === "" && url.password === "";
  const sandboxApproval =
    hasNoCredentials &&
    url.protocol === "https:" &&
    url.hostname === SANDBOX_APPROVAL_HOSTNAME &&
    url.port === "";
  // The local emulator builds its HATEOAS links from `localhost` while this
  // demo's default base is `127.0.0.1` (both are PayPal Emulator, on one machine), so
  // the check is "loopback host on PayPal Emulator's port" rather than string-equal
  // origins — the latter refused the emulator's own approve link. A PayPal Emulator
  // that is proxying rather than emulating hands back the sandbox link, so
  // PayPal Emulator accepts both; the sandbox target accepts only PayPal's own host.
  const localApproval =
    target === "paypalEmulator" &&
    hasNoCredentials &&
    isLocalHttpUrl(url) &&
    url.port === checkoutApiBase(target).port;

  return localApproval || sandboxApproval
    ? { ok: true, value: url.toString() }
    : {
        ok: false,
        message: `${copy.name} returned an approval link outside ${copy.approvalHosts}.`,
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
  ["webhook_id", "PAYPAL_WEBHOOK_ID or x-paypal-emulator-webhook-id"],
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
  const forwardedWebhookId = headers.get("x-paypal-emulator-webhook-id");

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

/**
 * The delivery decides the verifier, not the page's selector: a webhook route
 * has no browser and no session. PayPal Emulator states `x-paypal-emulator-forwarded` on every
 * forward (`lib/forward.ts`), and an emulator delivery can be verified by
 * nothing else; a delivery PayPal made itself can be verified only by PayPal.
 */
export function webhookVerificationTarget(headers: Headers): CheckoutTarget {
  return headers.get("x-paypal-emulator-forwarded")
    ? "paypalEmulator"
    : "sandbox";
}

export async function verifyWebhookDelivery(input: {
  eventJson: string;
  headers: Headers;
  requestId: string;
  target: CheckoutTarget;
}): Promise<PayPalResult<true>> {
  const { values } = webhookSignatureInputs(input.headers);

  if (Object.values(values).some((value) => !value)) {
    return {
      ok: false,
      message: "Required PayPal signature headers are missing.",
    };
  }

  const result = await authorizedRequest(
    input.target,
    input.requestId,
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
