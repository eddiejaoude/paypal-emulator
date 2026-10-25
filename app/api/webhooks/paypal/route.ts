import { type NextRequest, NextResponse } from "next/server";
import { withDbEnv } from "@/lib/db";
import { type DeliveryOrigin } from "@/lib/webhook-policy";
import { getRegisteredTunnelWebhook } from "@/lib/tunnel";
import { activeProfileIdSync, sandboxSnapshotActive } from "@/lib/state-store";
import { snapshotRefusal } from "@/lib/mode-copy";
import {
  forbiddenLocalControl,
  forbiddenOrigin,
  isTunnelRequest,
} from "@/lib/request-origin";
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
 * PAYPAL_EMULATOR_FORWARD_URL, since the local branch forwards unverified deliveries.
 *
 * The refusal carries the shared `{ name, message }` body — the one envelope
 * every endpoint under app/api answers with, this route's own 4xx answers
 * included since #182.
 *
 * Tunnel or local is `isTunnelRequest`, the rule proxy.ts and every local
 * gate use: a Cloudflare edge header (`cf-ray`, `cf-connecting-ip`) makes a
 * delivery `"tunnel"` even under a loopback Host (#524). proxy.ts lets every
 * tunneled POST through, so this classification is the only thing that
 * decides, and reading the Host alone trusted an edge request as `"local"`,
 * the branch that relays an unverified delivery to PAYPAL_EMULATOR_FORWARD_URL (#936).
 */
export async function POST(req: NextRequest): Promise<Response> {
  const crossOrigin = forbiddenOrigin(req, "webhook route");
  if (crossOrigin) return crossOrigin;

  const isTunnelOrigin = isTunnelRequest(req.headers);
  const registered = getRegisteredTunnelWebhook();

  // Tunnel traffic with no registered webhook can only be forged or stray —
  // reject it before reading anything. Empty 404, matching the host gate.
  if (isTunnelOrigin && !registered) {
    return new NextResponse(null, { status: 404 });
  }

  // After the tunnel gate, so a stray tunnel request still gets the empty
  // 404 and learns nothing about which state PayPal Emulator is in.
  const frozen = snapshotRefusalResponse("Receiving a webhook delivery");
  if (frozen) return frozen;

  const origin: DeliveryOrigin = isTunnelOrigin ? "tunnel" : "local";

  // A tunnel delivery is a REAL PayPal webhook, and the endpoint it arrived
  // through lives inside ONE PayPal app — so it is written to THAT profile's
  // database file, not to whatever the UI is pointed at. Routing to the
  // active profile instead is the bug this exists to prevent: switch profiles
  // with a tunnel up and every later delivery would land in the wrong
  // account's file, mixing in subscribers PayPal can never hand back and can
  // never separate again.
  //
  // A seeded id (PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID) has no recorded owner, so it falls
  // back to the active profile — never to offline, which would misfile a real
  // delivery into the emulator's file. Local-origin deliveries (the emulator
  // and Sandbox simulator) follow the current mode via the default
  // resolution.
  if (isTunnelOrigin && registered) {
    const owner = registered.profileId ?? activeProfileIdSync();
    if (owner) {
      return withDbEnv({ sandbox: owner }, () =>
        handleDelivery(req, registered.id, origin),
      );
    }
  }
  return handleDelivery(req, registered?.id ?? null, origin);
}

/**
 * The sandbox snapshot (#292) takes no delivery, retry or re-verification.
 * Each of the three writes the delivery's row into the database the snapshot
 * is showing, and two of them call PayPal (verify-webhook-signature) or the
 * developer's forward URL. A snapshot cannot be entered with the tunnel up
 * (app/actions/sync.ts enterSandboxSnapshot), so this answers a local caller:
 * the emulator's own deliveries are already off, and a hand-sent POST must
 * not be what slips a row into the file.
 */
function snapshotRefusalResponse(what: string): NextResponse | null {
  if (!sandboxSnapshotActive()) return null;
  return jsonError(
    409,
    "PAYPAL_EMULATOR_SANDBOX_SNAPSHOT",
    snapshotRefusal(what),
  );
}

/**
 * Retry endpoint — re-sends a stored event's payload to the forward target.
 * Called from the Webhooks UI retry button. Does not involve PayPal at all.
 * The forward policy it obeys travels with the pipeline — see `retryForward`.
 *
 * The tunnel is allowed to reach exactly one thing on this route: POST (a
 * delivery). proxy.ts already answers every other tunneled request with an
 * empty 404, and this verb and PATCH refuse it a second time with the shared
 * local-control gate, so neither layer is the only thing standing between
 * the internet and PayPal Emulator's own controls. That gate reads the Cloudflare
 * edge headers as well as the Host (#936), then the Origin, and answers with
 * the 403 every other local control surface uses rather than proxy.ts's
 * empty 404: the route's existence is no secret, since it is the one path
 * the tunnel publishes.
 *
 * Body: { eventId: string }
 */
export async function PUT(req: NextRequest): Promise<Response> {
  const refused = forbiddenLocalControl(req, "webhook route");
  if (refused) return refused;

  const frozen = snapshotRefusalResponse("Re-sending a webhook delivery");
  if (frozen) return frozen;

  let body: { eventId?: string };
  try {
    body = (await req.json()) as { eventId?: string };
  } catch {
    return jsonError(
      400,
      "PAYPAL_EMULATOR_INVALID_BODY",
      "The request body is not JSON.",
    );
  }
  if (!body.eventId) {
    return jsonError(
      400,
      "PAYPAL_EMULATOR_MISSING_EVENT_ID",
      "A retry names the delivery to re-send: { eventId: string }.",
    );
  }

  return retryForward(body.eventId);
}

/**
 * Re-verify endpoint — asks PayPal AGAIN about a delivery PayPal Emulator is holding.
 * Called from the Webhooks UI's "Re-verify signature" button, which replaces
 * the retry button for held events — see `reverifyDelivery` for why no amount
 * of forwarding can do this job.
 *
 * Gated like PUT: tunnel traffic and drive-by pages are refused first.
 *
 * Body: { eventId: string }
 */
export async function PATCH(req: NextRequest): Promise<Response> {
  const refused = forbiddenLocalControl(req, "webhook route");
  if (refused) return refused;

  const frozen = snapshotRefusalResponse("Re-verifying a webhook signature");
  if (frozen) return frozen;

  let body: { eventId?: string };
  try {
    body = (await req.json()) as { eventId?: string };
  } catch {
    return jsonError(
      400,
      "PAYPAL_EMULATOR_INVALID_BODY",
      "The request body is not JSON.",
    );
  }
  if (!body.eventId) {
    return jsonError(
      400,
      "PAYPAL_EMULATOR_MISSING_EVENT_ID",
      "A re-verification names the delivery to check: { eventId: string }.",
    );
  }

  return reverifyDelivery(body.eventId);
}
