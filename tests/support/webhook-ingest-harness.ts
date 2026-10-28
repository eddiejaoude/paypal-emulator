/**
 * Harness for the two lib/webhook-ingest.ts unit files.
 *
 * The webhook pipeline talks to exactly three places over the network — the
 * PayPal token endpoint, verify-webhook-signature, and the developer's
 * PAYPAL_EMULATOR_FORWARD_URL — and what the pipeline decides depends on which of the
 * three answered what. So the stub here ROUTES on the URL rather than
 * replaying a queue of responses: a test says "verify answers FAILURE" and
 * says nothing about the token exchange, and "was it forwarded?" is answered
 * by looking for a call to the forward target rather than by counting.
 *
 * Deliberately free of `@/lib` imports: a static import here would be
 * hoisted above both test files' tempDataDir() call, so this way lib/db and
 * lib/state-store first read the data dir afterwards. Belt and braces since
 * #285: they resolve the dir per use.
 */
import { vi } from "vitest";
import { NextRequest } from "next/server";

/** Where the pipeline believes the developer's app lives, in these tests. */
export const FORWARD_URL = "http://127.0.0.1:4599/hooks/paypal";

/** The two PayPal paths the pipeline calls, as URL fragments. */
export const TOKEN_PATH = "/v1/oauth2/token";
export const VERIFY_PATH = "/v1/notifications/verify-webhook-signature";

/** The URL a delivery is POSTed to. Loopback: the route's own gate is not
 * under test here — handleDelivery is called directly, with the origin the
 * route would have classified. */
const DELIVERY_URL = "http://127.0.0.1:2999/api/webhooks/paypal";

/** One outbound request the pipeline made. */
export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * What a stubbed endpoint answers.
 *
 * `neverAnswers` is the timeout: the promise settles only when the caller's
 * own AbortController fires, which is what the pipeline's 5s verify budget
 * does — so a test can exercise "PayPal did not answer in time" on a 20ms
 * budget instead of a real one. `answersAfterMs` is the slow endpoint that
 * does answer: `answer` arrives after that long, unless the caller aborts
 * first, so a test can sit either side of a timeout (drive it with fake
 * timers).
 */
export type Answer =
  | BodyAnswer
  | { networkError: string }
  | { neverAnswers: true }
  | { answersAfterMs: number; answer: BodyAnswer };

/** An endpoint that answered, with the status and body it answered with. */
export type BodyAnswer =
  { status?: number; json: unknown } | { status?: number; text: string };

export interface FetchRouter {
  /** Every outbound request, in the order it was made. */
  readonly calls: RecordedCall[];
  /** The recorded calls whose URL contains `fragment`. */
  to(fragment: string): RecordedCall[];
  /**
   * Answer requests whose URL contains `fragment`. Registered later wins, so
   * a test can override the default token / verify answers below.
   */
  on(fragment: string, answer: Answer | ((call: RecordedCall) => Answer)): void;
  /**
   * Declare which PayPal app owns a webhook endpoint, so the default verify
   * answer can refuse another app's token — see `tokenForClient`.
   */
  ownWebhook(webhookId: string, clientId: string): void;
  /** Forget the recorded calls, keeping the registered answers. */
  clearCalls(): void;
}

function abortError(): Error {
  // What undici throws when a request's signal fires — lib/paypal-http.ts
  // and lib/forward.ts both classify a timeout by this name.
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

/**
 * A 204 is what a great many webhook handlers answer with, and the fetch
 * spec forbids a body on one — constructing a Response with both throws, so
 * the body is dropped for the statuses that may not carry one rather than
 * making every test remember.
 */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function responseFor(answer: BodyAnswer): Response {
  const status = answer.status ?? 200;
  const json = "json" in answer;
  const body = json ? JSON.stringify(answer.json) : answer.text;
  return new Response(NULL_BODY_STATUSES.has(status) ? null : body, {
    status,
    headers: {
      "content-type": json ? "application/json" : "text/html",
    },
  });
}

function headerRecord(init: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * The bearer token the fake token endpoint mints for one credential pair.
 *
 * Real PayPal tokens are app-scoped, and that is the whole of the delivery
 * bug this harness used to hide: an endpoint lives inside ONE app, so
 * verifying its deliveries with another profile's token cannot succeed. A
 * fake that answered SUCCESS to any bearer made that indistinguishable from
 * correct behaviour — the owner-routing tests passed while ingest verified
 * the owner's `webhook_id` with the ACTIVE profile's token. So the token
 * names the app it was minted for, and the verify answer reads it back.
 */
export function tokenForClient(clientId: string): string {
  return `paypal-emulator-test-token-${clientId}`;
}

/** The `webhook_id` a verify request asked about, if it named one. */
function askedWebhookId(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body || "{}");
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !("webhook_id" in parsed)) {
    return null;
  }
  const id = parsed.webhook_id;
  return typeof id === "string" ? id : null;
}

/**
 * Install the routing `fetch` stub, with the token exchange already answered
 * (every PayPal call needs one, and no test is about it) and
 * verify-webhook-signature answering SUCCESS for the app that owns the
 * endpoint. Anything else is a thrown "no stub" — an unrouted call must be a
 * loud failure, never a real request.
 *
 * The token answer reports `expires_in: 0` on purpose: getPayPalToken caches
 * on globalThis, and a cached token would let one test skip the exchange the
 * next one is about. It mints a DIFFERENT token per credential pair
 * (`tokenForClient`), which is what lets the verify default discriminate:
 * once a test has said who owns a `webhook_id` (`ownWebhook`), a verify
 * carrying another app's bearer answers FAILURE, exactly as PayPal does. An
 * endpoint no test claimed is UNKNOWN to the fake rather than owned by
 * nobody, so it still answers SUCCESS; the files that override VERIFY_PATH
 * outright are unaffected either way, since a later route wins.
 */
export function routeFetch(): FetchRouter {
  const calls: RecordedCall[] = [];
  const routes: Array<{
    fragment: string;
    answer: Answer | ((call: RecordedCall) => Answer);
  }> = [];
  // Which app each endpoint belongs to. Declared per test, at runtime, so a
  // Map rather than a table: nothing here is known statically.
  const owners = new Map<string, string>();

  const router: FetchRouter = {
    calls,
    to: (fragment) => calls.filter((c) => c.url.includes(fragment)),
    on: (fragment, answer) => routes.push({ fragment, answer }),
    ownWebhook: (webhookId, clientId) => owners.set(webhookId, clientId),
    clearCalls: () => calls.splice(0, calls.length),
  };

  router.on(TOKEN_PATH, (call) => {
    // Which pair asked decides which token comes back, so the verify answer
    // below can tell one app's bearer from another's.
    const basic = call.headers.authorization ?? "";
    const pair = basic.startsWith("Basic ")
      ? Buffer.from(basic.slice("Basic ".length), "base64").toString("utf8")
      : "";
    const clientId = pair.slice(0, pair.indexOf(":")) || "anon";
    return { json: { access_token: tokenForClient(clientId), expires_in: 0 } };
  });
  router.on(VERIFY_PATH, (call) => {
    // Only a KNOWN owner can be contradicted: PayPal answers FAILURE for an
    // endpoint the presented token's app cannot even see.
    const owner = owners.get(askedWebhookId(call.body) ?? "");
    const wrongApp =
      owner !== undefined &&
      call.headers.authorization !== `Bearer ${tokenForClient(owner)}`;
    return { json: { verification_status: wrongApp ? "FAILURE" : "SUCCESS" } };
  });

  vi.stubGlobal(
    "fetch",
    async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
      const call: RecordedCall = {
        url: String(url),
        method: init.method ?? "GET",
        headers: headerRecord(init),
        body: typeof init.body === "string" ? init.body : "",
      };
      calls.push(call);

      const route = routes.findLast((r) => call.url.includes(r.fragment));
      if (!route) throw new Error(`no stubbed answer for ${call.url}`);
      const answer =
        typeof route.answer === "function" ? route.answer(call) : route.answer;

      if ("networkError" in answer) throw new Error(answer.networkError);
      if ("neverAnswers" in answer || "answersAfterMs" in answer) {
        const { promise, resolve, reject } = Promise.withResolvers<Response>();
        const signal = init.signal;
        if ("answersAfterMs" in answer) {
          const timer = setTimeout(
            () => resolve(responseFor(answer.answer)),
            answer.answersAfterMs,
          );
          signal?.addEventListener("abort", () => clearTimeout(timer));
        }
        if (signal?.aborted) reject(abortError());
        else signal?.addEventListener("abort", () => reject(abortError()));
        return promise;
      }
      return responseFor(answer);
    },
  );

  return router;
}

/** A PayPal event envelope — the bytes a delivery carries. */
export function eventBody(opts: { id: string; type?: string }): string {
  return JSON.stringify({
    id: opts.id,
    event_type: opts.type ?? "PAYMENT.CAPTURE.COMPLETED",
    create_time: "2026-01-01T00:00:00Z",
    resource: { id: `CAP-${opts.id}`, status: "COMPLETED" },
  });
}

/**
 * The five headers PayPal signs a delivery with. Complete and non-empty by
 * default, which is what makes a delivery a candidate for the pending state
 * (isPlausiblySigned) — the tests that are about being held rely on it, and
 * the ones about NOT being held pass `{ sig: "" }` and friends.
 */
export function paypalHeaders(opts: {
  transmissionId: string;
  time?: string;
  sig?: string;
  certUrl?: string;
  authAlgo?: string;
}): Record<string, string> {
  return {
    "paypal-transmission-id": opts.transmissionId,
    "paypal-transmission-time": opts.time ?? "2026-01-01T00:00:00Z",
    "paypal-transmission-sig": opts.sig ?? "cGF5cGFsLXNpZ25hdHVyZQ==",
    "paypal-cert-url":
      opts.certUrl ??
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
    "paypal-auth-algo": opts.authAlgo ?? "SHA256withRSA",
  };
}

/** A delivery request, as handleDelivery receives it. */
export function deliveryRequest(
  rawBody: string,
  headers: Record<string, string>,
): NextRequest {
  return new NextRequest(DELIVERY_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: rawBody,
  });
}

/**
 * Poll `probe` until it returns something, then return it.
 *
 * Two things land on the row AFTER handleDelivery answers: a loopback
 * delivery's forward attempt (fire-and-forget, queueForwardStored) and the
 * processing outcome (processStored). A tunnel delivery's forward is awaited
 * (relayToApp), so its attempt is already there. A test asserting one of the
 * late ones has to wait for it; one asserting no forward happened looks at
 * the router instead, which is populated before handleDelivery returns.
 */
export async function until<T>(
  what: string,
  probe: () => Promise<T | undefined | null>,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 5);
    await promise;
  }
}
