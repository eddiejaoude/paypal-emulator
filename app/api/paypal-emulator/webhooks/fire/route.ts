/**
 * POST /api/paypal-emulator/webhooks/fire   { eventType, resource?, delivery? }
 *
 * Fires a PayPal Emulator-signed webhook event at the forward target, the
 * way the Test Lab's "Fire event" does, for a test suite or an agent with no
 * browser (#1263). A thin route over the `sandboxFireMockWebhook` Server
 * Action: the Test Lab, MCP `fire_mock_webhook` and this route take one path,
 * and a delivery is stored with its attempt, so
 * GET /api/paypal-emulator/webhooks lists it straight after.
 *
 * `resource` names a stored order or subscription by id; the payload then
 * carries that record's amount, currency and customer, and PayPal
 * Emulator's stored state moves as the event says (lib/webhook-fire.ts).
 *
 * Follows the control route convention in
 * app/api/paypal-emulator/reset/route.ts: the local-control gate first (it
 * sends a signed POST to the developer's app), the shape refused with a 400
 * before anything happens, and the action's own refusal (no forward target,
 * an event type PayPal Emulator does not track, an unknown delivery mode,
 * the sandbox snapshot, an unpriced subscription) a 409 carrying its
 * sentence. A delivery the handler refused is not a refusal of the request:
 * it answers 200 with `delivered: false` and the handler's status.
 */

import { NextResponse } from "next/server";
import { sandboxFireMockWebhook } from "@/app/actions/sandbox";
import { jsonError } from "@/lib/api-error";
import { forbiddenLocalControl } from "@/lib/request-origin";
import {
  fireOutcome,
  parseFireRequest,
  resolveFireResource,
} from "@/lib/webhook-fire";

export const runtime = "nodejs";

const SURFACE = "webhook fire endpoint";

export async function POST(req: Request): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, SURFACE);
  if (forbidden) return forbidden;

  let body: unknown;
  try {
    body = (await req.json()) as unknown;
  } catch {
    return jsonError(
      400,
      "PAYPAL_EMULATOR_BAD_REQUEST",
      'Send a JSON body naming the event to fire: {"eventType": "PAYMENT.CAPTURE.COMPLETED"}. Nothing was fired.',
    );
  }
  const parsed = parseFireRequest(body);
  if (!parsed.ok) {
    return jsonError(400, "PAYPAL_EMULATOR_BAD_REQUEST", parsed.message);
  }
  const { eventType, resource, delivery } = parsed.request;

  let outcome;
  try {
    outcome = fireOutcome(
      await sandboxFireMockWebhook(
        eventType,
        resource ? await resolveFireResource(resource) : undefined,
        delivery,
      ),
    );
  } catch (err) {
    // The reader gets the cause in one sentence; the log keeps the stack.
    console.error("[paypal-emulator] The webhook fire endpoint failed.", err);
    return jsonError(
      500,
      "PAYPAL_EMULATOR_WEBHOOK_FIRE_FAILED",
      `Firing ${eventType} failed: ${
        err instanceof Error ? err.message : String(err)
      }. Check the server log, then try again.`,
    );
  }
  if (outcome.kind === "refused") {
    return jsonError(409, "PAYPAL_EMULATOR_WEBHOOK_NOT_FIRED", outcome.message);
  }
  return NextResponse.json(outcome.answer);
}
