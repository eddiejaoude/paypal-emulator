import { toNextJsHandler } from "better-auth/next-js";

import { getAuth } from "@/lib/auth";

// Better Auth's catch-all route (https://www.better-auth.com/docs/integrations/next):
// sign-in, the OAuth callback at /api/auth/callback/paypal, the session and
// sign-out. The handler resolves Better Auth on first use, so the database is
// opened and migrated by the first request rather than by `next build`.
export const { GET, POST } = toNextJsHandler(async (request: Request) => {
  const { auth } = await getAuth();
  return auth.handler(request);
});
