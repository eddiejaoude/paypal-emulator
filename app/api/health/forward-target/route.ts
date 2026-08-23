import { NextResponse } from "next/server";
import { getForwardUrl, getUnverifiedForwardOverride } from "@/lib/env";

export interface ForwardTargetHealth {
  configured: boolean;
  url: string | null;
  /** Just the host:port portion — safe to display in the nav. */
  host: string | null;
  reachable: boolean | null;
  /**
   * True while STUDIO_FORWARD_UNVERIFIED=true is lifting the fail-closed
   * default — i.e. deliveries that FAILED signature verification are being
   * forwarded to the app. Surfaced in the header so it can never run
   * unnoticed for a whole session.
   */
  unverifiedBypass: boolean;
}

/**
 * Checks whether STUDIO_FORWARD_URL is configured and the server at that
 * address is responding. Called by the header's AppIndicator every 30 seconds.
 *
 * We ping the *origin* (GET /) rather than the webhook path, since the webhook
 * route only accepts POST and would return 405. Any response = server is up.
 */
export async function GET(): Promise<NextResponse<ForwardTargetHealth>> {
  const forwardUrl = getForwardUrl();
  const unverifiedBypass = getUnverifiedForwardOverride().active;

  if (!forwardUrl) {
    return NextResponse.json({
      configured: false,
      url: null,
      host: null,
      reachable: null,
      unverifiedBypass,
    });
  }

  let origin: string;
  let host: string;
  try {
    const parsed = new URL(forwardUrl);
    origin = parsed.origin;
    host = parsed.host; // e.g. "localhost:3001"
  } catch {
    return NextResponse.json({
      configured: true,
      url: forwardUrl,
      host: forwardUrl,
      reachable: false,
      unverifiedBypass,
    });
  }

  let reachable = false;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2_000);
    // Any response (even 404) means the server is running
    await fetch(origin, { method: "GET", signal: controller.signal });
    clearTimeout(timeoutId);
    reachable = true;
  } catch {
    reachable = false;
  }

  return NextResponse.json({
    configured: true,
    url: forwardUrl,
    host,
    reachable,
    unverifiedBypass,
  });
}
