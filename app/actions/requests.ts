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
 * replay mints a token the way PayPal Emulator mints its own: the emulator's token
 * endpoint offline, PayPal's with the developer's credentials otherwise
 * (lib/paypal-api's cached exchange). The one request that cannot be replayed
 * is the token exchange itself — its credential is a Basic pair PayPal Emulator never
 * stored.
 *
 * Gated with `assertLocalRequest`: this drives an outbound call from the
 * developer's machine with their credentials attached, so a tunnelled or
 * cross-origin invocation is refused here and not left to proxy.ts alone.
 */

import { headers } from "next/headers";
import { getPayPalToken } from "@/lib/paypal-api";
import { ORIGIN_HEADER, paypalEmulatorOriginHeader } from "@/lib/proxy-headers";
import { redactForStorage } from "@/lib/redact";
import {
  assertLocalRequest,
  fail,
  failMint,
  failProxyUnreachable,
  LOOPBACK_TIMEOUT_MS,
  refreshDashboard,
  type ActionResult,
  refuseInSnapshot,
} from "@/app/actions/result";
import { headerProblem } from "@/lib/explorer/request";
import {
  isReplayableMethod,
  isTokenExchange,
  normaliseReplayPath,
  parseHeaderLines,
} from "@/lib/replay";
import { deleteRequestView, saveRequestView } from "@/lib/request-view-store";
import { REQUESTS_PATH } from "@/lib/request-filters";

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
  const frozen = refuseInSnapshot("Replaying a request");
  if (frozen) return frozen;

  const method = input.method.trim().toUpperCase();
  if (!isReplayableMethod(method)) {
    return fail(`${input.method} is not a method the proxy forwards.`);
  }

  const path = normaliseReplayPath(input.path);
  if (!path) {
    return fail(
      "Enter a path under the proxy, such as /v2/checkout/orders, not a full URL.",
    );
  }
  if (isTokenExchange(path)) {
    return fail(
      `${path.split("?")[0]} cannot be replayed: PayPal's token calls take ` +
        "a Basic pair PayPal Emulator never stores, and a terminate's token is masked " +
        "in the log. PayPal Emulator mints the bearer token for every other replay " +
        "itself.",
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
    return await failMint("the replay", err);
  }

  // Loopback, and validated as such by assertLocalRequest above — so the
  // replay reaches this PayPal Emulator's own proxy whatever port it runs on.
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
        // An edited line naming the origin in any case is dropped: two
        // spellings of one header are joined into one value by fetch, and
        // "replay" is the only answer for a call this action sends (#1052).
        ...Object.fromEntries(
          Object.entries(replayHeaders).filter(
            ([name]) => name.toLowerCase() !== ORIGIN_HEADER,
          ),
        ),
        authorization: `Bearer ${token}`,
        ...paypalEmulatorOriginHeader("replay"),
      },
      ...(sendBody ? { body: input.body } : {}),
      cache: "no-store",
      signal: AbortSignal.timeout(LOOPBACK_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    // A timeout names the bounded wait; undici's other failures say `fetch
    // failed` and nothing else. The replay never left the machine: this
    // hop is loopback to PayPal Emulator's own proxy, so the dev server going away IS
    // the case, and the developer is the person who can start it again.
    return failProxyUnreachable(host, err);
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

// ─── Saved views (#354) ──────────────────────────────────────────────────────
//
// A saved view is a name and a filter query in state.json
// (lib/request-view-store.ts). Gated like the replay: it writes the
// developer's own settings file, which a page reached through the tunnel or
// from another origin has no business doing.

export async function saveRequestViewAction(
  name: unknown,
  query: unknown,
): Promise<ActionResult> {
  await assertLocalRequest("saved request views");
  if (typeof name !== "string" || typeof query !== "string") {
    return fail("A view needs a name and the filters to save, both as text.");
  }
  const outcome = await saveRequestView(name, query);
  if (!outcome.saved) return fail(outcome.reason);
  refreshDashboard({ paths: [REQUESTS_PATH] });
  return { success: true };
}

export async function deleteRequestViewAction(
  id: unknown,
): Promise<ActionResult> {
  await assertLocalRequest("saved request views");
  if (typeof id !== "string") return fail("Name the view to delete by its id.");
  await deleteRequestView(id);
  refreshDashboard({ paths: [REQUESTS_PATH] });
  return { success: true };
}
