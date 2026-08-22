import { defineConfig, devices } from "@playwright/test";

/**
 * E2E suite — two Studio servers:
 *
 *   • port 3999 (project "chromium"): offline mode against a throwaway database
 *     (.studio-e2e), so the bulk of tests never touch the developer's real
 *     .studio data and never hit PayPal, regardless of what's in .env.local.
 *
 *   • port 3998 (project "switch"): the SAME build with dummy credentials, so
 *     the environment toggle is switchable and env-switch.spec.ts can prove the
 *     non-destructive Offline ⇄ Sandbox round trip. Switching just changes
 *     which SQLite file is active; the only PayPal call is the first-switch
 *     auto-sync, which 401s fast on the dummy creds — the spec asserts the
 *     switch survives it. Its own data dir (.studio-switch) keeps it isolated.
 *
 * The switch server reuses the offline server's build: the offline server
 * deletes .next/BUILD_ID before building, and the switch server waits for the
 * fresh BUILD_ID to appear before `next start` — so there is exactly one build
 * and no two concurrent `next build`s racing on .next.
 *
 * Tests share one stateful database per server and run in a single worker —
 * determinism over speed for a suite this size.
 */

const PORT = Number(process.env.E2E_PORT ?? 3999);
const SWITCH_PORT = PORT - 1;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [["list"], ["html"]] : "list",
  use: {
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${PORT}`,
      },
      // env-switch.spec.ts needs credentials — it runs under "switch".
      testIgnore: /env-switch\.spec\.ts/,
    },
    {
      name: "switch",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${SWITCH_PORT}`,
      },
      testMatch: /env-switch\.spec\.ts/,
    },
  ],
  webServer: [
    {
      // Always a production build: `next start` matches what CI exercises and,
      // unlike a second `next dev`, doesn't collide with a dev server the
      // developer already has running in this checkout.
      //
      // The data dir is wiped HERE, not in globalSetup — Playwright boots the
      // web server before globalSetup runs, and deleting the SQLite file under
      // a live connection poisons every later write (SQLITE_READONLY_DBMOVED).
      // BUILD_ID is cleared first so the switch server waits for THIS build.
      command:
        `node -e "fs.rmSync('.studio-e2e',{recursive:true,force:true});fs.rmSync('.next/BUILD_ID',{force:true})" && ` +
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
    {
      // Credentialed server for the env-switch guarantee. Starts from the
      // offline server's build (shared .next) without rebuilding. Ordering is
      // guaranteed: Playwright launches webServer entries SEQUENTIALLY, so this
      // command only spawns after the first server is ready — i.e. after its
      // `npm run build` completed and wrote a fresh BUILD_ID. The existence
      // wait below is just belt-and-braces for that contract (do NOT gate on
      // BUILD_ID mtime being newer than this process — under sequential
      // startup the build always finishes BEFORE this spawns, so that
      // condition never becomes true and deadlocks the suite).
      command:
        `node -e "(function w(){fs.existsSync('.next/BUILD_ID')?process.exit(0):setTimeout(w,500)})()" && ` +
        `node -e "fs.rmSync('.studio-switch',{recursive:true,force:true})" && ` +
        `npx next start -p ${SWITCH_PORT}`,
      url: `http://localhost:${SWITCH_PORT}`,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        // Dummy credentials — enough to make the toggle switchable. The only
        // PayPal call they reach is the first-switch auto-sync's token
        // exchange, which 401s immediately (asserted by env-switch.spec.ts).
        PAYPAL_ENVIRONMENT: "sandbox",
        PAYPAL_CLIENT_ID: "test-client-id",
        PAYPAL_CLIENT_SECRET: "test-client-secret",
        STUDIO_FORWARD_URL: "",
        STUDIO_DATA_DIR: ".studio-switch",
        STUDIO_MOCK_URL: `http://127.0.0.1:${SWITCH_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-switch/paypal.catalog.generated.ts",
      },
    },
  ],
});
