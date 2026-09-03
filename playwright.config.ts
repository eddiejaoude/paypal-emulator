import { defineConfig, devices } from "@playwright/test";
import {
  BASE_PORT,
  BYPASS_PORT,
  FAKE_PAYPAL_PORT,
  FORWARD_PORT,
  LIVE_REFUSED_PORT,
  SINK_HOOK_URL,
  SINK_PORT,
  SWITCH_PORT,
  TUNNEL_PORT,
} from "./e2e/support/ports";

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
 *   • ports 3997 / 3996 (projects "forward" / "forward-bypass"): the same
 *     build again, this time WITH a STUDIO_FORWARD_URL pointing at a recording
 *     sink on port 3995. The fail-closed policy is a claim about what never
 *     reaches the developer's app, so proving it needs somewhere to stand at
 *     the far end and confirm nothing arrived. The second of the two runs with
 *     STUDIO_FORWARD_UNVERIFIED=true, so the development bypass is exercised
 *     for real rather than asserted about.
 *
 *   • port 3994 (project "tunnel"): Studio with credentials, a SEEDED tunnel
 *     webhook registration and its PayPal API base pointed at a fake PayPal on
 *     3993. That is the only way to reach the registered-tunnel path, where
 *     verification actually returns SUCCESS / FAILURE / no answer at all.
 *
 *   • port 3992 (project "live-refused"): PAYPAL_ENVIRONMENT=live with the
 *     bypass requested, to prove live mode refuses it. No credentials, so it
 *     runs offline and can never reach production PayPal.
 *
 * The switch server reuses the offline server's build: the offline server
 * deletes .next/BUILD_ID before building, and the switch server waits for the
 * fresh BUILD_ID to appear before `next start` — so there is exactly one build
 * and no two concurrent `next build`s racing on .next.
 *
 * Tests share one stateful database per server and run in a single worker —
 * determinism over speed for a suite this size.
 */

const PORT = BASE_PORT;

/** The two forwarding servers wait for the shared build, like "switch" does. */
const WAIT_FOR_BUILD = `node -e "(function w(){fs.existsSync('.next/BUILD_ID')?process.exit(0):setTimeout(w,500)})()"`;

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
      // These need their own servers (credentials / a forward target), so they
      // run under the projects below.
      testIgnore:
        /(env-switch|setup-probe-mismatch|webhook-forward-policy|webhook-forward-bypass|webhook-tunnel-verification|webhook-live-refused)\.spec\.ts/,
    },
    {
      name: "switch",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${SWITCH_PORT}`,
      },
      // setup-probe-mismatch needs a server holding credentials that are NOT
      // the ones typed into the wizard — this one's dummy id is exactly that.
      testMatch: /(env-switch|setup-probe-mismatch)\.spec\.ts/,
    },
    {
      name: "forward",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${FORWARD_PORT}`,
      },
      testMatch: /webhook-forward-policy\.spec\.ts/,
    },
    {
      name: "forward-bypass",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${BYPASS_PORT}`,
      },
      testMatch: /webhook-forward-bypass\.spec\.ts/,
    },
    {
      name: "tunnel",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${TUNNEL_PORT}`,
      },
      testMatch: /webhook-tunnel-verification\.spec\.ts/,
    },
    {
      name: "live-refused",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${LIVE_REFUSED_PORT}`,
      },
      testMatch: /webhook-live-refused\.spec\.ts/,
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
    {
      // The forward target both webhook-forwarding servers deliver to.
      // Its inbox is what makes "this was never forwarded" provable.
      command: `node e2e/support/forward-sink.mjs`,
      url: `http://127.0.0.1:${SINK_PORT}/_received`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { SINK_PORT: String(SINK_PORT) },
    },
    {
      // Fail-closed by default: no STUDIO_FORWARD_UNVERIFIED here.
      command:
        `${WAIT_FOR_BUILD} && ` +
        `node -e "fs.rmSync('.studio-forward',{recursive:true,force:true})" && ` +
        `npx next start -p ${FORWARD_PORT}`,
      url: `http://localhost:${FORWARD_PORT}`,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        PAYPAL_ENVIRONMENT: "offline",
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        STUDIO_FORWARD_URL: SINK_HOOK_URL,
        STUDIO_DATA_DIR: ".studio-forward",
        STUDIO_MOCK_URL: `http://127.0.0.1:${FORWARD_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-forward/paypal.catalog.generated.ts",
      },
    },
    {
      // The development bypass, switched on — so the escape hatch and its
      // warnings are tested, not just described.
      command:
        `${WAIT_FOR_BUILD} && ` +
        `node -e "fs.rmSync('.studio-bypass',{recursive:true,force:true})" && ` +
        `npx next start -p ${BYPASS_PORT}`,
      url: `http://localhost:${BYPASS_PORT}`,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        PAYPAL_ENVIRONMENT: "offline",
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        STUDIO_FORWARD_URL: SINK_HOOK_URL,
        STUDIO_FORWARD_UNVERIFIED: "true",
        STUDIO_DATA_DIR: ".studio-bypass",
        STUDIO_MOCK_URL: `http://127.0.0.1:${BYPASS_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-bypass/paypal.catalog.generated.ts",
      },
    },
    {
      // A PayPal that answers whatever the test needs it to.
      command: `node e2e/support/fake-paypal.mjs`,
      url: `http://127.0.0.1:${FAKE_PAYPAL_PORT}/_mode`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { FAKE_PAYPAL_PORT: String(FAKE_PAYPAL_PORT) },
    },
    {
      // The registered-tunnel path: credentials present, a webhook id seeded,
      // and every PayPal call routed to the fake above. Both seams are
      // environment-variable-only and inert in live mode (lib/env.ts,
      // lib/tunnel.ts) — they open nothing that production would honour.
      command:
        `${WAIT_FOR_BUILD} && ` +
        `node -e "fs.rmSync('.studio-tunnel',{recursive:true,force:true})" && ` +
        `npx next start -p ${TUNNEL_PORT}`,
      url: `http://localhost:${TUNNEL_PORT}`,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        PAYPAL_ENVIRONMENT: "sandbox",
        PAYPAL_CLIENT_ID: "e2e-tunnel-client",
        PAYPAL_CLIENT_SECRET: "e2e-tunnel-secret",
        STUDIO_PAYPAL_API_BASE: `http://127.0.0.1:${FAKE_PAYPAL_PORT}`,
        STUDIO_TUNNEL_WEBHOOK_ID: "WH-E2E-TUNNEL",
        STUDIO_FORWARD_URL: SINK_HOOK_URL,
        STUDIO_DATA_DIR: ".studio-tunnel",
        STUDIO_MOCK_URL: `http://127.0.0.1:${TUNNEL_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-tunnel/paypal.catalog.generated.ts",
      },
    },
    {
      // Live mode with the bypass requested — which must be refused. No
      // credentials on purpose: Studio therefore runs offline and cannot
      // reach production PayPal, while getEnvironment() still reads "live",
      // which is exactly the gate under test.
      command:
        `${WAIT_FOR_BUILD} && ` +
        `node -e "fs.rmSync('.studio-live-refused',{recursive:true,force:true})" && ` +
        `npx next start -p ${LIVE_REFUSED_PORT}`,
      url: `http://localhost:${LIVE_REFUSED_PORT}`,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        PAYPAL_ENVIRONMENT: "live",
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        STUDIO_FORWARD_UNVERIFIED: "true",
        STUDIO_PAYPAL_API_BASE: `http://127.0.0.1:${FAKE_PAYPAL_PORT}`,
        STUDIO_TUNNEL_WEBHOOK_ID: "WH-LIVE-SHOULD-BE-IGNORED",
        STUDIO_FORWARD_URL: SINK_HOOK_URL,
        STUDIO_DATA_DIR: ".studio-live-refused",
        STUDIO_MOCK_URL: `http://127.0.0.1:${LIVE_REFUSED_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-live-refused/paypal.catalog.generated.ts",
      },
    },
  ],
});
