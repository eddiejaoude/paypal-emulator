import { type NextRequest, NextResponse } from "next/server";
import { getEnvironment } from "@/lib/env";
import { withDbEnv } from "@/lib/db";
import { type DeliveryOrigin } from "@/lib/webhook-policy";
import { getRegisteredWebhookId } from "@/lib/tunnel";
import { forbiddenOrigin, isLocalHostHeader } from "@/lib/request-origin";
import { jsonError } from "@/lib/api-error";
import {
  handleDelivery,
  retryForward,
  reverifyDelivery,
} from "@/lib/webhook-ingest";

/**
 * HTTP surface for PayPal webhook deliveries. Method dispatch and the gates
 * that decide whether a request is allowed to reach the pipeline at all; the
 * delivery pipeline itself — verification, forwarding, dedupe and the
 * verification-pending recovery — is lib/webhook-ingest.ts, which documents
 * the contract these three methods answer to.
 */

/**
 * Drive-by guard for every method on this route — `forbiddenOrigin` from
 * lib/request-origin, the same 403 the emulator and the API proxy return.
 *
 * A browser attaches `Origin` to every cross-origin request, and CORS gates
 * whether a page may READ the answer — not whether it may send the request.
 * So a page the developer visits can POST a forged delivery here, or PUT a
 * retry that re-forwards a stored one, unless it is refused on arrival.
 *
 * Refused rather than downgraded to tunnel-grade untrusted: a non-loopback
 * Origin on this route has no legitimate sender — PayPal's delivery agent is
 * not a browser and sends no Origin — and classifying such a request as
 * `"local"` is exactly what let an attacker's payload reach
 * STUDIO_FORWARD_URL, since the local branch forwards unverified deliveries.
 *
 * The refusal carries the shared `{ name, message }` body — the one envelope
 * every endpoint under app/api answers with, this route's own 4xx answers
 * included since #182.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const crossOrigin = forbiddenOrigin(req, "webhook route");
  if (crossOrigin) return crossOrigin;

  const isTunnelOrigin = !isLocalHostHeader(req.headers.get("host") ?? "");
  const tunnelWebhookId = getRegisteredWebhookId();

  // Tunnel traffic with no registered webhook can only be forged or stray —
  // reject it before reading anything. Empty 404, matching the host gate.
  if (isTunnelOrigin && !tunnelWebhookId) {
    return new NextResponse(null, { status: 404 });
  }

  const origin: DeliveryOrigin = isTunnelOrigin ? "tunnel" : "local";

  // A tunnel delivery is a REAL PayPal webhook — it must be written to the real
  // environment's database file, not whatever mode is on screen. A subscriber
  // event arriving through the tunnel while the UI sits in offline mode belongs
  // in sandbox.db (or live.db); misfiling it into offline.db would silently
  // lose data PayPal can never hand back. Local-origin deliveries (the emulator
  // and Sandbox simulator) follow the current mode via the default resolution.
  if (isTunnelOrigin) {
    const deliveryEnv = getEnvironment() === "live" ? "live" : "sandbox";
    return withDbEnv(deliveryEnv, () =>
      handleDelivery(req, tunnelWebhookId, origin),
    );
  }
  return handleDelivery(req, tunnelWebhookId, origin);
}

/**
 * The tunnel is allowed to reach exactly one thing: POST (a delivery). The
 * host gate in proxy.ts already refuses everything else, and these management
 * endpoints refuse it a second time — an empty 404, same as the gate — so
 * neither layer is the only thing standing between the internet and Studio's
 * own controls.
 */
function refuseTunnelOrigin(req: NextRequest): NextResponse | null {
  if (isLocalHostHeader(req.headers.get("host") ?? "")) return null;
  return new NextResponse(null, { status: 404 });
}

/**
 * Retry endpoint — re-sends a stored event's payload to STUDIO_FORWARD_URL.
 * Called from the Webhooks UI retry button. Does not involve PayPal at all.
 * The forward policy it obeys travels with the pipeline — see `retryForward`.
 *
 * Body: { eventId: string }
 */
export async function PUT(req: NextRequest): Promise<Response> {
  const crossOrigin = forbiddenOrigin(req, "webhook route");
  if (crossOrigin) return crossOrigin;

  const guard = refuseTunnelOrigin(req);
  if (guard) return guard;

  let body: { eventId?: string };
  try {
    body = (await req.json()) as { eventId?: string };
  } catch {
    return jsonError(
      400,
      "STUDIO_INVALID_BODY",
      "The request body is not JSON.",
    );
  }
  if (!body.eventId) {
    return jsonError(
      400,
      "STUDIO_MISSING_EVENT_ID",
      "A retry names the delivery to re-send: { eventId: string }.",
    );
  }

  return retryForward(body.eventId);
}

/**
 * Re-verify endpoint — asks PayPal AGAIN about a delivery Studio is holding.
 * Called from the Webhooks UI's "Re-verify signature" button, which replaces
 * the retry button for held events — see `reverifyDelivery` for why no amount
 * of forwarding can do this job.
 *
 * Body: { eventId: string }
 */
export async function PATCH(req: NextRequest): Promise<Response> {
  const crossOrigin = forbiddenOrigin(req, "webhook route");
  if (crossOrigin) return crossOrigin;

  const guard = refuseTunnelOrigin(req);
  if (guard) return guard;

  let body: { eventId?: string };
  try {
    body = (await req.json()) as { eventId?: string };
  } catch {
    return jsonError(
      400,
      "STUDIO_INVALID_BODY",
      "The request body is not JSON.",
    );
  }
  if (!body.eventId) {
    return jsonError(
      400,
      "STUDIO_MISSING_EVENT_ID",
      "A re-verification names the delivery to check: { eventId: string }.",
    );
  }

  return reverifyDelivery(body.eventId);
}
