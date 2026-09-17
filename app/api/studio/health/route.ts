import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-error";
import {
  summarizeHealthChecks,
  type HealthSummary,
} from "@/lib/health-summary";
import { getHealthChecks } from "@/lib/paypal";

/**
 * Current Health-page summary for the navigation badge.
 *
 * This stays a separate request instead of joining DashboardLayout: a health
 * run can wait up to three seconds for the emulator or exchange a PayPal token,
 * and a badge must not hold every unrelated dashboard page on that work.
 * Route Handlers are uncached by default in Next 16.3; the browser also asks
 * with `cache: "no-store"`, so an environment change never reuses a response.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const summary: HealthSummary = summarizeHealthChecks(
      await getHealthChecks(),
    );
    return NextResponse.json(summary);
  } catch {
    return jsonError(
      503,
      "STUDIO_HEALTH_UNAVAILABLE",
      "Health checks could not run. Open Health and reload the page to try again.",
    );
  }
}
