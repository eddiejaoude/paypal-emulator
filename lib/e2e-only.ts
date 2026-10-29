/**
 * Whether PayPal Emulator exposes its test-only routes.
 *
 * PayPal Emulator deliberately lets store errors throw rather than substituting sample
 * data (see app/dashboard/error.tsx), so the error boundaries are part of the
 * product — and until something can force a throw on demand, nothing proves
 * they render or that "Try again" recovers. These routes are that seam, and
 * they are fenced the same way as the other test-only seams (the PayPal API
 * base, the seeded tunnel webhook id): environment variable only, never on in
 * a production build unless the operator sets it themselves. The CSP probe
 * (app/paypal-emulator-csp-probe) is fenced the same way: it renders a stored
 * payload unescaped, which is only safe to offer a test (#870).
 *
 * Open in development because that is where a developer would reach for it,
 * and in a production build only under PAYPAL_EMULATOR_E2E=1, which the e2e suite sets
 * on exactly one server (playwright.config.ts). Everywhere else the routes
 * 404 as if they did not exist.
 *
 * No `import "server-only"` here, deliberately: proxy.ts has to ask the same
 * question, and it answers before any route renders, where no loading
 * boundary above a page can have streamed a 200 ahead of its `notFound()`
 * (the reason it moved there; see TEST_ONLY_PATHS in proxy.ts). Keep this
 * module a bare environment read so both callers can share it; anything
 * that needs the server-only fence belongs in another file.
 */
export function testRoutesEnabled(): boolean {
  return (
    process.env.NODE_ENV !== "production" ||
    process.env.PAYPAL_EMULATOR_E2E === "1"
  );
}
