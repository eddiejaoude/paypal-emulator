/**
 * PayPal REST API client — real HTTP calls used by sync Server Actions.
 *
 * All functions accept a pre-fetched access token so token exchange
 * only happens once per syncAll() call.
 *
 * API references:
 *   Transaction Search:  /v1/reporting/transactions
 *   Billing Plans:       /v1/billing/plans
 *   Webhook Endpoints:   /v1/notifications/webhooks
 *   Webhook Events:      /v1/notifications/webhooks-events
 *   Sandbox Accounts:    /v1/customer/sandbox/accounts
 */

import "server-only";

import { getApiBase, isOffline } from "@/lib/env";
import { WEBHOOK_EVENTS } from "@/types";
import type {
  Order,
  BillingPlan,
  WebhookEndpoint,
  WebhookEvent,
} from "@/types";

// ─── Auth ────────────────────────────────────────────────────────────────────

/**
 * Process-wide token cache. PayPal access tokens live 9 hours (expires_in
 * 32400), so re-exchanging credentials on every call just adds a PayPal
 * round-trip — noticeable on the webhook path, where it delays every forward.
 * Keyed by API base + client id so switching sandbox/live or editing
 * credentials never reuses a stale token. Stored on globalThis so dev-server
 * HMR doesn't wipe it.
 */
interface TokenCacheEntry {
  token: string;
  key: string;
  expiresAt: number;
}

const globalForToken = globalThis as unknown as {
  __studioTokenCache?: TokenCacheEntry;
};

/** Refresh this long before the reported expiry, to absorb clock skew. */
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Exchange client credentials for a bearer token, caching it until shortly
 * before expiry. In offline mode this returns a fake token without any
 * network call, so the rest of the client works unchanged against the local
 * emulator. Throws if credentials are missing in a non-offline mode, or the
 * request fails.
 */
export async function getPayPalToken(): Promise<string> {
  if (await isOffline()) return "OFFLINE-FAKE-TOKEN";

  const clientId = process.env.PAYPAL_CLIENT_ID;
  const secret = process.env.PAYPAL_CLIENT_SECRET;
  if (!clientId || !secret) {
    throw new Error(
      "PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are required to sync",
    );
  }

  const apiBase = await getApiBase();
  const cacheKey = `${apiBase}|${clientId}`;
  const cached = globalForToken.__studioTokenCache;
  if (cached && cached.key === cacheKey && Date.now() < cached.expiresAt) {
    return cached.token;
  }

  const creds = Buffer.from(`${clientId}:${secret}`).toString("base64");
  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${creds}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    cache: "no-store",
  });

  if (!res.ok) {
    const text = await res.text();
    // 401 here is almost always bad credentials, not a transient failure —
    // translate it instead of surfacing PayPal's raw invalid_client JSON.
    if (res.status === 401) {
      throw new Error(
        "PayPal rejected the credentials (401). Check PAYPAL_CLIENT_ID and " +
          "PAYPAL_CLIENT_SECRET in .env.local (Sandbox vs Live tab matters), " +
          `then restart Studio. PayPal response: ${text}`,
      );
    }
    throw new Error(`PayPal auth failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    expires_in?: number;
  };

  const ttlMs = (data.expires_in ?? 0) * 1000 - TOKEN_EXPIRY_MARGIN_MS;
  if (ttlMs > 0) {
    globalForToken.__studioTokenCache = {
      token: data.access_token,
      key: cacheKey,
      expiresAt: Date.now() + ttlMs,
    };
  }

  return data.access_token;
}

// ─── Transaction Search ───────────────────────────────────────────────────────

interface PayPalTransactionDetail {
  transaction_info: {
    transaction_id: string;
    transaction_status: string;
    transaction_amount: { value: string; currency_code: string };
    transaction_initiation_date: string;
  };
  payer_info?: {
    email_address?: string;
    payer_name?: { given_name?: string; surname?: string };
  };
}

function mapTransactionStatus(code: string): Order["status"] {
  // S = Success, P = Pending, V = Voided, F = Failed, T = Refunded
  const map: Record<string, Order["status"]> = {
    S: "COMPLETED",
    P: "PENDING",
    V: "VOIDED",
    F: "DECLINED",
    T: "REFUNDED",
  };
  return map[code] ?? "PENDING";
}

/**
 * Fetch transactions from the PayPal Transaction Search API.
 * Uses /v1/reporting/transactions (Orders v2 has no list-all endpoint).
 *
 * Paginated: 500 per page (the API maximum), following total_pages up to a
 * safety cap of 20 pages (10k transactions) — plenty for a 31-day window in
 * a dev tool, and a guard against runaway loops on a misbehaving response.
 */
export async function fetchPayPalTransactions(
  token: string,
  days: number,
): Promise<Order[]> {
  const end = new Date();
  const start = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  // PayPal requires the timezone offset suffix, not Z
  const fmt = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "-0000");

  const MAX_PAGES = 20;
  const all: Order[] = [];
  let page = 1;
  let totalPages = 1;

  do {
    const params = new URLSearchParams({
      start_date: fmt(start),
      end_date: fmt(end),
      fields: "all",
      page_size: "500",
      page: String(page),
    });

    const res = await fetch(
      `${await getApiBase()}/v1/reporting/transactions?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      },
    );

    if (!res.ok) {
      const text = await res.text();
      // Transaction Search is an opt-in app feature; a 403 here almost always
      // means it was never enabled, not that the credentials are wrong.
      if (res.status === 403) {
        throw new Error(
          "Transaction Search is not enabled for this app (403). Enable the " +
            '"Transaction Search" feature on your app at developer.paypal.com → ' +
            "Apps & Credentials, wait a few minutes, then sync again. " +
            `PayPal response: ${text}`,
        );
      }
      throw new Error(`Transaction fetch failed (${res.status}): ${text}`);
    }

    const data = (await res.json()) as {
      transaction_details?: PayPalTransactionDetail[];
      total_pages?: number;
    };
    totalPages = data.total_pages ?? 1;

    for (const d of data.transaction_details ?? []) {
      const info = d.transaction_info;
      const payer = d.payer_info;
      const name = payer?.payer_name
        ? `${payer.payer_name.given_name ?? ""} ${payer.payer_name.surname ?? ""}`.trim()
        : "";

      all.push({
        id: info.transaction_id,
        status: mapTransactionStatus(info.transaction_status),
        amount: parseFloat(info.transaction_amount.value),
        currency: info.transaction_amount.currency_code,
        // customer is the identity/join key — subscribers key on email, so a
        // name here would split one person into two "customers". The name is
        // kept separately for display.
        customer: payer?.email_address || name || "Unknown",
        customerName: name || undefined,
        createdAt: info.transaction_initiation_date,
        intent: "CAPTURE",
      });
    }

    page++;
  } while (page <= totalPages && page <= MAX_PAGES);

  return all;
}

// ─── Billing Plans ────────────────────────────────────────────────────────────

interface PayPalBillingCycle {
  pricing_scheme?: { fixed_price?: { value: string; currency_code: string } };
  frequency?: { interval_unit: string; interval_count: number };
  tenure_type?: string;
}

interface PayPalPlan {
  id: string;
  name: string;
  description?: string;
  status: string;
  billing_cycles?: PayPalBillingCycle[];
  create_time: string;
}

/**
 * Fetch all active billing plans from /v1/billing/plans.
 *
 * Paginated: the plans API caps page_size at 20, so anything beyond 20 plans
 * needs the total_required=true flag (which makes PayPal return total_pages)
 * and a page loop. Capped at 10 pages (200 plans) as a safety guard.
 */
export async function fetchPayPalPlans(token: string): Promise<BillingPlan[]> {
  const MAX_PAGES = 10;
  const collected: PayPalPlan[] = [];
  let page = 1;
  let totalPages = 1;

  do {
    const res = await fetch(
      `${await getApiBase()}/v1/billing/plans?page_size=20&page=${page}&status=ACTIVE&total_required=true`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          // Without this the list returns minimal plan objects with no
          // billing_cycles — every plan would sync with a $0 price.
          Prefer: "return=representation",
        },
        cache: "no-store",
      },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Plans fetch failed (${res.status}): ${text}`);
    }

    const data = (await res.json()) as {
      plans?: PayPalPlan[];
      total_pages?: number;
    };
    collected.push(...(data.plans ?? []));
    totalPages = data.total_pages ?? 1;
    page++;
  } while (page <= totalPages && page <= MAX_PAGES);

  return collected.map((p): BillingPlan => {
    // Prefer the REGULAR billing cycle, fall back to first
    const cycle =
      p.billing_cycles?.find((c) => c.tenure_type === "REGULAR") ??
      p.billing_cycles?.[0];

    const price = parseFloat(cycle?.pricing_scheme?.fixed_price?.value ?? "0");
    const currency = cycle?.pricing_scheme?.fixed_price?.currency_code ?? "USD";
    const interval = (cycle?.frequency?.interval_unit ??
      "MONTH") as BillingPlan["interval"];

    return {
      id: p.id,
      name: p.name,
      description: p.description ?? "",
      price,
      currency,
      interval,
      intervalCount: cycle?.frequency?.interval_count ?? 1,
      subscribers: 0, // PayPal plans API doesn't expose subscriber count
      status: p.status === "ACTIVE" ? "ACTIVE" : "INACTIVE",
      createdAt: p.create_time,
    };
  });
}

// ─── Webhook Endpoints ────────────────────────────────────────────────────────

interface PayPalWebhook {
  id: string;
  url: string;
  event_types?: Array<{ name: string }>;
  create_time?: string;
}

/** Fetch all registered webhook endpoints from /v1/notifications/webhooks. */
export async function fetchPayPalWebhookEndpoints(
  token: string,
): Promise<WebhookEndpoint[]> {
  const res = await fetch(`${await getApiBase()}/v1/notifications/webhooks`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Webhook endpoints fetch failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as { webhooks?: PayPalWebhook[] };

  return (data.webhooks ?? []).map(
    (w): WebhookEndpoint => ({
      id: w.id,
      url: w.url,
      events: w.event_types?.map((e) => e.name) ?? [],
      createdAt: w.create_time ?? new Date().toISOString(),
    }),
  );
}

/**
 * Register a new webhook endpoint with the PayPal app.
 * Works offline too — the emulator serves the same route.
 */
export async function createPayPalWebhookEndpoint(
  token: string,
  url: string,
  events: string[],
): Promise<WebhookEndpoint> {
  const res = await fetch(`${await getApiBase()}/v1/notifications/webhooks`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      url,
      event_types: events.map((name) => ({ name })),
    }),
    cache: "no-store",
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Webhook create failed (${res.status}): ${rawText}`);
  }
  const raw = JSON.parse(rawText) as {
    id: string;
    url: string;
    event_types?: Array<{ name: string }>;
  };
  return {
    id: raw.id,
    url: raw.url,
    events: raw.event_types?.map((e) => e.name) ?? events,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Delete a registered webhook endpoint from the PayPal app.
 * Called from the Studio webhooks page to clean up orphaned tunnel endpoints.
 */
export async function deletePayPalWebhookEndpoint(
  token: string,
  webhookId: string,
): Promise<void> {
  const res = await fetch(
    `${await getApiBase()}/v1/notifications/webhooks/${webhookId}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    },
  );

  // 204 = deleted, 404 = already gone — both are acceptable
  if (!res.ok && res.status !== 404) {
    const text = await res.text();
    throw new Error(`Webhook delete failed (${res.status}): ${text}`);
  }
}

// ─── Sandbox — Account management ────────────────────────────────────────────

export interface SandboxAccount {
  accountId: string;
  email: string;
  type: "BUSINESS" | "PERSONAL";
  name: string;
  currency?: string;
  country?: string;
}

/**
 * Fetch the sandbox test accounts linked to this app.
 * Passwords are never returned by the API — direct the developer to the portal.
 * Returns [] if the API call fails or returns no accounts.
 */
export async function fetchPayPalSandboxAccounts(
  token: string,
): Promise<SandboxAccount[]> {
  const res = await fetch(
    `${await getApiBase()}/v1/customer/sandbox/accounts`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    },
  );

  if (!res.ok) return [];

  const data = (await res.json()) as {
    accounts?: Array<{
      account_id?: string;
      email_address?: string;
      account_type?: string;
      given_name?: string;
      surname?: string;
      currency_code?: string;
      country_code?: string;
    }>;
  };

  return (data.accounts ?? []).map((a) => ({
    accountId: a.account_id ?? "",
    email: a.email_address ?? "",
    type: (a.account_type as "BUSINESS" | "PERSONAL") ?? "PERSONAL",
    name: [a.given_name, a.surname].filter(Boolean).join(" "),
    currency: a.currency_code,
    country: a.country_code,
  }));
}

// ─── Sandbox — Orders v2 ─────────────────────────────────────────────────────

interface PayPalOrderLink {
  rel: string;
  href: string;
  method?: string;
}

interface PayPalOrderResponse {
  id: string;
  status: string;
  links?: PayPalOrderLink[];
}

/** Create a new order via the Orders v2 API. */
export async function createPayPalOrder(
  token: string,
  amount: string,
  currency: string,
  intent: "CAPTURE" | "AUTHORIZE",
): Promise<{ raw: unknown; orderId: string; approveUrl: string | null }> {
  const body = {
    intent,
    purchase_units: [{ amount: { currency_code: currency, value: amount } }],
  };

  const res = await fetch(`${await getApiBase()}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });

  const rawText = await res.text();
  const raw = (
    rawText.trim() ? JSON.parse(rawText) : {}
  ) as PayPalOrderResponse;
  if (!res.ok)
    throw new Error(`Create order failed (${res.status}): ${rawText}`);

  const approveUrl = raw.links?.find((l) => l.rel === "approve")?.href ?? null;
  return { raw, orderId: raw.id, approveUrl };
}

/** Capture an approved order via the Orders v2 API. */
export async function capturePayPalOrder(
  token: string,
  orderId: string,
): Promise<{ raw: unknown }> {
  const res = await fetch(
    `${await getApiBase()}/v2/checkout/orders/${orderId}/capture`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    },
  );

  const rawText = await res.text();
  const raw = rawText.trim() ? JSON.parse(rawText) : {};
  if (!res.ok) throw new Error(`Capture failed (${res.status}): ${rawText}`);
  return { raw };
}

/** Authorize an approved AUTHORIZE-intent order via the Orders v2 API. */
export async function authorizePayPalOrder(
  token: string,
  orderId: string,
): Promise<{ raw: unknown; authorizationId: string | null }> {
  const res = await fetch(
    `${await getApiBase()}/v2/checkout/orders/${orderId}/authorize`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    },
  );

  const rawText = await res.text();
  const raw = (rawText.trim() ? JSON.parse(rawText) : {}) as {
    purchase_units?: Array<{
      payments?: { authorizations?: Array<{ id?: string }> };
    }>;
  };
  if (!res.ok) throw new Error(`Authorize failed (${res.status}): ${rawText}`);

  const authorizationId =
    raw.purchase_units?.[0]?.payments?.authorizations?.[0]?.id ?? null;
  return { raw, authorizationId };
}

/** Capture a previously-created authorization. */
export async function captureAuthorizationById(
  token: string,
  authorizationId: string,
): Promise<{ raw: unknown }> {
  const res = await fetch(
    `${await getApiBase()}/v2/payments/authorizations/${authorizationId}/capture`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    },
  );

  const rawText = await res.text();
  const raw = rawText.trim() ? JSON.parse(rawText) : {};
  if (!res.ok)
    throw new Error(`Authorization capture failed (${res.status}): ${rawText}`);
  return { raw };
}

/** Void an authorization, releasing the reserved funds. 204 on success. */
export async function voidAuthorizationById(
  token: string,
  authorizationId: string,
): Promise<{ raw: unknown }> {
  const res = await fetch(
    `${await getApiBase()}/v2/payments/authorizations/${authorizationId}/void`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Void failed (${res.status}): ${text}`);
  }
  // 204 No Content on success
  return { raw: { message: "Authorization voided — funds released." } };
}

/**
 * Refund a capture by its capture id. Offline the emulator resolves CAP-X
 * back to its order; online the Transaction Search ids Studio syncs ARE the
 * capture ids, so they pass straight through.
 */
export async function refundCaptureById(
  token: string,
  captureId: string,
): Promise<{ raw: unknown }> {
  const res = await fetch(
    `${await getApiBase()}/v2/payments/captures/${captureId}/refund`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    },
  );

  const rawText = await res.text();
  const raw = rawText.trim() ? JSON.parse(rawText) : {};
  if (!res.ok) throw new Error(`Refund failed (${res.status}): ${rawText}`);
  return { raw };
}

// ─── Sandbox — Subscriptions v1 ──────────────────────────────────────────────
// The Subscriptions API only exists as v1 (/v1/billing/subscriptions) —
// there is no v2, even though Orders is v2.

interface PayPalSubscriptionResponse {
  id: string;
  status: string;
  links?: PayPalOrderLink[];
}

/** Create a new subscription against an existing billing plan. */
export async function createPayPalSubscription(
  token: string,
  planId: string,
  email: string,
  givenName: string,
  surname: string,
): Promise<{
  raw: unknown;
  subscriptionId: string;
  approveUrl: string | null;
}> {
  const body = {
    plan_id: planId,
    subscriber: {
      name: { given_name: givenName, surname },
      email_address: email,
    },
    application_context: {
      return_url: "https://example.com/return",
      cancel_url: "https://example.com/cancel",
    },
  };

  const res = await fetch(`${await getApiBase()}/v1/billing/subscriptions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });

  const rawText = await res.text();
  const raw = (
    rawText.trim() ? JSON.parse(rawText) : {}
  ) as PayPalSubscriptionResponse;
  if (!res.ok)
    throw new Error(`Create subscription failed (${res.status}): ${rawText}`);

  const approveUrl = raw.links?.find((l) => l.rel === "approve")?.href ?? null;
  return { raw, subscriptionId: raw.id, approveUrl };
}

/**
 * Subscription lifecycle actions against the real API. All three return
 * 204 No Content on success. `reason` is required by PayPal for suspend and
 * cancel; harmless on activate.
 */
async function postSubscriptionAction(
  token: string,
  subscriptionId: string,
  action: "suspend" | "cancel" | "activate",
  reason: string,
): Promise<void> {
  const res = await fetch(
    `${await getApiBase()}/v1/billing/subscriptions/${subscriptionId}/${action}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason }),
      cache: "no-store",
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Subscription ${action} failed (${res.status}): ${text}`);
  }
}

export function suspendPayPalSubscription(
  token: string,
  subscriptionId: string,
  reason = "Suspended from PayPal Studio",
): Promise<void> {
  return postSubscriptionAction(token, subscriptionId, "suspend", reason);
}

export function cancelPayPalSubscription(
  token: string,
  subscriptionId: string,
  reason = "Cancelled from PayPal Studio",
): Promise<void> {
  return postSubscriptionAction(token, subscriptionId, "cancel", reason);
}

export function activatePayPalSubscription(
  token: string,
  subscriptionId: string,
  reason = "Reactivated from PayPal Studio",
): Promise<void> {
  return postSubscriptionAction(token, subscriptionId, "activate", reason);
}

// ─── Sandbox — Webhook simulation ─────────────────────────────────────────────

const WEBHOOK_RESOURCE_MAP: Record<
  string,
  { resource_type: string; resource_version: string }
> = {
  [WEBHOOK_EVENTS.CAPTURE_COMPLETED]: {
    resource_type: "capture",
    resource_version: "2.0",
  },
  [WEBHOOK_EVENTS.CAPTURE_DENIED]: {
    resource_type: "capture",
    resource_version: "2.0",
  },
  [WEBHOOK_EVENTS.CAPTURE_REFUNDED]: {
    resource_type: "capture",
    resource_version: "2.0",
  },
  [WEBHOOK_EVENTS.ORDER_APPROVED]: {
    resource_type: "checkout-order",
    resource_version: "2.0",
  },
  [WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED]: {
    resource_type: "subscription",
    resource_version: "5.0",
  },
  [WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED]: {
    resource_type: "subscription",
    resource_version: "5.0",
  },
  [WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED]: {
    resource_type: "subscription",
    resource_version: "5.0",
  },
  [WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED]: {
    resource_type: "subscription",
    resource_version: "5.0",
  },
  [WEBHOOK_EVENTS.SALE_COMPLETED]: {
    resource_type: "sale",
    resource_version: "1.0",
  },
};

/**
 * Ask PayPal to deliver a simulated webhook event to the registered endpoint.
 * Uses /v1/notifications/simulate-event — requires a registered webhook ID.
 */
export async function simulatePayPalWebhook(
  token: string,
  webhookId: string,
  eventType: string,
): Promise<{ raw: unknown }> {
  const resource = WEBHOOK_RESOURCE_MAP[eventType] ?? {
    resource_type: "capture",
    resource_version: "2.0",
  };

  const body = {
    webhook_id: webhookId,
    event_type: eventType,
    resource_type: resource.resource_type,
    resource_version: resource.resource_version,
  };

  const res = await fetch(
    `${await getApiBase()}/v1/notifications/simulate-event`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      cache: "no-store",
    },
  );

  // PayPal returns 202 with no body on success
  const raw =
    res.status === 202
      ? {
          message:
            "Webhook event simulated — PayPal is delivering it to your endpoint.",
        }
      : await res.json();

  if (!res.ok && res.status !== 202) {
    throw new Error(
      `Simulate webhook failed (${res.status}): ${JSON.stringify(raw)}`,
    );
  }
  return { raw };
}

// ─── Webhook signature verification ───────────────────────────────────────────

/**
 * Ask PayPal whether a received webhook delivery is genuine, via
 * POST /v1/notifications/verify-webhook-signature.
 *
 * `webhookId` must be the id of the endpoint PayPal delivered to — for Studio
 * that's the tunnel's auto-registered webhook. Returns null when the check
 * couldn't be performed (malformed body, API error) as opposed to FAILURE,
 * which is a definitive "this signature does not verify".
 */
export async function verifyPayPalWebhookSignature(
  token: string,
  webhookId: string,
  headers: Record<string, string>,
  rawBody: string,
): Promise<"SUCCESS" | "FAILURE" | null> {
  let webhookEvent: unknown;
  try {
    webhookEvent = JSON.parse(rawBody);
  } catch {
    return null;
  }

  const res = await fetch(
    `${await getApiBase()}/v1/notifications/verify-webhook-signature`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        auth_algo: headers["paypal-auth-algo"] ?? "",
        cert_url: headers["paypal-cert-url"] ?? "",
        transmission_id: headers["paypal-transmission-id"] ?? "",
        transmission_sig: headers["paypal-transmission-sig"] ?? "",
        transmission_time: headers["paypal-transmission-time"] ?? "",
        webhook_id: webhookId,
        webhook_event: webhookEvent,
      }),
      cache: "no-store",
    },
  );

  if (!res.ok) return null;

  const data = (await res.json()) as { verification_status?: string };
  if (data.verification_status === "SUCCESS") return "SUCCESS";
  if (data.verification_status === "FAILURE") return "FAILURE";
  return null;
}

// ─── Webhook Events ───────────────────────────────────────────────────────────

interface PayPalWebhookEvent {
  id: string;
  event_type: string;
  resource_type: string;
  create_time: string;
  resource: Record<string, unknown>;
}

/**
 * Fetch recent webhook events from /v1/notifications/webhooks-events.
 * These are PayPal-side delivery records, distinct from Studio's received events.
 */
export async function fetchPayPalWebhookEvents(
  token: string,
): Promise<WebhookEvent[]> {
  const res = await fetch(
    `${await getApiBase()}/v1/notifications/webhooks-events?page_size=50`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Webhook events fetch failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as { events?: PayPalWebhookEvent[] };

  return (data.events ?? []).map((e): WebhookEvent => {
    // Capture events carry the order id in supplementary_data.related_ids —
    // resource.id is the capture id. Sale events (subscription payments)
    // reference their subscription via billing_agreement_id.
    const supp = e.resource.supplementary_data as
      | Record<string, unknown>
      | undefined;
    const related = supp?.related_ids as Record<string, unknown> | undefined;
    const agreementId = e.resource.billing_agreement_id;

    return {
      id: e.id,
      type: e.event_type,
      status: "DELIVERED",
      resourceId: String((e.resource as Record<string, unknown>).id ?? e.id),
      resourceType: e.resource_type,
      relatedOrderId: related?.order_id ? String(related.order_id) : undefined,
      relatedSubscriptionId: agreementId ? String(agreementId) : undefined,
      timestamp: e.create_time,
      retries: 0,
      payload: e.resource,
      attempts: [],
    };
  });
}
