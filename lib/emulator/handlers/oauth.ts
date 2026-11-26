/**
 * OAuth 2.0 — `POST /v1/oauth2/token`, the first call every PayPal SDK makes,
 * and the code exchange of Log in with PayPal.
 *
 * https://developer.paypal.com/api/rest/authentication/
 * https://developer.paypal.com/log-in/build/ ("Get access token")
 */

import {
  basicCredentials,
  issueLoginTokens,
  issueToken,
  oauthError,
  revokeToken,
  TOKEN_TTL_SECONDS,
} from "@/lib/emulator/auth";
import {
  authenticateLoginClient,
  LOGIN_CLIENTS_ENV,
  LOGIN_TOKEN_TTL_SECONDS,
  loginClients,
  redeemAuthorizationCode,
} from "@/lib/emulator/login";
import {
  asString,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { nowIso } from "@/lib/now";

/**
 * The offline-only `expires_in` knob (see issueToken): a token that expires
 * on demand, so an integration's refresh-after-401 path can be driven. Not a
 * number, or absent → PayPal's own nine hours.
 */
function requestedTtlSeconds(raw: unknown): number {
  const seconds = Number(raw);
  if (raw === undefined || raw === null || raw === "") return TOKEN_TTL_SECONDS;
  if (!Number.isFinite(seconds)) return TOKEN_TTL_SECONDS;
  return Math.min(Math.max(Math.trunc(seconds), 0), TOKEN_TTL_SECONDS);
}

/**
 * `POST /v1/oauth2/token` — the exchange every PayPal SDK performs first.
 *
 * `client_credentials`: offline there are no credentials to verify, so any
 * non-empty pair passes. What must be right is the SHAPE of the exchange —
 * Basic header, grant type — because that is what the integration has to get
 * right against sandbox.
 *
 * `authorization_code`: Log in with PayPal's exchange (#983), which DOES
 * check the pair, against the registered mock login clients, because the
 * code it redeems is bound to one of them (lib/emulator/login.ts).
 */
export function handleToken(body: Json, headers: Headers): EmulatorResponse {
  const credentials = basicCredentials(headers);
  if (!credentials) {
    return oauthError(
      401,
      "invalid_client",
      "Client Authentication failed. Send your client id and secret as an " +
        "Authorization: Basic <base64(client_id:secret)> header. Offline, " +
        "any non-empty pair is accepted for grant_type=client_credentials; " +
        "grant_type=authorization_code needs a registered mock login client.",
    );
  }

  const grantType = asString(body.grant_type);
  if (!grantType) {
    return oauthError(400, "invalid_request", "Grant Type is NULL");
  }
  if (grantType === "authorization_code") {
    return exchangeAuthorizationCode(body, credentials);
  }
  if (grantType !== "client_credentials") {
    return oauthError(
      400,
      "unsupported_grant_type",
      `Grant type ${grantType} is not supported offline. Send ` +
        "grant_type=client_credentials for a merchant token, or " +
        "grant_type=authorization_code to redeem a Log in with PayPal code.",
    );
  }

  const { accessToken, expiresIn } = issueToken(
    requestedTtlSeconds(body.expires_in),
  );
  return {
    status: 200,
    body: {
      scope: "https://uri.paypal.com/services/payments/payment",
      access_token: accessToken,
      token_type: "Bearer",
      app_id: "APP-PAYPAL-EMULATOR-OFFLINE",
      expires_in: expiresIn,
      nonce: nowIso(),
    },
  };
}

/**
 * `grant_type=authorization_code`. The answer has PayPal's documented shape:
 * `scope`, `access_token`, `token_type`, `expires_in`, `refresh_token` and
 * `nonce`. `expires_in` is a number here, as RFC 6749 section 5.1 defines
 * it; PayPal's guide prints `"28800"` in quotes in its sample, which is not
 * verified against sandbox. The refresh token is shape only: the refresh grant
 * is out of scope (#983).
 */
function exchangeAuthorizationCode(
  body: Json,
  credentials: { clientId: string; secret: string },
): EmulatorResponse {
  const client = authenticateLoginClient(credentials);
  if (!client) {
    const registry = loginClients();
    return oauthError(
      401,
      "invalid_client",
      registry.kind === "ok"
        ? "Client Authentication failed. The client id and secret do not " +
            `match a mock login client registered in ${LOGIN_CLIENTS_ENV}.`
        : `Client Authentication failed. No mock login client is registered: set ${LOGIN_CLIENTS_ENV} and restart PayPal Emulator.`,
    );
  }

  const code = asString(body.code);
  if (!code) {
    return oauthError(400, "invalid_request", "code is required.");
  }
  // Present-or-absent, never "present but empty": a form field sent with no
  // value is a client bug worth naming rather than a skipped check.
  const redirectUri =
    body.redirect_uri === undefined ? undefined : asString(body.redirect_uri);
  const codeVerifier =
    body.code_verifier === undefined ? undefined : asString(body.code_verifier);
  if (redirectUri === "" || codeVerifier === "") {
    return oauthError(
      400,
      "invalid_request",
      `${redirectUri === "" ? "redirect_uri" : "code_verifier"} was sent empty. Send a value, or leave the parameter out.`,
    );
  }

  const redemption = redeemAuthorizationCode({
    code,
    clientId: client.clientId,
    redirectUri,
    codeVerifier,
  });
  if (redemption.kind === "refused") {
    if (redemption.revoke) revokeToken(redemption.revoke);
    return oauthError(400, redemption.error, redemption.description);
  }

  const tokens = issueLoginTokens(redemption.grant, LOGIN_TOKEN_TTL_SECONDS);
  redemption.issued(tokens.accessToken);
  return {
    status: 200,
    body: {
      scope: redemption.grant.scopes.join(" "),
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      nonce: nowIso(),
    },
  };
}
