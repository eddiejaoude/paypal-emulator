/**
 * OAuth 2.0 — `POST /v1/oauth2/token`, the first call every PayPal SDK makes.
 *
 * https://developer.paypal.com/api/rest/authentication/
 */

import {
  basicCredentials,
  issueToken,
  oauthError,
  TOKEN_TTL_SECONDS,
} from "@/lib/emulator/auth";
import { type EmulatorResponse, type Json } from "@/lib/emulator/wire";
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
 * Offline there are no credentials to verify, so any non-empty pair passes.
 * What must be right is the SHAPE of the exchange — Basic header, grant type
 * — because that is what the integration has to get right against sandbox.
 */
export function handleToken(body: Json, headers: Headers): EmulatorResponse {
  if (!basicCredentials(headers)) {
    return oauthError(
      401,
      "invalid_client",
      "Client Authentication failed. Send your client id and secret as an " +
        "Authorization: Basic <base64(client_id:secret)> header. Offline, " +
        "any non-empty pair is accepted.",
    );
  }

  const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
  if (!grantType) {
    return oauthError(400, "invalid_request", "Grant Type is NULL");
  }
  if (grantType !== "client_credentials") {
    return oauthError(
      400,
      "unsupported_grant_type",
      `Grant type ${grantType} is not supported. Send ` +
        "grant_type=client_credentials.",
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
