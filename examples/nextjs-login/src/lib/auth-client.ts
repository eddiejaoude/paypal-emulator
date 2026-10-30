import { createAuthClient } from "better-auth/react";

/**
 * Better Auth's browser client. Same origin as the app, so it needs no base
 * URL: it calls /api/auth on whatever host served the page.
 */
export const authClient = createAuthClient();
