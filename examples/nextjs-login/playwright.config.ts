import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { defineConfig } from "@playwright/test";

import {
  CALLBACK_URL,
  DEMO_PORT,
  DEMO_URL,
  PAYPAL_EMULATOR_PORT,
  PAYPAL_EMULATOR_URL,
} from "./tests/support/servers";

/**
 * The e2e suite signs in against the REAL PayPal Emulator, built and started
 * from this repository's root, not a stub: the consent page, the code
 * exchange and the user-info call are the provider this example documents.
 *
 * Both servers run on their own ports and their own data directories under
 * .data-test/, wiped as each one boots, so a run never reads the developer's
 * .data/ or PayPal Emulator's .paypal-emulator/, and never meets a developer's
 * `npm run dev` on 2997 or 2999.
 *
 * Both run under tests/support/loopback-only.mjs, which refuses any TCP
 * connection off this machine, and the spec aborts any browser request that
 * is not loopback, so the run proves the sign-in needs no network.
 */

const EXAMPLE_DIR = __dirname;
const REPO_ROOT = resolve(EXAMPLE_DIR, "../..");
const TEST_DATA_ROOT = join(EXAMPLE_DIR, ".data-test");
const PAYPAL_EMULATOR_DATA_DIR = join(TEST_DATA_ROOT, "paypal-emulator");
const APP_DATA_DIR = join(TEST_DATA_ROOT, "app");
const RESET = JSON.stringify(
  join(EXAMPLE_DIR, "tests/support/reset-test-data.mjs"),
);

/**
 * The preload, as a file URL so a space in the checkout path survives
 * NODE_OPTIONS. Set whole rather than appended: a developer's own
 * NODE_OPTIONS has no place in a reproducible run.
 */
const LOOPBACK_ONLY = `--import=${
  pathToFileURL(join(EXAMPLE_DIR, "tests/support/loopback-only.mjs")).href
}`;

/** What both servers share: no network, and no npm or Next phoning home. */
const OFFLINE_ENV = {
  NODE_OPTIONS: LOOPBACK_ONLY,
  NEXT_TELEMETRY_DISABLED: "1",
  npm_config_update_notifier: "false",
};

/**
 * The example's client, registered with the one callback this run serves.
 * The pair is EMULATOR_DEMO_CLIENT (src/lib/paypal-login.ts), which the
 * example falls back to because PAYPAL_CLIENT_ID is blank below.
 */
const LOGIN_CLIENTS = JSON.stringify([
  {
    client_id: "nextjs-login-demo",
    client_secret: "nextjs-login-demo-secret",
    redirect_uris: [CALLBACK_URL],
  },
]);

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  // The HTML report is what CI uploads (.github/workflows/nextjs-login.yml).
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: DEMO_URL,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      // PayPal Emulator's own production build, from the repository root,
      // in this command rather than in `pretest:e2e` (which builds the
      // example), so every run starts the emulator from the code beside it.
      command:
        `node ${RESET} ${JSON.stringify(PAYPAL_EMULATOR_DATA_DIR)} && ` +
        `npx next build && npx next start -p ${PAYPAL_EMULATOR_PORT} -H 127.0.0.1`,
      cwd: REPO_ROOT,
      url: `${PAYPAL_EMULATOR_URL}/connect`,
      reuseExistingServer: false,
      timeout: 600_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
      env: {
        ...OFFLINE_ENV,
        // Offline, which is the only mode that answers /connect, and pinned
        // so the first-run wizard never stands in front of it.
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_LOGIN_CLIENTS: LOGIN_CLIENTS,
        PAYPAL_EMULATOR_DATA_DIR,
        PAYPAL_EMULATOR_CATALOG_FILE: join(
          PAYPAL_EMULATOR_DATA_DIR,
          "paypal.catalog.generated.ts",
        ),
        PAYPAL_EMULATOR_CATALOG_LOCKFILE: join(
          PAYPAL_EMULATOR_DATA_DIR,
          "paypal.catalog.lock.json",
        ),
        // Blank, and set here so the root's `.env.local` cannot supply them:
        // `next start` never overwrites a variable already in the
        // environment, so blank is how a developer's own value stays out.
        PAYPAL_ENVIRONMENT: "",
        PAYPAL_EMULATOR_FORWARD_URL: "",
        PAYPAL_EMULATOR_MOCK_URL: "",
        // No Cloudflare tunnel can start: the binary does not exist.
        CLOUDFLARED_BIN: "/nonexistent/nextjs-login-e2e/cloudflared",
      },
    },
    {
      command: `node ${RESET} ${JSON.stringify(APP_DATA_DIR)} && npx next start -p ${DEMO_PORT} -H 127.0.0.1`,
      url: DEMO_URL,
      reuseExistingServer: false,
      env: {
        ...OFFLINE_ENV,
        PAYPAL_LOGIN_TARGET: "emulator",
        PAYPAL_EMULATOR_URL,
        // Blank, so a developer's `.env.local` cannot swap in sandbox
        // credentials and the example signs in as the registered demo client.
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        BETTER_AUTH_URL: DEMO_URL,
        // `next start` is a production server, and Better Auth refuses to
        // run one on its development default. A fresh secret per run.
        BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
        LOGIN_DATA_DIR: APP_DATA_DIR,
        // Test seam (src/lib/auth.ts): Better Auth's production rate limit
        // allows 3 sign-in requests per 10 seconds per client, and the specs
        // sign in faster than that on purpose. Off here so no test depends on
        // the one before it or on a sleep; never set for real users.
        LOGIN_DISABLE_RATE_LIMIT: "1",
        NEXT_DIST_DIR: ".next-test",
      },
    },
  ],
});
