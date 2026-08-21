"use server";

/**
 * Server Actions for poll-mode webhook relay (the tunnel alternative).
 *
 * Poll mode and the tunnel are mutually exclusive — they'd double-ingest the
 * same logical events through differently-keyed rows. Starting one stops the
 * other (see also startTunnel in app/actions/tunnel.ts).
 */

import { getPollerState, startPolling, stopPolling } from "@/lib/poller";
import { getTunnelState } from "@/lib/tunnel";
import { stopTunnel } from "@/app/actions/tunnel";
import type { PollerState } from "@/lib/poller";

export async function getPollingStatus(): Promise<PollerState> {
  return getPollerState();
}

export async function startPollingAction(): Promise<PollerState> {
  // Mutual exclusion: a running tunnel would push the same events polling
  // pulls. Stop it (including its PayPal webhook registration) first.
  if (getTunnelState().active || getTunnelState().reconnecting) {
    await stopTunnel();
  }
  return startPolling();
}

export async function stopPollingAction(): Promise<PollerState> {
  stopPolling();
  return getPollerState();
}
