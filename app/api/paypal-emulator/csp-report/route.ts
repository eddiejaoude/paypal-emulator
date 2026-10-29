import type { NextRequest } from "next/server";
import { jsonError } from "@/lib/api-error";
import { describeCspReport } from "@/lib/csp-report";
import { forbiddenLocalControl } from "@/lib/request-origin";
import { readBodyCapped } from "@/lib/webhook-ingest";

/**
 * A report is a few hundred bytes. Anything this size is not one, and is
 * refused before it is buffered.
 */
const MAX_REPORT_BYTES = 16 * 1024;

/**
 * POST /api/paypal-emulator/csp-report — where the browser reports what the
 * Content Security Policy refused (`report-uri` in proxy.ts, #870). Each
 * report becomes one line in the terminal running PayPal Emulator
 * (lib/csp-report.ts says which fields, and which are left out).
 *
 * Behind both local gates (`forbiddenLocalControl`): the browser posts a
 * report from the page's own origin, so a cross-origin page has no business
 * writing to this terminal, and nothing off this machine does either.
 * Nothing is stored; a report, or any body that is not one, gets an empty
 * 204. A body over the cap is refused with the app's usual error envelope,
 * which the browser ignores but a developer posting one by hand can read.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, "CSP report endpoint");
  if (forbidden) return forbidden;

  const body = await readBodyCapped(req, MAX_REPORT_BYTES);
  if (body === null) {
    return jsonError(
      413,
      "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
      `A CSP report may not exceed ${MAX_REPORT_BYTES} bytes. A real ` +
        "report is a few hundred.",
    );
  }

  const line = describeCspReport(body);
  if (line) console.warn(line);
  return new Response(null, { status: 204 });
}
