/**
 * The stubbed `fetch` the transport suites stand on.
 *
 * Four suites needed the same three things — replace global `fetch`, record
 * what PayPal Emulator sent, answer with a canned response — and each grew its own
 * copy, which then drifted: one recorded `init` verbatim, one only the
 * Authorization and PayPal-Request-Id headers, one stripped the API base off
 * the url and one did not, and two of the four spelled `json()` with a
 * headers argument the others lacked. A recorder that records everything
 * costs nothing extra and lets each suite assert on the field it cares about.
 *
 * Teardown is the caller's `vi.unstubAllGlobals()`, as it was before: the
 * recorder installs the stub and owns nothing else.
 */
import { vi } from "vitest";

/** One request the code under test made, as the stub saw it. */
export interface RecordedCall {
  /** The url exactly as it was passed to `fetch`. */
  url: string;
  /**
   * `url` with the recorder's `base` removed — `/v2/checkout/orders/ORD-1`
   * rather than the whole origin. Equal to `url` when no base was given.
   */
  path: string;
  /** The verb, defaulted to `fetch`'s own GET when the caller sent none. */
  method: string;
  /** The request headers, as the object the caller passed. */
  headers: Record<string, string>;
  /**
   * The body as the string it was sent as, or undefined when there was none.
   * Stringified rather than narrowed to `string`, so a URLSearchParams body
   * (the token exchange's) is visible instead of silently absent.
   */
  body: string | undefined;
  /** The abort signal, which the timeout tests drive directly. */
  signal: AbortSignal | null | undefined;
  /** Everything else — `cache`, `credentials` — verbatim. */
  init: RequestInit;
}

export interface RecordFetchOptions {
  /** Origin to strip from `url` when deriving `path`, e.g. the PayPal base. */
  base?: string;
}

/**
 * Stub global `fetch`. `reply` sees each request in the order it was made and
 * answers it; the returned array is the transcript, and grows as the code
 * under test makes calls — so a reply may consult the calls before it.
 */
export function recordFetch(
  reply: (call: RecordedCall) => Response | Promise<Response>,
  options: RecordFetchOptions = {},
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const { base } = options;
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
    const href = String(url);
    const call: RecordedCall = {
      url: href,
      path: base && href.startsWith(base) ? href.slice(base.length) : href,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body:
        init.body === undefined || init.body === null
          ? undefined
          : String(init.body),
      signal: init.signal,
      init,
    };
    calls.push(call);
    return reply(call);
  });
  return calls;
}

/** A JSON response, which is the only kind PayPal sends. */
export function json(
  status: number,
  body: unknown,
  headers: HeadersInit = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/**
 * A delay on the FAKE clock — only ever awaited under `vi.useFakeTimers()`,
 * to hold a reply open while a test advances the timers past a ceiling.
 */
export function fakeDelay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * A peer that never answers: the request can only end by being aborted, which
 * is what makes "the client gave up after N ms" observable. `onAbort` fires
 * on the abort, so a test can assert WHEN it happened.
 */
export function hangUntilAborted(
  signal: AbortSignal,
  onAbort: () => void,
): Promise<Response> {
  const { promise, reject } = Promise.withResolvers<Response>();
  signal.addEventListener("abort", () => {
    onAbort();
    reject(new DOMException("This operation was aborted", "AbortError"));
  });
  return promise;
}
