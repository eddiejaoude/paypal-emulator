/**
 * The webhook forward target, as the header chip needs it.
 *
 * Split in two on purpose (#94):
 *
 *   forwardTargetConfig()  — no network: the environment and the target
 *                            stored from Settings (lib/env.ts). The dashboard
 *                            layout calls it on every server render so the
 *                            chip's first paint is already correct: no mount
 *                            fetch, no pop-in, no request.
 *   checkForwardTarget()   — the same fields plus `reachable`, which can only
 *                            be learned by dialling the target. That is why it
 *                            stays behind GET /api/health/forward-target and
 *                            is NOT done during the layout render: the probe
 *                            waits up to 2s for a dead dev server, and the
 *                            layout sits above the dashboard's Suspense
 *                            boundary, so every navigation would stall on it.
 */

import { getForwardUrl, getUnverifiedForwardOverride } from "@/lib/env";

export interface ForwardTargetHealth {
  configured: boolean;
  url: string | null;
  /** Just the host:port portion — safe to display in the nav. */
  host: string | null;
  /** `null` until something has actually dialled the target. */
  reachable: boolean | null;
  /**
   * True while STUDIO_FORWARD_UNVERIFIED=true is lifting the fail-closed
   * default — i.e. deliveries that FAILED signature verification are being
   * forwarded to the app. Surfaced in the header so it can never run
   * unnoticed for a whole session.
   */
  unverifiedBypass: boolean;
}

/** How long a dead dev server gets before it counts as unreachable. */
const PROBE_TIMEOUT_MS = 2_000;

/**
 * Everything about the forward target that is knowable without the network.
 * `reachable` is left `null` — "not probed", which the chip renders as a
 * neutral chip rather than claiming either verdict.
 */
export function forwardTargetConfig(): ForwardTargetHealth {
  const forwardUrl = getForwardUrl();
  const unverifiedBypass = getUnverifiedForwardOverride();

  if (!forwardUrl) {
    return {
      configured: false,
      url: null,
      host: null,
      reachable: null,
      unverifiedBypass,
    };
  }

  let host: string;
  try {
    host = new URL(forwardUrl).host; // e.g. "localhost:3001"
  } catch {
    // An unparseable forward target can never be delivered to, and no probe
    // is going to change that verdict.
    return {
      configured: true,
      url: forwardUrl,
      host: forwardUrl,
      reachable: false,
      unverifiedBypass,
    };
  }

  return {
    configured: true,
    url: forwardUrl,
    host,
    reachable: null,
    unverifiedBypass,
  };
}

/**
 * The config above plus a real reachability verdict.
 *
 * We ping the *origin* (GET /) rather than the webhook path, since the webhook
 * route only accepts POST and would return 405. Any response = server is up.
 */
export async function checkForwardTarget(): Promise<ForwardTargetHealth> {
  const config = forwardTargetConfig();
  if (!config.configured || config.reachable === false) return config;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    // Any response (even 404) means the server is running
    await fetch(new URL(config.url!).origin, {
      method: "GET",
      signal: controller.signal,
    });
    return { ...config, reachable: true };
  } catch {
    return { ...config, reachable: false };
  } finally {
    clearTimeout(timeoutId);
  }
}
