/**
 * What the home page says when a sign-in comes back with `?error=`. Better
 * Auth sends the provider's OAuth error (`access_denied` when the consent is
 * denied) or its own callback error code there (better-auth 1.7.14,
 * dist/api/routes/callback.mjs and dist/oauth2/state.mjs). The code itself is
 * never shown: each one maps to a sentence that says what happened and what
 * to do next.
 */

export interface SignInError {
  title: string;
  detail: string;
}

const DENIED: SignInError = {
  title: "You chose not to sign in",
  detail:
    "You declined to share a PayPal identity, so you are still signed out. " +
    "Sign in again whenever you are ready.",
};

const RESTART: SignInError = {
  title: "That sign-in link was already used",
  detail:
    "The sign-in could not finish because its link was already used or has " +
    "expired, so you are still signed out. Start the sign-in again.",
};

const UNREACHABLE: SignInError = {
  title: "PayPal sign-in could not finish",
  detail:
    "PayPal did not complete the sign-in, so you are still signed out. Check " +
    "that PayPal Emulator is running, then sign in again.",
};

/** Better Auth's codes for a callback whose state is gone or never existed. */
const STATE_ERRORS: Record<string, true> = {
  state_mismatch: true,
  state_not_found: true,
  please_restart_the_process: true,
};

export function signInError(code: string | undefined): SignInError | null {
  if (!code) return null;
  if (code === "access_denied") return DENIED;
  if (Object.hasOwn(STATE_ERRORS, code)) return RESTART;
  return UNREACHABLE;
}

const START_FAILED =
  "The sign-in could not start, so you are still signed out. Check the " +
  "terminal running this app for the reason, then select Log in with PayPal " +
  "again.";

const TOO_MANY_ATTEMPTS =
  "There were too many sign-in attempts from this browser in a short time, " +
  "so this one did not start and you are still signed out. Wait about 10 " +
  "seconds, then select Log in with PayPal again.";

/**
 * What the sign-in button says when Better Auth refused to start a sign-in,
 * chosen by the HTTP status of its `/sign-in/social` answer. 429 is Better
 * Auth's rate limiter, which in production allows 3 sign-in requests per 10
 * seconds per client (better-auth 1.7.14, dist/api/rate-limiter/index.mjs);
 * anything else, or no answer at all, is a failure the terminal explains.
 */
export function signInStartError(status: number | undefined): string {
  return status === 429 ? TOO_MANY_ATTEMPTS : START_FAILED;
}
