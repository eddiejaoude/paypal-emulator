import type {
  GenericOAuthConfig,
  GenericOAuthUserInfo,
} from "better-auth/plugins/generic-oauth";

/**
 * Log in with PayPal for Better Auth's `genericOAuth` plugin
 * (https://www.better-auth.com/docs/plugins/generic-oauth, better-auth
 * 1.7.14), against either PayPal Emulator's mock provider or PayPal's sandbox.
 *
 * PayPal publishes no OpenID Connect discovery document for Log in with
 * PayPal, so the three endpoints are explicit, and identity comes from the
 * user-info call, not an ID token. Everything that differs between the two
 * targets is in this file, and nothing else in the app knows which one is
 * answering.
 */

export const PAYPAL_PROVIDER_ID = "paypal";

export const PAYPAL_LOGIN_TARGETS = ["emulator", "sandbox"] as const;
export type PayPalLoginTarget = (typeof PAYPAL_LOGIN_TARGETS)[number];

/**
 * The scopes this app asks for. `openid` is required by PayPal; `profile` and
 * `email` are what Better Auth needs to create a user
 * (https://developer.paypal.com/log-in/references/).
 */
export const PAYPAL_SCOPES = ["openid", "profile", "email"];

/**
 * The emulator's documented demo client. Not a secret: PayPal Emulator only
 * answers it once you register it, with this app's callback, in
 * `PAYPAL_EMULATOR_LOGIN_CLIENTS` (see README.md).
 */
export const EMULATOR_DEMO_CLIENT = {
  clientId: "nextjs-login-demo",
  clientSecret: "nextjs-login-demo-secret",
} as const;

export const DEFAULT_EMULATOR_URL = "http://127.0.0.1:2999";

/** Where each target's three endpoints live. */
export interface PayPalEndpoints {
  authorizationUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
}

/**
 * PayPal's sandbox endpoints, as PayPal documents them: the authorization URL
 * from the build-button guide (https://developer.paypal.com/log-in/build-button/),
 * the token service from the integration guide
 * (https://developer.paypal.com/log-in/build/), and user info from the
 * Identity v1 reference (https://developer.paypal.com/api/identity/v1/).
 */
export const SANDBOX_ENDPOINTS: PayPalEndpoints = {
  authorizationUrl: "https://www.sandbox.paypal.com/connect",
  tokenUrl: "https://api-m.sandbox.paypal.com/v1/oauth2/token",
  userInfoUrl:
    "https://api-m.sandbox.paypal.com/v1/identity/openidconnect/userinfo",
};

/**
 * PayPal Emulator's endpoints under `base`: the consent page at `/connect`,
 * the twin of `www.sandbox.paypal.com/connect`, and the API calls through
 * the recording proxy at `/api/paypal`, so both appear on API Requests.
 */
export function emulatorEndpoints(base: string): PayPalEndpoints {
  return {
    authorizationUrl: `${base}/connect`,
    tokenUrl: `${base}/api/paypal/v1/oauth2/token`,
    userInfoUrl: `${base}/api/paypal/v1/identity/openidconnect/userinfo`,
  };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The configuration problem, as the sentence a developer reads. */
export class PayPalLoginConfigError extends Error {
  override name = "PayPalLoginConfigError";
}

function emulatorBase(raw: string | undefined): string {
  const value = raw?.trim() || DEFAULT_EMULATOR_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new PayPalLoginConfigError(
      `PAYPAL_EMULATOR_URL is not a URL: ${JSON.stringify(value)}.`,
      { cause: error },
    );
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new PayPalLoginConfigError(
      "PAYPAL_EMULATOR_URL must be a loopback http address such as " +
        `${DEFAULT_EMULATOR_URL}. Use PAYPAL_LOGIN_TARGET=sandbox for PayPal's sandbox.`,
    );
  }
  return url.origin;
}

function target(raw: string | undefined): PayPalLoginTarget {
  const value = raw?.trim() || "emulator";
  if (value === "emulator" || value === "sandbox") return value;
  throw new PayPalLoginConfigError(
    `PAYPAL_LOGIN_TARGET must be emulator or sandbox, not ${JSON.stringify(value)}.`,
  );
}

/** The environment this file reads, so a test can pass its own. */
export type PayPalLoginEnv = Readonly<Record<string, string | undefined>>;

/** What the app needs to know about the provider it is configured for. */
export interface PayPalLogin {
  target: PayPalLoginTarget;
  endpoints: PayPalEndpoints;
  config: GenericOAuthConfig<typeof PAYPAL_PROVIDER_ID>;
}

/**
 * The stable PayPal identity of a user-info response: `user_id`.
 *
 * PayPal's Identity v1 schema lists both `user_id` ("The user ID of the
 * user") and `sub` ("The subject ID for the end user at the issuer"), and
 * which of them PayPal's sandbox returns is not verified
 * (https://github.com/eddiejaoude/paypal-emulator/issues/1172). PayPal
 * Emulator returns both with the same value. Better Auth never switches
 * fields at runtime, because that would change an account's identity, so
 * this picks one and refuses a profile without it rather than falling back.
 */
export function paypalSubject(profile: GenericOAuthUserInfo): string {
  const subject = profile.user_id;
  if (typeof subject !== "string" || subject === "") {
    throw new PayPalLoginConfigError(
      "PayPal's user info carried no user_id, so this app cannot tell who " +
        "signed in. See issue #1172 for which identifier PayPal returns.",
    );
  }
  return subject;
}

/** The local user fields Better Auth stores from PayPal's profile. */
export function mapPayPalProfile(profile: GenericOAuthUserInfo): {
  name: string;
  email: string | null;
  emailVerified: boolean;
} {
  const given =
    typeof profile.given_name === "string" ? profile.given_name : "";
  const family =
    typeof profile.family_name === "string" ? profile.family_name : "";
  const name =
    typeof profile.name === "string" && profile.name.trim() !== ""
      ? profile.name
      : `${given} ${family}`.trim();
  return {
    name: name || "PayPal user",
    email: typeof profile.email === "string" ? profile.email : null,
    emailVerified: profile.email_verified === true,
  };
}

/**
 * Better Auth's provider configuration for the selected target. The emulator
 * target defaults to the documented demo client; the sandbox target refuses
 * to start without your own sandbox credentials, rather than falling back to
 * a pair PayPal would reject.
 */
export function paypalLogin(env: PayPalLoginEnv): PayPalLogin {
  const selected = target(env.PAYPAL_LOGIN_TARGET);
  const clientId = env.PAYPAL_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.PAYPAL_CLIENT_SECRET?.trim() ?? "";
  if (selected === "sandbox" && (!clientId || !clientSecret)) {
    throw new PayPalLoginConfigError(
      "PAYPAL_LOGIN_TARGET=sandbox needs PAYPAL_CLIENT_ID and " +
        "PAYPAL_CLIENT_SECRET from your sandbox app at " +
        "https://developer.paypal.com/dashboard/applications/sandbox.",
    );
  }
  const endpoints =
    selected === "sandbox"
      ? SANDBOX_ENDPOINTS
      : emulatorEndpoints(emulatorBase(env.PAYPAL_EMULATOR_URL));
  return {
    target: selected,
    endpoints,
    config: {
      providerId: PAYPAL_PROVIDER_ID,
      name: "PayPal",
      ...endpoints,
      clientId: clientId || EMULATOR_DEMO_CLIENT.clientId,
      clientSecret: clientSecret || EMULATOR_DEMO_CLIENT.clientSecret,
      // PayPal's token service takes the client id and secret as HTTP Basic
      // credentials (https://developer.paypal.com/log-in/build/, "Get access
      // token"); Better Auth's default is to post them in the body.
      tokenEndpointAuth: { method: "client_secret_basic" },
      scopes: PAYPAL_SCOPES,
      // Better Auth sends `state` and an S256 PKCE challenge by default. The
      // emulator accepts both; whether PayPal's sandbox accepts PKCE is not
      // verified, so set this to false if it refuses the challenge.
      pkce: true,
      accountSubject: ({ profile }) => paypalSubject(profile),
      mapProfileToUser: mapPayPalProfile,
    },
  };
}
