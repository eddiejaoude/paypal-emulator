import "server-only";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { getApiBase, isOffline } from "@/lib/env";
import { PayPalApiError } from "@/lib/paypal-http";
import { isLocalHostHeader, isLocalOrigin } from "@/lib/request-origin";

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
 * The only next step there is when Studio's OWN origin does not answer: the
 * developer reading it is the person who can start their dev server again.
 * One string because two different hops have the same answer, and a second
 * copy of it is how the two sentences drift apart (#414).
 */
const DEV_SERVER_NEXT_STEP =
  "Check that the dev server is still running and send again.";

/**
 * The answer a send gives when one of its hops produced no response at all.
 *
 * Both send paths make the same two hops: mint a bearer token, then call
 * Studio's own recording proxy with it. Either can fail with nothing to
 * report, and then the sentence IS the whole answer, so both actions ask
 * here rather than each writing their own (#414). It also keeps the decision
 * in one place: which origin was dialled, and therefore what the developer
 * should do about it.
 *
 * The proxy hop quotes what was thrown, because that throw is undici's own
 * and `fetch failed` is at least the true reason. The mint hop does not: the
 * throw there is a `PayPalApiError`, whose message names the OAuth path and
 * says "PayPal" even when the call went to the local emulator, and showing
 * internals in copy is what this issue is about.
 */
export async function failUnreachable(
  hop:
    | { kind: "proxy"; host: string | null; cause: unknown }
    | { kind: "mint"; surface: string; cause: unknown },
): Promise<{ success: false; error: string }> {
  if (hop.kind === "proxy") {
    return fail(
      `Studio could not reach its own proxy on ${hop.host}: ` +
        `${hop.cause instanceof Error ? hop.cause.message : "the request could not be sent"}. ` +
        DEV_SERVER_NEXT_STEP,
    );
  }

  // `status` is null for exactly the no-response case (lib/paypal-http.ts:29
  // -30), so the branch needs no matching on message text. Any other mint
  // failure is an answer: PayPal refused the credential pair and said why,
  // and there is no unreachable origin to send anyone after.
  if (!(hop.cause instanceof PayPalApiError) || hop.cause.status !== null) {
    return fail(
      hop.cause instanceof Error
        ? `Could not mint a token for ${hop.surface}: ${hop.cause.message}`
        : `Could not mint a token for ${hop.surface}.`,
    );
  }

  // Offline, the mint is a call to the emulator this same dev server serves
  // (lib/env.ts:88-90, `http://127.0.0.1:2999/api/mock`), so the origin that
  // went away is Studio's own. Against sandbox it is PayPal, and telling a
  // developer whose dev server is plainly running to restart it would send
  // them after the wrong thing. Both reads are the mode, not the network, so
  // they run together.
  const [offline, base] = await Promise.all([isOffline(), getApiBase()]);
  const host = new URL(base).host;
  return fail(
    offline
      ? `Studio could not mint a token for ${hop.surface}: its own emulator ` +
          `on ${host} did not answer. ${DEV_SERVER_NEXT_STEP}`
      : `Studio could not mint a token for ${hop.surface}: PayPal did not ` +
          `answer on ${host}. Check this machine's connection to PayPal, ` +
          "then send again.",
  );
}

/**
 * The offline-only gate every emulator-driving action shares. Returns `null`
 * when Studio is offline (proceed), or a `fail()` carrying `refusal` when it is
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
 * The request gate a DESTRUCTIVE or local-control Server Action needs, in the
 * order the two checks must run. Throws when the request may not proceed; a
 * rejected promise is how a Server Action refuses, the way
 * `forbiddenLocalControl()` (lib/request-origin) answers 403 for the route
 * handlers that share these two rules.
 *
 *   1. Host must be loopback. Studio's tunnel is a Cloudflare Quick Tunnel
 *      over the WHOLE app — cloudflared cannot scope to a path — so without
 *      this every Server Action is reachable from the internet at the tunnel
 *      URL. proxy.ts already 404s those requests, but Next's proxy docs say
 *      to verify inside each Server Function too: the proxy is one gate, not
 *      the authorisation.
 *   2. Origin, when present, must be loopback. Next's built-in Server Action
 *      CSRF check compares Origin to Host, which a DNS-rebinding page
 *      controls on both sides — hence the same FIXED allowlist the endpoints
 *      use rather than a match.
 *
 * `surface` names the action in the message ("data reset", "webhook tunnel").
 */
export async function assertLocalRequest(surface: string): Promise<void> {
  const h = await headers();

  const host = h.get("host");
  if (!host || !isLocalHostHeader(host)) {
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
