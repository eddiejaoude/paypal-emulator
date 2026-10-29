import { LOGIN_CALLBACK_PORT } from "./ports";

/**
 * The mock Log in with PayPal client the offline e2e server registers
 * (playwright.config.ts, `PAYPAL_EMULATOR_LOGIN_CLIENTS`) and
 * e2e/login-consent.spec.ts signs in through (#983).
 *
 * The callback is on loopback (LOGIN_CALLBACK_PORT, e2e/support/ports.ts),
 * where the spec itself listens while it runs, so the "app" is the test and
 * no launched server has to stand in for one. Synthetic values only; the
 * secret guards nothing but this test's own client.
 */

/** The app's origin, which every request the spec watches for starts with. */
export const E2E_LOGIN_ORIGIN = `http://127.0.0.1:${LOGIN_CALLBACK_PORT}`;

export const E2E_LOGIN_CALLBACK = `${E2E_LOGIN_ORIGIN}/e2e-login-callback`;

export const E2E_LOGIN_CLIENT = {
  client_id: "e2e-login-client",
  client_secret: "e2e-login-secret",
  redirect_uris: [E2E_LOGIN_CALLBACK],
} as const;

/** The value the offline server's environment carries. */
export const E2E_LOGIN_CLIENTS_ENV = JSON.stringify([E2E_LOGIN_CLIENT]);
