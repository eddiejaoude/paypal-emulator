/**
 * Recorded requests → HAR 1.2, for the API Requests page's export button.
 *
 * HAR is what support asks for and what every browser devtools, Charles and
 * Fiddler can import, so a developer chasing a PayPal failure hands over one
 * file instead of a dozen screenshots. The shape follows the HAR 1.2 spec
 * (http://www.softwareishard.com/blog/har-12-spec/): a `log` with `version`,
 * `creator`, `entries`, and per entry the `request` / `response` / `cache` /
 * `timings` objects devtools' importer requires — sizes it cannot know are
 * `-1`, which the spec reserves for exactly that.
 *
 * Client-safe and dependency-free: the page already holds the rows, so the
 * file is built and downloaded in the browser with no round trip.
 *
 * Credentials: every body goes through `redactForStorage()` (lib/redact.ts) a
 * second time on the way out and every `Authorization` header is rewritten to
 * its scheme plus the mask. The rows were already redacted at ingest and the
 * pass is idempotent, so this cannot disagree with what is stored — it is the
 * gate for the file that leaves the machine.
 */

import type { ApiLogEntry } from "@/lib/api-log-store";
import { maskHeaderValue, redactForStorage } from "@/lib/redact";

/** A `{ name, value }` pair — HAR's shape for headers and query params. */
export interface HarNameValue {
  name: string;
  value: string;
}

export interface HarEntry {
  startedDateTime: string;
  /** Total elapsed time in ms; `timings` must sum to it. */
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    cookies: HarNameValue[];
    headers: HarNameValue[];
    queryString: HarNameValue[];
    postData?: { mimeType: string; text: string };
    headersSize: number;
    bodySize: number;
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    cookies: HarNameValue[];
    headers: HarNameValue[];
    content: { size: number; mimeType: string; text: string };
    redirectURL: string;
    headersSize: number;
    bodySize: number;
  };
  cache: Record<string, never>;
  timings: { send: number; wait: number; receive: number };
  /** Non-standard, `_`-prefixed as the spec requires for custom fields. */
  _paypal_emulator: { target: string; debugId?: string; logId: string };
}

export interface Har {
  log: {
    version: "1.2";
    creator: { name: string; version: string };
    entries: HarEntry[];
  };
}

export interface HarOptions {
  /** Origin the recorded paths hang off, e.g. `http://localhost:2999`. */
  origin: string;
  /** PayPal Emulator's version, for HAR's `creator` block. */
  version: string;
}

/**
 * A recorded request's absolute URL and its query pairs. The log stores path
 * + query as one string (`/v2/checkout/orders?page=2`), which is what the
 * proxy received; HAR wants the full URL AND the parameters broken out.
 */
function urlFor(
  entry: ApiLogEntry,
  origin: string,
): { url: string; queryString: HarNameValue[] } {
  const url = new URL(`${origin}/api/paypal${entry.path}`);
  const queryString: HarNameValue[] = [...url.searchParams].map(
    ([name, value]) => ({ name, value }),
  );
  return { url: url.toString(), queryString };
}

/** The media type a recorded body claims, from the headers PayPal Emulator kept. */
function mediaType(headers: Record<string, string>, fallback: string): string {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "content-type") return value;
  }
  return fallback;
}

/**
 * PayPal's own status texts are not recorded (the proxy stores the code), and
 * inventing prose per code would be a second, drifting status table. HAR's
 * `statusText` is display-only, so the canonical name for the class is
 * honest and enough; a recorded network failure has status 0 and no text at
 * all, which is what devtools shows for a failed request too.
 */
const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  413: "Payload Too Large",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

/** One `log.entries[]` record; `buildHar` below is the only caller. */
function buildHarEntry(entry: ApiLogEntry, options: HarOptions): HarEntry {
  const { url, queryString } = urlFor(entry, options.origin);
  const redacted = redactForStorage({
    path: entry.path,
    requestBody: entry.requestBody,
    responseBody: entry.responseBody,
  });
  const requestType = mediaType(entry.requestHeaders, "application/json");

  return {
    startedDateTime: entry.createdAt,
    time: entry.durationMs,
    request: {
      method: entry.method.toUpperCase(),
      url,
      httpVersion: "HTTP/1.1",
      cookies: [],
      headers: Object.entries(entry.requestHeaders).map(([name, value]) => ({
        name,
        value: maskHeaderValue(name, value),
      })),
      queryString,
      ...(redacted.requestBody
        ? {
            postData: { mimeType: requestType, text: redacted.requestBody },
          }
        : {}),
      // Unknown, not zero: PayPal Emulator keeps the headers it forwards, not the
      // bytes on the wire, and -1 is HAR's "not available".
      headersSize: -1,
      bodySize: redacted.requestBody ? redacted.requestBody.length : 0,
    },
    response: {
      status: entry.status,
      statusText: STATUS_TEXT[entry.status] ?? "",
      httpVersion: "HTTP/1.1",
      cookies: [],
      // The headers the row recorded (#1220), masked again on the way out
      // like the request's. A row recorded before they were kept stores
      // only the debug id, so the export states that one rather than
      // inventing a header set the exchange may not have had.
      headers: entry.responseHeaders
        ? Object.entries(entry.responseHeaders).map(([name, value]) => ({
            name,
            value: maskHeaderValue(name, value),
          }))
        : entry.debugId
          ? [{ name: "paypal-debug-id", value: entry.debugId }]
          : [],
      content: {
        size: redacted.responseBody.length,
        // What the answer said it was when the row recorded it, like the
        // request's postData; JSON for an older row, as before (#1220).
        mimeType: mediaType(entry.responseHeaders ?? {}, "application/json"),
        text: redacted.responseBody,
      },
      redirectURL: "",
      headersSize: -1,
      bodySize: redacted.responseBody.length,
    },
    cache: {},
    // The proxy measures one number — the round trip — so it is reported as
    // `wait` and the other two are 0. The three must sum to `time`.
    timings: { send: 0, wait: entry.durationMs, receive: 0 },
    _paypal_emulator: {
      target: entry.target,
      ...(entry.debugId ? { debugId: entry.debugId } : {}),
      logId: entry.id,
    },
  };
}

export function buildHar(entries: ApiLogEntry[], options: HarOptions): Har {
  return {
    log: {
      version: "1.2",
      creator: { name: "PayPal Emulator", version: options.version },
      // Oldest first: a HAR is a session transcript, and devtools lists it in
      // the order it is given. The page shows newest first.
      entries: [...entries]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((entry) => buildHarEntry(entry, options)),
    },
  };
}

/**
 * `paypal-emulator-requests-2026-09-04T10-11-12-000Z.har` — the same
 * "replace what a filesystem dislikes" rule the diagnostic bundle uses
 * (components/dashboard/diagnostic-bundle.tsx), so the two downloads sort
 * together in a Downloads folder.
 */
export function exportFileName(extension: string, now = new Date()): string {
  return `paypal-emulator-requests-${now.toISOString().replace(/[:.]/g, "-")}.${extension}`;
}
