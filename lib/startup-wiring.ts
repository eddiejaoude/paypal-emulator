import "server-only";

import { pinnedOfflineByEnv } from "@/lib/env-flags";
import {
  forwardUrlSetting,
  getMockPublicUrl,
  getMode,
  getProxyBaseUrl,
  getPayPalEmulatorOrigin,
  type ForwardUrlSource,
} from "@/lib/env";
import { isMcpEnabled } from "@/lib/mcp/enabled";
import { certificateUrl, handlerWebhookId } from "@/lib/emulator/cert";
import { getTunnelState } from "@/lib/tunnel";
import {
  FORWARD_TARGET_LOCATION,
  LEAVE_SNAPSHOT_ACTION,
  MCP_PATH,
  MODE_LABEL,
  SNAPSHOT_LABEL,
} from "@/lib/mode-copy";
import { EMULATOR_CLIENT_ID } from "@/lib/setup-credentials";
import { sandboxSnapshotActive } from "@/lib/state-store";

/**
 * The block instrumentation.ts prints once when the server starts (#1025):
 * every value a developer, or a coding agent that only reads the terminal,
 * needs to wire an app to PayPal Emulator, without opening the dashboard to find
 * Connect.
 *
 * Each value comes from the one helper that already composes it for the UI
 * (lib/env.ts), so the terminal and Connect cannot disagree. The URLs follow
 * the port PayPal Emulator is bound to (`getPayPalEmulatorPort`, unless PAYPAL_EMULATOR_MOCK_URL
 * overrides it), exactly as the dashboard's do. That is only right because
 * Next writes the bound port to process.env.PORT in its `listening` handler
 * before it prepares the app and runs `register()`, under `next dev` and
 * `next start` alike; under `next start` the block prints on the first
 * request, later still (#1037, argued once beside `getPayPalEmulatorPort`).
 *
 * Split into a reader and a pure formatter so the wording is testable without
 * a data dir, and so the reader is the only half that touches state.
 */

/** Where PayPal Emulator's API calls go, as far as the block has to say it. */
export type StartupApiTarget =
  | { kind: "emulator"; pinned: boolean }
  | { kind: "sandbox"; snapshot: boolean };

export interface StartupWiring {
  origin: string;
  proxyBaseUrl: string;
  emulatorBaseUrl: string;
  target: StartupApiTarget;
  forward: { url: string; source: ForwardUrlSource } | null;
  mcpEnabled: boolean;
  /**
   * The `PAYPAL_WEBHOOK_ID` a handler configures (`handlerWebhookId`, the
   * rule Connect step 2 reads too): the tunnel endpoint's id while there is
   * one, else the emulator's on the emulator target, else null, because on
   * the sandbox target it is the id of the endpoint PayPal delivers to.
   */
  webhookId: string | null;
  /** The `PAYPAL-CERT-URL` on those deliveries (`certificateUrl`). */
  certUrl: string;
}

/** Where the dashboard lives under PayPal Emulator's origin. */
const DASHBOARD_PATH = "/dashboard";

/**
 * Whether the block stays unprinted: on any CI runner, so CI logs stay
 * stable, and on the one e2e server that sets PAYPAL_EMULATOR_E2E=1
 * (playwright.config.ts). The suite's other servers do print it, into their
 * webServer log. `CI` is read the way playwright.config.ts reads it: any
 * non-empty value.
 */
function startupWiringSuppressed(): boolean {
  return process.env.PAYPAL_EMULATOR_E2E === "1" || !!process.env.CI;
}

/**
 * The current values. Never reads a stored credential profile: on the
 * sandbox target the block names whose pair to use rather than printing one.
 */
export async function readStartupWiring(): Promise<StartupWiring> {
  const [mode, mcpEnabled] = await Promise.all([getMode(), isMcpEnabled()]);
  return {
    origin: getPayPalEmulatorOrigin(),
    proxyBaseUrl: getProxyBaseUrl(),
    emulatorBaseUrl: getMockPublicUrl(),
    target:
      mode === "offline"
        ? { kind: "emulator", pinned: pinnedOfflineByEnv() }
        : { kind: "sandbox", snapshot: sandboxSnapshotActive() },
    forward: forwardUrlSetting(),
    mcpEnabled,
    webhookId: handlerWebhookId(mode, getTunnelState().webhookId),
    certUrl: certificateUrl(),
  };
}

/** The two URLs a developer opens or connects to, under the origin. */
export interface WiringUrls {
  dashboardUrl: string;
  mcpUrl: string;
}

/**
 * The dashboard and MCP URLs under PayPal Emulator's origin. The one place
 * they are composed: the printed block and `GET /api/paypal-emulator/wiring`
 * both read them from here, so the terminal and the JSON cannot disagree.
 */
export function wiringUrls(origin: string): WiringUrls {
  return {
    dashboardUrl: `${origin}${DASHBOARD_PATH}`,
    mcpUrl: `${origin}${MCP_PATH}`,
  };
}

/** What `GET /api/paypal-emulator/wiring` answers (#1258). */
export type WiringJson = StartupWiring &
  WiringUrls & {
    /**
     * The documented emulator pair, present only while the API target is the
     * emulator. Never a stored sandbox credential: on the sandbox target the
     * caller already holds its own app's pair.
     */
    emulatorCredentials?: { clientId: string; clientSecret: string };
  };

/**
 * The block's values as data, for a script or an agent that cannot read the
 * terminal (and on CI, where the block is not printed at all).
 */
export function wiringJson(wiring: StartupWiring): WiringJson {
  return {
    ...wiring,
    ...wiringUrls(wiring.origin),
    ...(wiring.target.kind === "emulator" && {
      emulatorCredentials: {
        clientId: EMULATOR_CLIENT_ID,
        clientSecret: EMULATOR_CLIENT_ID,
      },
    }),
  };
}

function targetLine(target: StartupApiTarget): string {
  if (target.kind === "emulator") {
    return target.pinned
      ? `${MODE_LABEL.offline} (locked by PAYPAL_EMULATOR_OFFLINE=1)`
      : MODE_LABEL.offline;
  }
  return target.snapshot
    ? `${MODE_LABEL.sandbox}, showing the ${SNAPSHOT_LABEL.toLowerCase()}: ` +
        `no PayPal calls until you click ${LEAVE_SNAPSHOT_ACTION}`
    : MODE_LABEL.sandbox;
}

function forwardLine(forward: StartupWiring["forward"]): string {
  if (!forward) return `none: set ${FORWARD_TARGET_LOCATION}`;
  return forward.source === "env"
    ? `${forward.url} (from PAYPAL_EMULATOR_FORWARD_URL)`
    : `${forward.url} (saved in Settings)`;
}

/** The block itself: one header line, then one aligned row per value. */
export function formatStartupWiring(wiring: StartupWiring): string {
  const onEmulator = wiring.target.kind === "emulator";
  const { dashboardUrl, mcpUrl } = wiringUrls(wiring.origin);
  const rows: [label: string, value: string][] = [
    ["Dashboard", dashboardUrl],
    ["Point your app at", `PAYPAL_API_BASE=${wiring.proxyBaseUrl}`],
    [
      "Credentials",
      onEmulator
        ? `PAYPAL_CLIENT_ID=${EMULATOR_CLIENT_ID} PAYPAL_CLIENT_SECRET=${EMULATOR_CLIENT_ID}`
        : "your sandbox app's client id and secret, from developer.paypal.com under Apps & Credentials",
    ],
    [
      "Emulator base",
      onEmulator
        ? `${wiring.emulatorBaseUrl} (calls here are not recorded)`
        : `${wiring.emulatorBaseUrl} (off while the API target is ${MODE_LABEL.sandbox})`,
    ],
    ["API target", targetLine(wiring.target)],
    ["Forward target", forwardLine(wiring.forward)],
    [
      "Webhook id",
      wiring.webhookId === null
        ? "the id of the endpoint PayPal delivers to; with the tunnel on, Connect shows it"
        : onEmulator
          ? `PAYPAL_WEBHOOK_ID=${wiring.webhookId} (for deliveries PayPal Emulator signs)`
          : `PAYPAL_WEBHOOK_ID=${wiring.webhookId} (the tunnel's endpoint, which PayPal delivers to)`,
    ],
    [
      "Cert URL",
      // Served by the emulator, so it is off with it on the sandbox target
      // (the offline gate in app/api/mock/[...path]/route.ts answers 409).
      onEmulator
        ? `${wiring.certUrl} (PAYPAL-CERT-URL on those deliveries)`
        : `${wiring.certUrl} (PAYPAL-CERT-URL on deliveries PayPal Emulator signs; off while the API target is ${MODE_LABEL.sandbox})`,
    ],
    [
      "MCP",
      `${mcpUrl} (${
        wiring.mcpEnabled ? "on" : "off: turn it on with MCP in the toolbar"
      })`,
    ],
  ];
  const width = Math.max(...rows.map(([label]) => label.length)) + 1;
  return [
    "[paypal-emulator] Wire your app to PayPal Emulator:",
    ...rows.map(
      ([label, value]) => `  ${`${label}:`.padEnd(width + 1)} ${value}`,
    ),
  ].join("\n");
}

/**
 * Print the block, unless suppressed. One write, so another log line cannot
 * land in the middle of it.
 */
export async function printStartupWiring(): Promise<void> {
  if (startupWiringSuppressed()) return;
  console.info(formatStartupWiring(await readStartupWiring()));
}
