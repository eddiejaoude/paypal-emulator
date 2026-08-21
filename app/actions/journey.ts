"use server";

/**
 * Journey runner Server Action. Offline-only: journeys write emulator state
 * and fire simulated webhooks, which must never mix into real data.
 */

import { revalidatePath } from "next/cache";
import { isOffline } from "@/lib/env";
import { runJourney, type JourneyRunResult } from "@/lib/emulator/journeys";

export async function runJourneyAction(
  journeyId: string,
): Promise<JourneyRunResult> {
  if (!(await isOffline())) {
    return {
      journeyId,
      success: false,
      steps: [],
      error:
        "Journeys are offline-only — they generate simulated history, which " +
        "must never mix into real PayPal data.",
    };
  }

  const result = await runJourney(journeyId);
  revalidatePath("/dashboard", "layout");
  return result;
}
