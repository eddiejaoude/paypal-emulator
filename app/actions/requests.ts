"use server";

/**
 * Edit-and-resend for a recorded request.
 *
 * The replay goes back through the recording proxy (`/api/paypal`) rather
 * than straight at the target, for two reasons: the proxy is where the live
 * gate, the header allow-list and the redaction live, and it records the
 * replay — so an edited request lands on the page as a NEW row beside the
 * original and the two can be compared.
 *
 * The recorded Authorization value is a mask (`Bearer ••••••••`), so the
 * replay mints a token the way Studio mints its own: the emulator's token
 * endpoint offline, PayPal's with the developer's credentials otherwise
 * (lib/paypal-api's cached exchange). The one request that cannot be replayed
 * is the token exchange itself — its credential is a Basic pair Studio never
 * stored.
 *
 * Gated with `assertLocalRequest`: this drives an outbound call from the
 * developer's machine with their credentials attached, so a tunnelled or
 * cross-origin invocation is refused here and not left to proxy.ts alone.
 */

import { headers } from "next/headers";
import { assertLiveMutationAllowed } from "@/lib/env";
import { getPayPalToken } from "@/lib/paypal-api";
import { redactForStorage } from "@/lib/redact";
import {
  assertLocalRequest,
  fail,
  refreshDashboard,
  type ActionResult,
} from "@/app/actions/result";
import {
  isReplayableMethod,
  isTokenExchange,
  normaliseReplayPath,
  parseHeaderLines,
  TOKEN_EXCHANGE_PATH,
} from "@/lib/replay";

export interface ReplayRequestInput {
  method: string;
  /** Path under the proxy, query string included. */
  path: string;
  /** The editor's textarea: one `name: value` per line. */
  headerLines: string;
  /** Raw body to send; ignored for GET. */
  body?: string;
}

export type ReplayRequestResult = ActionResult<{
  status?: number;
  /** What the target answered, as text (truncated for display). */
  responseBody?: string;
  /** PayPal's debug id, when the answer carried one. */
  debugId?: string;
}>;

/** Enough of the answer to see what happened; the new row holds the rest. */
const MAX_RESPONSE_SHOWN = 4_000;

export async function replayRecordedRequest(
  input: ReplayRequestInput,
): Promise<ReplayRequestResult> {
  await assertLocalRequest("request replay");

  const method = input.method.trim().toUpperCase();
  if (!isReplayableMethod(method)) {
    return fail(`${input.method} is not a method the proxy forwards.`);
  }

  const path = normaliseReplayPath(input.path);
  if (!path) {
    return fail(
      "Enter a path under the proxy, such as /v2/checkout/orders — not a full URL.",
    );
  }
  if (isTokenExchange(path)) {
    return fail(
      `${TOKEN_EXCHANGE_PATH} cannot be replayed: its credential is a Basic ` +
        "pair Studio never stores. Studio mints the bearer token for every " +
        "other replay itself.",
    );
  }

  // The same gate the proxy applies, applied early so a live-mode refusal
  // reads as Studio's message instead of a 403 body in the response pane.
  try {
    await assertLiveMutationAllowed(method);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "Live mutations disabled");
  }

  let token: string;
  try {
    token = await getPayPalToken();
  } catch (err) {
    return fail(
      err instanceof Error
        ? `Could not mint a token for the replay: ${err.message}`
        : "Could not mint a token for the replay.",
    );
  }

  // Loopback, and validated as such by assertLocalRequest above — so the
  // replay reaches this Studio's own proxy whatever port it runs on.
  const host = (await headers()).get("host");
  // GET is the one replayable method with no body; the proxy forwards no
  // others that have one.
  const sendBody = method !== "GET" && input.body;

  let res: Response;
  let text: string;
  try {
    res = await fetch(`http://${host}/api/paypal${path}`, {
      method,
      headers: {
        ...parseHeaderLines(input.headerLines),
        authorization: `Bearer ${token}`,
      },
      ...(sendBody ? { body: input.body } : {}),
      cache: "no-store",
    });
    text = await res.text();
  } catch (err) {
    return fail(
      err instanceof Error ? err.message : "The replay could not be sent.",
    );
  }

  // The proxy recorded the replay, so the page has a new row to show.
  refreshDashboard({ paths: ["/dashboard/requests"] });

  // The answer is shown in the editor's response pane, which is the same
  // surface the log is rendered on — so it gets the same gate. A replayed
  // identity call really does mint a token, and no part of this page has
  // ever displayed one.
  const { responseBody } = redactForStorage({
    path,
    requestBody: "",
    responseBody: text,
  });
  const debugId = res.headers.get("paypal-debug-id");

  return {
    success: true,
    status: res.status,
    responseBody:
      responseBody.length > MAX_RESPONSE_SHOWN
        ? `${responseBody.slice(0, MAX_RESPONSE_SHOWN)}… [truncated]`
        : responseBody,
    ...(debugId ? { debugId } : {}),
  };
}
