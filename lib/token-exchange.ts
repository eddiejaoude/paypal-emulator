/**
 * A recorded OAuth token exchange, and the two ways the Settings card puts
 * one in words. Client-safe on purpose: the inspector's countdown runs in the
 * browser (a relative "8h 59m left" rendered on the server is a different
 * string by the time React hydrates), so the parse and the two formatters
 * cannot live behind `server-only` the way the query that reads them does
 * (lib/token-inspector.ts).
 *
 * Nothing here talks to PayPal. The recording proxy (app/api/paypal) already
 * stores every exchange that passes through it, and lib/redact.ts redacts the
 * response by ALLOW-list on the way in: `token_type`, `expires_in`, `scope`,
 * `app_id`, `nonce` and the OAuth error fields survive, and the bearer token
 * itself does not. This module reads those surviving fields back and turns
 * them into the three questions a 401 makes you ask — which app am I
 * authenticated as, what is that token allowed to do, and has it expired?
 *
 * The parse is deliberately tolerant: a stored body may be truncated (the
 * proxy caps what it keeps), may be an error envelope instead of a token, and
 * — for anything recorded before the allow-list existed — may carry keys this
 * module does not know. An entry it cannot read at all is dropped rather than
 * shown as blanks.
 */

import type { ApiLogEntry } from "@/lib/api-log-store";

/** One recorded token exchange, as the inspector presents it. */
export interface TokenExchange {
  /** The api_logs row id, so the Requests page can be deep-linked. */
  id: string;
  /** When the exchange happened (ISO, UTC). */
  at: string;
  status: number;
  /** Where it went: emulator | sandbox. */
  target: string;
  /** PayPal's app id for the credentials that were exchanged. */
  appId: string | null;
  /** The granted scopes, as PayPal returned them (space-separated URIs). */
  scopes: string[];
  tokenType: string | null;
  /** Lifetime PayPal reported, in seconds. */
  expiresInSeconds: number | null;
  /** `at` + `expires_in` (ISO), or null when the exchange reported neither. */
  expiresAt: string | null;
  /** OAuth's `error` / `error_description`, when the exchange failed. */
  error: string | null;
}

/** How many exchanges the Settings card lists. */
export const TOKEN_EXCHANGE_LIMIT = 5;

/** The fields the redaction allow-list lets through, all optional. */
interface TokenResponseBody {
  token_type?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  app_id?: unknown;
  error?: unknown;
  error_description?: unknown;
}

/**
 * One recorded exchange, parsed — or null when the body is not JSON PayPal Emulator
 * can read (a truncated capture, an HTML error page from a proxy in front of
 * PayPal). A row that says nothing is worse than no row.
 */
export function parseTokenExchange(entry: ApiLogEntry): TokenExchange | null {
  let body: TokenResponseBody;
  try {
    const parsed: unknown = JSON.parse(entry.responseBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    body = parsed as TokenResponseBody;
  } catch {
    return null;
  }

  const expiresIn =
    typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
      ? body.expires_in
      : null;
  const at = Date.parse(entry.createdAt);

  const errorName = typeof body.error === "string" ? body.error : null;
  const errorDescription =
    typeof body.error_description === "string" ? body.error_description : null;

  return {
    id: entry.id,
    at: entry.createdAt,
    status: entry.status,
    target: entry.target,
    appId: typeof body.app_id === "string" ? body.app_id : null,
    scopes: parseScopes(body.scope),
    tokenType: typeof body.token_type === "string" ? body.token_type : null,
    expiresInSeconds: expiresIn,
    expiresAt:
      expiresIn !== null && !Number.isNaN(at)
        ? new Date(at + expiresIn * 1000).toISOString()
        : null,
    error:
      errorName && errorDescription
        ? `${errorName}: ${errorDescription}`
        : (errorName ?? errorDescription),
  };
}

/**
 * The scope Transaction Search and the balances read are gated on. An app
 * gets it when the "Transaction Search" feature is ticked at
 * developer.paypal.com, but only in a token minted AFTER that: PayPal keeps
 * handing out the token it already issued, without the new scope, until it
 * expires (lib/paypal-api.ts `reportingRefusal`).
 */
export const REPORTING_SCOPE =
  "https://uri.paypal.com/services/reporting/search/read";

/**
 * PayPal's endpoint for ending an access token before it expires: what
 * "Mint a new token" calls (lib/paypal-api.ts `endActivePayPalToken`), what
 * the replay editor refuses (lib/replay.ts), and what redaction masks the
 * `token` field of (lib/redact.ts). Here because this module is client-safe.
 */
export const TOKEN_TERMINATE_PATH = "/v1/oauth2/token/terminate";

/**
 * The `scope` field of a token response, as a list: PayPal sends one
 * space-separated string. Anything else (absent, a number) is no scopes.
 */
export function parseScopes(scope: unknown): string[] {
  return typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [];
}

/**
 * A granted scope, shortened for display. PayPal's scopes are URIs
 * (`https://uri.paypal.com/services/reporting/search/read`), and the part
 * that identifies the permission is the tail — `openid` and the handful of
 * bare scopes have no path at all and are shown as they are.
 */
export function shortScope(scope: string): string {
  const path = scope.replace(/^https?:\/\/[^/]+\/(?:services\/)?/, "");
  return path || scope;
}

/**
 * How long a token has left, in words: "8h 59m left", "expired 12m ago", or
 * null when the exchange reported no expiry to count down from.
 *
 * The unit is chosen by magnitude rather than printed in full — PayPal's
 * tokens live nine hours, so "32,400 seconds" answers nothing a developer
 * asked.
 */
export function describeExpiry(
  expiresAt: string | null,
  now: number = Date.now(),
): { expired: boolean; label: string } | null {
  if (!expiresAt) return null;
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return null;

  const deltaMs = at - now;
  const expired = deltaMs <= 0;
  const totalSeconds = Math.floor(Math.abs(deltaMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const magnitude =
    hours > 0
      ? `${hours}h ${minutes}m`
      : minutes > 0
        ? `${minutes}m ${seconds}s`
        : `${seconds}s`;

  return {
    expired,
    label: expired ? `expired ${magnitude} ago` : `${magnitude} left`,
  };
}
