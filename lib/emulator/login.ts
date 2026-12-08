/**
 * The mock "Log in with PayPal" provider: registered login clients, the
 * synthetic identities a developer signs in as, authorization requests, and
 * the authorization codes the consent page mints (#983).
 *
 * One HTTP contract, the one PayPal documents, and nothing tailored to a
 * consumer:
 *
 *   1. the browser opens `/connect?flowEntry=static&client_id=…&response_type=code
 *      &scope=openid …&redirect_uri=…[&state=…][&code_challenge=…&code_challenge_method=S256]`,
 *      the local twin of `https://www.sandbox.paypal.com/connect`
 *      (https://developer.paypal.com/log-in/build-button/);
 *   2. the consent page (app/connect/page.tsx) lets the developer pick a
 *      synthetic identity, then approves or denies, and the browser returns to
 *      the registered redirect URI with `code` (and `scope`) or `error`;
 *   3. the app exchanges the code at `POST /v1/oauth2/token` with
 *      `grant_type=authorization_code` and Basic client credentials
 *      (lib/emulator/handlers/oauth.ts, https://developer.paypal.com/log-in/build/);
 *   4. the app reads the identity from `GET /v1/identity/openidconnect/userinfo`
 *      or `GET /v1/identity/oauth2/userinfo` (lib/emulator/handlers/identity.ts).
 *
 * The provider replaces the upstream identity provider only. The consuming
 * app or auth library owns its users and sessions.
 *
 * Codes are kept on globalThis, like the token store in lib/emulator/auth.ts,
 * because the consent page's Server Action mints them and the token route
 * redeems them: two bundles, one Node process.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** The environment variable that registers mock login clients. */
export const LOGIN_CLIENTS_ENV = "PAYPAL_EMULATOR_LOGIN_CLIENTS";

/**
 * PayPal's Log in with PayPal scopes, as its scope reference lists them
 * (https://developer.paypal.com/log-in/references/). `openid` is required on
 * every request, as the build-button guide says.
 */
export const LOGIN_SCOPES = [
  "openid",
  "profile",
  "email",
  "address",
  "https://uri.paypal.com/services/paypalattributes",
] as const;

export type LoginScope = (typeof LOGIN_SCOPES)[number];

/** What each scope shares, in the words the consent page uses. */
export const SCOPE_DESCRIPTIONS: Readonly<Record<LoginScope, string>> = {
  openid: "A stable identifier for the identity you choose",
  profile: "Full name",
  email: "Email address and whether it is verified",
  address: "Street address, city, region, postal code and country",
  "https://uri.paypal.com/services/paypalattributes":
    "Account type and account verification status",
};

function isLoginScope(value: string): value is LoginScope {
  return (LOGIN_SCOPES as readonly string[]).includes(value);
}

/**
 * The authorization code's lifetime. PayPal does not document its own; RFC
 * 6749 section 4.1.2 recommends ten minutes at most.
 */
export const AUTHORIZATION_CODE_TTL_SECONDS = 600;

/**
 * The login access token's lifetime: PayPal's documented default, eight hours
 * (https://developer.paypal.com/log-in/build/, "Get access token").
 */
export const LOGIN_TOKEN_TTL_SECONDS = 28800;

/** Bound on remembered codes; the oldest are dropped past it. */
const MAX_CODES = 500;

/** Bounds on the client registry, so a typo cannot become a huge parse. */
const MAX_CLIENTS = 20;
const MAX_REDIRECT_URIS = 10;

// ─── Login clients ──────────────────────────────────────────────────────────

export interface LoginClient {
  readonly clientId: string;
  readonly clientSecret: string;
  /** Exact URIs, compared as strings, never as prefixes. */
  readonly redirectUris: readonly string[];
}

export type LoginClientRegistry =
  | { readonly kind: "ok"; readonly clients: readonly LoginClient[] }
  | { readonly kind: "unconfigured" }
  | { readonly kind: "invalid"; readonly problem: string };

const CLIENT_KEYS: Record<string, true> = {
  client_id: true,
  client_secret: true,
  redirect_uris: true,
};

/**
 * A redirect URI the registry accepts: absolute http or https, no fragment
 * (RFC 6749 section 3.1.2). Anything else is a configuration mistake worth
 * naming at the consent page rather than a URI that silently never matches.
 */
function redirectUriProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${JSON.stringify(value)} is not an absolute URL`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `${JSON.stringify(value)} is not an http or https URL`;
  }
  if (url.hash !== "" || value.includes("#")) {
    return `${JSON.stringify(value)} carries a fragment, which a redirect URI must not`;
  }
  return null;
}

function parseClient(value: unknown, index: number): LoginClient | string {
  const where = `entry ${index + 1}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return `${where} is not an object`;
  }
  const entry = new Map(Object.entries(value));
  const unknownKey = [...entry.keys()].find(
    (key) => !Object.hasOwn(CLIENT_KEYS, key),
  );
  if (unknownKey !== undefined) {
    return `${where} has an unknown key ${JSON.stringify(unknownKey)}; the keys are client_id, client_secret and redirect_uris`;
  }
  const clientId = entry.get("client_id");
  const clientSecret = entry.get("client_secret");
  const redirectUris = entry.get("redirect_uris");
  if (typeof clientId !== "string" || clientId.trim() === "") {
    return `${where} needs a non-empty client_id`;
  }
  if (typeof clientSecret !== "string" || clientSecret.trim() === "") {
    return `${where} needs a non-empty client_secret`;
  }
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS
  ) {
    return `${where} needs redirect_uris: a list of 1 to ${MAX_REDIRECT_URIS} URLs`;
  }
  const uris: string[] = [];
  for (const uri of redirectUris) {
    if (typeof uri !== "string")
      return `${where} has a redirect URI that is not a string`;
    const problem = redirectUriProblem(uri);
    if (problem) return `${where}: ${problem}`;
    uris.push(uri);
  }
  return { clientId, clientSecret, redirectUris: uris };
}

/**
 * The registered mock login clients, read from `PAYPAL_EMULATOR_LOGIN_CLIENTS`
 * on every call so a test or a restart sees the current value. The value is a
 * JSON array of `{ client_id, client_secret, redirect_uris }`; unknown keys,
 * duplicate client ids and malformed URIs are refused with a sentence naming
 * the entry, rather than half-applied.
 */
export function loginClients(): LoginClientRegistry {
  // A literal `process.env.<NAME>` read, not `process.env[LOGIN_CLIENTS_ENV]`:
  // check:docs audits the Configuration table (app/docs/configuration/page.mdx)
  // against literal reads (scripts/check-docs.mjs), and a computed one would
  // hide this variable.
  const raw = process.env.PAYPAL_EMULATOR_LOGIN_CLIENTS?.trim() ?? "";
  if (raw === "") return { kind: "unconfigured" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      kind: "invalid",
      problem: `${LOGIN_CLIENTS_ENV} is not valid JSON`,
    };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return {
      kind: "invalid",
      problem: `${LOGIN_CLIENTS_ENV} must be a JSON array with at least one client`,
    };
  }
  if (parsed.length > MAX_CLIENTS) {
    return {
      kind: "invalid",
      problem: `${LOGIN_CLIENTS_ENV} lists ${parsed.length} clients; the limit is ${MAX_CLIENTS}`,
    };
  }
  const clients: LoginClient[] = [];
  for (const [index, value] of parsed.entries()) {
    const client = parseClient(value, index);
    if (typeof client === "string") {
      return { kind: "invalid", problem: `${LOGIN_CLIENTS_ENV} ${client}` };
    }
    if (clients.some((known) => known.clientId === client.clientId)) {
      return {
        kind: "invalid",
        problem: `${LOGIN_CLIENTS_ENV} registers client_id ${JSON.stringify(client.clientId)} twice`,
      };
    }
    clients.push(client);
  }
  return { kind: "ok", clients };
}

/** The registered client with this id, or null. */
export function findLoginClient(clientId: string): LoginClient | null {
  const registry = loginClients();
  if (registry.kind !== "ok") return null;
  return (
    registry.clients.find((client) => client.clientId === clientId) ?? null
  );
}

/** Constant-time string equality, so a secret check leaks no prefix length. */
function sameSecret(sent: string, expected: string): boolean {
  const a = createHash("sha256").update(sent).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * The registered client a Basic credential pair names, when its secret
 * matches. Unlike `client_credentials`, which offline accepts any non-empty
 * pair, a login exchange has to prove which client it is: the code is bound
 * to that client.
 */
export function authenticateLoginClient(credentials: {
  clientId: string;
  secret: string;
}): LoginClient | null {
  const client = findLoginClient(credentials.clientId);
  if (!client) return null;
  return sameSecret(credentials.secret, client.clientSecret) ? client : null;
}

// ─── Synthetic identities ───────────────────────────────────────────────────

/**
 * A synthetic identity: a person who does not exist, with an id that is not a
 * PayPal id. The fields are PayPal's Identity v1 `userinfo` schema
 * (https://developer.paypal.com/api/identity/v1/schema.json); which of them
 * sandbox actually returns is not verified (#1172).
 */
export interface SyntheticUser {
  /** Returned as BOTH `user_id` and `sub`, unchanged across logins. */
  readonly id: string;
  readonly givenName: string;
  readonly familyName: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly verifiedAccount: boolean;
  readonly accountType: "PERSONAL" | "BUSINESS" | "PREMIER";
  readonly address: {
    readonly street_address: string;
    readonly locality: string;
    readonly region: string;
    readonly postal_code: string;
    readonly country: string;
  };
}

/**
 * The identities the consent page offers. Reserved example domains (RFC
 * 2606), so no message can ever reach a real inbox. Casey's email is
 * unverified on purpose: an app that trusts `email_verified` can rehearse the
 * other branch.
 */
export const SYNTHETIC_USERS: readonly SyntheticUser[] = [
  {
    id: "emulator-user-avery",
    givenName: "Avery",
    familyName: "Moss",
    email: "avery.moss@example.com",
    emailVerified: true,
    verifiedAccount: true,
    accountType: "PERSONAL",
    address: {
      street_address: "1 Example Way",
      locality: "San Jose",
      region: "CA",
      postal_code: "95131",
      country: "US",
    },
  },
  {
    id: "emulator-user-blake",
    givenName: "Blake",
    familyName: "Okoro",
    email: "blake.okoro@example.com",
    emailVerified: true,
    verifiedAccount: true,
    accountType: "BUSINESS",
    address: {
      street_address: "22 Sample Street",
      locality: "London",
      region: "London",
      postal_code: "E1 6AN",
      country: "GB",
    },
  },
  {
    id: "emulator-user-casey",
    givenName: "Casey",
    familyName: "Lin",
    email: "casey.lin@example.net",
    emailVerified: false,
    verifiedAccount: false,
    accountType: "PERSONAL",
    address: {
      street_address: "5 Placeholder Avenue",
      locality: "Toronto",
      region: "ON",
      postal_code: "M5V 2T6",
      country: "CA",
    },
  },
];

export function findSyntheticUser(id: string): SyntheticUser | null {
  return SYNTHETIC_USERS.find((user) => user.id === id) ?? null;
}

/**
 * The user-info body for `user`, holding exactly the fields `scopes` grant.
 * `openid` alone yields the two identifiers; PayPal's schema has no payer id
 * field, so none is invented here.
 */
export function userInfoFor(
  user: SyntheticUser,
  scopes: readonly LoginScope[],
): Record<string, unknown> {
  const has = (scope: LoginScope) => scopes.includes(scope);
  return {
    user_id: user.id,
    sub: user.id,
    ...(has("profile")
      ? {
          name: `${user.givenName} ${user.familyName}`,
          given_name: user.givenName,
          family_name: user.familyName,
        }
      : {}),
    ...(has("email")
      ? { email: user.email, email_verified: user.emailVerified }
      : {}),
    ...(has("address") ? { address: { ...user.address } } : {}),
    ...(has("https://uri.paypal.com/services/paypalattributes")
      ? {
          verified_account: user.verifiedAccount,
          account_type: user.accountType,
        }
      : {}),
  };
}

// ─── Authorization requests ─────────────────────────────────────────────────

/** What the browser asked for, once every rule below has passed. */
export interface AuthorizationRequest {
  readonly client: LoginClient;
  readonly redirectUri: string;
  readonly scopes: readonly LoginScope[];
  /** Absent means the client sent none, and none is echoed (#983). */
  readonly state: string | undefined;
  /** An S256 challenge, when the client sent one (RFC 7636). */
  readonly codeChallenge: string | undefined;
}

/**
 * Why an authorization request cannot even be answered at the client: the
 * consent page shows these and never redirects, because the redirect URI is
 * the thing that could not be trusted (RFC 6749 section 4.1.2.1).
 */
export type AuthorizationPageError =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "misconfigured"; readonly problem: string }
  | { readonly kind: "invalid_client"; readonly description: string }
  | { readonly kind: "invalid_redirect_uri"; readonly description: string }
  | { readonly kind: "invalid_request"; readonly description: string };

/** The errors RFC 6749 section 4.1.2.1 sends back to a trusted redirect URI. */
export type AuthorizationRedirectErrorCode =
  | "invalid_request"
  | "unsupported_response_type"
  | "invalid_scope"
  | "access_denied";

export type AuthorizationValidation =
  | { readonly kind: "valid"; readonly request: AuthorizationRequest }
  | { readonly kind: "page-error"; readonly error: AuthorizationPageError }
  | {
      readonly kind: "redirect-error";
      readonly redirectTo: string;
      readonly error: AuthorizationRedirectErrorCode;
      readonly description: string;
    };

/** Query parameters as a page or a Server Action receives them. */
export type AuthorizationParams = Readonly<
  Record<string, string | string[] | undefined>
>;

/** RFC 7636 section 4.2: an S256 challenge is 43 base64url characters. */
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 section 4.1: a verifier is 43 to 128 unreserved characters. */
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** The parameters the provider reads; anything else is ignored, as PayPal does. */
export const READ_PARAMS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
] as const;
type ReadParam = (typeof READ_PARAMS)[number];

/**
 * The URL a redirect to the client lands on: the registered URI, its own
 * query kept (RFC 6749 section 3.1.2), plus `params`.
 */
export function clientRedirect(
  redirectUri: string,
  params: Readonly<Record<string, string | undefined>>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

/**
 * Validate an authorization request in the order RFC 6749 section 4.1.2.1
 * requires: the client and the exact redirect URI first, because until both
 * hold nothing may be sent to the redirect URI; then everything else, whose
 * failures go back to the client.
 */
export function validateAuthorizationRequest(
  params: AuthorizationParams,
): AuthorizationValidation {
  const registry = loginClients();
  if (registry.kind === "unconfigured") {
    return { kind: "page-error", error: { kind: "unconfigured" } };
  }
  if (registry.kind === "invalid") {
    return {
      kind: "page-error",
      error: { kind: "misconfigured", problem: registry.problem },
    };
  }

  // A parameter sent twice is refused outright (RFC 6749 section 3.1), and
  // before the client is looked up, because a doubled redirect_uri is exactly
  // the ambiguity an attacker would use.
  const single = new Map<ReadParam, string>();
  for (const name of READ_PARAMS) {
    const value = params[name];
    if (Array.isArray(value)) {
      return {
        kind: "page-error",
        error: {
          kind: "invalid_request",
          description: `The ${name} parameter was sent more than once.`,
        },
      };
    }
    if (value !== undefined) single.set(name, value);
  }

  const clientId = single.get("client_id") ?? "";
  const client = registry.clients.find((c) => c.clientId === clientId);
  if (!client) {
    return {
      kind: "page-error",
      error: {
        kind: "invalid_client",
        description:
          clientId === ""
            ? "The request carries no client_id."
            : `No mock login client is registered with client_id ${JSON.stringify(clientId)}.`,
      },
    };
  }

  const redirectUri = single.get("redirect_uri") ?? "";
  if (!client.redirectUris.includes(redirectUri)) {
    return {
      kind: "page-error",
      error: {
        kind: "invalid_redirect_uri",
        description:
          redirectUri === ""
            ? "The request carries no redirect_uri."
            : `The redirect_uri ${JSON.stringify(redirectUri)} is not registered for client_id ${JSON.stringify(clientId)}. It has to match a registered URI exactly.`,
      },
    };
  }

  // From here on the redirect URI is trusted, so failures go back to it.
  const state = single.get("state");
  const back = (
    error: AuthorizationRedirectErrorCode,
    description: string,
  ): AuthorizationValidation => ({
    kind: "redirect-error",
    redirectTo: clientRedirect(redirectUri, {
      error,
      error_description: description,
      state,
    }),
    error,
    description,
  });

  const responseType = single.get("response_type");
  if (responseType !== "code") {
    return back(
      "unsupported_response_type",
      responseType === undefined
        ? "response_type is required and must be code."
        : `response_type ${JSON.stringify(responseType)} is not supported. Send response_type=code.`,
    );
  }

  const requested = (single.get("scope") ?? "").split(/\s+/).filter(Boolean);
  const unknown = requested.filter((scope) => !isLoginScope(scope));
  if (unknown.length > 0) {
    return back(
      "invalid_scope",
      `Unsupported scope ${unknown.map((scope) => JSON.stringify(scope)).join(", ")}. Supported scopes: ${LOGIN_SCOPES.join(" ")}.`,
    );
  }
  const scopes = LOGIN_SCOPES.filter((scope) => requested.includes(scope));
  if (!scopes.includes("openid")) {
    return back("invalid_scope", "scope must include openid.");
  }

  const challenge = single.get("code_challenge");
  const method = single.get("code_challenge_method");
  if (challenge === undefined && method !== undefined) {
    return back(
      "invalid_request",
      "code_challenge_method was sent without a code_challenge.",
    );
  }
  if (challenge !== undefined) {
    if (method !== "S256") {
      return back(
        "invalid_request",
        "Only code_challenge_method=S256 is supported. Send the SHA-256 challenge and name its method.",
      );
    }
    if (!S256_CHALLENGE.test(challenge)) {
      return back(
        "invalid_request",
        "code_challenge must be 43 base64url characters, the S256 hash of the code verifier.",
      );
    }
  }

  return {
    kind: "valid",
    request: {
      client,
      redirectUri,
      scopes,
      state,
      codeChallenge: challenge,
    },
  };
}

/** Where a denial sends the browser: RFC 6749's `access_denied`, plus state. */
export function denialRedirect(request: AuthorizationRequest): string {
  return clientRedirect(request.redirectUri, {
    error: "access_denied",
    error_description: "The user denied the request at the consent page.",
    state: request.state,
  });
}

// ─── Authorization codes ────────────────────────────────────────────────────

interface CodeGrant {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly userId: string;
  readonly scopes: readonly LoginScope[];
  readonly codeChallenge: string | undefined;
  readonly expiresAt: number;
}

/** What a redeemed code leaves behind until it would have expired. */
interface RedeemedCode {
  readonly expiresAt: number;
  /** The access token issued for it, revoked if the code is replayed. */
  readonly accessToken: string | null;
}

const globalForCodes = globalThis as unknown as {
  __paypalEmulatorLoginCodes?: Map<string, CodeGrant>;
  __paypalEmulatorRedeemedCodes?: Map<string, RedeemedCode>;
};

function codeStore(): Map<string, CodeGrant> {
  return (globalForCodes.__paypalEmulatorLoginCodes ??= new Map());
}

function redeemedStore(): Map<string, RedeemedCode> {
  return (globalForCodes.__paypalEmulatorRedeemedCodes ??= new Map());
}

function prune<V extends { expiresAt: number }>(
  store: Map<string, V>,
  now: number,
): void {
  for (const [key, value] of store) {
    if (value.expiresAt <= now) store.delete(key);
  }
  // Map iteration is insertion-ordered, so this drops the oldest first.
  while (store.size > MAX_CODES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/**
 * Mint a code for `userId`, bound to everything the token exchange must
 * check: client, redirect URI, identity, scopes and any PKCE challenge.
 *
 * 32 bytes from the CSPRNG, not lib/emulator/wire.ts `randomId`: RFC 6749
 * section 10.10 requires a code an attacker cannot guess, and `randomBytes(32)`
 * is a fixed 256 bits, while a `randomId` value is only as strong as the length
 * its caller picks (about 5.17 bits per character).
 */
export function issueAuthorizationCode(
  request: AuthorizationRequest,
  userId: string,
): string {
  const now = Date.now();
  const store = codeStore();
  prune(store, now);
  const code = `C21AA-OFFLINE-${randomBytes(32).toString("base64url")}`;
  store.set(code, {
    clientId: request.client.clientId,
    redirectUri: request.redirectUri,
    userId,
    scopes: request.scopes,
    codeChallenge: request.codeChallenge,
    expiresAt: now + AUTHORIZATION_CODE_TTL_SECONDS * 1000,
  });
  return code;
}

/** What a successful redemption grants. */
export interface LoginGrant {
  readonly clientId: string;
  readonly userId: string;
  readonly scopes: readonly LoginScope[];
}

export type Redemption =
  | {
      readonly kind: "ok";
      readonly grant: LoginGrant;
      /** Record the access token issued, so a replay can revoke it. */
      readonly issued: (accessToken: string) => void;
    }
  | {
      readonly kind: "refused";
      readonly error: "invalid_grant" | "invalid_request";
      readonly description: string;
      /** A replayed code's earlier access token, to revoke now. */
      readonly revoke: string | null;
    };

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * Redeem a code, once. The code leaves the store on its FIRST presentation,
 * whatever the outcome: the lookup and the delete run in one synchronous
 * step, so of two concurrent redemptions exactly one can find it, and a code
 * presented by the wrong client or with the wrong verifier is spent rather
 * than left for a second guess. A code presented again is refused, and the
 * access token its first redemption issued is handed back for revocation
 * (RFC 6749 section 4.1.2).
 *
 * `redirectUri` is optional: PayPal's documented exchange sends only
 * `grant_type` and `code`, while client libraries send `redirect_uri` too.
 * When present it must be the URI the code was bound to (RFC 6749 section
 * 4.1.3). `codeVerifier` is required exactly when the code was bound to a
 * challenge (RFC 7636 section 4.6), and refused when it was not, because a
 * verifier with no challenge is a downgrade the client did not ask for
 * (OAuth 2.1 draft section 4.1.3).
 */
export function redeemAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri: string | undefined;
  codeVerifier: string | undefined;
}): Redemption {
  const now = Date.now();
  const codes = codeStore();
  const redeemed = redeemedStore();
  prune(redeemed, now);

  const grant = codes.get(input.code);
  codes.delete(input.code);
  if (!grant) {
    const replay = redeemed.get(input.code);
    if (replay) {
      redeemed.delete(input.code);
      return {
        kind: "refused",
        error: "invalid_grant",
        description:
          replay.accessToken === null
            ? "The authorization code has already been presented once, and codes are single-use. Start the login again."
            : "The authorization code has already been used. The access token it issued has been revoked; start the login again.",
        revoke: replay.accessToken,
      };
    }
    return {
      kind: "refused",
      error: "invalid_grant",
      description: "The authorization code is not recognized.",
      revoke: null,
    };
  }

  const spent: RedeemedCode = { expiresAt: grant.expiresAt, accessToken: null };
  redeemed.set(input.code, spent);
  const refuse = (
    error: "invalid_grant" | "invalid_request",
    description: string,
  ): Redemption => ({ kind: "refused", error, description, revoke: null });

  if (grant.expiresAt <= now) {
    return refuse(
      "invalid_grant",
      `The authorization code expired. Codes last ${AUTHORIZATION_CODE_TTL_SECONDS} seconds; start the login again.`,
    );
  }
  if (grant.clientId !== input.clientId) {
    return refuse(
      "invalid_grant",
      "The authorization code was issued to a different client.",
    );
  }
  if (
    input.redirectUri !== undefined &&
    input.redirectUri !== grant.redirectUri
  ) {
    return refuse(
      "invalid_grant",
      "redirect_uri does not match the redirect URI the code was issued for.",
    );
  }
  if (grant.codeChallenge !== undefined) {
    if (input.codeVerifier === undefined) {
      return refuse(
        "invalid_grant",
        "code_verifier is required: the authorization request carried a code_challenge.",
      );
    }
    if (!CODE_VERIFIER.test(input.codeVerifier)) {
      return refuse(
        "invalid_request",
        "code_verifier must be 43 to 128 characters from A-Z, a-z, 0-9 and -._~.",
      );
    }
    const expected = Buffer.from(grant.codeChallenge);
    const actual = Buffer.from(s256(input.codeVerifier));
    if (
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual)
    ) {
      return refuse(
        "invalid_grant",
        "code_verifier does not match the code_challenge.",
      );
    }
  } else if (input.codeVerifier !== undefined) {
    return refuse(
      "invalid_grant",
      "code_verifier was sent, but the authorization request carried no code_challenge.",
    );
  }

  return {
    kind: "ok",
    grant: {
      clientId: grant.clientId,
      userId: grant.userId,
      scopes: grant.scopes,
    },
    issued: (accessToken) => {
      redeemed.set(input.code, { ...spent, accessToken });
    },
  };
}
