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
 * What a recorder appends to a body it cut at its storage cap, so a reader
 * can tell a stored body was truncated before trying to parse it (the
 * sandbox comparison refuses one by name, lib/emulator/contract-compare.ts).
 * The recording proxy's API log and a forward attempt's handler answer
 * (lib/forward.ts) both end a cut body with it. Here, client-safe, because
 * the webhook drawer reads it to say how much of an answer it is showing.
 */
export const TRUNCATED_SUFFIX = "… [truncated]";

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
 */
const SECRET_KEYS: Record<string, true> = {
  access_token: true,
  refresh_token: true,
  id_token: true,
  client_secret: true,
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
 * A credential key, in context. The `card` guard is the whole reason this is
 * a function and not a lookup: `number` is a secret under payment_source.card
 * and ordinary data anywhere else.
 */
function isSecretKey(key: string, parentKey: string | null): boolean {
  const name = key.toLowerCase();
  // Own keys only: SECRET_KEYS is an object literal, so a field named
  // `constructor` would find Object's member and be masked as a credential.
  if (Object.hasOwn(SECRET_KEYS, name)) return true;
  return name === "number" && parentKey?.toLowerCase() === "card";
}

/**
 * Recursively replace credential-bearing values, leaving the shape intact.
 *
 * A string leaf goes through the loose-text rule as well: a handler's error
 * object that echoes the request (`{"error":"Authorization: Bearer abc
 * rejected"}`) carries the credential in a VALUE whose key says nothing
 * (#1220). Idempotent like the rest, so a masked leaf is left alone.
 */
function maskJsonValue(value: unknown, parentKey: string | null): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => maskJsonValue(item, parentKey));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[key] = isSecretKey(key, parentKey) ? MASK : maskJsonValue(child, key);
    }
    return out;
  }
  if (typeof value === "string") return maskLooseText(value);
  return value;
}

/**
 * `a=1&client_secret=shh` → `a=1&client_secret=••••••••`. Split by hand
 * rather than through URLSearchParams so every untouched pair keeps the exact
 * bytes the caller sent — Copy-as-curl replays this body.
 *
 * `alsoSecret` names a key that is a credential on this path only: `token`
 * in a terminate body is the bearer itself, while `token` elsewhere is
 * ordinary data (an approval token, a vault `payment_source.token`).
 */
function maskFormBody(body: string, alsoSecret: string | null): string {
  return body
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1) return pair;
      const key = pair.slice(0, eq);
      return isSecretKey(key, null) || key.toLowerCase() === alsoSecret
        ? `${key}=${MASK}`
        : pair;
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
  /("(?:access_token|refresh_token|id_token|client_secret|password|security_code|account_number|routing_number|iban|national_number)"\s*:\s*)"[^"]*"/gi;

/**
 * The same pair with its value cut off by the end of the text: a body
 * stored as its first few kilobytes can stop inside a secret, and the rule
 * above needs the closing quote to match. Without this the tail of a token
 * survives every cap that lands inside it (#1220).
 */
const SECRET_JSON_PAIR_OPEN =
  /("(?:access_token|refresh_token|id_token|client_secret|password|security_code|account_number|routing_number|iban|national_number)"\s*:\s*)"[^"]*$/i;

/**
 * `Authorization: Bearer abc` / `authorization=Basic abc` anywhere in text.
 * The value stops at `<` too: an HTML error page prints the token as
 * `Bearer abc<br>`, and `<` never occurs in a credential, so the markup after
 * it survives the mask (#1220).
 */
const AUTH_CREDENTIAL =
  /(authorization"?\s*[:=]\s*"?)([\w-]+ +)?[^"'\s&,}<]+/gi;

/**
 * Last line of defence for bodies no parser claimed — a truncated JSON, one
 * part of a multipart, a payload echoing headers back. Idempotent: run over
 * an already-masked body it changes nothing.
 */
function maskLooseText(text: string): string {
  return text
    .replace(SECRET_JSON_PAIR, `$1"${MASK}"`)
    .replace(SECRET_JSON_PAIR_OPEN, `$1"${MASK}`)
    .replace(
      AUTH_CREDENTIAL,
      (match: string, prefix: string, scheme?: string) =>
        match.includes(MASK) ? match : `${prefix}${scheme ?? ""}${MASK}`,
    );
}

function maskBody(
  body: string,
  tokenResponse: boolean,
  alsoSecret: string | null = null,
): string {
  if (!body) return body;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    // Not JSON — the form and free-text paths below handle it.
  }
  if (typeof parsed === "object" && parsed !== null) {
    if (tokenResponse && !Array.isArray(parsed)) {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        // Own keys only, as in isSecretKey: a bare index found Object's
        // `constructor` and let that field through unmasked.
        out[key] = Object.hasOwn(TOKEN_RESPONSE_VISIBLE_KEYS, key.toLowerCase())
          ? maskJsonValue(child, key)
          : MASK;
      }
      return JSON.stringify(out);
    }
    return JSON.stringify(maskJsonValue(parsed, null));
  }

  // A placeholder the proxy wrote for a body it did not decode ("<binary …>")
  // holds no credentials, and an HTML or XML body is not a form: neither may
  // be split on `&`, so both skip the form rule. Both still get the loose
  // rule, which leaves a placeholder byte for byte as it was and catches a
  // credential a handler's error page printed (#1220).
  if (body.startsWith("<")) return maskLooseText(body);
  return maskLooseText(
    body.includes("=") ? maskFormBody(body, alsoSecret) : body,
  );
}

/**
 * Strip credentials out of a recorded exchange BEFORE it is stored — and
 * again before it is exported.
 *
 * Masked in both bodies, on every path, JSON or form-encoded: access_token,
 * refresh_token, id_token, client_secret, password, security_code,
 * payment_source.card.number, the bank coordinates account_number,
 * routing_number and iban, and any Authorization value. The response to
 * POST /v1/oauth2/token is masked by allow-list instead — only token_type,
 * expires_in, scope, app_id, nonce and the OAuth error fields survive it.
 * POST /v1/oauth2/token/terminate names the token it ends in a `token`
 * form field, so that field is masked on that path, and its response gets
 * the same allow-list as the exchange's (#1024).
 */
export function redactForStorage(entry: {
  /** Path as recorded, leading slash and query string optional. */
  path: string;
  requestBody: string;
  responseBody: string;
}): { requestBody: string; responseBody: string } {
  const bare = entry.path.replace(/^\//, "").split("?")[0];
  const terminate = bare === "v1/oauth2/token/terminate";
  const tokenExchange = bare === "v1/oauth2/token" || terminate;
  return {
    // A terminate request sent as JSON instead of a form gets the token
    // response's allow-list, which has no `token` in it.
    requestBody: maskBody(
      entry.requestBody,
      terminate,
      terminate ? "token" : null,
    ),
    responseBody: maskBody(entry.responseBody, tokenExchange),
  };
}

/** `https://user:pass@host/…`: the userinfo of an absolute URL. */
const URL_USERINFO = /^([a-z][a-z\d+.-]*:\/\/)[^/?#@]*@/i;

/** One `key=value` pair of a query string or a fragment. */
const URL_PARAM = /([?&#;])([^=&#;]*)=([^&#;]*)/g;

/**
 * A URL with its credentials masked: the userinfo, and any query or
 * fragment parameter named like a credential (an implicit-flow redirect's
 * `#access_token=…`). Everything else keeps its exact bytes, so the
 * recorded redirect still says where it pointed.
 */
function maskUrlCredentials(value: string): string {
  return value
    .replace(URL_USERINFO, `$1${MASK}@`)
    .replace(URL_PARAM, (match: string, separator: string, key: string) =>
      isSecretKey(key, null) ? `${separator}${key}=${MASK}` : match,
    );
}

/**
 * A recorded header value that carries a credential — `Bearer ••••••••` as
 * the proxy stored it, or an unmasked value that reached an export some other
 * way. The scheme survives (a handler's auth branch reads it); the secret
 * does not.
 *
 * `location` is the other header a credential rides in: a handler that
 * answers a webhook with a redirect can name a URL with a password or a
 * token in it, and the forward attempt records that header (#1220).
 */
export function maskHeaderValue(name: string, value: string): string {
  const header = name.toLowerCase();
  if (header === "location") return maskUrlCredentials(value);
  if (header !== "authorization") return value;
  const scheme = value.trim().split(/\s+/)[0] || "Bearer";
  return `${scheme} ${MASK}`;
}
