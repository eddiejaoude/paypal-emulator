/**
 * PayPal REST API client — real HTTP calls used by sync Server Actions.
 *
 * All functions accept a pre-fetched access token so token exchange
 * only happens once per syncAll() call.
 *
 * Transport (timeouts, retries, idempotency keys, normalized errors) lives in
 * lib/paypal-http.ts — functions here only describe endpoints and map
 * responses.
 *
 * API references:
 *   Transaction Search:  /v1/reporting/transactions
 *   Billing Plans:       /v1/billing/plans
 *   Webhook Endpoints:   /v1/notifications/webhooks
 *   Webhook Events:      /v1/notifications/webhooks-events
 */

import "server-only";

import { createHash } from "node:crypto";

import {
  getApiBase,
  getSandboxApiBase,
  isOffline,
  getApprovalReturnUrls,
} from "@/lib/env";
import {
  NO_SANDBOX_CREDENTIALS_MESSAGE,
  resolveCredentials,
} from "@/lib/credential-profiles";
import { readCredentialProfiles } from "@/lib/state-store";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import { logRefusal, paypalRequest, PayPalApiError } from "@/lib/paypal-http";
import { mapTransactionStatus } from "@/lib/transaction-status";
import {
  toUtcIso,
  withRowKeys,
  type UnkeyedTransaction,
} from "@/lib/payment-key";
import type { TransactionSearchFilters } from "@/lib/transaction-filters";
import { WEBHOOK_EVENTS } from "@/types";
import type {
  PaymentTransaction,
  BillingPlan,
  WebhookEndpoint,
  WebhookEvent,
} from "@/types";
import type { LivePlan, LiveProduct } from "@/lib/catalog/diff";
import { nowIso } from "@/lib/now";
import { fmtIsoLondon } from "@/lib/format";
import {
  MINT_TOKEN_ACTION,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
} from "@/lib/mode-copy";
import {
  parseScopes,
  REPORTING_SCOPE,
  TOKEN_TERMINATE_PATH,
} from "@/lib/token-exchange";
import { formatWireValue, parseWireMoney, type Money } from "@/lib/money";

export interface SandboxRequestOptions {
  /** Pin the call to PayPal sandbox independently of the active target. */
  sandbox?: boolean;
}

// ─── Auth ────────────────────────────────────────────────────────────────────

/**
 * Process-wide token cache. PayPal access tokens live 9 hours (expires_in
 * 32400), so re-exchanging credentials on every call just adds a PayPal
 * round-trip — noticeable on the webhook path, where it delays every forward.
 * Keyed by API base + client id + a hash of the secret, so switching between
 * the emulator and the sandbox, or editing EITHER credential, never reuses a
 * stale token. The KEY carries only the hash; each ENTRY keeps the pair
 * itself in its `exchange` closure, so a 401 can re-exchange it (#837).
 * That is why the cache must never be dumped, serialised or logged. Stored
 * on globalThis so dev-server HMR doesn't wipe it. Invalidated wholesale by
 * `clearPayPalToken` below, one pair at a time by `refreshPayPalToken` when
 * PayPal answers 401 to a token, and one pair at a time by
 * `reportingRefusal` when PayPal answers 403 to a reporting read (#1024).
 *
 * A MAP rather than the single slot it used to be, because two profiles'
 * tokens are legitimately in use at once: a tunnel delivery is verified with
 * the token of the profile that OWNS the endpoint it arrived through
 * (lib/webhook-ingest.ts), which is not always the active one. With one slot
 * those two exchanges evicted each other on every delivery — two extra token
 * calls per webhook against PayPal's rate limit, for tokens that were both
 * still valid.
 */
interface TokenCacheEntry {
  token: string;
  expiresAt: number;
  /**
   * Exchange THIS entry's credential pair again, against the same API base.
   * What a 401 retry calls, so a refused token is replaced by one from the
   * pair that issued it rather than by the active profile's (#837).
   */
  exchange: () => Promise<string>;
  /**
   * The token this entry replaced, so a concurrent call still holding it
   * when its own 401 lands is handed the replacement instead of nothing.
   */
  replaced: string | null;
  /**
   * The scopes PayPal granted this token, from the exchange's `scope` field.
   * What a 403 on a scope-gated read is judged by (#1024).
   */
  scopes: readonly string[];
  /** When this process minted it (epoch ms). */
  mintedAt: number;
  /**
   * When PayPal said the token itself expires (epoch ms, without PayPal Emulator's
   * margin), or null when it reported no lifetime. PayPal hands the same
   * token back to every exchange for the pair until then, which is why a
   * feature enabled on the app does not reach a token already issued.
   */
  paypalExpiresAt: number | null;
  /**
   * PayPal refused a reporting read (403) with a token for this pair that
   * lacked REPORTING_SCOPE, and no token minted for it since has carried
   * that scope. What the sync panel offers MINT_TOKEN_ACTION on.
   */
  reportingRefused: boolean;
}

const globalForToken = globalThis as unknown as {
  __paypalEmulatorTokenCache?: Map<string, TokenCacheEntry>;
  /**
   * The exchange in flight for each cache key, so every caller that finds
   * no usable token while one is being minted waits for that one instead of
   * starting its own: a burst of webhook verifications on a cold or refused
   * token costs PayPal one token call per pair, not one per delivery.
   */
  __paypalEmulatorTokenExchanges?: Map<string, Promise<string>>;
};

/** Refresh this long before the reported expiry, to absorb clock skew. */
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Drop every cached token, and forget every exchange in flight, so the next
 * getPayPalToken() re-exchanges credentials. Called by every profile
 * activation (app/actions/credentials.ts). A 401 drops only the refused
 * pair's token: see `refreshPayPalToken`.
 */
export function clearPayPalToken(): void {
  delete globalForToken.__paypalEmulatorTokenCache;
  delete globalForToken.__paypalEmulatorTokenExchanges;
}

/**
 * A fresh token from the credential pair that issued `staleToken`, which
 * PayPal has just answered 401 to. The HTTP client's one re-authentication
 * (lib/paypal-http.ts) calls this.
 *
 * It re-exchanges THAT pair, not the active profile's: a token minted for
 * another profile (the webhook owner's, a named-profile sync's) used to be
 * replaced by the active profile's, so the replay asked PayPal as the wrong
 * app and a genuine delivery was recorded as a signature failure (#837).
 * Only that pair's cache entry is invalidated; every other profile's token
 * stays cached.
 *
 * Single-flight with every other exchange for the same pair (see
 * `exchangeToken`): 401s that land while the replacement is being minted
 * all wait for that one exchange, and a 401 that lands after it, on the
 * token it replaced, is handed the replacement without another. Null when
 * no exchange in this process issued the token (the cache was cleared by a
 * profile activation since, or the caller brought its own), because there
 * is then no pair it can honestly be said to belong to.
 */
export async function refreshPayPalToken(
  staleToken: string,
): Promise<string | null> {
  for (const entry of globalForToken.__paypalEmulatorTokenCache?.values() ??
    []) {
    if (entry.token === staleToken) {
      entry.expiresAt = 0;
      return entry.exchange();
    }
    if (entry.replaced === staleToken) return entry.exchange();
  }
  return null;
}

/**
 * Placeholder credentials for the offline emulator, which has no PayPal
 * account behind it and accepts any non-empty pair — the exchange itself is
 * what it insists on, exactly like PayPal. Exported for the Settings
 * credential test, which performs its own exchange and must send the same
 * pair offline rather than a second invented one.
 */
export const OFFLINE_CLIENT_ID = "paypal-emulator-offline-client";
export const OFFLINE_CLIENT_SECRET = "paypal-emulator-offline-secret";

/**
 * Exchange client credentials for a bearer token, caching it until shortly
 * before expiry.
 *
 * Offline this goes through the emulator's own token endpoint rather than
 * returning a fake string: the emulator refuses every other call without a
 * token it minted, and PayPal Emulator has to live under the same rule it hands the
 * developer — a dashboard that could skip the exchange would be free to let
 * the exchange rot. The cache keys on the API base, so the offline token and
 * a sandbox one never stand in for each other.
 *
 * Online, the credentials come from the ACTIVE stored profile
 * (lib/credential-profiles.ts). The cache key carries the client id and a
 * hash of the secret, so a profile switch invalidates it for free.
 *
 * With no stored profile at all this REFUSES, naming where that is fixed. It
 * must not quietly fall through to the emulator pair — that would
 * authenticate a sandbox call as the offline placeholder and report PayPal's
 * 401 as the problem — and it must not send the empty pair the old
 * `.env.local` fallback produced, which turned "you have not added a sandbox
 * yet" into an indistinguishable authentication failure.
 */
export async function getPayPalToken(): Promise<string> {
  const offline = await isOffline();
  const active = offline ? null : await resolveCredentials();
  if (!offline && !active) throw new Error(NO_SANDBOX_CREDENTIALS_MESSAGE);
  return exchangeToken(
    active ? active.clientId : OFFLINE_CLIENT_ID,
    active ? active.secret : OFFLINE_CLIENT_SECRET,
    active?.label ?? null,
  );
}

/**
 * A token for ONE stored profile by id, whichever profile is active.
 *
 * For work that belongs to a profile the developer is not currently looking
 * at. The webhook receiver is the caller: a tunnel delivery arrives at an
 * endpoint that lives inside one PayPal app, and only that app's token can
 * ask verify-webhook-signature about its signatures. Asked with the ACTIVE
 * profile's token instead, PayPal cannot recognise the webhook id, so every
 * delivery for the other profile was recorded as a signature FAILURE and
 * never forwarded — with the header showing a healthy tunnel.
 *
 * Throws when the id names nothing: a caller that cannot say who it is
 * asking as must not fall back to asking as somebody else.
 */
export async function getPayPalTokenForProfile(
  profileId: string,
): Promise<string> {
  const profile = readCredentialProfiles().find((p) => p.id === profileId);
  if (!profile) {
    throw new Error(
      `No credential profile named "${profileId}" to authenticate as.`,
    );
  }
  return exchangeToken(
    profile.clientId,
    profile.secret,
    profile.label,
    getSandboxApiBase(),
  );
}

/**
 * The cache key for one credential pair against one API base. The secret is
 * part of the identity of a token but must never be written anywhere, not
 * even into a process-local key, so it is hashed.
 */
function tokenCacheKey(
  apiBase: string,
  clientId: string,
  secret: string,
): string {
  const secretHash = createHash("sha256").update(secret).digest("hex");
  return `${apiBase}|${clientId}|${secretHash}`;
}

/**
 * The exchange itself, for one credential pair: served from the cache while
 * the token is usable, otherwise minted once however many callers ask at the
 * same moment. `label` names the pair in a 401.
 */
async function exchangeToken(
  clientId: string,
  secret: string,
  label: string | null,
  baseUrl?: string,
): Promise<string> {
  const apiBase = baseUrl ?? (await getApiBase());
  const cacheKey = tokenCacheKey(apiBase, clientId, secret);
  const tokens = (globalForToken.__paypalEmulatorTokenCache ??= new Map());
  const cached = tokens.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return cached.token;

  const exchanges = (globalForToken.__paypalEmulatorTokenExchanges ??=
    new Map());
  const pending = exchanges.get(cacheKey);
  if (pending) return pending;

  const minted = mintToken(clientId, secret, label, baseUrl)
    .then((data) => {
      // Recorded even when the TTL leaves nothing to reuse, so a 401 on
      // this token can still name its pair. Such an entry expires at 0, not
      // at a moment just past: a clock stepped backwards must not start
      // serving it.
      const now = Date.now();
      const ttlMs = (data.expires_in ?? 0) * 1000 - TOKEN_EXPIRY_MARGIN_MS;
      const scopes = parseScopes(data.scope);
      tokens.set(cacheKey, {
        token: data.access_token,
        expiresAt: ttlMs > 0 ? now + ttlMs : 0,
        exchange: () => exchangeToken(clientId, secret, label, apiBase),
        replaced: cached?.token ?? null,
        scopes,
        mintedAt: now,
        paypalExpiresAt:
          typeof data.expires_in === "number"
            ? now + data.expires_in * 1000
            : null,
        // Read at set time, not from `cached`: a 403 that landed while this
        // exchange was pending marked the entry it replaces. A refusal
        // stands until a token for the pair carries the scope.
        reportingRefused:
          tokens.get(cacheKey)?.reportingRefused === true &&
          !scopes.includes(REPORTING_SCOPE),
      });
      return data.access_token;
    })
    .finally(() => {
      // `exchanges` is the map captured above, and nothing else can sit
      // under this key in it while this exchange is pending (a second caller
      // joins it instead). After a clearPayPalToken() it is the orphaned
      // map, so the delete lands there and the live one is untouched.
      exchanges.delete(cacheKey);
    });
  exchanges.set(cacheKey, minted);
  return minted;
}

/** One token call to PayPal for one credential pair, uncached. */
async function mintToken(
  clientId: string,
  secret: string,
  label: string | null,
  baseUrl?: string,
): Promise<{ access_token: string; expires_in?: number; scope?: unknown }> {
  try {
    const res = await paypalRequest<{
      access_token: string;
      expires_in?: number;
      scope?: unknown;
    }>("/v1/oauth2/token", {
      method: "POST",
      basicAuth: Buffer.from(`${clientId}:${secret}`).toString("base64"),
      formBody: "grant_type=client_credentials",
      ...(baseUrl && { baseUrl }),
      validate: (d) =>
        typeof (d as { access_token?: unknown })?.access_token === "string"
          ? null
          : "missing access_token",
    });
    return res.data;
  } catch (err) {
    // 401 here is almost always bad credentials, not a transient failure —
    // translate it instead of surfacing PayPal's raw invalid_client JSON,
    // which goes to the terminal under the reference the sentence names
    // (#826). It names the PROFILE, not `.env.local`: the variables are gone,
    // and a 401 on a stored pair is fixed by re-adding the sandbox, not by
    // editing a file and restarting. Where that is done comes from the one
    // constant (lib/setup-credentials) so this sentence cannot outlive the
    // control it points at.
    if (err instanceof PayPalApiError && err.status === 401) {
      const profile = `"${label ?? "the offline emulator"}"`;
      throw new Error(
        `PayPal refused the credentials in ${profile} (401), so nothing was ` +
          "read from or sent to that sandbox. PayPal Emulator only accepts the pair " +
          "from the Sandbox tab of your PayPal app, not the Live tab. Add the " +
          `sandbox again ${ADD_SANDBOX_HINT}. ` +
          logRefusal(err, `PayPal refused the credentials in ${profile}`),
      );
    }
    throw err;
  }
}

// ─── Scope-gated reads (#1024) ───────────────────────────────────────────────

/** The two reads PayPal gates on REPORTING_SCOPE. */
type ReportingRead = "transactions" | "balances";

/**
 * Drop the cached token PayPal just refused a reporting read for, and say
 * what PayPal Emulator knew about it: the scopes it was granted, when it was minted,
 * and when PayPal said it expires. Null when no exchange in this process
 * issued it (a profile activation cleared the cache since).
 *
 * Only that pair's entry: every other profile's token stays cached, the
 * same per-pair rule `refreshPayPalToken` keeps for a 401 (#837). Dropping
 * it is what makes the NEXT call exchange again instead of serving a token
 * PayPal Emulator already knows PayPal refuses, for the rest of its nine hours.
 *
 * `token` is the one the caller was handed, so an entry that REPLACED it
 * matches too: after a 401 the HTTP client re-authenticates and replays
 * with the fresh token (lib/paypal-http.ts), and the 403 that answers the
 * replay is about the entry's current token, which the caller never saw.
 */
function dropRefusedReportingToken(token: string): {
  scopes: readonly string[];
  mintedAt: number;
  paypalExpiresAt: number | null;
} | null {
  for (const entry of globalForToken.__paypalEmulatorTokenCache?.values() ??
    []) {
    if (entry.token !== token && entry.replaced !== token) continue;
    entry.expiresAt = 0;
    if (!entry.scopes.includes(REPORTING_SCOPE)) entry.reportingRefused = true;
    return {
      scopes: entry.scopes,
      mintedAt: entry.mintedAt,
      paypalExpiresAt: entry.paypalExpiresAt,
    };
  }
  return null;
}

/**
 * PayPal's 403 on a reporting read, in the reader's words, after dropping
 * the refused token (`dropRefusedReportingToken`).
 *
 * Which words depends on the scopes the refused token carried. Without
 * REPORTING_SCOPE the feature is off, or it was turned on after the token
 * was minted: PayPal hands that token back to every exchange until it
 * expires, up to nine hours (the accepted answer at
 * https://stackoverflow.com/questions/60841785), so "wait a few minutes"
 * was wrong for hours. With the scope the feature is on, and the wait is
 * PayPal's own: "It takes a maximum of three hours for executed
 * transactions to appear" (paypal-rest-api-specifications,
 * openapi/reporting_transactions_v1.json). A token PayPal Emulator did not mint
 * names both. PayPal's answer goes to the terminal under the reference the
 * last sentence names, never into the copy (#826).
 */
function reportingRefusal(
  err: PayPalApiError,
  read: ReportingRead,
  token: string,
): Error {
  const refused = dropRefusedReportingToken(token);
  const what =
    read === "transactions"
      ? "PayPal refused Transaction Search for this app (403)"
      : "PayPal refused the balances read for this app (403)";
  const lost =
    read === "transactions"
      ? "so PayPal Emulator could not read its transactions."
      : "so PayPal Emulator could not read its balances.";
  const feature =
    'the "Transaction Search" feature on your app at developer.paypal.com → ' +
    "Apps & Credentials";
  const published =
    read === "transactions"
      ? "a transaction to its reporting API"
      : "balances to its reporting API";

  let detail: string;
  if (refused === null) {
    detail =
      `Either ${feature} is off, or it was turned on after PayPal Emulator's token ` +
      "was minted: PayPal hands the same token back, without the new " +
      "scope, until it expires, up to nine hours after it was issued. Turn " +
      "the feature on if it is off, then try again. Once the scope is " +
      `granted, PayPal can take up to three hours to publish ${published}.`;
  } else if (refused.scopes.includes(REPORTING_SCOPE)) {
    detail =
      "The token PayPal Emulator used carries the reporting scope, so Transaction " +
      `Search is on for this app. PayPal can take up to three hours to ` +
      `publish ${published} after the feature is turned on, so try again ` +
      "later.";
  } else {
    const minted = fmtIsoLondon(new Date(refused.mintedAt).toISOString());
    const expires =
      refused.paypalExpiresAt === null
        ? ""
        : ` at ${fmtIsoLondon(new Date(refused.paypalExpiresAt).toISOString())}`;
    detail =
      `The token PayPal Emulator used, minted ${minted} (Europe/London), does not ` +
      `carry the reporting scope: either ${feature} is off, or it was ` +
      "turned on after that token was minted. PayPal Emulator has dropped the token, " +
      "but PayPal hands the same one back to every new request until it " +
      `expires${expires}, up to nine hours after it was issued. Turn the ` +
      `feature on if it is off, then press "${MINT_TOKEN_ACTION}" in the ` +
      "sync menu to have PayPal end the old token now.";
  }
  return new Error(`${what}, ${lost} ${detail} ${logRefusal(err, what)}`);
}

/**
 * Whether PayPal refused a reporting read for the ACTIVE pair with a token
 * that lacked REPORTING_SCOPE, with no scoped token minted since. The sync
 * menu offers MINT_TOKEN_ACTION on it. False offline: the emulator has no
 * scopes to refuse on and no token cache to end.
 */
export async function activeReportingScopeRefused(): Promise<boolean> {
  if (await isOffline()) return false;
  const active = await resolveCredentials();
  if (!active) return false;
  const key = tokenCacheKey(
    getSandboxApiBase(),
    active.clientId,
    active.secret,
  );
  return (
    globalForToken.__paypalEmulatorTokenCache?.get(key)?.reportingRefused ===
    true
  );
}

/** What `endActivePayPalToken` did, for the caller to record and report. */
export interface TokenTermination {
  /** The active profile's label. */
  label: string;
  /** When the terminate call was sent (ISO). */
  startedAt: string;
  durationMs: number;
  /** PayPal's status, or 0 when PayPal never answered. */
  status: number;
  /**
   * The form body sent, bearer token included. Only ever stored through
   * `redactForStorage` (lib/redact.ts), which masks it.
   */
  requestBody: string;
  /** PayPal's answer as text, redacted only on its way to storage. */
  responseBody: string;
  /** PayPal's refusal, or null when it ended the token. */
  error: PayPalApiError | null;
  /**
   * The scopes of the token minted after the old one ended, or null when
   * PayPal did not end it, or ended it and the new exchange then failed.
   */
  scopes: readonly string[] | null;
  /**
   * Why the exchange after a successful terminate failed, or null. The old
   * token is gone either way, and the next call exchanges on its own.
   */
  mintError: Error | null;
}

/** Why `endActivePayPalToken` refuses offline. */
export const TOKEN_TERMINATE_OFFLINE_MESSAGE =
  `PayPal Emulator is on the ${MODE_LABEL.offline.toLowerCase()}, which keeps no ` +
  `PayPal token to end. Set the ${MODE_CONTROL_LABEL} to ` +
  `${MODE_LABEL.sandbox} first.`;

/**
 * End the token PayPal is handing the ACTIVE sandbox app, then mint a new
 * one, so a feature enabled on the app since reaches PayPal Emulator now rather than
 * when the old token expires (#1024).
 *
 * `POST /v1/oauth2/token/terminate`, Basic auth with the app's own pair and
 * `token=<access token>` as the form body, as given in the accepted answer
 * at https://stackoverflow.com/questions/60841785. It is not in PayPal's
 * published REST specs, so a refusal is surfaced as PayPal's answer rather
 * than retried or guessed around.
 *
 * Sandbox only, always: the base is `getSandboxApiBase()`, never the
 * current target's, and offline is refused before anything is sent, so the
 * emulator pair can never reach it (the emulator serves no such route).
 * The token ended is the one an exchange returns now, the cached one or
 * PayPal's, which is the one PayPal keeps handing out.
 */
export async function endActivePayPalToken(): Promise<TokenTermination> {
  if (await isOffline()) throw new Error(TOKEN_TERMINATE_OFFLINE_MESSAGE);
  const active = await resolveCredentials();
  if (!active) throw new Error(NO_SANDBOX_CREDENTIALS_MESSAGE);
  const apiBase = getSandboxApiBase();
  const token = await exchangeToken(
    active.clientId,
    active.secret,
    active.label,
    apiBase,
  );

  const requestBody = `token=${encodeURIComponent(token)}`;
  const startedAt = Date.now();
  let status = 0;
  let responseBody = "";
  let error: PayPalApiError | null = null;
  try {
    const res = await paypalRequest(TOKEN_TERMINATE_PATH, {
      method: "POST",
      baseUrl: apiBase,
      basicAuth: Buffer.from(`${active.clientId}:${active.secret}`).toString(
        "base64",
      ),
      formBody: requestBody,
      // One attempt: a refusal is the answer to report, and a basic-auth
      // call has no bearer for the 401 re-authentication to replace.
      retries: 0,
      retryOn401: false,
    });
    status = res.status;
    responseBody = res.rawText;
  } catch (err) {
    if (!(err instanceof PayPalApiError)) throw err;
    error = err;
    status = err.status ?? 0;
    responseBody = err.rawBody();
  }
  const termination = {
    label: active.label,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    status,
    requestBody,
    responseBody,
    error,
  };
  if (error) return { ...termination, scopes: null, mintError: null };

  // PayPal ended it, so PayPal Emulator's copy is dead too: drop it and mint the
  // replacement now, so the answer can say whether it carries the scope.
  const key = tokenCacheKey(apiBase, active.clientId, active.secret);
  const ended = globalForToken.__paypalEmulatorTokenCache?.get(key);
  if (ended) ended.expiresAt = 0;
  // A failure here must not lose the terminate: the caller still records it
  // and says the old token was ended.
  try {
    await exchangeToken(active.clientId, active.secret, active.label, apiBase);
  } catch (err) {
    return {
      ...termination,
      scopes: null,
      mintError: err instanceof Error ? err : new Error(String(err)),
    };
  }
  const scopes =
    globalForToken.__paypalEmulatorTokenCache?.get(key)?.scopes ?? [];
  return { ...termination, scopes, mintError: null };
}

// ─── Transaction Search ───────────────────────────────────────────────────────

/**
 * One `transaction_details` entry, typed only as far as PayPal Emulator maps it. The
 * real record carries more (balances, subject, tracking ids, …); the whole
 * record still counts — it feeds the row's `sourceFingerprint`, so two rows
 * differing only in an unmapped field are never mistaken for repeats.
 */
interface PayPalTransactionDetail {
  transaction_info: {
    transaction_id: string;
    /**
     * PayPal: "A five-digit transaction event code that classifies the
     * transaction type based on money movement and debit or credit" — T0006
     * "Express Checkout payment", T0107 "Payment fee", T1106 "Payment
     * reversal", T1107 "Payment refund", and so on. Two rows sharing a
     * transaction_id are told apart by this first of all, so it is part of
     * PayPal Emulator's row key.
     */
    transaction_event_code?: string;
    transaction_status: string;
    transaction_amount: { value: string; currency_code: string };
    /** PayPal's fee, reported signed (negative when deducted). */
    fee_amount?: { value: string; currency_code: string };
    /** A related PayPal id, when one exists — an order only when the type says so. */
    paypal_reference_id?: string;
    /** ODR = order, TXN = transaction, SUB = subscription, PAP = pre-approved payment. */
    paypal_reference_id_type?: string;
    /** PayPal: "when work on a transaction began" — fixed, so it keys rows. */
    transaction_initiation_date: string;
    /**
     * PayPal: "when the transaction was LAST CHANGED". Mutable by definition,
     * so PayPal Emulator stores it but never keys on it.
     */
    transaction_updated_date?: string;
  };
  payer_info?: {
    email_address?: string;
    payer_name?: { given_name?: string; surname?: string };
  };
}

/**
 * The widest window Transaction Search accepts in one request: PayPal rejects
 * a `start_date`/`end_date` range over 31 days with a 400. Clamped inside the
 * fetcher, so no caller can get that 400 by asking for more; also bounds what
 * the settings page is allowed to persist (app/actions/sync.ts).
 */
export const MAX_TRANSACTION_SEARCH_DAYS = 31;

/**
 * Fetch transactions from the PayPal Transaction Search API.
 * Uses /v1/reporting/transactions (Orders v2 has no list-all endpoint).
 *
 * These are reporting records, NOT Orders v2 objects: they carry no intent
 * and their transaction_ids are not guaranteed to identify a capture, so they
 * map to PaymentTransaction — never to Order. See types/index.ts for the
 * split.
 *
 * PayPal states outright that "A transaction ID is not unique in the
 * reporting system" and that a response can list two rows with the same one —
 * each classified by its own `transaction_event_code` — so PayPal Emulator keys rows
 * itself. withRowKeys() is
 * handed the WHOLE response, across every page, because its reconciliation
 * (drop exact repeats, then number rows that still share an identity) has to
 * see all the rows at once to be consistent. See lib/payment-key.ts.
 *
 * `balance_affecting_records_only=N` is sent deliberately. It defaults to `Y`
 * server-side, which returns ONLY balance-affecting rows — and PayPal's own
 * example of one transaction id covering several rows is "one balance
 * affecting while the other is non-balance affecting", so the default hides
 * exactly the rows PayPal Emulator's row keys exist for. With `N`, a fee (T0107) or a
 * hold arrives as its own reporting row beside the payment it belongs to.
 *
 * `days` is clamped to MAX_TRANSACTION_SEARCH_DAYS: a wider range is a 400
 * from PayPal, and a stale config value asking for one must not turn every
 * sync into an error.
 *
 * `filters` are PayPal's own three narrowing parameters — transaction_status,
 * transaction_type and transaction_currency (lib/transaction-filters.ts).
 * They are applied by PayPal, not by PayPal Emulator: a row they exclude is never
 * fetched, never stored, and never counted. Each one is omitted when unset,
 * because PayPal treats an EMPTY parameter as a value and answers 400.
 *
 * Paginated: 500 per page (the API maximum), following total_pages up to a
 * safety cap of 20 pages (10k transactions) — plenty for a 31-day window in
 * a dev tool, and a guard against runaway loops on a misbehaving response.
 */
export async function fetchPayPalTransactions(
  token: string,
  days: number,
  filters: TransactionSearchFilters = {},
  options: SandboxRequestOptions = {},
): Promise<PaymentTransaction[]> {
  const clampedDays = Math.min(
    Math.max(1, Math.floor(days) || 1),
    MAX_TRANSACTION_SEARCH_DAYS,
  );
  const end = new Date();
  const start = new Date(end.getTime() - clampedDays * 24 * 60 * 60 * 1000);

  const MAX_PAGES = 20;
  // Unkeyed until every page is in: see withRowKeys() below.
  const all: UnkeyedTransaction[] = [];
  let page = 1;
  let totalPages = 1;

  do {
    const params = new URLSearchParams({
      // RFC 3339 / Internet date-time, exactly as the parameter documents it:
      // `YYYY-MM-DDTHH:MM:SSZ`, pattern `…([Zz]|[+-]hh:mm)`. `Z` is
      // explicitly allowed; `-0000` — an offset missing its colon — is not.
      start_date: start.toISOString(),
      end_date: end.toISOString(),
      fields: "all",
      // Default is "Y", which drops every non-balance-affecting row — the
      // fees and holds a transaction id shares with its payment.
      balance_affecting_records_only: "N",
      page_size: "500",
      page: String(page),
    });
    // Only the filters that are set: PayPal reads `transaction_status=` as a
    // status code of zero characters, not as "unfiltered".
    if (filters.status) params.set("transaction_status", filters.status);
    if (filters.type) params.set("transaction_type", filters.type);
    if (filters.currency) {
      params.set("transaction_currency", filters.currency);
    }

    let data: {
      transaction_details?: PayPalTransactionDetail[];
      total_pages?: number;
    };
    try {
      const res = await paypalRequest<typeof data>(
        `/v1/reporting/transactions?${params.toString()}`,
        {
          token,
          ...(options.sandbox && { baseUrl: getSandboxApiBase() }),
        },
      );
      data = res.data;
    } catch (err) {
      // Transaction Search is an opt-in app feature gated on one scope; a
      // 403 here means the token lacks it, not that the credentials are
      // wrong. Which of its three causes applies is the token's to say.
      if (err instanceof PayPalApiError && err.status === 403) {
        throw reportingRefusal(err, "transactions", token);
      }
      throw err;
    }

    totalPages = data.total_pages ?? 1;

    for (const d of data.transaction_details ?? []) {
      const info = d.transaction_info;
      const payer = d.payer_info;
      const name = payer?.payer_name
        ? `${payer.payer_name.given_name ?? ""} ${payer.payer_name.surname ?? ""}`.trim()
        : "";

      const fee = info.fee_amount
        ? parseFloat(info.fee_amount.value)
        : undefined;

      all.push({
        kind: "transaction",
        // PayPal's own id, kept verbatim for search and display. It does not
        // identify the ROW — withRowKeys() below derives that.
        transactionId: info.transaction_id,
        eventCode: info.transaction_event_code,
        status: mapTransactionStatus(info.transaction_status),
        amount: parseFloat(info.transaction_amount.value),
        currency: info.transaction_amount.currency_code,
        fee: Number.isFinite(fee) ? fee : undefined,
        // Kept verbatim, as a pair: the id alone says nothing without the
        // type that tells you whether it points at an order, another
        // transaction, a subscription, or a pre-approved payment. PayPal Emulator
        // never upgrades one into an "order id" unless the type says ODR.
        paypalReferenceId: info.paypal_reference_id,
        paypalReferenceType: info.paypal_reference_id_type,
        // customer is the identity/join key — subscribers key on email, so a
        // name here would split one person into two "customers". The name is
        // kept separately for display.
        customer: payer?.email_address || name || "Unknown",
        customerName: name || undefined,
        // PayPal reports these "in the time zone of the account", and the
        // store sorts and date-filters the column as TEXT — so both are
        // normalised to UTC here, at ingest. The RAW initiation date rides
        // along for the row key, which hashes it: normalising the stored
        // value must not move a key, or every saved row URL would break.
        createdAt: toUtcIso(info.transaction_initiation_date),
        initiationDateRaw: info.transaction_initiation_date,
        // Stored because it is real reporting data, but kept OUT of the row
        // key: PayPal restates it whenever the transaction changes, and a key
        // that moved on every update would break the row's URL.
        updatedAt: info.transaction_updated_date
          ? toUtcIso(info.transaction_updated_date)
          : undefined,
        // The whole source record, serialized: withRowKeys() judges paging
        // repeats on every field PayPal sent, not just the ones mapped above.
        sourceFingerprint: JSON.stringify(d),
        // No intent: Transaction Search does not report one, and inventing
        // "CAPTURE" here would put fabricated data in front of the developer.
      });
    }

    page++;
  } while (page <= totalPages && page <= MAX_PAGES);

  // Keyed once, over every page at once — occurrence numbering has to see the
  // whole response, and a row split across a paging overlap has to be
  // reconciled against its twin on the other page.
  return withRowKeys(all);
}

// ─── Reporting — balances ────────────────────────────────────────────────────

/** One `balances[]` entry, typed as far as the Overview card reads it. */
interface PayPalBalanceDetail {
  currency: string;
  primary?: boolean;
  total_balance: { value: string; currency_code: string };
  available_balance?: { value: string; currency_code: string };
  withheld_balance?: { value: string; currency_code: string };
}

/**
 * The balances PayPal Emulator shows, one entry per currency the account holds.
 * Amounts stay STRINGS all the way to the screen: PayPal reports money as a
 * decimal string, and parsing "1234.56" into a float to print it again is how
 * a dashboard invents a rounding error the account does not have.
 */
export interface AccountBalance {
  currency: string;
  primary: boolean;
  total: string;
  available: string | null;
  withheld: string | null;
}

export interface AccountBalances {
  balances: AccountBalance[];
  /** The instant the figures describe, per PayPal's `as_of_time`. */
  asOfTime: string | null;
  /** When PayPal last refreshed them — up to three hours behind real time. */
  lastRefreshTime: string | null;
}

/**
 * Fetch the account balances (GET /v1/reporting/balances).
 * https://developer.paypal.com/docs/api/transaction-search/v1/#balances_get
 *
 * PayPal's own note matters for how this is presented: "It takes a maximum of
 * three hours for balances to appear", so the card prints `last_refresh_time`
 * rather than implying the figure is live.
 *
 * The endpoint needs the Transaction Search feature enabled on the app —
 * the same 403 the transaction fetch above explains, translated by the same
 * `reportingRefusal`, because a developer who has not enabled it meets this
 * one FIRST (the Overview renders before anyone presses Sync).
 *
 * Offline this resolves to the emulator, which answers from the payments
 * PayPal Emulator has stored (lib/emulator/handlers/reporting.ts).
 */
export async function fetchPayPalBalances(
  token: string,
  opts: { currency?: string; timeoutMs?: number; sandbox?: boolean } = {},
): Promise<AccountBalances> {
  const params = new URLSearchParams();
  if (opts.currency) params.set("currency_code", opts.currency);
  const query = params.toString();

  let data: {
    balances?: PayPalBalanceDetail[];
    as_of_time?: string;
    last_refresh_time?: string;
  };
  try {
    const res = await paypalRequest<typeof data>(
      `/v1/reporting/balances${query ? `?${query}` : ""}`,
      {
        token,
        timeoutMs: opts.timeoutMs,
        ...(opts.sandbox && { baseUrl: getSandboxApiBase() }),
      },
    );
    data = res.data;
  } catch (err) {
    if (err instanceof PayPalApiError && err.status === 403) {
      throw reportingRefusal(err, "balances", token);
    }
    throw err;
  }

  return {
    balances: (data.balances ?? []).map((entry) => ({
      currency: entry.currency,
      primary: entry.primary === true,
      total: entry.total_balance.value,
      available: entry.available_balance?.value ?? null,
      withheld: entry.withheld_balance?.value ?? null,
    })),
    asOfTime: data.as_of_time ?? null,
    lastRefreshTime: data.last_refresh_time ?? null,
  };
}

// ─── Paginated lists ─────────────────────────────────────────────────────────

/**
 * Collect every page of a paginated list: page 1 first (to learn total_pages),
 * then the rest in parallel. Never silently truncates — past MAX_PAGES it
 * warns, because a resource that falls off the list would be misdiagnosed as
 * "missing" (catalog apply double-checks locked ids by direct GET, but the
 * log is what tells you the list was short).
 */
const MAX_PAGES = 10;
async function fetchAllPages<T>(
  label: string,
  fetchPage: (page: number) => Promise<{ items: T[]; totalPages: number }>,
): Promise<T[]> {
  const first = await fetchPage(1);
  const totalPages = Math.min(first.totalPages, MAX_PAGES);
  if (first.totalPages > MAX_PAGES) {
    console.warn(
      `[paypal] ${label}: ${first.totalPages} pages available but only ` +
        `${MAX_PAGES} fetched: resources beyond page ${MAX_PAGES} are not ` +
        `listed.`,
    );
  }
  const rest = await Promise.all(
    Array.from({ length: totalPages - 1 }, (_, i) => fetchPage(i + 2)),
  );
  return [first, ...rest].flatMap((r) => r.items);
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
  product_id?: string;
  billing_cycles?: PayPalBillingCycle[];
  create_time: string;
}

/**
 * Every billing plan the app can list, raw — the ONE plans query, shared by
 * the dashboard sync (fetchPayPalPlans) and the catalog diff
 * (fetchCatalogPlans), so the two can never drift apart.
 *
 * `status` is NOT sent: GET /v1/billing/plans documents `product_id`,
 * `page_size`, `page` and `total_required` and nothing else, so a `status`
 * filter is an undocumented parameter PayPal is free to ignore — and while it
 * was ignored, inactive plans arrived under the heading "active plans".
 * Callers that want one status filter for it themselves.
 *
 * Paginated: the plans API caps page_size at 20, so anything beyond 20 plans
 * needs total_required=true (which makes PayPal return total_pages) and a
 * page loop. fetchAllPages caps it at 10 pages (200 plans) and warns rather
 * than truncating silently.
 */
function fetchRawPlans(
  token: string,
  options: SandboxRequestOptions,
): Promise<PayPalPlan[]> {
  return fetchAllPages("plans", async (page) => {
    const { data } = await paypalRequest<{
      plans?: PayPalPlan[];
      total_pages?: number;
    }>(`/v1/billing/plans?page_size=20&page=${page}&total_required=true`, {
      token,
      // Without this the list returns minimal plan objects with no
      // billing_cycles — every plan would sync with no price at all.
      headers: { Prefer: "return=representation" },
      ...(options.sandbox && { baseUrl: getSandboxApiBase() }),
    });
    return { items: data.plans ?? [], totalPages: data.total_pages ?? 1 };
  });
}

/**
 * Fetch the ACTIVE billing plans for the dashboard, filtered HERE rather than
 * by a query parameter the API does not document (see fetchRawPlans). A plan
 * PayPal reports as CREATED or INACTIVE is not one the dashboard's "active
 * plans" list should carry.
 */
export async function fetchPayPalPlans(
  token: string,
  options: SandboxRequestOptions = {},
): Promise<BillingPlan[]> {
  const collected = await fetchRawPlans(token, options);

  return collected
    .filter((p) => p.status === "ACTIVE")
    .map((p): BillingPlan => {
      // Prefer the REGULAR billing cycle, fall back to first
      const cycle =
        p.billing_cycles?.find((c) => c.tenure_type === "REGULAR") ??
        p.billing_cycles?.[0];

      // The fixed price PayPal states, or null: a tiered or volume plan, or
      // a cycle with no pricing_scheme, states none, and 0 USD would be a
      // price and a currency nobody sent (#890).
      const price = parseWireMoney(cycle?.pricing_scheme?.fixed_price);
      const interval = (cycle?.frequency?.interval_unit ??
        "MONTH") as BillingPlan["interval"];

      return {
        id: p.id,
        // Only when PayPal reported one — the same rule the catalog's own
        // mapper follows: an absent product is unknown, not "no product".
        ...(p.product_id ? { productId: p.product_id } : {}),
        name: p.name,
        description: p.description ?? "",
        price,
        interval,
        intervalCount: cycle?.frequency?.interval_count ?? 1,
        subscribers: 0, // PayPal plans API doesn't expose subscriber count
        status: "ACTIVE",
        createdAt: p.create_time,
      };
    });
}

// ─── Catalog: products + plans (catalog-as-code) ─────────────────────────────
//
// Everything here goes through paypalRequest, so it routes to the emulator
// offline and to the sandbox otherwise (getApiBase) — one apply path, both
// modes.

export interface CreateProductInput {
  /** Explicit product id (PayPal honors it on create; stable across envs). */
  id: string;
  name: string;
  description: string;
  type: string;
  category: string;
}

/**
 * Create a catalog product (POST /v1/catalogs/products).
 *
 * `requestId` is the PayPal-Request-Id. Catalog apply passes a DERIVED one
 * (`catalog:product:<id>`) rather than letting paypalRequest mint a random
 * key: if a create succeeds but its result never reaches us (a lost response,
 * a crash before the lockfile write), the retry replays the same key and
 * PayPal returns the original resource instead of a duplicate.
 */
export async function createPayPalProduct(
  token: string,
  input: CreateProductInput,
  requestId?: string,
): Promise<{ id: string }> {
  const { data } = await paypalRequest<{ id: string }>(
    "/v1/catalogs/products",
    {
      method: "POST",
      token,
      ...(requestId ? { requestId } : {}),
      // Empty optional strings are OMITTED, not sent: PayPal types
      // `description` and `category` with `minLength: 1`, so `""` is a 400
      // (INVALID_STRING_LENGTH) rather than "no description".
      jsonBody: {
        id: input.id,
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        type: input.type,
        ...(input.category ? { category: input.category } : {}),
      },
      validate: (d) =>
        typeof (d as { id?: unknown })?.id === "string" ? null : "missing id",
    },
  );
  return { id: data.id };
}

/** List catalog products (GET /v1/catalogs/products), paginated. */
export async function fetchPayPalProducts(
  token: string,
): Promise<LiveProduct[]> {
  return fetchAllPages("products", async (page) => {
    const { data } = await paypalRequest<{
      products?: Array<{ id: string; name?: string }>;
      total_pages?: number;
    }>(`/v1/catalogs/products?page_size=20&page=${page}&total_required=true`, {
      token,
    });
    return {
      items: (data.products ?? []).map((p) => ({
        id: p.id,
        name: p.name ?? "",
      })),
      totalPages: data.total_pages ?? 1,
    };
  });
}

export interface CreatePlanInput {
  /** Offline deterministic id; PayPal ignores it and assigns its own. */
  id?: string;
  productId: string;
  name: string;
  description: string;
  currency: string;
  price: number;
  interval: BillingPlan["interval"];
  intervalCount: number;
  trial?: { days: number; price: number };
}

/**
 * Build the TRIAL (optional) + REGULAR billing_cycles a plan-create needs.
 * Every price goes out in its currency's decimal places (formatWireValue):
 * `"19.99"` for USD, `"1000"` for JPY, never a blanket two (#839).
 */
function billingCyclesFor(input: CreatePlanInput): Record<string, unknown>[] {
  const cycles: Record<string, unknown>[] = [];
  let sequence = 1;
  if (input.trial) {
    cycles.push({
      tenure_type: "TRIAL",
      sequence: sequence++,
      total_cycles: 1,
      frequency: { interval_unit: "DAY", interval_count: input.trial.days },
      pricing_scheme: {
        fixed_price: {
          value: formatWireValue(input.trial.price, input.currency),
          currency_code: input.currency,
        },
      },
    });
  }
  cycles.push({
    tenure_type: "REGULAR",
    sequence: sequence,
    total_cycles: 0, // infinite
    frequency: {
      interval_unit: input.interval,
      interval_count: input.intervalCount,
    },
    pricing_scheme: {
      fixed_price: {
        value: formatWireValue(input.price, input.currency),
        currency_code: input.currency,
      },
    },
  });
  return cycles;
}

/** The billing_cycle_sequence of the REGULAR cycle (2 with a trial, else 1). */
export function regularCycleSequence(hasTrial: boolean): number {
  return hasTrial ? 2 : 1;
}

/**
 * Create a billing plan (POST /v1/billing/plans).
 *
 * `requestId` is the PayPal-Request-Id — catalog apply passes
 * `catalog:plan:<planKey@CUR>`, so a create whose response is lost can never
 * mint a second plan for the same logical key (see createPayPalProduct).
 */
export async function createPayPalPlan(
  token: string,
  input: CreatePlanInput,
  requestId?: string,
): Promise<{ id: string }> {
  const { data } = await paypalRequest<{ id: string }>("/v1/billing/plans", {
    method: "POST",
    token,
    ...(requestId ? { requestId } : {}),
    jsonBody: {
      ...(input.id ? { id: input.id } : {}),
      product_id: input.productId,
      name: input.name,
      // Omitted when blank — PayPal's `description` is `minLength: 1`.
      ...(input.description ? { description: input.description } : {}),
      status: "ACTIVE",
      billing_cycles: billingCyclesFor(input),
      payment_preferences: {
        auto_bill_outstanding: true,
        payment_failure_threshold: 3,
      },
    },
    validate: (d) =>
      typeof (d as { id?: unknown })?.id === "string" ? null : "missing id",
  });
  return { id: data.id };
}

/**
 * Update a plan's regular price in place
 * (POST /v1/billing/plans/{id}/update-pricing-schemes). 204 on success.
 */
export async function updatePayPalPlanPricing(
  token: string,
  planId: string,
  opts: { price: number; currency: string; hasTrial: boolean },
): Promise<void> {
  await paypalRequest(
    `/v1/billing/plans/${encodeURIComponent(planId)}/update-pricing-schemes`,
    {
      method: "POST",
      token,
      jsonBody: {
        pricing_schemes: [
          {
            billing_cycle_sequence: regularCycleSequence(opts.hasTrial),
            pricing_scheme: {
              fixed_price: {
                value: formatWireValue(opts.price, opts.currency),
                currency_code: opts.currency,
              },
            },
          },
        ],
      },
    },
  );
}

/**
 * Update a plan's mutable metadata in place
 * (PATCH /v1/billing/plans/{id}). 204 on success.
 *
 * PayPal's plan PATCH takes JSON-patch operations and accepts exactly four
 * paths: /name, /description, /payment_preferences/* and /taxes/percentage.
 * The catalog declares the first two, so those are the two this sends —
 * `replace` per field, and only for the fields that actually moved, so a
 * rename never rewrites a description the developer didn't touch.
 */
export async function updatePayPalPlanDetails(
  token: string,
  planId: string,
  fields: Array<{ field: "name" | "description"; to: string }>,
): Promise<void> {
  if (fields.length === 0) return;
  await paypalRequest(`/v1/billing/plans/${encodeURIComponent(planId)}`, {
    method: "PATCH",
    token,
    jsonBody: fields.map((f) => ({
      op: "replace",
      path: `/${f.field}`,
      value: f.to,
    })),
  });
}

/**
 * Reactivate a plan (POST /v1/billing/plans/{id}/activate). 204 on success.
 *
 * A plan PayPal holds as INACTIVE takes no new subscriptions, so a catalog
 * that declares it is drifted until this runs. Existing subscribers and the
 * plan id are untouched — that's why apply reactivates rather than recreating.
 */
export async function activatePayPalPlan(
  token: string,
  planId: string,
): Promise<void> {
  await paypalRequest(
    `/v1/billing/plans/${encodeURIComponent(planId)}/activate`,
    { method: "POST", token },
  );
}

/** Parse a raw API plan into the shape the diff engine compares. */
function toLivePlan(p: PayPalPlan): LivePlan {
  const regular =
    p.billing_cycles?.find((c) => c.tenure_type === "REGULAR") ??
    p.billing_cycles?.[0];
  const trialCycle = p.billing_cycles?.find((c) => c.tenure_type === "TRIAL");
  // Null when the REGULAR cycle states no fixed price, as fetchPayPalPlans
  // reads it: 0 USD would be compared as a price PayPal holds (#890).
  const price = parseWireMoney(regular?.pricing_scheme?.fixed_price);
  const interval = (regular?.frequency?.interval_unit ??
    "MONTH") as BillingPlan["interval"];

  let trial: LivePlan["trial"];
  if (trialCycle) {
    const unit = trialCycle.frequency?.interval_unit ?? "DAY";
    const count = trialCycle.frequency?.interval_count ?? 0;
    const perUnit =
      unit === "DAY" ? 1 : unit === "WEEK" ? 7 : unit === "YEAR" ? 365 : 30;
    trial = {
      days: perUnit * count,
      price: parseFloat(trialCycle.pricing_scheme?.fixed_price?.value ?? "0"),
    };
  }

  return {
    id: p.id,
    name: p.name,
    // Only when PayPal reported one: an absent description is unknown, and
    // the diff must not read "unknown" as "the developer cleared it".
    ...(p.description !== undefined ? { description: p.description } : {}),
    // The status verbatim, not narrowed to ACTIVE/INACTIVE: CREATED is a real
    // third value, and the diff reports what PayPal actually holds.
    status: p.status,
    price,
    interval,
    intervalCount: regular?.frequency?.interval_count ?? 1,
    ...(trial ? { trial } : {}),
    ...(p.product_id ? { productId: p.product_id } : {}),
  };
}

/**
 * Fetch plans as the diff engine needs them — including the TRIAL cycle, which
 * fetchPayPalPlans (dashboard-oriented) drops. Parses REGULAR for price /
 * currency / interval and TRIAL for the trial window.
 *
 * Every status is returned: the diff engine compares a declared plan against
 * whatever PayPal holds, and a plan gone INACTIVE is a difference to report,
 * not a plan to re-create.
 */
export async function fetchCatalogPlans(token: string): Promise<LivePlan[]> {
  const collected = await fetchRawPlans(token, {});
  return collected.map(toLivePlan);
}

/**
 * Fetch one plan by id (GET /v1/billing/plans/{id}), or null when it doesn't
 * exist. Apply uses this to double-check a lockfile-recorded id that's absent
 * from the paginated list before concluding "create" — the list truncates at
 * MAX_PAGES, and a false "missing" would mint a duplicate plan.
 */
export async function fetchCatalogPlanById(
  token: string,
  planId: string,
): Promise<LivePlan | null> {
  try {
    const { data } = await paypalRequest<PayPalPlan>(
      `/v1/billing/plans/${encodeURIComponent(planId)}`,
      { token },
    );
    return toLivePlan(data);
  } catch (err) {
    if (err instanceof PayPalApiError && err.status === 404) return null;
    throw err;
  }
}

/** What a plan states about the subscriptions it bills: its name and price. */
export interface PlanTerms {
  /** Absent when PayPal reported none. */
  name?: string;
  /** The REGULAR cycle's fixed price; null when the plan states none. */
  price: Money | null;
}

/**
 * One plan's name and recurring price as PayPal holds it now
 * (GET /v1/billing/plans/{id}), or null when PayPal has no such plan.
 *
 * For a subscription priced by a plan PayPal Emulator has not synced. Read
 * the way the list mappers above read it: `price` is the REGULAR cycle's
 * fixed price when PayPal states one, and null when it does not, never 0 USD.
 */
export async function fetchPayPalPlanPricing(
  token: string,
  planId: string,
): Promise<PlanTerms | null> {
  try {
    const { data } = await paypalRequest<PayPalPlan>(
      `/v1/billing/plans/${encodeURIComponent(planId)}`,
      { token },
    );
    const regular = data.billing_cycles?.find(
      (c) => c.tenure_type === "REGULAR",
    );
    return {
      ...(typeof data.name === "string" && data.name !== ""
        ? { name: data.name }
        : {}),
      price: parseWireMoney(regular?.pricing_scheme?.fixed_price),
    };
  } catch (err) {
    if (err instanceof PayPalApiError && err.status === 404) return null;
    throw err;
  }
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
  options: SandboxRequestOptions = {},
): Promise<WebhookEndpoint[]> {
  const { data } = await paypalRequest<{ webhooks?: PayPalWebhook[] }>(
    "/v1/notifications/webhooks",
    {
      token,
      ...(options.sandbox && { baseUrl: getSandboxApiBase() }),
    },
  );

  return (data.webhooks ?? []).map((w): WebhookEndpoint => ({
    id: w.id,
    url: w.url,
    events: w.event_types?.map((e) => e.name) ?? [],
    createdAt: w.create_time ?? nowIso(),
  }));
}

/**
 * Register a new webhook endpoint with the PayPal app.
 * Works offline too — the emulator serves the same route.
 *
 * Sent exactly once (#860). Webhooks v1 declares no PayPal-Request-Id
 * (lib/emulator/idempotent-replay.ts, NO_HEADER_WEBHOOKS), so the key the
 * transport adds to every POST dedupes nothing here: a retry after a timeout
 * or a 5xx whose first attempt reached PayPal is a second create, refused as
 * a duplicate URL while the endpoint the first one made is never recorded.
 * A caller that cannot tell whether the create landed has to look
 * (registerTunnelWebhook in lib/tunnel-webhook.ts). A 429 is not retried
 * either; it surfaces with its `retryAfterMs` for the caller.
 */
export async function createPayPalWebhookEndpoint(
  token: string,
  url: string,
  events: string[],
): Promise<WebhookEndpoint> {
  const { data } = await paypalRequest<{
    id: string;
    url: string;
    event_types?: Array<{ name: string }>;
  }>("/v1/notifications/webhooks", {
    method: "POST",
    token,
    retries: 0,
    jsonBody: {
      url,
      event_types: events.map((name) => ({ name })),
    },
    validate: (d) =>
      typeof (d as { id?: unknown })?.id === "string" ? null : "missing id",
  });

  return {
    id: data.id,
    url: data.url,
    events: data.event_types?.map((e) => e.name) ?? events,
    createdAt: nowIso(),
  };
}

/**
 * Update a registered endpoint in place
 * (PATCH /v1/notifications/webhooks/{id}).
 * https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_update
 *
 * PayPal takes a JSON Patch array here and, in its own words, "supports only
 * the `replace` operation" against `/url` and `/event_types` — so this sends
 * exactly those. Editing an endpoint rather than deleting and re-creating it
 * keeps the webhook ID, which is what every stored delivery, every
 * verify-webhook-signature call and PayPal's own simulator refer to.
 *
 * Returns the endpoint as PayPal restated it, so the caller stores what the
 * account now holds rather than what it asked for.
 */
export async function updatePayPalWebhookEndpoint(
  token: string,
  webhookId: string,
  changes: { url?: string; events?: string[] },
): Promise<WebhookEndpoint> {
  const patch: Array<{ op: "replace"; path: string; value: unknown }> = [];
  if (changes.url !== undefined) {
    patch.push({ op: "replace", path: "/url", value: changes.url });
  }
  if (changes.events !== undefined) {
    patch.push({
      op: "replace",
      path: "/event_types",
      value: changes.events.map((name) => ({ name })),
    });
  }
  if (patch.length === 0) {
    throw new Error("Nothing to update: pass a url, event types, or both.");
  }

  const { data } = await paypalRequest<PayPalWebhook>(
    `/v1/notifications/webhooks/${encodeURIComponent(webhookId)}`,
    {
      method: "PATCH",
      token,
      jsonBody: patch,
      validate: (d) =>
        d && typeof d === "object" && "id" in d && typeof d.id === "string"
          ? null
          : "missing id",
    },
  );

  return {
    id: data.id,
    url: data.url,
    events: data.event_types?.map((e) => e.name) ?? [],
    createdAt: data.create_time ?? nowIso(),
  };
}

/**
 * Delete a registered webhook endpoint from the PayPal app.
 * Called from the PayPal Emulator webhooks page to clean up orphaned tunnel endpoints.
 */
export async function deletePayPalWebhookEndpoint(
  token: string,
  webhookId: string,
): Promise<void> {
  // 204 = deleted, 404 = already gone — both are acceptable
  await paypalRequest(
    `/v1/notifications/webhooks/${encodeURIComponent(webhookId)}`,
    {
      method: "DELETE",
      token,
      allowStatuses: [404],
    },
  );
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
  const { data } = await paypalRequest<PayPalOrderResponse>(
    "/v2/checkout/orders",
    {
      method: "POST",
      token,
      jsonBody: {
        intent,
        purchase_units: [
          { amount: { currency_code: currency, value: amount } },
        ],
      },
      validate: (d) =>
        typeof (d as { id?: unknown })?.id === "string" ? null : "missing id",
    },
  );

  const approveUrl = data.links?.find((l) => l.rel === "approve")?.href ?? null;
  return { raw: data, orderId: data.id, approveUrl };
}

/**
 * One Orders v2 order fetched by id (GET /v2/checkout/orders/{id}) — the
 * fields PayPal Emulator maps into a payment row, typed only that far. Returned raw
 * (not as a domain Order) so the caller owns the mapping, exactly like the
 * subscription read below.
 */
export interface PayPalOrderDetail {
  id: string;
  status: string;
  intent?: string;
  purchase_units?: Array<{
    amount?: { value?: string; currency_code?: string };
  }>;
  payer?: {
    email_address?: string;
    name?: { given_name?: string; surname?: string };
  };
  create_time?: string;
}

/**
 * Fetch one order by id (GET /v2/checkout/orders/{id}), or null when the id
 * names nothing — the read the buyer-approval page runs after a real PayPal
 * return so the approved order lands in the dashboard. Routed through
 * getApiBase, so offline it would hit the emulator (the caller guards
 * against that).
 */
export async function fetchPayPalOrderById(
  token: string,
  orderId: string,
): Promise<PayPalOrderDetail | null> {
  try {
    const { data } = await paypalRequest<PayPalOrderDetail>(
      `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
      { token },
    );
    return data;
  } catch (err) {
    if (err instanceof PayPalApiError && err.status === 404) return null;
    throw err;
  }
}

/** Capture an approved order via the Orders v2 API. */
export async function capturePayPalOrder(
  token: string,
  orderId: string,
): Promise<{ raw: unknown }> {
  const { data } = await paypalRequest(
    `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
    { method: "POST", token },
  );
  return { raw: data };
}

/** Authorize an approved AUTHORIZE-intent order via the Orders v2 API. */
export async function authorizePayPalOrder(
  token: string,
  orderId: string,
): Promise<{ raw: unknown; authorizationId: string | null }> {
  const { data } = await paypalRequest<{
    purchase_units?: Array<{
      payments?: { authorizations?: Array<{ id?: string }> };
    }>;
  }>(`/v2/checkout/orders/${encodeURIComponent(orderId)}/authorize`, {
    method: "POST",
    token,
  });

  const authorizationId =
    data.purchase_units?.[0]?.payments?.authorizations?.[0]?.id ?? null;
  return { raw: data, authorizationId };
}

/**
 * Capture a previously-created authorization.
 *
 * Sends `final_capture: true`. The field defaults to false, which leaves the
 * authorization open for further captures — and PayPal Emulator's sandbox presents
 * this as the one act that moves the money, so an authorization still sitting
 * there afterwards (holding the buyer's funds until it expires) contradicts
 * what the UI just said. Partial captures are a multi-call flow PayPal Emulator does
 * not model; a developer who needs one calls PayPal directly.
 */
export async function captureAuthorizationById(
  token: string,
  authorizationId: string,
): Promise<{ raw: unknown }> {
  const { data } = await paypalRequest(
    `/v2/payments/authorizations/${encodeURIComponent(authorizationId)}/capture`,
    { method: "POST", token, jsonBody: { final_capture: true } },
  );
  return { raw: data };
}

/** Void an authorization, releasing the reserved funds. 204 on success. */
export async function voidAuthorizationById(
  token: string,
  authorizationId: string,
): Promise<{ raw: unknown }> {
  await paypalRequest(
    `/v2/payments/authorizations/${encodeURIComponent(authorizationId)}/void`,
    { method: "POST", token },
  );
  // 204 No Content on success
  return { raw: { message: "Authorization voided: funds released." } };
}

/**
 * Refund a capture by its capture id. Offline the emulator resolves CAP-X
 * back to its order; online the Transaction Search ids PayPal Emulator syncs ARE the
 * capture ids, so they pass straight through.
 */
export async function refundCaptureById(
  token: string,
  captureId: string,
  amount?: { value: string; currencyCode: string },
): Promise<{ raw: unknown }> {
  const { data } = await paypalRequest(
    `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`,
    {
      method: "POST",
      token,
      // No amount = full refund, exactly like calling PayPal directly.
      ...(amount
        ? {
            jsonBody: {
              amount: {
                value: amount.value,
                currency_code: amount.currencyCode,
              },
            },
          }
        : {}),
    },
  );
  return { raw: data };
}

// ─── Sandbox — Subscriptions v1 ──────────────────────────────────────────────
// The Subscriptions API only exists as v1 (/v1/billing/subscriptions) —
// there is no v2, even though Orders is v2.

interface PayPalSubscriptionResponse {
  id: string;
  status: string;
  links?: PayPalOrderLink[];
}

/**
 * One Subscriptions v1 subscription fetched by id — the fields PayPal Emulator mirrors
 * into a subscriber row, typed only that far (mapping is the caller's, like
 * the order read above and lib/webhook-processing.ts).
 */
export interface PayPalSubscriptionDetail {
  id: string;
  status: string;
  plan_id?: string;
  plan?: { name?: string };
  subscriber?: {
    email_address?: string;
    name?: { given_name?: string; surname?: string };
  };
  billing_info?: {
    next_billing_time?: string;
    last_payment?: { amount?: { value?: string; currency_code?: string } };
  };
  create_time?: string;
}

/**
 * Fetch one subscription by id (GET /v1/billing/subscriptions/{id}), or null
 * when the id names nothing — the read the buyer-approval page runs after a
 * real PayPal subscription return so the active subscription lands in the
 * dashboard. See fetchPayPalOrderById for why a read is always allowed.
 */
export async function fetchPayPalSubscriptionById(
  token: string,
  subscriptionId: string,
): Promise<PayPalSubscriptionDetail | null> {
  try {
    const { data } = await paypalRequest<PayPalSubscriptionDetail>(
      `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { token },
    );
    return data;
  } catch (err) {
    if (err instanceof PayPalApiError && err.status === 404) return null;
    throw err;
  }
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
  const { returnUrl, cancelUrl } = getApprovalReturnUrls();
  const { data } = await paypalRequest<PayPalSubscriptionResponse>(
    "/v1/billing/subscriptions",
    {
      method: "POST",
      token,
      jsonBody: {
        plan_id: planId,
        subscriber: {
          name: { given_name: givenName, surname },
          email_address: email,
        },
        application_context: {
          return_url: returnUrl,
          cancel_url: cancelUrl,
        },
      },
      validate: (d) =>
        typeof (d as { id?: unknown })?.id === "string" ? null : "missing id",
    },
  );

  const approveUrl = data.links?.find((l) => l.rel === "approve")?.href ?? null;
  return { raw: data, subscriptionId: data.id, approveUrl };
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
  await paypalRequest(
    `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/${action}`,
    { method: "POST", token, jsonBody: { reason } },
  );
}

/**
 * Revise a subscription onto a different plan. Real PayPal returns an
 * approve link when the change needs buyer consent — the plan does NOT
 * change until the buyer approves it there.
 */
export async function revisePayPalSubscription(
  token: string,
  subscriptionId: string,
  planId: string,
): Promise<{ raw: unknown; approveUrl: string | null }> {
  const { data } = await paypalRequest<{
    plan_id?: string;
    links?: PayPalOrderLink[];
  }>(`/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/revise`, {
    method: "POST",
    token,
    jsonBody: { plan_id: planId },
  });
  const approveUrl = data.links?.find((l) => l.rel === "approve")?.href ?? null;
  return { raw: data, approveUrl };
}

export function suspendPayPalSubscription(
  token: string,
  subscriptionId: string,
  reason = "Suspended from PayPal Emulator",
): Promise<void> {
  return postSubscriptionAction(token, subscriptionId, "suspend", reason);
}

export function cancelPayPalSubscription(
  token: string,
  subscriptionId: string,
  reason = "Cancelled from PayPal Emulator",
): Promise<void> {
  return postSubscriptionAction(token, subscriptionId, "cancel", reason);
}

export function activatePayPalSubscription(
  token: string,
  subscriptionId: string,
  reason = "Reactivated from PayPal Emulator",
): Promise<void> {
  return postSubscriptionAction(token, subscriptionId, "activate", reason);
}

// ─── Sandbox — Webhook simulation ─────────────────────────────────────────────

/**
 * The `resource_version` simulate-event needs per event type — the version of
 * the resource PayPal embeds in the simulated payload. Types absent here fall
 * back to DEFAULT_RESOURCE_VERSION.
 *
 * `resource_type` is deliberately NOT here: the simulate_event schema takes
 * `webhook_id`, `url`, `event_type` and `resource_version` only, so sending
 * one asks PayPal to honour a field it does not define.
 */
const WEBHOOK_RESOURCE_VERSIONS: Record<string, string> = {
  [WEBHOOK_EVENTS.CAPTURE_COMPLETED]: "2.0",
  [WEBHOOK_EVENTS.CAPTURE_DENIED]: "2.0",
  [WEBHOOK_EVENTS.CAPTURE_REFUNDED]: "2.0",
  [WEBHOOK_EVENTS.CAPTURE_PENDING]: "2.0",
  [WEBHOOK_EVENTS.ORDER_APPROVED]: "2.0",
  [WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED]: "5.0",
  [WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED]: "5.0",
  [WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED]: "5.0",
  [WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED]: "5.0",
  [WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED]: "5.0",
  [WEBHOOK_EVENTS.SALE_COMPLETED]: "1.0",
  // v1 resources both: the refund of a sale, not the Payments v2 refund.
  [WEBHOOK_EVENTS.SALE_REFUNDED]: "1.0",
  [WEBHOOK_EVENTS.SALE_REVERSED]: "1.0",
};

/** What the Payments v2 resources use, and the commonest case. */
const DEFAULT_RESOURCE_VERSION = "2.0";

/**
 * The simulate-event request body, exactly as it goes to PayPal — every field
 * the schema defines and nothing else. Exported so the Sandbox page can show
 * the real request rather than a hand-written approximation of it.
 */
export function simulateEventBody(
  webhookId: string,
  eventType: string,
): { webhook_id: string; event_type: string; resource_version: string } {
  return {
    webhook_id: webhookId,
    event_type: eventType,
    resource_version:
      WEBHOOK_RESOURCE_VERSIONS[eventType] ?? DEFAULT_RESOURCE_VERSION,
  };
}

/**
 * Ask PayPal to deliver a simulated webhook event to the registered endpoint.
 * Uses /v1/notifications/simulate-event — requires a registered webhook ID.
 *
 * Returns PayPal's own 202 body (the simulated event envelope: its id, type
 * and resource), so the Sandbox page shows what PayPal is about to deliver.
 * The canned sentence is only a fallback for an empty body.
 *
 * Sent exactly once, for the reason createPayPalWebhookEndpoint gives: no
 * PayPal-Request-Id on Webhooks v1, so a retry of an attempt that reached
 * PayPal delivers the simulated event to the developer's handler twice.
 */
export async function simulatePayPalWebhook(
  token: string,
  webhookId: string,
  eventType: string,
): Promise<{ raw: unknown }> {
  const { rawText, data } = await paypalRequest(
    "/v1/notifications/simulate-event",
    {
      method: "POST",
      token,
      jsonBody: simulateEventBody(webhookId, eventType),
      retries: 0,
    },
  );

  return {
    raw: rawText.trim()
      ? data
      : {
          message:
            "Webhook event simulated: PayPal is delivering it to your endpoint.",
        },
  };
}

// ─── Webhook signature verification ───────────────────────────────────────────

/**
 * Outcome of asking PayPal about a delivery.
 *
 *   SUCCESS / FAILURE — PayPal answered. Both are DEFINITIVE, and FAILURE is
 *                       final: the payload is forged or was modified.
 *   REJECTED          — PayPal refused the QUESTION: it answered 400/422,
 *                       meaning the verification request itself is invalid
 *                       (junk cert_url, malformed fields). Also final —
 *                       asking the identical question again cannot change the
 *                       answer — but it is a verdict on the request, not on
 *                       the signature, so callers settle it as unverified,
 *                       never as failed.
 *   UNAVAILABLE       — PayPal did not answer, or answered something PayPal Emulator
 *                       cannot read: network error, timeout, token failure,
 *                       auth/config trouble (401/403/404), rate limit,
 *                       outage, unexpected `verification_status`. Says nothing
 *                       about the delivery, so it must never be treated as a
 *                       failure — asking again can still produce the answer.
 */
export type WebhookSignatureCheck =
  "SUCCESS" | "FAILURE" | "REJECTED" | "UNAVAILABLE";

/** The statuses that mean PayPal read the request and rejected its content. */
const REJECTED_STATUSES = new Set([400, 422]);

/**
 * Ask PayPal whether a received webhook delivery is genuine, via
 * POST /v1/notifications/verify-webhook-signature.
 *
 * `webhookId` must be the id of the endpoint PayPal delivered to — for PayPal Emulator
 * that's the tunnel's auto-registered webhook. The four-way return keeps
 * "PayPal says no" apart from "PayPal Emulator could not ask" — the whole basis of the
 * recoverable pending state (lib/webhook-policy.ts) — and apart from "PayPal
 * refused to be asked", which must NOT become pending: junk signature values
 * draw a 400 every time, and holding them would let any internet sender grow
 * an unresolvable held queue behind a retryable 503.
 *
 * `budget` bounds the call for callers that answer on a clock. The receive
 * route has PayPal's ~30s acknowledgement window to fit in, so it asks once
 * with a short timeout and lets "no answer" become the recoverable pending
 * state; omitted, the shared client's default 15s × 3 attempts apply, which
 * is what an operator-driven re-verify wants.
 */
export async function verifyPayPalWebhookSignature(
  token: string,
  webhookId: string,
  headers: Record<string, string>,
  rawBody: string,
  budget: { timeoutMs?: number; retries?: number } = {},
): Promise<WebhookSignatureCheck> {
  try {
    JSON.parse(rawBody);
  } catch {
    // Not JSON, so PayPal was never going to be able to verify it. Reported
    // as UNAVAILABLE, and the caller's plausibility gate (which requires a
    // parsed body) keeps it out of the pending state.
    return "UNAVAILABLE";
  }

  // The signature covers the BYTES PayPal sent, so the received body is
  // spliced in verbatim instead of being re-serialised from the parsed
  // object: a JSON round trip is free to reorder keys, reformat numbers and
  // rewrite unicode escapes, none of which the signature tolerates.
  const requestBody =
    "{" +
    [
      `"auth_algo":${JSON.stringify(headers["paypal-auth-algo"] ?? "")}`,
      `"cert_url":${JSON.stringify(headers["paypal-cert-url"] ?? "")}`,
      `"transmission_id":${JSON.stringify(headers["paypal-transmission-id"] ?? "")}`,
      `"transmission_sig":${JSON.stringify(headers["paypal-transmission-sig"] ?? "")}`,
      `"transmission_time":${JSON.stringify(headers["paypal-transmission-time"] ?? "")}`,
      `"webhook_id":${JSON.stringify(webhookId)}`,
      `"webhook_event":${rawBody}`,
    ].join(",") +
    "}";

  let data: { verification_status?: string } | null;
  try {
    const res = await paypalRequest<typeof data>(
      "/v1/notifications/verify-webhook-signature",
      {
        method: "POST",
        token,
        rawJsonBody: requestBody,
        timeoutMs: budget.timeoutMs,
        retries: budget.retries,
        // Not a dashboard action: this verifies an inbound delivery, and its
        // verdict is already on the webhook event (#1239).
        record: false,
      },
    );
    data = res.data;
  } catch (err) {
    if (
      err instanceof PayPalApiError &&
      err.status !== null &&
      REJECTED_STATUSES.has(err.status)
    ) {
      return "REJECTED";
    }
    // Transport, auth or API error — no verdict was received. (401/403/404
    // stay here on purpose: an expired token or a misconfigured base is
    // PayPal Emulator-side and temporary, so the delivery stays recoverable.)
    return "UNAVAILABLE";
  }

  if (data?.verification_status === "SUCCESS") return "SUCCESS";
  if (data?.verification_status === "FAILURE") return "FAILURE";
  // A 200 whose body PayPal Emulator cannot read — non-JSON, an unexpected shape, or
  // the JSON literal `null` — is not a verdict either.
  return "UNAVAILABLE";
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
 * One webhook event exactly as PayPal's webhooks-events API returned it —
 * poll mode stores and forwards `body` verbatim so the developer's handler
 * sees the same envelope a pushed delivery would carry.
 */
export interface RawWebhookEventEnvelope {
  id: string;
  eventType: string;
  createTime: string;
  body: Record<string, unknown>;
}

/** One page of /v1/notifications/webhooks-events. */
interface RawWebhookEventsPage {
  events?: Array<Record<string, unknown>>;
  links?: Array<{ href?: unknown; rel?: unknown }>;
}

/**
 * The path+query of `links[rel="next"]`, or null when the list offered none
 * (or offered one that cannot be a path on the API base).
 *
 * PayPal returns an ABSOLUTE href; paypalRequest builds its URL from the
 * configured API base, so only the path may be passed on — handing it the
 * absolute href would escape the base and, in offline mode, bypass the
 * emulator entirely.
 *
 * A pathname that does not start with `/` is REFUSED rather than returned.
 * For an http(s) href the parser always yields a leading slash, but a
 * non-special scheme keeps the rest of the href in the pathname verbatim:
 * `mailto:evil.example/v1/x` (equally `urn:`, `data:`, `x:`) parses to
 * pathname `evil.example/v1/x`, which the base then absorbed into its own
 * authority — the poller dialled
 * `https://api-m.sandbox.paypal.comevil.example/v1/x`, a host anyone can
 * register, with the sandbox bearer token attached, once per page for up to
 * MAX_PAGES pages. paypalRequest now refuses that join outright
 * (apiRequestUrl in lib/paypal-http.ts); this check keeps the intent legible
 * where the untrusted href is read, and stops pagination cleanly instead of
 * throwing mid-window.
 *
 * A refusal WARNS, like the MAX_PAGES cap below and for the same reason: the
 * caller advances the poll watermark on the strength of a fully consumed
 * window, so a stopped page reads as "no more events" and everything behind
 * it is dropped. Silent, that is a poisoned page truncating a poll window
 * with no symptom at all.
 */
function nextWebhookEventsPage(
  links: RawWebhookEventsPage["links"],
): string | null {
  for (const link of links ?? []) {
    if (typeof link?.rel !== "string" || link.rel.toLowerCase() !== "next") {
      continue;
    }
    if (typeof link.href !== "string" || !link.href) continue;
    try {
      // A base is required to parse a relative href and is then discarded —
      // only pathname + search are read. Deliberately not a PayPal host: no
      // request is ever made to it, and naming one here would put a
      // production URL in the source for a string nobody dials.
      const url = new URL(link.href, "https://placeholder.invalid");
      if (!url.pathname.startsWith("/")) {
        console.warn(
          `[paypal] webhooks-events: refused a next link with a ` +
            `"${url.protocol}" scheme: only a path on the configured API ` +
            `base can be followed, so pagination stopped here and events ` +
            `behind it were not fetched this pass.`,
        );
        return null;
      }
      return `${url.pathname}${url.search}`;
    } catch {
      console.warn(
        `[paypal] webhooks-events: refused a next link that does not parse ` +
          `as a URL, so pagination stopped here and events behind it were not ` +
          `fetched this pass.`,
      );
      return null;
    }
  }
  return null;
}

/**
 * Fetch raw webhook event envelopes from /v1/notifications/webhooks-events,
 * optionally bounded by start_time. Used by poll mode (pull-based webhook
 * relay) — unlike fetchPayPalWebhookEvents below, nothing is reshaped.
 *
 * Paginated by HATEOAS only: the response carries `events`, `count` and
 * `links` — there is no `page`/`total_pages` pair to loop over, so the rest
 * of a window is reachable only by following `links[rel="next"]` until it
 * stops being offered. Bounded at MAX_PAGES, and past that it WARNS rather
 * than truncating silently: poll mode advances its cursor on the strength of
 * a fully consumed window, so a short page would look like "no more events"
 * and drop everything behind it.
 */
export async function fetchPayPalWebhookEventsRaw(
  token: string,
  startTime?: string,
): Promise<RawWebhookEventEnvelope[]> {
  const MAX_PAGES = 20;
  const params = new URLSearchParams({ page_size: "50" });
  if (startTime) params.set("start_time", startTime);

  const all: RawWebhookEventEnvelope[] = [];
  let path: string | null =
    `/v1/notifications/webhooks-events?${params.toString()}`;
  let pages = 0;

  while (path !== null && pages < MAX_PAGES) {
    const { data } = await paypalRequest<RawWebhookEventsPage>(path, { token });
    pages++;

    for (const e of data.events ?? []) {
      if (typeof e.id !== "string" || !e.id) continue;
      all.push({
        id: e.id,
        eventType: typeof e.event_type === "string" ? e.event_type : "UNKNOWN",
        createTime: typeof e.create_time === "string" ? e.create_time : "",
        body: e,
      });
    }

    path = nextWebhookEventsPage(data.links);
  }

  if (path !== null) {
    console.warn(
      `[paypal] webhooks-events: stopped after ${MAX_PAGES} pages ` +
        `(${all.length} events) while PayPal still offered a next page: ` +
        `events beyond it were not fetched this pass.`,
    );
  }

  return all;
}

/**
 * Fetch recent webhook events from /v1/notifications/webhooks-events.
 * These are PayPal-side delivery records, distinct from PayPal Emulator's received events.
 */
export async function fetchPayPalWebhookEvents(
  token: string,
  options: SandboxRequestOptions = {},
): Promise<WebhookEvent[]> {
  const { data } = await paypalRequest<{ events?: PayPalWebhookEvent[] }>(
    "/v1/notifications/webhooks-events?page_size=50",
    {
      token,
      ...(options.sandbox && { baseUrl: getSandboxApiBase() }),
    },
  );

  return (data.events ?? []).map((e): WebhookEvent => {
    // Capture events carry the order id in supplementary_data.related_ids —
    // resource.id is the capture id. Sale events (subscription payments)
    // reference their subscription via billing_agreement_id.
    const supp = e.resource.supplementary_data as
      Record<string, unknown> | undefined;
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
