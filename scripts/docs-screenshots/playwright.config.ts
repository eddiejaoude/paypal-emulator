import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import { MISSING_CLOUDFLARED_BIN } from "../../e2e/support/cloudflared";
import {
  E2E_CATALOG_FILE,
  E2E_CATALOG_LOCKFILE,
  TOOL_DATA_DIRS,
} from "../../e2e/support/data-dirs.mjs";
import { EVIDENCE_NOW } from "../../e2e/support/pr-evidence";
import { DOCS_SCREENSHOT_VIEWPORT } from "../../lib/docs-screenshots";

/**
 * `npm run docs:screenshots` (#1428): rebuilds every image in
 * public/images/docs from the app as it is now. One shot by name:
 * `npm run docs:screenshots -- -g webhooks-delivery-pipeline`.
 *
 * It builds the app, then serves it offline on its own throwaway data dir,
 * which the reset helper wipes first, so the images show the built-in
 * sample data and nothing from your own `.paypal-emulator/`. The server's
 * clock is frozen at the evidence instant and pinned to UTC, as the browser's
 * is in the spec, so a rerun with no UI change writes the same image. Not
 * always the same bytes: across three full runs a few images differed in a
 * few dozen pixels (45 at most, where measured), so compare a rerun by eye.
 *
 * It serves on 2999, PayPal Emulator's own port, because the app prints its
 * own URL into what the images show (Connect's snippets, the approve link)
 * and the docs tell readers `localhost:2999`. Stop your own `npm run dev`
 * first; Playwright refuses to start on a port that is taken.
 *
 * Kept out of playwright.config.ts on purpose: its files end in `.shots.ts`,
 * which the e2e suite never matches, because a test that writes into
 * public/ would dirty the tree the clean-tree reporter checks.
 */

const PORT = 2999;
const ROOT = resolve(__dirname, "../..");
const dataDir = TOOL_DATA_DIRS["docs-screenshots"];

export default defineConfig({
  testDir: __dirname,
  testMatch: /\.shots\.ts$/,
  outputDir: resolve(ROOT, "test-results/docs-screenshots"),
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: DOCS_SCREENSHOT_VIEWPORT,
    deviceScaleFactor: 1,
    colorScheme: "dark",
    reducedMotion: "reduce",
    timezoneId: "UTC",
    locale: "en-US",
  },
  projects: [{ name: "docs-screenshots" }],
  webServer: {
    cwd: ROOT,
    command:
      `node e2e/support/reset-data-dir.mjs ${dataDir} && npx next build && ` +
      `NODE_OPTIONS="--require ./e2e/support/frozen-clock.cjs" npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 600_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
    env: {
      CLOUDFLARED_BIN: MISSING_CLOUDFLARED_BIN,
      // Blank, so a value in your shell or .env.local cannot reach the
      // images: offline, nothing forwarded, no extra trusted hosts.
      PAYPAL_ENVIRONMENT: "",
      PAYPAL_EMULATOR_TRUSTED_HOSTS: "",
      PAYPAL_EMULATOR_FORWARD_URL: "",
      PAYPAL_EMULATOR_OFFLINE: "1",
      // Blank, so the emulator's public URL is the default
      // http://localhost:<port>/api/mock the docs quote (lib/env.ts).
      PAYPAL_EMULATOR_MOCK_URL: "",
      // The two demo login clients the Log in with PayPal docs walk through,
      // so the consent page has a client to show.
      PAYPAL_EMULATOR_LOGIN_CLIENTS: JSON.stringify([
        {
          client_id: "curl-demo",
          client_secret: "curl-demo-secret",
          redirect_uris: ["http://127.0.0.1:8765/callback"],
        },
        {
          client_id: "nextjs-login-demo",
          client_secret: "nextjs-login-demo-secret",
          redirect_uris: ["http://127.0.0.1:2997/api/auth/callback/paypal"],
        },
      ]),
      PAYPAL_EMULATOR_DATA_DIR: dataDir,
      PAYPAL_EMULATOR_CATALOG_FILE: `${dataDir}/${E2E_CATALOG_FILE}`,
      PAYPAL_EMULATOR_CATALOG_LOCKFILE: `${dataDir}/${E2E_CATALOG_LOCKFILE}`,
      PAYPAL_EMULATOR_FROZEN_NOW: EVIDENCE_NOW,
      TZ: "UTC",
    },
  },
});
