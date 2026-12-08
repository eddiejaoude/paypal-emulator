/**
 * The emulator's OAuth — the half of PayPal's API surface an integration
 * hits before anything else.
 *
 * Every PayPal call is bearer-authenticated, and a token comes from exactly
 * one place: `POST /v1/oauth2/token` with Basic client credentials. An
 * emulator that answers 201 to a request carrying no Authorization header
 * lets a whole integration be built without ever wiring up the token
 * exchange — and then it 401s on sandbox, on the first call, with none of
 * the credential plumbing in place.
 *
 * So the emulator mints real (offline) tokens and refuses everything else:
 *
 *   • for the client-credentials exchange the credentials themselves are not
 *     checked — offline there is no PayPal account, so ANY non-empty client
 *     id/secret pair is accepted. What is checked is that the exchange
 *     HAPPENED: the Basic header, the grant type, and afterwards the bearer
 *     token on every other endpoint. The authorization-code exchange is the
 *     exception: it checks the pair against the registered mock login
 *     clients (lib/emulator/login.ts), because the code is bound to a client;
 *   • tokens are minted here and remembered here, so a made-up bearer value
 *     never passes;
 *   • a minted token stays valid for its whole stated lifetime, as PayPal's
 *     do: a client may cache one for nine hours and keep using it. The store
 *     is still bounded, because a long-running PayPal Emulator that mints a
 *     token per request must not grow without limit, but the bound only
 *     ever costs an expired token in a realistic run (see MAX_TOKENS);
 *   • every token has a KIND (#983). A merchant token from the
 *     client-credentials exchange authorizes the REST API and identifies no
 *     one; a login token from Log in with PayPal's authorization-code exchange
 *     identifies one synthetic user and authorizes nothing but user info. The
 *     router refuses a login token on every payment route, and the user-info
 *     handler refuses a merchant token, so neither can stand in for the other.
 */

import { randomBytes } from "node:crypto";
import {
  debugId,
  informationLink,
  randomId,
  type EmulatorResponse,
} from "@/lib/emulator/wire";
import type { LoginGrant } from "@/lib/emulator/login";

/** PayPal's own token lifetime: 9 hours. */
export const TOKEN_TTL_SECONDS = 32400;

/**
 * Bound on remembered tokens. Reaching it first forgets every expired token;
 * only a store still full of live tokens after that loses one, the token
 * closest to its expiry. Its holder then gets the answer PayPal gives any
 * token it does not know: 401 `invalid_token`, "The token passed in was not
 * found in the system" (restAuthFailure). A client that re-mints on that 401
 * recovers, as it would against PayPal.
 *
 * At PayPal's nine-hour lifetime, holding this many live tokens means minting
 * more than 1.5 a second for nine hours straight, far past any test suite
 * (the full e2e run mints hundreds). Measured on this store's own shape
 * (Node 24.20.0, heapUsed after two forced GCs, 50,000 tokens minted through
 * issueToken or issueLoginTokens): a full store of merchant records holds
 * about 26 MiB, most of it the token strings `randomId` builds (the same
 * tokens in a `Map<string, number>` hold about 24 MiB); a full store of login
 * records, each with its own grant, about 13 MiB. A mint at the bound walks
 * it in under half a millisecond at the median, under 3 ms at worst. The
 * bound was 500 with oldest-first eviction, which dropped the token the
 * server itself caches for nine hours once a suite minted 500 more (issue
 * #1334).
 */
export const MAX_TOKENS = 50_000;

/** What the store remembers about a token: its kind, and its expiry. */
export type TokenRecord =
  | { readonly kind: "merchant"; readonly expiresAt: number }
  | {
      readonly kind: "login";
      readonly expiresAt: number;
      readonly grant: LoginGrant;
    };

const globalForTokens = globalThis as unknown as {
  __paypalEmulatorEmulatorTokens?: Map<string, TokenRecord>;
};

/** token → its record. On globalThis so dev-server HMR keeps it. */
function tokenStore(): Map<string, TokenRecord> {
  return (globalForTokens.__paypalEmulatorEmulatorTokens ??= new Map());
}

/**
 * Remember `token`, making room first when the store is full. Every kind of
 * token shares the one bound and the one eviction order (see MAX_TOKENS).
 */
function remember(token: string, record: TokenRecord): void {
  const store = tokenStore();
  if (store.size >= MAX_TOKENS) evictForRoom(store, Date.now());
  store.set(token, record);
}

/**
 * Mint a token and remember it until it expires.
 *
 * `expiresInSeconds` exists for the same reason the magic amounts do: an
 * integration's token-refresh path is only testable if a token can actually
 * expire. Real PayPal ignores the parameter; offline, `expires_in=0` hands
 * back a token that is already expired, so the 401-then-refresh loop can be
 * driven deterministically.
 */
export function issueToken(expiresInSeconds: number = TOKEN_TTL_SECONDS): {
  accessToken: string;
  expiresIn: number;
} {
  const accessToken = `A21AA-OFFLINE-${randomId(24)}`;
  remember(accessToken, {
    kind: "merchant",
    expiresAt: Date.now() + expiresInSeconds * 1000,
  });
  return { accessToken, expiresIn: expiresInSeconds };
}

/**
 * Make room for one more token in a full store: every expired token goes
 * first, and only when none has expired does the live token closest to its
 * expiry go, because it has the least life left to lose. Runs only at the
 * bound, so an ordinary mint never walks the store, and walks it once: the
 * live token closest to expiry is tracked during the expired pass. Deleting
 * the current entry mid-iteration is safe on a Map.
 */
function evictForRoom(store: Map<string, TokenRecord>, now: number): void {
  let soonest: string | null = null;
  let soonestExpiry = Infinity;
  for (const [token, { expiresAt }] of store) {
    if (expiresAt <= now) {
      store.delete(token);
    } else if (expiresAt < soonestExpiry) {
      soonest = token;
      soonestExpiry = expiresAt;
    }
  }
  if (store.size < MAX_TOKENS) return;
  if (soonest !== null) store.delete(soonest);
}

/**
 * Mint the token pair an authorization-code exchange answers with. The access
 * token is a LOGIN token bound to `grant`. The refresh token is returned for
 * the shape PayPal documents and is not stored: the refresh grant is out of
 * scope (#983), so there is nothing it could be exchanged for.
 *
 * Both are 32 bytes from the CSPRNG rather than `randomId`: `randomBytes(32)`
 * is a fixed 256 bits, while a `randomId` value is only as strong as the
 * length its caller picks (about 5.17 bits per character), and a login token
 * reads a person's profile.
 */
export function issueLoginTokens(
  grant: LoginGrant,
  expiresInSeconds: number,
): { accessToken: string; refreshToken: string; expiresIn: number } {
  const accessToken = `A21AA-LOGIN-OFFLINE-${randomBytes(32).toString("base64url")}`;
  remember(accessToken, {
    kind: "login",
    expiresAt: Date.now() + expiresInSeconds * 1000,
    grant,
  });
  return {
    accessToken,
    refreshToken: `R23AA-LOGIN-OFFLINE-${randomBytes(32).toString("base64url")}`,
    expiresIn: expiresInSeconds,
  };
}

/** Forget a token, so it authorizes nothing from now on. */
export function revokeToken(token: string): void {
  tokenStore().delete(token);
}

/**
 * The record of a token this emulator minted and that has not expired, or
 * null. Callers decide by `kind`: a valid token of the wrong kind is still
 * the wrong token.
 */
export function tokenRecord(token: string): TokenRecord | null {
  const store = tokenStore();
  const record = store.get(token);
  if (record === undefined) return null;
  if (record.expiresAt <= Date.now()) {
    store.delete(token);
    return null;
  }
  return record;
}

/** The value of an `Authorization: Bearer …` header, or null. */
export function bearerToken(headers: Headers): string | null {
  const raw = headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
}

/**
 * The client id and secret from an `Authorization: Basic …` header, or null
 * when the header is absent, malformed, or carries an empty half. This only
 * parses; what the pair is checked against depends on the grant
 * (lib/emulator/handlers/oauth.ts, `handleToken`): `client_credentials`
 * accepts any non-empty pair, because offline there is nothing to check a
 * merchant pair against, while `authorization_code` checks it against the
 * registered mock login clients (`authenticateLoginClient` in
 * lib/emulator/login.ts), because the code it redeems is bound to one.
 */
export function basicCredentials(
  headers: Headers,
): { clientId: string; secret: string } | null {
  const raw = headers.get("authorization") ?? "";
  const match = /^Basic\s+(\S+)$/i.exec(raw.trim());
  if (!match) return null;

  // `\S+` cannot match the empty string, so a group that is present is
  // non-empty; bailing out otherwise is the answer an unparseable credential
  // already got.
  const encoded = match[1];
  if (!encoded) return null;

  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return null;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) return null;

  const clientId = decoded.slice(0, separator);
  const secret = decoded.slice(separator + 1);
  if (!clientId || !secret) return null;
  return { clientId, secret };
}

/**
 * PayPal's 401 for a call carrying NO `Authorization` header at all.
 *
 * Probed against sandbox without credentials (issue #218 B.3): no `debug_id`,
 * and the `information_link` carries neither `method` nor `encType`. Both
 * omissions are the point — this answer comes from the gateway, which has no
 * REST request to correlate and no API document to link into, so an emulator
 * that stamped a debug id here would teach a client to quote one in a support
 * ticket that PayPal never issued.
 */
export function authenticationFailure(): EmulatorResponse {
  return {
    status: 401,
    body: {
      name: "AUTHENTICATION_FAILURE",
      message:
        "Authentication failed due to invalid authentication credentials or a missing Authorization header.",
      links: [informationLink("AUTHENTICATION_FAILURE", "none")],
    },
  };
}

/**
 * The 401 a REST call earns from the shape of its `Authorization` header —
 * PayPal distinguishes three cases, and so does this (issue #218 B.3):
 *
 *   • no header          → `AUTHENTICATION_FAILURE`, PayPal's REST envelope.
 *   • `Bearer <unknown>` → OAuth 2.0's `invalid_token`. The gateway rejects
 *     the token before the REST surface sees the call, so the answer is not
 *     a PayPal error envelope at all — a client that only branches on `name`
 *     reads `undefined` here, which is exactly the bug this teaches.
 *   • `Basic …`          → `invalid_client`. Client credentials belong to the
 *     token endpoint; sending them to a REST path is the commonest
 *     first-integration mistake, and PayPal names it.
 *
 * PayPal's two `invalid_token` descriptions distinguish a value that is not a
 * JWT ("Token signature verification failed") from a well-formed one it does
 * not know ("The token passed in was not found in the system"). Offline
 * tokens are not JWTs, so the emulator cannot tell those apart and always
 * sends the second — the description a client should never branch on anyway.
 */
export function restAuthFailure(headers: Headers): EmulatorResponse {
  const raw = (headers.get("authorization") ?? "").trim();
  if (raw === "") return authenticationFailure();
  if (/^Basic\b/i.test(raw)) {
    return oauthError(401, "invalid_client", "Client Authentication failed");
  }
  return oauthError(
    401,
    "invalid_token",
    "The token passed in was not found in the system",
  );
}

/**
 * The 403 a valid token of the WRONG kind earns on a REST route: a login
 * token from Log in with PayPal presented to a payment API (#983). It is not
 * a 401, because the token is real and unexpired; it simply carries none of
 * the merchant scopes, which is PayPal's documented `NOT_AUTHORIZED`
 * (https://developer.paypal.com/api/rest/responses/, 403).
 */
export function insufficientPermissions(): EmulatorResponse {
  return {
    status: 403,
    body: {
      name: "NOT_AUTHORIZED",
      message: "Authorization failed due to insufficient permissions.",
      debug_id: debugId(),
      details: [
        {
          issue: "PERMISSION_DENIED",
          description:
            "This is a Log in with PayPal user token. It reads the signed-in user's profile and authorizes no payment API; mint a merchant token with grant_type=client_credentials.",
        },
      ],
      links: [informationLink("PERMISSION_DENIED")],
    },
  };
}

/**
 * The token endpoint speaks OAuth 2.0's error format, not PayPal's REST one
 * — the same distinction real PayPal makes.
 */
export function oauthError(
  status: number,
  error: string,
  description: string,
): EmulatorResponse {
  return {
    status,
    body: { error, error_description: description },
  };
}
