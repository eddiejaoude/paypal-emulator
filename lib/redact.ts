/**
 * Credential redaction for recorded API exchanges — the one home for that
 * rule, so the proxy that stores a request, the Requests page that renders
 * it, Copy-as-curl and the HAR / Postman exports all see the same masked
 * bytes.
 *
 * Deliberately dependency-free and client-safe: it used to live inside
 * lib/api-log-store.ts (server-only, it owns the SQLite table), which meant
 * the export builders that run in the browser could not reach it — and a
 * second masking implementation beside this one is exactly how a credential
 * escapes. `redactForStorage` is idempotent, so running it again on the way
 * OUT of PayPal Emulator (an export leaving the machine) costs nothing and cannot
 * disagree with what was stored.
 */

/** What a masked credential looks like — the same mark the headers use. */
export const MASK = "••••••••";

/**
 * Keys whose value is a credential — or a person — wherever it turns up in a
 * recorded body.
 *
 * `number` is deliberately absent: it is only a secret inside a card object
 * (payment_source.card.number), and masking every `number` would gut the log.
 * The bank keys need no such guard — an `account_number`, a `routing_number`
 * or an `iban` in a PayPal body is always the payer's bank coordinates, and
 * together they are enough to pull money. A bank's own public identifier
 * (`bic` in payment_source.ideal — see lib/emulator/openapi/specs/
 * checkout_orders_v2.json, components.schemas.ideal_request.properties.bic)
 * stays visible: it names the institution the payer picked, not the account.
 *
 * The two phone keys are here because a `GET /v1/billing/plans` element
 * carries the MERCHANT's own contact number, in PayPal's `phone` shape:
 * `payee.display_data.business_phone.{country_code,national_number}` (issue
 * #218 — the first credentialed contract run printed one). `business_phone`
 * masks the object whole rather than leaving a bare `country_code` behind,
 * and `national_number` masks the digits wherever else PayPal puts them
 * (`phone.phone_number.national_number` on a payer, a subscriber, an
 * invoice recipient). Neither name means anything but a telephone number in
 * a PayPal payload, so neither needs the `card` guard `number` has.
 *
 * `code_verifier` is Log in with PayPal's PKCE secret (#983): whoever holds
 * it, with the code, holds the user's session, and the key means nothing
 * else anywhere. The authorization `code` itself is NOT here, because `code`
 * is an ordinary field name in other bodies; it is masked where it is a
 * credential, on the token exchange and in URLs (see `alsoSecret` and
 * `redactUrl`).
 */
const SECRET_KEYS: Record<string, true> = {
  access_token: true,
  refresh_token: true,
  id_token: true,
  client_secret: true,
  code_verifier: true,
  password: true,
  security_code: true,
  authorization: true,
  account_number: true,
  routing_number: true,
  iban: true,
  business_phone: true,
  national_number: true,
};

/**
 * The OAuth token response is credentials by definition, so it gets an
 * ALLOW-list instead: anything PayPal adds to it later is masked by default.
 * These are the fields worth seeing — what kind of token, how long it lasts,
 * what it can do, and why the exchange failed when it did.
 */
const TOKEN_RESPONSE_VISIBLE_KEYS: Record<string, true> = {
  token_type: true,
  expires_in: true,
  scope: true,
  app_id: true,
  nonce: true,
  error: true,
  error_description: true,
};

/**
 * Log in with PayPal's user-info answer is a PERSON (#983), so it gets an
 * allow-list too: the identifiers an app keys its users on and the yes/no
 * flags it branches on survive; the name, email, address and anything PayPal
 * adds later are masked. On PayPal's sandbox that body is a real sandbox
 * account's profile, and nothing about debugging an integration needs it in
 * the log or a cassette. The error fields survive too: the OAuth pair, and
 * the REST envelope's (`name` is kept only beside `message`, where it is an
 * error name and not the person's).
 */
const USER_INFO_VISIBLE_KEYS: Record<string, true> = {
  user_id: true,
  sub: true,
  email_verified: true,
  verified_account: true,
  account_type: true,
  error: true,
  error_description: true,
  message: true,
  debug_id: true,
  details: true,
  links: true,
};

/** The two documented user-info paths (lib/emulator/handlers/identity.ts). */
const USER_INFO_PATHS: Record<string, true> = {
  "v1/identity/openidconnect/userinfo": true,
  "v1/identity/oauth2/userinfo": true,
};

/**
 * A credential key, in context. The `card` guard is the whole reason this is
 * a function and not a lookup: `number` is a secret under payment_source.card
 * and ordinary data anywhere else.
 */
function isSecretKey(
  key: string,
  parentKey: string | null,
  alsoSecret: string | null = null,
): boolean {
  const name = key.toLowerCase();
  // Own keys only: SECRET_KEYS is an object literal, so a field named
  // `constructor` would find Object's member and be masked as a credential.
  if (Object.hasOwn(SECRET_KEYS, name)) return true;
  if (name === alsoSecret) return true;
  return name === "number" && parentKey?.toLowerCase() === "card";
}

/**
 * Recursively replace credential-bearing values, leaving the shape intact.
 *
 * Copies go through Object.fromEntries, which defines own properties: a
 * parsed `__proto__` field stays data. `out[key] = …` would hit
 * Object.prototype's setter instead and silently drop the field.
 */
function maskJsonValue(
  value: unknown,
  parentKey: string | null,
  alsoSecret: string | null,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => maskJsonValue(item, parentKey, alsoSecret));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [
        key,
        isSecretKey(key, parentKey, alsoSecret)
          ? MASK
          : maskJsonValue(child, key, alsoSecret),
      ]),
    );
  }
  return value;
}

/**
 * `a=1&client_secret=shh` → `a=1&client_secret=••••••••`. Split by hand
 * rather than through URLSearchParams so every untouched pair keeps the exact
 * bytes the caller sent — Copy-as-curl replays this body.
 *
 * `alsoSecret` names a key that is a credential on this path only: `token`
 * in a terminate body is the bearer itself, and `code` in a token exchange
 * is a Log in with PayPal authorization code (#983), while `token` and
 * `code` elsewhere are ordinary data (an approval token, a vault
 * `payment_source.token`).
 */
function maskFormBody(body: string, alsoSecret: string | null): string {
  return body
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1) return pair;
      const key = pair.slice(0, eq);
      return isSecretKey(key, null, alsoSecret) ? `${key}=${MASK}` : pair;
    })
    .join("&");
}

/**
 * `"access_token": "abc"` in text no parser claimed (truncated, mixed). Kept
 * in step with SECRET_KEYS by hand — a key that only one of the two knows is
 * a key that leaks out of the path the other does not cover.
 *
 * `business_phone` is the one SECRET_KEYS entry deliberately absent here: its
 * value is an OBJECT, and this rule can only rewrite a `"key": "string"`
 * pair. The digits inside it are `national_number`, which is listed — so the
 * value that leaks is masked on this path too.
 */
const SECRET_JSON_PAIR =
  /("(?:access_token|refresh_token|id_token|client_secret|code_verifier|password|security_code|account_number|routing_number|iban|national_number)"\s*:\s*)"[^"]*"/gi;

/** `Authorization: Bearer abc` / `authorization=Basic abc` anywhere in text. */
const AUTH_CREDENTIAL = /(authorization"?\s*[:=]\s*"?)([\w-]+ +)?[^"'\s&,}]+/gi;

/**
 * Last line of defence for bodies no parser claimed — a truncated JSON, one
 * part of a multipart, a payload echoing headers back. Idempotent: run over
 * an already-masked body it changes nothing.
 */
function maskLooseText(text: string): string {
  return text
    .replace(SECRET_JSON_PAIR, `$1"${MASK}"`)
    .replace(
      AUTH_CREDENTIAL,
      (match: string, prefix: string, scheme?: string) =>
        match.includes(MASK) ? match : `${prefix}${scheme ?? ""}${MASK}`,
    );
}

/** How one recorded body on one path is masked. */
interface BodyRule {
  /**
   * An allow-list for a JSON object body: a top-level key it rejects is
   * masked whole. Absent means mask by SECRET_KEYS.
   */
  readonly visible?: (key: string, body: Record<string, unknown>) => boolean;
  /** A key that is a credential on this path only (see maskFormBody). */
  readonly alsoSecret?: string;
  /**
   * Mask a body no JSON parser claimed WHOLE instead of by pattern: for a
   * person's profile, a truncated body is still a person (#983).
   */
  readonly wholeUnlessJson?: boolean;
}

function maskBody(body: string, rule: BodyRule): string {
  if (!body) return body;
  const alsoSecret = rule.alsoSecret ?? null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    // Not JSON — the form and free-text paths below handle it.
  }
  if (typeof parsed === "object" && parsed !== null) {
    const visible = rule.visible;
    if (visible && !Array.isArray(parsed)) {
      const whole = parsed as Record<string, unknown>;
      // fromEntries as in maskJsonValue: a parsed `__proto__` stays data.
      const out = Object.fromEntries(
        Object.entries(whole).map(([key, child]) => [
          key,
          visible(key, whole) ? maskJsonValue(child, key, alsoSecret) : MASK,
        ]),
      );
      return JSON.stringify(out);
    }
    return JSON.stringify(maskJsonValue(parsed, null, alsoSecret));
  }

  // A placeholder the proxy wrote for a body it did not decode ("<binary …>")
  // holds no credentials and must survive verbatim.
  if (body.startsWith("<")) return body;
  if (rule.wholeUnlessJson) return MASK;
  return maskLooseText(
    body.includes("=") ? maskFormBody(body, alsoSecret) : body,
  );
}

/** The token responses' allow-list, own keys only as in isSecretKey. */
function tokenResponseVisible(key: string): boolean {
  return Object.hasOwn(TOKEN_RESPONSE_VISIBLE_KEYS, key.toLowerCase());
}

/**
 * The user-info allow-list. `name` is the person's full name in a profile and
 * the error's name in PayPal's REST envelope, so it survives only beside
 * that envelope's `message`.
 */
function userInfoVisible(key: string, body: Record<string, unknown>): boolean {
  const name = key.toLowerCase();
  if (Object.hasOwn(USER_INFO_VISIBLE_KEYS, name)) return true;
  return name === "name" && typeof body.message === "string";
}

/**
 * Strip credentials out of a recorded exchange BEFORE it is stored — and
 * again before it is exported.
 *
 * Masked in both bodies, on every path, JSON or form-encoded: access_token,
 * refresh_token, id_token, client_secret, code_verifier, password,
 * security_code, payment_source.card.number, the bank coordinates
 * account_number, routing_number and iban, and any Authorization value. The
 * response to POST /v1/oauth2/token is masked by allow-list instead — only
 * token_type, expires_in, scope, app_id, nonce and the OAuth error fields
 * survive it — and its request's `code` is masked too, because on that path
 * it is a Log in with PayPal authorization code (#983).
 * POST /v1/oauth2/token/terminate names the token it ends in a `token`
 * form field, so that field is masked on that path, and its response gets
 * the same allow-list as the exchange's (#1024). Log in with PayPal's
 * user-info response is a person, so it gets an allow-list as well: the
 * identifiers and verification flags survive, the profile does not.
 */
export function redactForStorage(entry: {
  /** Path as recorded, leading slash and query string optional. */
  path: string;
  requestBody: string;
  responseBody: string;
}): { requestBody: string; responseBody: string } {
  const bare = entry.path.replace(/^\//, "").split("?")[0] ?? "";
  const terminate = bare === "v1/oauth2/token/terminate";
  const exchange = bare === "v1/oauth2/token";
  const userInfo = Object.hasOwn(USER_INFO_PATHS, bare);
  return {
    // A terminate request sent as JSON instead of a form gets the token
    // response's allow-list, which has no `token` in it.
    requestBody: maskBody(
      entry.requestBody,
      terminate
        ? { visible: tokenResponseVisible, alsoSecret: "token" }
        : exchange
          ? { alsoSecret: "code" }
          : {},
    ),
    responseBody: maskBody(
      entry.responseBody,
      exchange || terminate
        ? { visible: tokenResponseVisible }
        : userInfo
          ? { visible: userInfoVisible, wholeUnlessJson: true }
          : {},
    ),
  };
}

/**
 * A recorded path or URL with every credential in its query masked: the
 * SECRET_KEYS names, plus `code`, because a query `code` is the one place a
 * Log in with PayPal authorization code travels in a URL (the callback,
 * `?code=…&state=…`; #983). The path and every other pair keep their exact
 * bytes, as in maskFormBody. Idempotent, like redactForStorage.
 */
export function redactUrl(pathOrUrl: string): string {
  const queryAt = pathOrUrl.indexOf("?");
  if (queryAt === -1) return pathOrUrl;
  const fragmentAt = pathOrUrl.indexOf("#", queryAt);
  const end = fragmentAt === -1 ? pathOrUrl.length : fragmentAt;
  return (
    pathOrUrl.slice(0, queryAt + 1) +
    maskFormBody(pathOrUrl.slice(queryAt + 1, end), "code") +
    pathOrUrl.slice(end)
  );
}

/**
 * A recorded header value that carries a credential — `Bearer ••••••••` as
 * the proxy stored it, or an unmasked value that reached an export some other
 * way. The scheme survives (a handler's auth branch reads it); the secret
 * does not.
 */
export function maskHeaderValue(name: string, value: string): string {
  if (name.toLowerCase() !== "authorization") return value;
  const scheme = value.trim().split(/\s+/)[0] || "Bearer";
  return `${scheme} ${MASK}`;
}
