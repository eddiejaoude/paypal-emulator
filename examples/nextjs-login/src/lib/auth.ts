import "server-only";

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { betterAuth, type Auth } from "better-auth";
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
  const dir = resolve(env.LOGIN_DATA_DIR?.trim() || ".data");
  return join(dir, `${target}.sqlite`);
}

/** Better Auth, and the PayPal target it was configured for. */
export interface AppAuth {
  auth: Auth;
  paypal: PayPalLogin;
}

function createAuth(env: PayPalLoginEnv): AppAuth {
  const paypal = paypalLogin(env);
  const file = databaseFile(env, paypal.target);
  mkdirSync(resolve(file, ".."), { recursive: true });
  const baseURL = env.BETTER_AUTH_URL?.trim() || DEFAULT_APP_URL;
  const auth = betterAuth({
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
    telemetry: { enabled: false },
    plugins: [genericOAuth({ config: [paypal.config] })],
  });
  return { auth, paypal };
}

let ready: Promise<AppAuth> | undefined;

/**
 * Better Auth and its database, created on first use rather than at import,
 * so `next build` neither opens nor creates a database file, and with the
 * schema migrated before the first request reads it. Migrations are the
 * programmatic form of `npx @better-auth/cli migrate`
 * (`getMigrations`, better-auth/db/migration), so no CLI is installed.
 */
export function getAuth(): Promise<AppAuth> {
  ready ??= (async () => {
    const created = createAuth(process.env);
    const { runMigrations } = await getMigrations(created.auth.options);
    await runMigrations();
    return created;
  })().catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  return ready;
}
