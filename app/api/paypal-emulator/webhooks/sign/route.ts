/**
 * POST /api/paypal-emulator/webhooks/sign   { body, webhookId? }
 *
 * Signs a webhook body the way PayPal Emulator signs every delivery it sends,
 * for a test that posts the delivery to its own handler (#1201): the header
 * set `buildWebhookHeaders` (lib/emulator/events.ts) puts on an emulator
 * delivery, whose `paypal-transmission-sig` is SHA256withRSA with this
 * install's key over PayPal's
 * `transmission_id|transmission_time|webhook_id|crc32(body)`. The handler
 * then verifies it the way it verifies any delivery: with
 * `verify-webhook-signature`, or against the certificate `paypal-cert-url`
 * names. The test helper's `signWebhook` (packages/test) is the client.
 *
 * Nothing is sent and nothing is stored: the answer is the headers. Each
 * call gets a transmission id of its own, so two signed deliveries are two
 * deliveries. `webhookId` is the endpoint the delivery is signed as, the
 * emulator's own `WH-MOCK-EP-EMULATOR` unless one is named.
 *
 * Follows the control route convention in
 * app/api/paypal-emulator/reset/route.ts: the local-control gate first (the
 * answer is a signature only this install's key can make), the shape
 * refused with a 400 before anything is signed, and a throw a 500 carrying
 * its cause.
 */

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { isPayPalId } from "@/lib/action-input";
import { jsonError } from "@/lib/api-error";
import { EMULATOR_WEBHOOK_ID } from "@/lib/emulator/cert";
import { buildWebhookHeaders } from "@/lib/emulator/events";
import { nowIso } from "@/lib/now";
import { forbiddenLocalControl } from "@/lib/request-origin";
import { isRecord } from "@/lib/type-guards";

export const runtime = "nodejs";

const SURFACE = "webhook signing endpoint";

/**
 * The largest body this signs, in UTF-8 bytes: the most PayPal Emulator's
 * own webhook route accepts (lib/webhook-ingest.ts). A real PayPal delivery
 * is a few kilobytes.
 */
const MAX_BODY_BYTES = 1_000_000;

const REQUEST_KEYS: readonly string[] = ["body", "webhookId"];

type SignParse =
  | { ok: true; body: string; webhookId: string }
  | { ok: false; message: string };

/** Read `{ body, webhookId? }`, or the sentence that refuses it. */
function parseSignRequest(input: unknown): SignParse {
  const refuse = (message: string): SignParse => ({ ok: false, message });
  if (!isRecord(input)) {
    return refuse(
      'Send a JSON object naming the body to sign: {"body": "<the exact delivery body>"}. Nothing was signed.',
    );
  }
  const extra = Object.keys(input).find((key) => !REQUEST_KEYS.includes(key));
  if (extra !== undefined) {
    return refuse(
      `Unknown field "${extra}": the body takes body and webhookId. Nothing was signed.`,
    );
  }
  const { body, webhookId } = input;
  if (typeof body !== "string") {
    return refuse(
      "body must be the delivery body as a string, exactly as you will send it: JSON.stringify the event once and send that same string. Nothing was signed.",
    );
  }
  if (body === "") {
    return refuse(
      "body is empty. Send the delivery body you will post to your handler. Nothing was signed.",
    );
  }
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > MAX_BODY_BYTES) {
    return refuse(
      `body is ${bytes} bytes, and PayPal Emulator signs at most ${MAX_BODY_BYTES}, the most its webhook route accepts. Nothing was signed.`,
    );
  }
  if (webhookId !== undefined && !isPayPalId(webhookId)) {
    return refuse(
      "webhookId must be a webhook id: letters, digits, hyphens and underscores, such as WH-MOCK-EP-EMULATOR. Nothing was signed.",
    );
  }
  return {
    ok: true,
    body,
    webhookId: typeof webhookId === "string" ? webhookId : EMULATOR_WEBHOOK_ID,
  };
}

export async function POST(req: Request): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, SURFACE);
  if (forbidden) return forbidden;

  let input: unknown;
  try {
    input = (await req.json()) as unknown;
  } catch {
    return jsonError(
      400,
      "PAYPAL_EMULATOR_BAD_REQUEST",
      'Send a JSON body naming the body to sign: {"body": "<the exact delivery body>"}. Nothing was signed.',
    );
  }
  const parsed = parseSignRequest(input);
  if (!parsed.ok) {
    return jsonError(400, "PAYPAL_EMULATOR_BAD_REQUEST", parsed.message);
  }

  try {
    return NextResponse.json({
      headers: buildWebhookHeaders(
        randomUUID(),
        nowIso(),
        parsed.body,
        parsed.webhookId,
      ),
    });
  } catch (err) {
    // The signing key is made on first use, in the data directory, so a
    // directory PayPal Emulator cannot write is the likely cause. The reader
    // gets it in one sentence; the log keeps the stack.
    console.error(
      "[paypal-emulator] The webhook signing endpoint failed.",
      err,
    );
    return jsonError(
      500,
      "PAYPAL_EMULATOR_SIGN_FAILED",
      `Signing failed: ${
        err instanceof Error ? err.message : String(err)
      }. Check that the data directory is writable, then try again.`,
    );
  }
}
