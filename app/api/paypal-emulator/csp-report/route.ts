import type { NextRequest } from "next/server";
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
 * Nothing is stored; the answer is an empty 204 either way the body reads.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, "CSP report endpoint");
  if (forbidden) return forbidden;

  const body = await readBodyCapped(req, MAX_REPORT_BYTES);
  if (body === null) return new Response(null, { status: 413 });

  const line = describeCspReport(body);
  if (line) console.warn(line);
  return new Response(null, { status: 204 });
}
