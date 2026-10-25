"use server";

/**
 * Journey runner Server Action. Offline-only: journeys write emulator state
 * and fire simulated webhooks, which must never mix into real data.
 */

import { headers } from "next/headers";
import {
  assertLocalRequest,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
import { DEV_SERVER_NEXT_STEP } from "@/lib/mode-copy";
import { isOffline } from "@/lib/env";
import { runJourney, type JourneyRunResult } from "@/lib/emulator/journeys";

/** The shape of a refusal: a run that never started has no steps to show. */
function refuse(journeyId: string, error: string): JourneyRunResult {
  return { journeyId, success: false, steps: [], error };
}

export async function runJourneyAction(
  journeyId: string,
): Promise<JourneyRunResult> {
  // A scenario mints a bearer token and drives HTTP through PayPal Emulator's own
  // proxy, which writes `api_logs` rows that the open recording session
  // claims. That is local control of this machine's data, so it takes the
  // same gate every credentialed action has (app/actions/requests.ts,
  // app/actions/explorer.ts, app/actions/journey-recording.ts): the throw is
  // how a Server Action refuses, and the tunnel is the reason it must.
  await assertLocalRequest("scenario run");
  const frozen = refuseInSnapshot("Running a scenario");
  if (frozen) return refuse(journeyId, frozen.error);

  if (!(await isOffline())) {
    return refuse(
      journeyId,
      "Journeys are offline-only: they generate simulated history, which " +
        "must never mix into real PayPal data.",
    );
  }

  // Loopback, and validated as such by assertLocalRequest above — so a
  // scenario reaches this PayPal Emulator's own proxy whatever port it runs on.
  const host = (await headers()).get("host");
  if (!host) {
    return refuse(
      journeyId,
      "PayPal Emulator could not reach its own proxy for this scenario, because the " +
        "request arrived without a host to answer on. " +
        DEV_SERVER_NEXT_STEP,
    );
  }

  const result = await runJourney(journeyId, {
    proxyBase: `http://${host}/api/paypal`,
  });
  refreshDashboard();
  return result;
}
