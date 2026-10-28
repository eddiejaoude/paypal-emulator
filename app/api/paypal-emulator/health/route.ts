import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-error";
import { forbiddenTunnel } from "@/lib/request-origin";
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
export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "health summary");
  if (forbidden) return forbidden;

  try {
    const summary: HealthSummary = summarizeHealthChecks(
      await getHealthChecks(),
    );
    return NextResponse.json(summary);
  } catch (err) {
    // The cause travels with it, the way the two sibling handlers in this
    // directory do it (activity/route.ts, search/route.ts): the rail turns any
    // 503 into a neutral `Unknown`, so this message is the only place a
    // developer can tell an unreadable store from a probe that threw.
    return jsonError(
      503,
      "PAYPAL_EMULATOR_HEALTH_UNAVAILABLE",
      `Health checks could not run: ${
        err instanceof Error ? err.message : "unknown error"
      }. Open Health and reload the page to try again.`,
    );
  }
}
