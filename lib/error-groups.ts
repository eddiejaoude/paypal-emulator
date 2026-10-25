/**
 * Recurring failed calls, grouped (#355).
 *
 * The API Requests table is chronological, so a credential regression or one
 * malformed capture repeated forty times reads as forty unrelated rows. This
 * module folds the failed calls in the retained window into groups that are
 * the same failure: same request source, target, method, endpoint, HTTP
 * status and PayPal identifiers. Every one of those is in the key, so two
 * errors that merely share a status stay apart, and the emulator and the
 * sandbox never share a group, which keeps a parity difference visible.
 *
 * Read-only and credential-free by construction: it reads rows the proxy has
 * already redacted (lib/redact.ts), and a group carries identifiers, paths,
 * debug ids and the ids a call named, never a header or a body.
 *
 * Guidance comes only from the catalog in lib/paypal-errors.ts. A body that
 * names no identifier is an unknown shape and is left without advice, rather
 * than handed the HTTP-status fallback the per-request explainer uses: an
 * inbox that ranks failures must not rank a guess alongside a diagnosis. The
 * one reading of a PATH it shares with that explainer is a 404 on the
 * deprecated Payments v1 API, which is a diagnosis too (#1032).
 *
 * Pure and free of "server-only", like lib/request-correlation.ts: the store
 * builds the inbox on the server, the page renders its labels, and the unit
 * tests exercise it without a database.
 */

import {
  catalogExplanation,
  errorBodyMessage,
  errorIdentifiers,
  NO_RESPONSE_EXPLANATION,
  paymentsV1Explanation,
  type ErrorExplanation,
} from "@/lib/paypal-errors";
import {
  endpointTemplate,
  resourceRefKey,
  type ResourceRef,
} from "@/lib/request-correlation";
import { MOCK_REQUEST_ID_PREFIX } from "@/lib/sample-ids";
import {
  RECORDED_ORIGIN_LABELS,
  type RecordedOrigin,
} from "@/lib/proxy-headers";

/**
 * The id prefix of the rows PayPal Emulator's own credential calls record
 * (lib/credential-exchange.ts, for the Test credentials button and the
 * save-time proof, and app/actions/credentials.ts `mintNewToken`, for the
 * token terminate call; Health's check records nothing). PayPal Emulator's row key,
 * never PayPal's id: it is read here for the same reason
 * MOCK_REQUEST_ID_PREFIX is read by the store, to say which writer produced
 * the row.
 */
export const CONNECTION_TEST_LOG_ID_PREFIX = "test-";

/**
 * Who made a recorded call, where the row says so. `proxy` is the
 * developer's own traffic; a sender inside PayPal Emulator that went through the
 * proxy is named by the origin it recorded (#1052), an unlisted one
 * included, so its failures never share a group with the app's.
 */
export type RequestSource =
  "proxy" | "connection-test" | "sample" | RecordedOrigin;

export const REQUEST_SOURCE_LABELS: Record<RequestSource, string> = {
  // PayPal Emulator's own senders reach the recording proxy too, so this label says
  // whose traffic it is rather than which route recorded it.
  proxy: "Your app (recording proxy)",
  "connection-test": "PayPal Emulator connection test",
  sample: "Sample data",
  ...RECORDED_ORIGIN_LABELS,
};

/**
 * The kind of failure, in the order the inbox explains them. Not a status
 * bucket: a 404 that carries RATE_LIMIT_REACHED is rate limiting, and a
 * PAYPAL_EMULATOR_ name is PayPal Emulator refusing the call whatever status it chose.
 */
export const FAILURE_CLASSES = [
  "network",
  "paypal-emulator-refusal",
  "authentication",
  "validation",
  "not-found",
  "rate-limit",
  "server",
  "other",
] as const;

export type FailureClass = (typeof FAILURE_CLASSES)[number];

export const FAILURE_CLASS_LABELS: Record<FailureClass, string> = {
  network: "Network failure",
  "paypal-emulator-refusal": "PayPal Emulator refusal",
  authentication: "Authentication",
  validation: "Validation",
  "not-found": "Not found",
  "rate-limit": "Rate limited",
  server: "Server error",
  other: "Other error",
};

/**
 * The prefix of every refusal PayPal Emulator answers itself (lib/api-error.ts: "every
 * endpoint under app/api answers a refusal with" a `PAYPAL_EMULATOR_` name), including
 * the proxy's own 413 and a strict cassette miss.
 */
const PAYPAL_EMULATOR_ERROR_PREFIX = "PAYPAL_EMULATOR_";

/**
 * The identifiers that mean the credentials, the token or the app's
 * permissions were refused, as PayPal names them (catalog entries in
 * lib/paypal-errors.ts; https://developer.paypal.com/api/rest/responses/).
 */
const AUTH_IDENTIFIERS: readonly string[] = [
  "AUTHENTICATION_FAILURE",
  "invalid_client",
  "invalid_token",
  "NOT_AUTHORIZED",
  "PERMISSION_DENIED",
];

/** How many slices the retained window is cut into for a group's trend. */
export const TREND_BUCKETS = 12;

/** A recorded call as the inbox reads it: no headers, no request body. */
export interface InboxCall {
  id: string;
  method: string;
  /** Path and query string, as recorded. */
  path: string;
  status: number;
  target: string;
  debugId?: string;
  /** The sender inside PayPal Emulator that made the call, when one did (#1052). */
  origin?: RecordedOrigin;
  createdAt: string;
  /** The stored response. Only read for a failed call; empty otherwise. */
  responseBody: string;
  /** The explicit ids the call named (lib/request-correlation.ts). */
  resourceRefs: readonly ResourceRef[];
}

/** One contributing call, enough to list it and find it again. */
export type ErrorGroupMember = Omit<InboxCall, "responseBody">;

export interface ErrorGroup {
  /** Stable for the same key, and what `?errorGroup=` names. */
  id: string;
  failureClass: FailureClass;
  source: RequestSource;
  target: string;
  method: string;
  /** The endpoint with its collection id written as `{id}`. */
  endpoint: string;
  /** 0 for a call that got no HTTP response. */
  status: number;
  /** Every identifier the bodies carried, details first; empty = unknown. */
  identifiers: string[];
  /**
   * The catalog's explanations of those identifiers, and nothing else; or,
   * for a 404 on a Payments v1 path, the one explanation of that API.
   */
  explanations: ErrorExplanation[];
  /** The sentence the newest body carried, when it carried one. */
  message?: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** Every contributing call, newest first. */
  members: ErrorGroupMember[];
  /** Each id the contributing calls named, once, newest call first. */
  resources: ResourceRef[];
  /** Every call in the window to the same source, target, method, endpoint. */
  endpointCalls: number;
  /** Occurrences per slice of the window, oldest slice first. */
  trend: number[];
}

export interface ErrorInbox {
  groups: ErrorGroup[];
  failedCalls: number;
  totalCalls: number;
}

/** Failed, as the inbox and the Requests table both mean it. */
export function isFailedStatus(status: number): boolean {
  return status === 0 || status >= 400;
}

function requestSource(call: Pick<InboxCall, "id" | "origin">): RequestSource {
  if (call.id.startsWith(MOCK_REQUEST_ID_PREFIX)) return "sample";
  if (call.id.startsWith(CONNECTION_TEST_LOG_ID_PREFIX)) {
    return "connection-test";
  }
  return call.origin ?? "proxy";
}

function failureClass(status: number, identifiers: string[]): FailureClass {
  if (status === 0) return "network";
  if (identifiers.some((id) => id.startsWith(PAYPAL_EMULATOR_ERROR_PREFIX))) {
    return "paypal-emulator-refusal";
  }
  if (
    status === 401 ||
    status === 403 ||
    identifiers.some((id) => AUTH_IDENTIFIERS.includes(id))
  ) {
    return "authentication";
  }
  if (status === 429 || identifiers.includes("RATE_LIMIT_REACHED")) {
    return "rate-limit";
  }
  if (status >= 500) return "server";
  if (status === 404) return "not-found";
  if (status === 400 || status === 422) return "validation";
  return "other";
}

/**
 * What one recorded call came to: success, or the failure class the inbox
 * would file it under. The same rule the inbox groups by, so the health
 * history (#353) counts a failed call in exactly the class its error group
 * names. `responseBody` is the stored copy: classifying anything longer would
 * let the count and a later read of the same row disagree.
 */
export function callOutcome(
  status: number,
  responseBody: string,
): "success" | FailureClass {
  if (!isFailedStatus(status)) return "success";
  return failureClass(
    status,
    status === 0 ? [] : errorIdentifiers(responseBody),
  );
}

/**
 * A short, stable name for a group key: two 32-bit FNV-1a passes with
 * different offset bases, as 16 hex characters. Not a security boundary, only
 * a URL-sized handle; the key it names is recomputed on every read, so a
 * handle for a group that has aged out simply matches nothing.
 */
function groupId(key: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < key.length; i += 1) {
    const unit = key.charCodeAt(i);
    a = Math.imul(a ^ unit, 0x01000193) >>> 0;
    b = Math.imul(b ^ unit, 0x01000193) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

/** Whether `value` is the shape `?errorGroup=` names. */
export function isErrorGroupId(value: string): boolean {
  return /^[0-9a-f]{16}$/.test(value);
}

/** Where the recurring-error inbox lives. */
export const ERROR_INBOX_HREF = "/dashboard/requests/errors";

/** The API Requests table narrowed to exactly the calls one group counted. */
export function errorGroupHref(groupId: string): string {
  return `/dashboard/requests?${new URLSearchParams({ errorGroup: groupId }).toString()}`;
}

/**
 * What a group's calls got back, in one phrase: the status and every
 * identifier, or the plain statement that the shape is unknown. Shared by the
 * inbox and the filtered Requests header so the two never describe one group
 * differently.
 */
export function errorGroupOutcome(
  group: Pick<ErrorGroup, "status" | "identifiers">,
): string {
  if (group.status === 0) return "no response";
  return group.identifiers.length > 0
    ? `HTTP ${group.status} ${group.identifiers.join(", ")}`
    : `HTTP ${group.status} with an error shape PayPal Emulator does not recognize`;
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Fold the retained calls into groups of the same failure, most frequent
 * first. `calls` is the whole window, successes included: they are the
 * denominator of each group's endpoint failure rate and they bound the trend.
 */
export function groupFailures(calls: readonly InboxCall[]): ErrorInbox {
  const times = calls.map((call) => Date.parse(call.createdAt));
  const start = Math.min(...times);
  const span = Math.max(...times) - start;
  const bucketOf = (at: number): number =>
    span > 0
      ? Math.min(
          TREND_BUCKETS - 1,
          Math.floor(((at - start) / span) * TREND_BUCKETS),
        )
      : TREND_BUCKETS - 1;

  const endpointCalls = new Map<string, number>();
  // Each group beside the endpoint key its failure rate is read against.
  const groups = new Map<string, { group: ErrorGroup; endpointKey: string }>();
  // Newest first, whatever order the caller passed, so members, `lastSeen`
  // and the representative message all read off the first call seen.
  const ordered = [...calls].sort(
    (x, y) =>
      Date.parse(y.createdAt) - Date.parse(x.createdAt) ||
      x.id.localeCompare(y.id),
  );
  let failedCalls = 0;

  for (const call of ordered) {
    const source = requestSource(call);
    const endpoint = endpointTemplate(call.path);
    const endpointKey = JSON.stringify([
      source,
      call.target,
      call.method,
      endpoint,
    ]);
    endpointCalls.set(endpointKey, (endpointCalls.get(endpointKey) ?? 0) + 1);
    if (!isFailedStatus(call.status)) continue;
    failedCalls += 1;

    const identifiers =
      call.status === 0 ? [] : errorIdentifiers(call.responseBody);
    const key = JSON.stringify([
      source,
      call.target,
      call.method,
      endpoint,
      call.status,
      identifiers,
    ]);
    const { responseBody, ...member } = call;
    let group = groups.get(key)?.group;
    if (!group) {
      const message = errorBodyMessage(parseBody(responseBody), "");
      const paymentsV1 = paymentsV1Explanation(
        call.status,
        endpoint,
        call.target,
      );
      group = {
        id: groupId(key),
        failureClass: failureClass(call.status, identifiers),
        source,
        target: call.target,
        method: call.method,
        endpoint,
        status: call.status,
        identifiers,
        // A 404 on a Payments v1 path gets the per-request explainer's own
        // reading of it, not the id its body blames (#1032). The group key
        // already keeps these apart: the endpoint is in it.
        explanations:
          call.status === 0
            ? [NO_RESPONSE_EXPLANATION]
            : paymentsV1 !== undefined
              ? [paymentsV1]
              : identifiers.flatMap((code) => {
                  const explanation = catalogExplanation(code);
                  return explanation ? [explanation] : [];
                }),
        ...(message ? { message } : {}),
        count: 0,
        firstSeen: call.createdAt,
        lastSeen: call.createdAt,
        members: [],
        resources: [],
        // Counted over the whole window, so it is filled in after the loop.
        endpointCalls: 0,
        trend: Array.from({ length: TREND_BUCKETS }, () => 0),
      };
      groups.set(key, { group, endpointKey });
    }
    group.count += 1;
    group.firstSeen = call.createdAt;
    group.members.push(member);
    const bucket = bucketOf(Date.parse(call.createdAt));
    group.trend[bucket] = (group.trend[bucket] ?? 0) + 1;
    // Keyed on the kind as well as the id: an id string is only unique
    // within a kind, and each link below carries its kind, so collapsing on
    // the id alone dropped a link (the #384 collision).
    for (const ref of call.resourceRefs) {
      const refKey = resourceRefKey(ref.kind, ref.id);
      if (
        !group.resources.some(
          (seen) => resourceRefKey(seen.kind, seen.id) === refKey,
        )
      ) {
        group.resources.push(ref);
      }
    }
  }

  const result = [...groups.values()].map(({ group, endpointKey }) => ({
    ...group,
    endpointCalls: endpointCalls.get(endpointKey) ?? group.count,
  }));
  result.sort(
    (x, y) =>
      y.count - x.count ||
      Date.parse(y.lastSeen) - Date.parse(x.lastSeen) ||
      x.id.localeCompare(y.id),
  );

  return { groups: result, failedCalls, totalCalls: calls.length };
}

/**
 * Which way a group is moving: its occurrences in the older half of the
 * window against the newer half. The halves are the trend's own slices, so
 * the sentence and the bars beside it can never disagree.
 *
 * A group with nothing in the older half is `new` rather than rising: a
 * single call would otherwise read as "getting worse", and an inbox that
 * ranks failures must not use one word for a trend and for a one-off.
 */
export function trendSummary(trend: readonly number[]): {
  older: number;
  newer: number;
  direction: "new" | "rising" | "falling" | "steady";
} {
  const half = Math.floor(trend.length / 2);
  const sum = (slice: readonly number[]) => slice.reduce((a, b) => a + b, 0);
  const older = sum(trend.slice(0, half));
  const newer = sum(trend.slice(half));
  const direction =
    older === 0 && newer > 0
      ? "new"
      : newer > older
        ? "rising"
        : newer < older
          ? "falling"
          : "steady";
  return { older, newer, direction };
}
