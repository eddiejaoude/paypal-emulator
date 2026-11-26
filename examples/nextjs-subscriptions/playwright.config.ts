import { defineConfig } from "@playwright/test";

// Neither port is a development default (this app's 2996, PayPal Emulator's
// 2999) or another example's suite (the checkout's 4998 and 4999, the login
// example's 4996 and 4997), so a run never meets a dev server or a sibling.
const DEMO_PORT = 4_994;
const PAYPAL_EMULATOR_STUB_PORT = 4_995;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  // The HTML report is what CI uploads (.github/workflows/nextjs-subscriptions.yml).
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: `http://127.0.0.1:${DEMO_PORT}`,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: `node tests/support/paypal-emulator-stub.mjs ${PAYPAL_EMULATOR_STUB_PORT} http://127.0.0.1:${DEMO_PORT}/api/webhooks/paypal`,
      url: `http://127.0.0.1:${PAYPAL_EMULATOR_STUB_PORT}/health`,
      reuseExistingServer: false,
    },
    {
      url: `http://127.0.0.1:${DEMO_PORT}`,
      // The store starts empty on every run, so no subscription from an
      // earlier run is the account page's current one.
      command: `node -e "require('node:fs').rmSync('.data-test', { recursive: true, force: true })" && npx next start -p ${DEMO_PORT} -H 127.0.0.1`,
      env: {
        PAYPAL_API_BASE: `http://127.0.0.1:${PAYPAL_EMULATOR_STUB_PORT}`,
        // Set here so a developer's own `.env.local` cannot supply them.
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        PAYPAL_PLAN_ID: "",
        PAYPAL_WEBHOOK_ID: "",
        DEMO_APP_URL: `http://127.0.0.1:${DEMO_PORT}`,
        DEMO_DATA_DIR: ".data-test",
        NEXT_DIST_DIR: ".next-test",
      },
    },
  ],
});
