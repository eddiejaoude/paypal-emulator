import "server-only";

import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { getApiBase, isOffline } from "@/lib/env";
import {
  isTimeout,
  PayPalApiError,
  UPSTREAM_TIMEOUT_MS,
} from "@/lib/paypal-http";
import { isLocalOrigin, isTunnelRequest } from "@/lib/request-origin";
import { DEV_SERVER_NEXT_STEP, snapshotRefusal } from "@/lib/mode-copy";
import { sandboxSnapshotActive } from "@/lib/state-store";

/**
 * The shape every Server Action returns: a success flag, an optional error
 * message, and whatever extra fields the specific action reports. Ten actions
 * had declared the `{ success: boolean; error?: string }` pair by hand;
 * `ActionResult<T>` is that pair, widened with `T`.
 *
 *   type OrderActionResult = ActionResult<{ firedEvent?: string; href?: string }>;
 *
 * `T` defaults to `unknown` (which is the identity for `&`), so a bare
 * `ActionResult` is exactly `{ success: boolean; error?: string }`.
 */
export type ActionResult<T = unknown> = {
  success: boolean;
  error?: string;
} & T;

/**
 * A failed {@link ActionResult} carrying its message. `success: false` is a
 * literal so the result stays assignable to any `ActionResult<T>` whose extra
 * fields are optional — every action's failure path is `return fail(msg)`.
 */
export function fail(error: string): { success: false; error: string } {
  return { success: false, error };
}

/**
 * The next step for a surface whose failure may have changed stored data:
 * the developer cannot tell from the refusal whether the click landed, and
 * the page is where the answer is. Named because it is now a default rather
 * than one inlined sentence.
 */
const RELOAD_AND_RETRY = "Reload the page to see what changed, then try again.";

/** A throw out of the emulator's request handler; see {@link handlerAnswer}. */
class HandlerFault extends Error {}

/**
 * The sentence a failure gets when the throw carries none of its own that a
 * reader can use: a handler fault, a non-Error value, or an `Error` with an
 * empty message. The catch blocks across the invoice, vault, payout, order,
 * subscription and dispute actions had each inlined the same
 * `err instanceof Error ? err.message : <two words>` expression, and those
 * two words named neither what failed nor what to do next (#426).
 *
 * `surface` is the verb phrase for what the developer pressed, so the one
 * sentence lands as that surface's own ("process that payout batch" ->
 * "PayPal Emulator could not process that payout batch."). It is the argument rather
 * than a per-file copy of the helper: every call site shares this wording and
 * differs only in its phrase, which is what stops the sentences drifting
 * apart again as more of them arrive (#431).
 *
 * `nextStep` defaults to the reload sentence and is overridden by the few
 * surfaces where reloading is not the answer: a sync failure is recorded in
 * Sync History, where a reader days later needs the credentials it names, and
 * a refused credential test has a pair to check rather than a page to
 * re-read (#431). The stem, the precedence and the log stay shared, which is
 * the half that was drifting.
 *
 * Three kinds of throw reach it, and each gets its own answer:
 *
 *   1. A throw out of the emulator's request handler, marked by
 *      {@link handlerAnswer}. It is never a refusal: a handler phrases every
 *      refusal as a non-2xx response, and throws only when something under it
 *      failed, such as a store read under write contention (#869). Its
 *      message is an internal one (`SQLITE_BUSY: database is locked`), so the
 *      reader gets this sentence, the next step and a short reference, and
 *      the cause is logged once under that reference (#1164). The mock route
 *      answers the same throw with a 500 and logs it under the envelope's
 *      `debug_id` (app/api/mock/[...path]/route.ts, routerAnswer).
 *   2. An `Error` with a message, which is passed through unchanged: a
 *      `PayPalApiError`, or a sentence PayPal Emulator wrote for the reader.
 *      A store fault thrown by a store or handler call an action makes
 *      directly, outside `handleEmulatorRequest`, is one too and passes
 *      through as well; that is #1314.
 *   3. A messageless throw: a non-Error value, or an `Error` whose message is
 *      empty. The reader gets this sentence and the next step, and the cause
 *      is logged, because it is dropped from the returned result (an
 *      `ActionResult` carries a string, not a stack) and the terminal is
 *      then the only record of what was actually thrown.
 *
 * Returns the SENTENCE rather than a result, for the call sites whose
 * container is not an `ActionResult`: the API Explorer's response console
 * carries the endpoint and the request beside the error, and a sync writes
 * the same string into its history row. `failThrown` is the `fail()` shape of
 * the same answer.
 */
export function thrownMessage(
  surface: string,
  cause: unknown,
  nextStep: string = RELOAD_AND_RETRY,
): string {
  if (cause instanceof HandlerFault) {
    // The reference shape logRefusal (lib/paypal-http.ts) gives a PayPal
    // refusal it translated, so one grep of the terminal finds both.
    const reference = randomUUID().slice(0, 8);
    console.error(
      "%s",
      `[paypal-emulator] reference ${reference}: could not ${surface}: the emulator handler threw.`,
      cause.cause,
    );
    return (
      `PayPal Emulator could not ${surface}. ${nextStep} What went wrong is ` +
      `in the terminal running PayPal Emulator, under reference ${reference}.`
    );
  }
  if (cause instanceof Error && cause.message !== "") return cause.message;
  // Two audiences: the reader gets one sentence and a next step, the log
  // gets the value that was thrown.
  console.error(
    "%s",
    `[paypal-emulator] could not ${surface}: the failure carried no message.`,
    cause,
  );
  return `PayPal Emulator could not ${surface}. ${nextStep}`;
}

/**
 * The emulator handler's answer for a Server Action, with anything it throws
 * marked as the fault it is, so {@link thrownMessage} keeps its internal
 * message from the reader. A non-2xx answer is returned as it is: that is the
 * handler's refusal, phrased for a reader (#1164).
 *
 * Wrapped around the handler call and nothing else the action does, so the
 * throws an action's other work can meet (a `PayPalApiError` on the online
 * path) keep their own words. Where the call is recorded as the HTTP call it
 * stands in for (`recordedEmulatorCall` in lib/api-log-record.ts, from
 * app/actions/subscription.ts and app/actions/vault.ts), the recording sits
 * inside the wrap: the API log row keeps the handler's own message, and a
 * failure of the log write itself is filed under the same reference as a
 * handler throw, its cause logged in the terminal like one.
 */
export async function handlerAnswer<T>(answer: () => Promise<T>): Promise<T> {
  try {
    return await answer();
  } catch (cause) {
    throw new HandlerFault("The emulator handler threw.", { cause });
  }
}

/** {@link thrownMessage}, in the shape every action's failure path returns. */
export function failThrown(
  surface: string,
  cause: unknown,
  nextStep?: string,
): { success: false; error: string } {
  return fail(thrownMessage(surface, cause, nextStep));
}

/**
 * The outer deadline for a Server Action calling the recording proxy. Five
 * seconds above {@link UPSTREAM_TIMEOUT_MS} leaves the proxy time to record
 * its upstream timeout before this loopback request stops waiting.
 */
export const LOOPBACK_TIMEOUT_MS = UPSTREAM_TIMEOUT_MS + 5_000;

/**
 * The answer a replay or Explorer send gives when it cannot reach PayPal Emulator's
 * own recording proxy on loopback (#414). A timeout names the bounded wait;
 * every other failure quotes undici's cause, where `fetch failed` is at least
 * the true reason. The dev server going away IS this case, so the host it
 * tried and the one thing the developer can do about it is the whole answer.
 */
export function failProxyUnreachable(
  host: string | null,
  cause: unknown,
): { success: false; error: string } {
  if (isTimeout(cause)) {
    return fail(
      `PayPal Emulator's own proxy on ${host} did not answer within ` +
        `${LOOPBACK_TIMEOUT_MS / 1000} seconds. ${DEV_SERVER_NEXT_STEP}`,
    );
  }
  return fail(
    `PayPal Emulator could not reach its own proxy on ${host}: ` +
      `${cause instanceof Error ? cause.message : "the request could not be sent"}. ` +
      DEV_SERVER_NEXT_STEP,
  );
}

/**
 * The answer a replay or Explorer send gives when minting the bearer token
 * failed (#414). The mint is the FIRST hop, and offline it dials the emulator
 * this same dev server serves (lib/env.ts:88-90), so a stopped server fails
 * here before the proxy hop is ever reached.
 *
 * Only a genuinely unreachable origin earns the "start the dev server" / "check
 * the connection" answer, and `status === null` alone does not mean that: it
 * also covers the redirect fence #274 made loud, whose one-line diagnosis
 * ("something other than PayPal is answering for the configured base") must
 * not be reburied as a flaky network. So the branch is taken only for the two
 * no-response reasons the transport tells apart (`network`, `timeout`); a
 * `redirect`, a status-bearing refusal, or a non-transport throw such as
 * `NO_SANDBOX_CREDENTIALS_MESSAGE` keeps its own message. The dropped cause
 * is logged either way, so the terminal still says which of the two it was
 * (house rule: the reader gets the sentence, the log gets the detail).
 */
export async function failMint(
  surface: string,
  cause: unknown,
): Promise<{ success: false; error: string }> {
  const unreachable =
    cause instanceof PayPalApiError &&
    (cause.reason === "network" || cause.reason === "timeout");

  if (!unreachable) {
    return fail(
      cause instanceof Error
        ? `Could not mint a token for ${surface}: ${cause.message}`
        : `Could not mint a token for ${surface}.`,
    );
  }

  // Two audiences: the reader gets one sentence and a next step, the log gets
  // the transport's own words so a timeout and a DNS failure stay apart.
  console.error(
    "%s",
    `[paypal-emulator] the token mint for ${surface} got no response.`,
    cause,
  );

  // Which origin went away is the mode, not the network: offline it is
  // PayPal Emulator's own loopback, against sandbox it is PayPal, and each has a
  // different next step. Both reads are of the mode, so they run together.
  const [offline, base] = await Promise.all([isOffline(), getApiBase()]);
  const host = new URL(base).host;
  return fail(
    offline
      ? `PayPal Emulator could not mint a token for ${surface}: its own emulator ` +
          `on ${host} did not answer. ${DEV_SERVER_NEXT_STEP}`
      : `PayPal Emulator could not mint a token for ${surface}: PayPal did not ` +
          `answer on ${host}. Check this machine's connection to PayPal, ` +
          "then send again.",
  );
}

/**
 * The offline-only gate every emulator-driving action shares. Returns `null`
 * when PayPal Emulator is offline (proceed), or a `fail()` carrying `refusal` when it is
 * not — so a caller writes `const guard = await requireOffline(MSG); if (guard)
 * return guard;`. The refusal text stays per-feature (an order action explains
 * derived capture ids; a dispute action explains the Resolution Center), which
 * is what the tests and the UI assert on — this shares the MECHANISM, not one
 * flattened wording.
 */
export async function requireOffline(
  refusal: string,
): Promise<{ success: false; error: string } | null> {
  return (await isOffline()) ? null : fail(refusal);
}

/**
 * The sandbox snapshot gate (#292): the second statement of every Server
 * Action that calls PayPal or writes the database, right after
 * `assertLocalRequest`. Returns `null` outside the snapshot (proceed), or a
 * `fail()` whose sentence names the state, says nothing was changed, and
 * names the one control that leaves it.
 *
 * A refusal rather than a failure: lib/paypal-http.ts already refuses every
 * outbound call in the snapshot, but a developer who pressed "Capture" should
 * read why the snapshot said no, not that a network call did not happen.
 * `what` is the thing they pressed, as a sentence subject ("Syncing").
 *
 * tests/unit/snapshot-action-gate.test.ts calls every export of every
 * "use server" module in the snapshot, so an action that misses this call
 * fails there by name; the few that may run in a snapshot are listed in that
 * file, each with its reason.
 */
export function refuseInSnapshot(
  what: string,
): { success: false; error: string } | null {
  return sandboxSnapshotActive() ? fail(snapshotRefusal(what)) : null;
}

/**
 * The request gate EVERY mutating Server Action runs as its first statement,
 * before any mode check, in the order the two checks must run. Only an action
 * that reads and changes nothing may skip it, and it is then named with its
 * reason in `READ_ONLY` in tests/unit/server-action-local-gate.test.ts. That
 * spec calls every export of every "use server" module with a tunnelled Host
 * and with a remote Origin, so an action without this call fails there by
 * name. Throws when the request may not proceed; a rejected promise is how a
 * Server Action refuses, the way `forbiddenLocalControl()` (lib/request-origin)
 * answers 403 for the route handlers that share these two rules.
 *
 *   1. The request must have a loopback Host, or one the developer listed in
 *      PAYPAL_EMULATOR_TRUSTED_HOSTS (#1186), and no Cloudflare edge headers.
 *      PayPal Emulator's tunnel is a Cloudflare Quick Tunnel over the WHOLE
 *      app, so without this every Server Action is reachable from the
 *      internet at the tunnel URL. proxy.ts already refuses those requests,
 *      but Next's proxy docs say to verify inside each Server Function too:
 *      the proxy is one gate, not the authorisation. A trusted Host does not
 *      help a browser page here: step 2 still wants a loopback Origin.
 *   2. Origin, when present, must be loopback. Next's built-in Server Action
 *      CSRF check compares Origin to Host, which a DNS-rebinding page
 *      controls on both sides — hence the same FIXED allowlist the endpoints
 *      use rather than a match.
 *
 * `surface` names the action in the message ("data reset", "webhook tunnel").
 */
export async function assertLocalRequest(surface: string): Promise<void> {
  const h = await headers();

  if (isTunnelRequest(h)) {
    throw new Error(
      `The ${surface} only accepts requests addressed to localhost.`,
    );
  }

  // Absent Origin is normal for a same-origin action POST; present-and-remote
  // is a page on the internet driving this machine.
  const origin = h.get("origin");
  if (origin && !isLocalOrigin(origin)) {
    throw new Error(`The ${surface} refuses cross-origin requests.`);
  }
}

/**
 * Revalidate the dashboard after a Server Action changed data.
 *
 * The default is the whole dashboard layout — the one call
 * (`revalidatePath("/dashboard", "layout")`) two dozen actions repeated. Pass
 * `paths` for the actions that revalidate a narrower route (a webhook edit only
 * touches /dashboard/webhooks). Pass `broadcast` to ALSO emit REFRESH_UI, the
 * cross-tab SSE nudge: that is reserved for actions that change global state
 * every open tab must see without a webhook (sync, mode switch, reset). The
 * per-row mutations deliberately do NOT broadcast — this call is already what
 * re-renders the acting tab (a Server Function's revalidation updates the UI
 * it was invoked from, which is why no client here calls `router.refresh()`),
 * and any webhook they fire already nudges the others' feed.
 */
export function refreshDashboard(
  opts: {
    paths?: ReadonlyArray<string | readonly [string, "layout" | "page"]>;
    broadcast?: boolean;
  } = {},
): void {
  const targets = opts.paths ?? [["/dashboard", "layout"] as const];
  for (const target of targets) {
    if (typeof target === "string") revalidatePath(target);
    else revalidatePath(target[0], target[1]);
  }
  if (opts.broadcast) eventBus.emit(REFRESH_UI);
}
