import { defineConfig, devices } from "@playwright/test";

/**
 * E2E suite — runs Studio in offline mode against a throwaway database
 * (.studio-e2e, wiped by global-setup), so tests never touch the developer's
 * real .studio data and never hit PayPal, regardless of what's in .env.local.
 *
 * The suite gets its own port (3999) so it can run alongside a normal
 * `npm run dev` on 2999; STUDIO_MOCK_URL keeps the emulator's self-calls and
 * approve links inside the test server.
 *
 * Tests share one server and one stateful database, so they run in a single
 * worker — determinism over speed for a suite this size.
 */

const PORT = Number(process.env.E2E_PORT ?? 3999);

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [["list"], ["html"]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // Always a production build: `next start` matches what CI exercises and,
    // unlike a second `next dev`, doesn't collide with a dev server the
    // developer already has running in this checkout.
    //
    // The data dir is wiped HERE, not in globalSetup — Playwright boots the
    // web server before globalSetup runs, and deleting the SQLite file under
    // a live connection poisons every later write (SQLITE_READONLY_DBMOVED).
    command:
      `node -e "fs.rmSync('.studio-e2e',{recursive:true,force:true})" && ` +
      `npm run build && npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 300_000,
    env: {
      // Force offline mode no matter what .env.local contains.
      PAYPAL_ENVIRONMENT: "offline",
      PAYPAL_CLIENT_ID: "",
      PAYPAL_CLIENT_SECRET: "",
      STUDIO_FORWARD_URL: "",
      STUDIO_DATA_DIR: ".studio-e2e",
      STUDIO_MOCK_URL: `http://127.0.0.1:${PORT}/api/mock`,
      // Catalog "Save" writes here (throwaway dir), never the real
      // paypal.catalog.ts the repo commits.
      STUDIO_CATALOG_FILE: ".studio-e2e/paypal.catalog.generated.ts",
    },
  },
});
