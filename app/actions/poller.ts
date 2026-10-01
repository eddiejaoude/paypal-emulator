"use server";

/**
 * Server Actions for poll-mode webhook relay (the tunnel alternative).
 *
 * Poll mode and the tunnel are mutually exclusive — they'd double-ingest the
 * same logical events through differently-keyed rows. Starting one stops the
 * other (see also startTunnel in app/actions/tunnel.ts).
 *
 * start/stop go through `assertLocalRequest`, like the tunnel pair they
 * exclude: starting stops the tunnel and polls PayPal with the stored
 * credentials, so a tunnelled or cross-origin caller is refused here rather
 * than left to proxy.ts alone (#525). `getPollingStatus` only reads.
 */

import { getPollerState, startPolling, stopPolling } from "@/lib/poller";
import { getTunnelState } from "@/lib/tunnel";
import { stopTunnel } from "@/app/actions/tunnel";
import { assertLocalRequest } from "@/app/actions/result";
import type { PollerState } from "@/lib/poller";

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "webhook poller";

export async function getPollingStatus(): Promise<PollerState> {
  return getPollerState();
}

export async function startPollingAction(): Promise<PollerState> {
  await assertLocalRequest(SURFACE);
  // Mutual exclusion: a running tunnel would push the same events polling
  // pulls. Stop it (including its PayPal webhook registration) first.
  if (getTunnelState().active || getTunnelState().reconnecting) {
    await stopTunnel();
  }
  return startPolling();
}

export async function stopPollingAction(): Promise<PollerState> {
  await assertLocalRequest(SURFACE);
  stopPolling();
  return getPollerState();
}
