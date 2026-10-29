import "server-only";

import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { betterAuth, type BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { genericOAuth } from "better-auth/plugins";

import {
  paypalLogin,
  type PayPalLogin,
  type PayPalLoginEnv,
  type PayPalLoginTarget,
} from "@/lib/paypal-login";

export const DEFAULT_APP_URL = "http://127.0.0.1:2997";

/**
 * One SQLite file per PayPal target, so a synthetic identity from PayPal
 * Emulator and a real sandbox account can never meet in one user table: the
 * switch to sandbox starts with an empty database instead of linking anyone.
 * `node:sqlite` is built into Node, which Better Auth's Kysely adapter
 * accepts directly (`DatabaseSync`, @better-auth/kysely-adapter 1.7.14), so
 * the example installs no native database driver.
 */
export function databaseFile(
  env: PayPalLoginEnv,
  target: PayPalLoginTarget,
): string {
  // Resolved at runtime against the working directory. The magic comment
  // keeps Turbopack from treating `process.cwd()` as a build-time path and
  // tracing the whole project into the server bundle, as PayPal Emulator's
  // own lib/env-flags.ts does (Next's docs/01-app/03-api-reference/
  // 08-turbopack.md, "Magic comments").
  const dir = resolve(
    /*turbopackIgnore: true*/ process.cwd(),
    env.LOGIN_DATA_DIR?.trim() || ".data",
  );
  return join(dir, `${target}.sqlite`);
}

/**
 * Better Auth's options for one PayPal target.
 *
 * Rate limiting stays Better Auth's default: on in production, which
 * includes `npm run start`, off under `npm run dev` (better-auth 1.7.14,
 * dist/context/create-context.mjs). Its default rule for sign-in paths
 * allows 3 requests per 10 seconds per client (dist/api/rate-limiter/
 * index.mjs, getDefaultSpecialRules), which a test suite that signs in
 * several times a second exceeds by design. `LOGIN_DISABLE_RATE_LIMIT=1`
 * turns it off, and only the e2e suite sets it (playwright.config.ts): it
 * is a test seam, never a setting for an app real people sign in to.
 */
function authOptions(env: PayPalLoginEnv, paypal: PayPalLogin, file: string) {
  const baseURL = env.BETTER_AUTH_URL?.trim() || DEFAULT_APP_URL;
  return {
    appName: "Juniper Notes",
    baseURL,
    database: new DatabaseSync(file),
    // A provider error, or a callback that cannot finish, lands back on the
    // home page with ?error=, which says what happened and offers a retry.
    onAPIError: { errorURL: `${baseURL}/` },
    account: {
      // Never join a PayPal identity to an existing user by email. A
      // synthetic identity is not a PayPal account, and its email proves
      // nothing about who owns it (#983).
      accountLinking: { enabled: false },
    },
    rateLimit: {
      // Undefined keeps Better Auth's default rather than restating it.
      enabled: env.LOGIN_DISABLE_RATE_LIMIT === "1" ? false : undefined,
    },
    telemetry: { enabled: false },
    plugins: [genericOAuth({ config: [paypal.config] })],
  } satisfies BetterAuthOptions;
}

/**
 * Better Auth for the configured PayPal target, on a database whose schema
 * already exists. The migrations run against the options BEFORE the
 * instance is constructed: `betterAuth()` checks the schema as soon as it
 * initializes and logs every missing table as an error (better-auth
 * 1.7.14, dist/auth/base.mjs), so constructing it first on a fresh
 * database printed a mismatch for the tables about to be created.
 * `getMigrations` takes the options, not the instance
 * (dist/db/get-migration.d.mts), and is the programmatic form of
 * `npx auth migrate`, so no CLI is installed.
 */
async function createAuth(env: PayPalLoginEnv) {
  const paypal = paypalLogin(env);
  const file = databaseFile(env, paypal.target);
  mkdirSync(dirname(file), { recursive: true });
  const options = authOptions(env, paypal, file);
  const { runMigrations } = await getMigrations(options);
  await runMigrations();
  return { auth: betterAuth(options), paypal };
}

/** Better Auth, and the PayPal target it was configured for. */
type AppAuth = Awaited<ReturnType<typeof createAuth>>;

let ready: Promise<AppAuth> | undefined;

/**
 * Better Auth and its database, created on first use rather than at import,
 * so `next build` neither opens nor creates a database file, and with the
 * schema migrated before Better Auth or the first request reads it.
 */
export function getAuth(): Promise<AppAuth> {
  ready ??= createAuth(process.env).catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  return ready;
}
