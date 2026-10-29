/**
 * Identity v1 — the user-info half of the mock Log in with PayPal provider
 * (#983; the flow is described in lib/emulator/login.ts).
 *
 * PayPal documents two paths for the same answer: the Identity v1 reference
 * names `GET /v1/identity/openidconnect/userinfo`
 * (https://developer.paypal.com/api/identity/v1/), and the Log in with PayPal
 * integration guide's go-live step names `GET /v1/identity/oauth2/userinfo`
 * (https://developer.paypal.com/log-in/build/). Both are served, with the same
 * body, so whichever one an app was written against works offline. A
 * `schema=openid` query some integrations send is accepted and ignored; the
 * Identity v1 schema declares no query parameters at all.
 */

import {
  bearerToken,
  oauthError,
  restAuthFailure,
  tokenRecord,
} from "@/lib/emulator/auth";
import {
  findSyntheticUser,
  userInfoFor,
  type LoginGrant,
} from "@/lib/emulator/login";
import type { EmulatorResponse } from "@/lib/emulator/wire";

/** The two documented user-info paths, as the router joins them. */
export const USER_INFO_PATHS: Readonly<Record<string, true>> = {
  "v1/identity/openidconnect/userinfo": true,
  "v1/identity/oauth2/userinfo": true,
};

/**
 * The login grant a user-info request's bearer token carries, or the refusal
 * it earns. A missing or unknown token gets the same 401 every REST route
 * gives; a merchant client-credentials token is refused with RFC 6750's
 * `insufficient_scope`, because it is a real token that identifies no one
 * (#983).
 */
function loginGrantOf(
  headers: Headers,
): { grant: LoginGrant } | { refusal: EmulatorResponse } {
  const token = bearerToken(headers);
  const record = token ? tokenRecord(token) : null;
  if (record === null) return { refusal: restAuthFailure(headers) };
  if (record.kind === "merchant") {
    return {
      refusal: oauthError(
        403,
        "insufficient_scope",
        "This is a merchant client-credentials token, which identifies no user. Call user info with the access token from a Log in with PayPal authorization-code exchange.",
      ),
    };
  }
  return { grant: record.grant };
}

/** The router's auth gate for the user-info paths: null when it may proceed. */
export function userInfoAuthFailure(headers: Headers): EmulatorResponse | null {
  const checked = loginGrantOf(headers);
  return "refusal" in checked ? checked.refusal : null;
}

/**
 * `GET /v1/identity/openidconnect/userinfo` and its twin: the synthetic
 * identity the login token was issued for, with exactly the fields its
 * scopes grant. `user_id` and `sub` carry the same stable value; which of the
 * two PayPal's sandbox returns is not verified (#1172).
 */
export function handleUserInfo(headers: Headers): EmulatorResponse {
  const checked = loginGrantOf(headers);
  if ("refusal" in checked) return checked.refusal;
  const user = findSyntheticUser(checked.grant.userId);
  if (!user) {
    return oauthError(
      401,
      "invalid_token",
      "The token names an identity this emulator does not offer.",
    );
  }
  return { status: 200, body: userInfoFor(user, checked.grant.scopes) };
}
