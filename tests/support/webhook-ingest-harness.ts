/**
 * Harness for the two lib/webhook-ingest.ts unit files.
 *
 * The webhook pipeline talks to exactly three places over the network — the
 * PayPal token endpoint, verify-webhook-signature, and the developer's
 * STUDIO_FORWARD_URL — and what the pipeline decides depends on which of the
 * three answered what. So the stub here ROUTES on the URL rather than
 * replaying a queue of responses: a test says "verify answers FAILURE" and
 * says nothing about the token exchange, and "was it forwarded?" is answered
 * by looking for a call to the forward target rather than by counting.
 *
 * Deliberately free of `@/lib` imports: both test files must set
 * STUDIO_DATA_DIR (tempDataDir) BEFORE lib/db and lib/state-store resolve
 * their paths, and a static import here would be hoisted above that.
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
 * budget instead of a real one.
 */
export type Answer =
  BodyAnswer | { networkError: string } | { neverAnswers: true };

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
 * Install the routing `fetch` stub, with the token exchange already answered
 * (every PayPal call needs one, and no test is about it) and
 * verify-webhook-signature answering SUCCESS. Anything else is a thrown
 * "no stub" — an unrouted call must be a loud failure, never a real request.
 *
 * The token answer reports `expires_in: 0` on purpose: getPayPalToken caches
 * on globalThis, and a cached token would let one test skip the exchange the
 * next one is about.
 */
export function routeFetch(): FetchRouter {
  const calls: RecordedCall[] = [];
  const routes: Array<{
    fragment: string;
    answer: Answer | ((call: RecordedCall) => Answer);
  }> = [];

  const router: FetchRouter = {
    calls,
    to: (fragment) => calls.filter((c) => c.url.includes(fragment)),
    on: (fragment, answer) => routes.push({ fragment, answer }),
    clearCalls: () => calls.splice(0, calls.length),
  };

  router.on(TOKEN_PATH, {
    json: { access_token: "studio-test-token", expires_in: 0 },
  });
  router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });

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
      if ("neverAnswers" in answer) {
        const { promise, reject } = Promise.withResolvers<Response>();
        const signal = init.signal;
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
 * The initial forward is fire-and-forget (queueForwardStored), so the attempt
 * lands on the row AFTER the response PayPal gets. A test asserting the
 * recorded attempt has to wait for it; one asserting no forward happened
 * looks at the router instead, which is populated before handleDelivery
 * returns.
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
