import { defineConfig, devices } from "@playwright/test";
import {
  BASE_PORT,
  BYPASS_PORT,
  DEAD_FORWARD_URL,
  DESTRUCTIVE_PORT,
  FAKE_PAYPAL_PORT,
  FORWARD_PORT,
  LIVE_REFUSED_PORT,
  SANDBOX_FAKE_PAYPAL_PORT,
  SANDBOX_PORT,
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
 *     bypass requested, to prove live mode refuses it — and the Test Lab's
 *     live gate, which is the other thing only a live-configured server can
 *     show. No credentials, so it runs offline and can never reach production
 *     PayPal.
 *
 *   • port 3991 (project "sandbox"): credentials present and every PayPal call
 *     routed to its OWN fake on 3990, so syncAll's SUCCESS path is provable —
 *     rows written, dataSource flipped to real — along with per-type sync and
 *     the non-offline refusal branches, all of which are dark on an offline
 *     server (#73 §2.4, §2.6). Its own fake, not the tunnel's: those specs
 *     drive that one's verification mode and event queue.
 *
 *   • port 3989 (project "destructive"): its own data dir for the actions that
 *     are hostile to a shared database — resetAllData, loadMockData,
 *     updateSyncDays (#73 §2.4). Its STUDIO_FORWARD_URL points at a port
 *     nothing binds, which is also how the "unreachable" verdict of
 *     /api/health/forward-target gets proven.
 *
 * `next build` runs once as a pre-step (the `pretest` / `test:e2e:coverage` npm
 * scripts), not inside a webServer command: Playwright boots webServers before
 * globalSetup, so the build cannot live in globalSetup, and keeping it out of
 * the server commands means NODE_V8_COVERAGE instruments only the servers, not
 * the build (#73 §1.6). All eight Studio servers therefore share the one
 * pre-built .next and just wait for its BUILD_ID before `next start`.
 *
 * Tests share one stateful database per server and run in a single worker —
 * determinism over speed for a suite this size.
 */

const PORT = BASE_PORT;

/** Every server waits for the shared, pre-built .next before `next start`. */
const WAIT_FOR_BUILD = `node -e "(function w(){fs.existsSync('.next/BUILD_ID')?process.exit(0):setTimeout(w,500)})()"`;

/** COVERAGE=1 turns on server-side V8 coverage collection for the run. */
const COVERAGE = process.env.COVERAGE === "1";

type StudioServerSpec = {
  /** stable id, also the NODE_V8_COVERAGE sub-dir for this server's dumps */
  name: string;
  port: number;
  /** throwaway data dir, wiped on boot */
  dataDir: string;
  /** the server's exact environment (kept verbatim per entry) */
  env: Record<string, string>;
};

/**
 * The one shape every Studio Next `webServer` entry takes (#25). The data dir is
 * wiped HERE, not in globalSetup — Playwright boots web servers before
 * globalSetup runs, and deleting the SQLite file under a live connection poisons
 * every later write (SQLITE_READONLY_DBMOVED).
 */
function studioServer({ name, port, dataDir, env }: StudioServerSpec) {
  return {
    command:
      `node -e "fs.rmSync('${dataDir}',{recursive:true,force:true})" && ` +
      `${WAIT_FOR_BUILD} && npx next start -p ${port}`,
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
    timeout: 300_000,
    // SIGTERM, not Playwright's default SIGKILL-to-the-process-group: `next
    // start` installs a SIGTERM handler that flushes the V8 coverage dump before
    // exiting, and SIGKILL is untrappable so it would write nothing (#73 §1.2).
    gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 } as const,
    env: {
      ...env,
      // Each server writes its dump to its own sub-dir so they don't clobber.
      ...(COVERAGE ? { NODE_V8_COVERAGE: `.coverage/e2e-v8/${name}` } : {}),
    },
  };
}

/**
 * Projects that need their own credentialed / forwarding server. chromium runs
 * everything they don't claim, so its testIgnore is DERIVED from their
 * testMatch — one source of truth, no hand-maintained duplicate regex.
 *
 * setup-probe-mismatch rides the "switch" server: it needs a server holding
 * credentials that are NOT the ones typed into the wizard, which is exactly that
 * server's dummy id.
 */
const dedicatedProjects = [
  {
    name: "switch",
    port: SWITCH_PORT,
    testMatch: /(env-switch|setup-probe-mismatch)\.spec\.ts/,
  },
  {
    name: "forward",
    port: FORWARD_PORT,
    // webhook-resend rides this server for the same reason the policy spec
    // does: "forwarded exactly once" is only provable at the far end. search
    // (the ⌘K palette, #95) rides it too: its fire-event action only "appears
    // in the feed" when a forward target exists to deliver and record it.
    testMatch: /(webhook-forward-policy|webhook-resend|search)\.spec\.ts/,
  },
  {
    name: "forward-bypass",
    port: BYPASS_PORT,
    testMatch: /webhook-forward-bypass\.spec\.ts/,
  },
  {
    name: "tunnel",
    port: TUNNEL_PORT,
    testMatch: /webhook-tunnel-verification\.spec\.ts/,
  },
  {
    name: "live-refused",
    port: LIVE_REFUSED_PORT,
    // test-lab-live rides this server for the same reason the bypass spec
    // does: it is the only one where getEnvironment() reads "live".
    testMatch: /(webhook-live-refused|test-lab-live)\.spec\.ts/,
  },
  {
    name: "sandbox",
    port: SANDBOX_PORT,
    // approval-real-return rides this server for the same reason the sync spec
    // does: it is the only one that is NOT offline, so /approve can classify a
    // real PayPal return and fetch the resource from the fake (#68).
    testMatch: /(sandbox-mode|approval-real-return)\.spec\.ts/,
  },
  {
    name: "destructive",
    port: DESTRUCTIVE_PORT,
    testMatch: /destructive\.spec\.ts/,
  },
];

const chromiumTestIgnore = new RegExp(
  dedicatedProjects.map((p) => p.testMatch.source).join("|"),
);

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // The JSON reporter feeds the CI "retried-but-passed" flake report; keep list
  // and html as before.
  reporter: process.env.CI
    ? [
        ["list"],
        ["html"],
        ["json", { outputFile: "playwright-report/results.json" }],
      ]
    : "list",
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
      // run under the dedicated projects below.
      testIgnore: chromiumTestIgnore,
    },
    ...dedicatedProjects.map((p) => ({
      name: p.name,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${p.port}`,
      },
      testMatch: p.testMatch,
    })),
  ],
  webServer: [
    studioServer({
      name: "offline",
      port: PORT,
      dataDir: ".studio-e2e",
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
        // Unlocks the dev/test-only throw routes the error-boundary spec
        // needs. Set HERE only: every other server leaves them 404, which is
        // what proves the gate (see e2e/error-boundary.spec.ts).
        STUDIO_E2E: "1",
      },
    }),
    studioServer({
      name: "switch",
      port: SWITCH_PORT,
      dataDir: ".studio-switch",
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
    }),
    {
      // The forward target both webhook-forwarding servers deliver to.
      // Its inbox is what makes "this was never forwarded" provable.
      command: `node e2e/support/forward-sink.mjs`,
      url: `http://127.0.0.1:${SINK_PORT}/_received`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { SINK_PORT: String(SINK_PORT) },
    },
    studioServer({
      name: "forward",
      port: FORWARD_PORT,
      dataDir: ".studio-forward",
      env: {
        // Fail-closed by default: no STUDIO_FORWARD_UNVERIFIED here.
        PAYPAL_ENVIRONMENT: "offline",
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        STUDIO_FORWARD_URL: SINK_HOOK_URL,
        STUDIO_DATA_DIR: ".studio-forward",
        STUDIO_MOCK_URL: `http://127.0.0.1:${FORWARD_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-forward/paypal.catalog.generated.ts",
      },
    }),
    studioServer({
      name: "bypass",
      port: BYPASS_PORT,
      dataDir: ".studio-bypass",
      env: {
        // The development bypass, switched on — so the escape hatch and its
        // warnings are tested, not just described.
        PAYPAL_ENVIRONMENT: "offline",
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        STUDIO_FORWARD_URL: SINK_HOOK_URL,
        STUDIO_FORWARD_UNVERIFIED: "true",
        STUDIO_DATA_DIR: ".studio-bypass",
        STUDIO_MOCK_URL: `http://127.0.0.1:${BYPASS_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-bypass/paypal.catalog.generated.ts",
      },
    }),
    {
      // A PayPal that answers whatever the test needs it to.
      command: `node e2e/support/fake-paypal.mjs`,
      url: `http://127.0.0.1:${FAKE_PAYPAL_PORT}/_mode`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { FAKE_PAYPAL_PORT: String(FAKE_PAYPAL_PORT) },
    },
    studioServer({
      name: "tunnel",
      port: TUNNEL_PORT,
      dataDir: ".studio-tunnel",
      env: {
        // The registered-tunnel path: credentials present, a webhook id seeded,
        // and every PayPal call routed to the fake above. Both seams are
        // environment-variable-only and inert in live mode (lib/env.ts,
        // lib/tunnel.ts) — they open nothing that production would honour.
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
    }),
    studioServer({
      name: "live-refused",
      port: LIVE_REFUSED_PORT,
      dataDir: ".studio-live-refused",
      env: {
        // Live mode with the bypass requested — which must be refused. No
        // credentials on purpose: Studio therefore runs offline and cannot
        // reach production PayPal, while getEnvironment() still reads "live",
        // which is exactly the gate under test.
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
    }),
    {
      // The sandbox project's own PayPal. Same script as the fake above, a
      // different port: that one's verification mode and event queue belong
      // to the tunnel and poll specs.
      command: `node e2e/support/fake-paypal.mjs`,
      url: `http://127.0.0.1:${SANDBOX_FAKE_PAYPAL_PORT}/_mode`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { FAKE_PAYPAL_PORT: String(SANDBOX_FAKE_PAYPAL_PORT) },
    },
    studioServer({
      name: "sandbox",
      port: SANDBOX_PORT,
      dataDir: ".studio-sandbox",
      env: {
        // A Studio that is genuinely NOT offline: credentials present, mode
        // sandbox, and every PayPal call answered by the fake above with
        // canned data. That is what makes a successful sync — rows written and
        // dataSource flipped to "real" — provable, and what turns each
        // action's non-offline refusal branch into a reachable path.
        PAYPAL_ENVIRONMENT: "sandbox",
        PAYPAL_CLIENT_ID: "test-client-id",
        PAYPAL_CLIENT_SECRET: "test-secret",
        STUDIO_PAYPAL_API_BASE: `http://127.0.0.1:${SANDBOX_FAKE_PAYPAL_PORT}`,
        STUDIO_FORWARD_URL: "",
        STUDIO_DATA_DIR: ".studio-sandbox",
        STUDIO_MOCK_URL: `http://127.0.0.1:${SANDBOX_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-sandbox/paypal.catalog.generated.ts",
      },
    }),
    studioServer({
      name: "destructive",
      port: DESTRUCTIVE_PORT,
      dataDir: ".studio-destructive",
      env: {
        // Offline and alone: resetAllData wipes every table, so it needs a
        // database no other spec is standing on.
        PAYPAL_ENVIRONMENT: "offline",
        PAYPAL_CLIENT_ID: "",
        PAYPAL_CLIENT_SECRET: "",
        // Configured but dead, so the forward-target health check's
        // "unreachable" verdict is a real network outcome here.
        STUDIO_FORWARD_URL: DEAD_FORWARD_URL,
        STUDIO_DATA_DIR: ".studio-destructive",
        STUDIO_MOCK_URL: `http://127.0.0.1:${DESTRUCTIVE_PORT}/api/mock`,
        STUDIO_CATALOG_FILE: ".studio-destructive/paypal.catalog.generated.ts",
      },
    }),
  ],
});
