/**
 * Where the e2e run's two servers listen, shared by playwright.config.ts,
 * which starts them, and the spec, which follows the browser between them.
 * Neither port is a development default (2997 and 2999), so a run never
 * meets a developer's own `npm run dev`.
 */

export const DEMO_PORT = 4_996;
export const PAYPAL_EMULATOR_PORT = 4_997;

export const DEMO_URL = `http://127.0.0.1:${DEMO_PORT}`;
export const PAYPAL_EMULATOR_URL = `http://127.0.0.1:${PAYPAL_EMULATOR_PORT}`;

/** Better Auth's callback for the `paypal` provider, under its /api/auth base. */
export const CALLBACK_URL = `${DEMO_URL}/api/auth/callback/paypal`;
