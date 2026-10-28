import { defineConfig } from "@playwright/test";

const DEMO_PORT = 4_998;
const PAYPAL_EMULATOR_STUB_PORT = 4_999;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${DEMO_PORT}`,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: `node tests/support/paypal-emulator-stub.mjs ${PAYPAL_EMULATOR_STUB_PORT}`,
      url: `http://127.0.0.1:${PAYPAL_EMULATOR_STUB_PORT}/health`,
      reuseExistingServer: false,
    },
    {
      url: `http://127.0.0.1:${DEMO_PORT}`,
      command: `npx next start -p ${DEMO_PORT} -H 127.0.0.1`,
      env: {
        PAYPAL_API_BASE: `http://127.0.0.1:${PAYPAL_EMULATOR_STUB_PORT}`,
        // Deliberately absent, and set here so a developer's own
        // `.env.local` cannot supply them: PayPal Emulator answers for the emulator's
        // documented pair, and the sandbox target has to fail closed rather
        // than reach PayPal over the network from a test run.
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        DEMO_APP_URL: `http://127.0.0.1:${DEMO_PORT}`,
        NEXT_DIST_DIR: ".next-test",
      },
    },
  ],
});
