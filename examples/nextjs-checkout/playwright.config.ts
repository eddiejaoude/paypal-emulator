import { resolve } from "node:path";

import { defineConfig } from "@playwright/test";

const DEMO_PORT = 4_998;
const PAYPAL_EMULATOR_PORT = 4_999;
const DEMO_URL = `http://127.0.0.1:${DEMO_PORT}`;
const PAYPAL_EMULATOR_URL = `http://127.0.0.1:${PAYPAL_EMULATOR_PORT}`;

const EXAMPLE_DIR = __dirname;
const REPO_ROOT = resolve(EXAMPLE_DIR, "../..");

/**
 * The e2e suite runs the storefront against the REAL PayPal Emulator, built
 * from this repository's root and started through the test helper
 * (@paypal-emulator/test, tests/support/paypal-emulator.mjs): the orders,
 * the approval page, the capture and the signed webhook are the ones a
 * reader's own app meets. The emulator keeps its data in a fresh temporary
 * directory per run, so a run never reads a developer's .paypal-emulator/
 * and never meets a developer's `npm run dev` on 2999.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  // The specs reach the same PayPal Emulator through the test helper.
  metadata: { paypalEmulatorUrl: PAYPAL_EMULATOR_URL },
  use: {
    baseURL: DEMO_URL,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      // PayPal Emulator's own production build, in this command rather than
      // in `pretest:e2e` (which builds the storefront), so every run starts
      // the emulator from the code beside it.
      command: `npx next build && node ${JSON.stringify(
        resolve(EXAMPLE_DIR, "tests/support/paypal-emulator.mjs"),
      )} ${PAYPAL_EMULATOR_PORT} ${DEMO_URL}/api/webhooks/paypal`,
      cwd: REPO_ROOT,
      url: `${PAYPAL_EMULATOR_URL}/api/paypal-emulator/ready`,
      reuseExistingServer: false,
      timeout: 600_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
    },
    {
      url: DEMO_URL,
      command: `npx next start -p ${DEMO_PORT} -H 127.0.0.1`,
      env: {
        PAYPAL_API_BASE: `${PAYPAL_EMULATOR_URL}/api/paypal`,
        // Deliberately absent, and set here so a developer's own
        // `.env.local` cannot supply them: PayPal Emulator answers for the emulator's
        // documented pair, and the sandbox target has to fail closed rather
        // than reach PayPal over the network from a test run.
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        // Blank, so the handler verifies with the id PayPal Emulator states
        // on its deliveries rather than one a `.env.local` names.
        PAYPAL_WEBHOOK_ID: "",
        DEMO_APP_URL: DEMO_URL,
        NEXT_DIST_DIR: ".next-test",
      },
    },
  ],
});
