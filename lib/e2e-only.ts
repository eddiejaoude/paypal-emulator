import "server-only";

/**
 * Whether Studio exposes its test-only routes.
 *
 * Studio deliberately lets store errors throw rather than substituting sample
 * data (see app/dashboard/error.tsx), so the error boundaries are part of the
 * product — and until something can force a throw on demand, nothing proves
 * they render or that "Try again" recovers. These routes are that seam, and
 * they are fenced the same way as the other test-only seams (the PayPal API
 * base, the seeded tunnel webhook id): environment variable only, never on in
 * a production build unless the operator sets it themselves.
 *
 * Open in development because that is where a developer would reach for it,
 * and in a production build only under STUDIO_E2E=1, which the e2e suite sets
 * on exactly one server (playwright.config.ts). Everywhere else the routes
 * 404 as if they did not exist.
 */
export function testRoutesEnabled(): boolean {
  return (
    process.env.NODE_ENV !== "production" || process.env.STUDIO_E2E === "1"
  );
}
