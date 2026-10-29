/**
 * The mock Log in with PayPal client the offline e2e server registers
 * (playwright.config.ts, `PAYPAL_EMULATOR_LOGIN_CLIENTS`) and
 * e2e/login-consent.spec.ts signs in through (#983).
 *
 * The callback is on loopback port 1, which nothing listens on: the spec
 * fulfils every request to it with Playwright's router, so the "app" is the
 * test itself and no server has to stand in for one. Synthetic values only;
 * the secret guards nothing but this test's own client.
 */

export const E2E_LOGIN_CALLBACK = "http://127.0.0.1:1/e2e-login-callback";

export const E2E_LOGIN_CLIENT = {
  client_id: "e2e-login-client",
  client_secret: "e2e-login-secret",
  redirect_uris: [E2E_LOGIN_CALLBACK],
} as const;

/** The value the offline server's environment carries. */
export const E2E_LOGIN_CLIENTS_ENV = JSON.stringify([E2E_LOGIN_CLIENT]);
