import { defineConfig } from "@playwright/test";

const DEMO_PORT = 4_998;
const STUDIO_STUB_PORT = 4_999;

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
      command: `node tests/support/studio-stub.mjs ${STUDIO_STUB_PORT}`,
      url: `http://127.0.0.1:${STUDIO_STUB_PORT}/health`,
      reuseExistingServer: false,
    },
    {
      url: `http://127.0.0.1:${DEMO_PORT}`,
      command: `npx next start -p ${DEMO_PORT} -H 127.0.0.1`,
      env: {
        PAYPAL_API_BASE: `http://127.0.0.1:${STUDIO_STUB_PORT}`,
        PAYPAL_CLIENT_ID: "test-client",
        PAYPAL_CLIENT_SECRET: "test-secret",
        DEMO_APP_URL: `http://127.0.0.1:${DEMO_PORT}`,
        NEXT_DIST_DIR: ".next-test",
      },
    },
  ],
});
