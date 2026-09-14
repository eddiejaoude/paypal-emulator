"use server";

/**
 * Edit-and-resend for a recorded request.
 *
 * The replay goes back through the recording proxy (`/api/paypal`) rather
 * than straight at the target, for two reasons: the proxy is where the
 * header allow-list and the redaction live, and it records the replay — so
 * an edited request lands on the page as a NEW row beside the original and
 * the two can be compared.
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
import { getPayPalToken } from "@/lib/paypal-api";
import { redactForStorage } from "@/lib/redact";
import {
  assertLocalRequest,
  fail,
  refreshDashboard,
  type ActionResult,
} from "@/app/actions/result";
import { headerProblem } from "@/lib/explorer/request";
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

  // Refused before the token is minted and before the fetch, because undici
  // answers `Headers.append: "..." is an invalid header value` (or, for the
  // rest of the control characters, `invalid <name> header` at dispatch) and
  // the developer would read an internal instead of which line is wrong.
  const replayHeaders = parseHeaderLines(input.headerLines);
  for (const [name, value] of Object.entries(replayHeaders)) {
    const problem = headerProblem(name, value);
    if (problem) {
      return fail(
        `${problem} The replay was not sent: correct that header line and ` +
          "send again.",
      );
    }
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
        ...replayHeaders,
        authorization: `Bearer ${token}`,
      },
      ...(sendBody ? { body: input.body } : {}),
      cache: "no-store",
    });
    text = await res.text();
  } catch (err) {
    // undici says `fetch failed` and nothing else, which names neither what
    // broke nor what to do about it. The replay never left the machine: this
    // hop is loopback to Studio's own proxy, so the dev server going away IS
    // the case, and the developer is the person who can start it again.
    return fail(
      `Studio could not reach its own proxy on ${host}: ` +
        `${err instanceof Error ? err.message : "the request could not be sent"}. ` +
        "Check that the dev server is still running and send again.",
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
