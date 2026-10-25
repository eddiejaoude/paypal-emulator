/**
 * Integration health over time (#353): the vocabulary, the arithmetic and the
 * links, with no storage in it.
 *
 * The Health page's readiness checks say whether PayPal Emulator is CONFIGURED to work
 * right now. This module describes what the integration DID: the calls the
 * developer's app made through the recording proxy, and the webhook
 * deliveries PayPal Emulator received and relayed. The two are kept apart on purpose,
 * because a valid credential is not evidence that captures succeed.
 *
 * What is counted, and when (lib/health-history-store.ts writes it):
 *
 *   api             one per call the recording proxy recorded, classed as
 *                   success or as the failure class the recurring-error inbox
 *                   would file it under (callOutcome in lib/error-groups.ts).
 *                   PayPal Emulator's own connection test, the seeded sample
 *                   requests and every call a sender inside PayPal Emulator made
 *                   through the proxy (the API Explorer, a replay, a
 *                   workflow run, a Test Lab scenario, the example store:
 *                   `x-paypal-emulator-origin`, #1052) never count: none of them is
 *                   the developer's app. The proxy records no sample for an
 *                   origin-stamped call (the `if (!origin)` guard in
 *                   app/api/paypal/[...path]/route.ts), and healthMemberIds
 *                   in lib/api-log-store.ts leaves the same rows out of the
 *                   calls behind a count.
 *   api-latency     the target round trip the proxy already measured
 *                   (app/api/paypal/[...path]/route.ts), for the calls `api`
 *                   counts that the target answered. PayPal Emulator's own SQLite
 *                   writes are outside that clock, and calls PayPal Emulator
 *                   answered itself (a cassette, a refusal, a poll-mode
 *                   signature check) have no round trip and add no sample.
 *   verification    one per real webhook delivery, when its verdict settles,
 *                   in the bucket of the moment PayPal Emulator received it.
 *   forward-policy  the same deliveries again: allowed to forward, or refused
 *                   by the default forward policy (lib/webhook-policy.ts).
 *   handler         one per forward attempt to the developer's handler, by
 *                   the class of its answer, in the bucket of the attempt.
 *
 * Seeded sample deliveries (MOCK-RCV-*) never count, the same exclusion
 * lib/webhook-health.ts applies, because their outcomes are fixtures.
 *
 * Storage is bounded by time, not by traffic: counts live in fixed buckets
 * of HEALTH_BUCKET_MS and anything older than HEALTH_RETENTION_MS is deleted
 * on the next write. That is the difference from the request log, whose
 * newest-500 cap makes its time span shrink as traffic grows. Each PayPal Emulator
 * environment has its own database file (lib/db.ts), so the emulator and
 * every sandbox profile keep separate histories without a column saying so.
 *
 * Pure and free of "server-only", like lib/error-groups.ts, so the unit tests
 * exercise every rule without a database.
 */

import {
  callOutcome,
  FAILURE_CLASSES,
  FAILURE_CLASS_LABELS,
} from "./error-groups";
import type { EventVerification } from "./webhook-policy";

// ─── Time ────────────────────────────────────────────────────────────────────

/** The width of one stored bucket: ten minutes. */
export const HEALTH_BUCKET_MS = 10 * 60_000;

/** How long buckets are kept: two of the longest window, so it can compare. */
export const HEALTH_RETENTION_DAYS = 14;
export const HEALTH_RETENTION_MS = HEALTH_RETENTION_DAYS * 24 * 60 * 60_000;

export const HEALTH_WINDOWS = ["1h", "24h", "7d"] as const;
export type HealthWindow = (typeof HEALTH_WINDOWS)[number];

export const DEFAULT_HEALTH_WINDOW: HealthWindow = "24h";

const HOUR_MS = 60 * 60_000;

export const HEALTH_WINDOW_MS: Record<HealthWindow, number> = {
  "1h": HOUR_MS,
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
};

/**
 * The selector's label, the phrase a comparison names the window before by,
 * and the same phrase opening a line.
 */
export const HEALTH_WINDOW_LABELS: Record<
  HealthWindow,
  { current: string; previous: string; previousTitle: string }
> = {
  "1h": {
    current: "Last hour",
    previous: "the hour before",
    previousTitle: "The hour before",
  },
  "24h": {
    current: "Last 24 hours",
    previous: "the 24 hours before",
    previousTitle: "The 24 hours before",
  },
  "7d": {
    current: "Last 7 days",
    previous: "the 7 days before",
    previousTitle: "The 7 days before",
  },
};

export function isHealthWindow(value: unknown): value is HealthWindow {
  return HEALTH_WINDOWS.some((window) => window === value);
}

/** A half-open span of time, `from` inclusive and `to` exclusive, as ISO. */
export interface TimeRange {
  from: string;
  to: string;
}

/** The start of the bucket an instant falls in, as stored. */
export function bucketStart(atMs: number): string {
  return new Date(
    Math.floor(atMs / HEALTH_BUCKET_MS) * HEALTH_BUCKET_MS,
  ).toISOString();
}

/**
 * The selected window and the equivalent one before it, both on bucket
 * boundaries. The current window ends with the bucket `nowMs` is in, so a
 * call made a second ago is inside it, and a window is never a bucket short.
 */
export function healthWindowRanges(
  window: HealthWindow,
  nowMs: number,
): { current: TimeRange; previous: TimeRange } {
  const span = HEALTH_WINDOW_MS[window];
  const end =
    Math.floor(nowMs / HEALTH_BUCKET_MS) * HEALTH_BUCKET_MS + HEALTH_BUCKET_MS;
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    current: { from: iso(end - span), to: iso(end) },
    previous: { from: iso(end - 2 * span), to: iso(end - span) },
  };
}

// ─── What is counted ─────────────────────────────────────────────────────────

export const API_OUTCOMES = ["success", ...FAILURE_CLASSES] as const;
export type ApiOutcome = (typeof API_OUTCOMES)[number];

export const API_OUTCOME_LABELS: Record<ApiOutcome, string> = {
  success: "Succeeded",
  ...FAILURE_CLASS_LABELS,
};

/** Every settled verdict. A held delivery has none yet and is not counted. */
export const VERIFICATION_OUTCOMES = [
  "verified",
  "paypal-emulator-signed",
  "polled",
  "failed",
  "unverified",
] as const satisfies readonly Exclude<
  EventVerification,
  "verification-pending"
>[];
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

export const VERIFICATION_LABELS: Record<VerificationOutcome, string> = {
  verified: "Verified by PayPal",
  "paypal-emulator-signed": "Signed by PayPal Emulator's emulator",
  polled: "Fetched by polling",
  failed: "Signature failed",
  unverified: "Could not be verified",
};

/** The verdicts that make a delivery trustworthy (lib/webhook-policy.ts). */
const TRUSTED: Record<VerificationOutcome, boolean> = {
  verified: true,
  "paypal-emulator-signed": true,
  polled: true,
  failed: false,
  unverified: false,
};

export const FORWARD_POLICY_OUTCOMES = ["allowed", "refused"] as const;
export type ForwardPolicyOutcome = (typeof FORWARD_POLICY_OUTCOMES)[number];

export const FORWARD_POLICY_LABELS: Record<ForwardPolicyOutcome, string> = {
  allowed: "Allowed to forward",
  // "Default": the development bypass can still relay a refused delivery,
  // and that relay is counted under handler like any other attempt.
  refused: "Refused by the default forward policy",
};

export const HANDLER_OUTCOMES = [
  "2xx",
  "3xx",
  "4xx",
  "5xx",
  "no-answer",
] as const;
export type HandlerOutcome = (typeof HANDLER_OUTCOMES)[number];

export const HANDLER_LABELS: Record<HandlerOutcome, string> = {
  "2xx": "2xx",
  "3xx": "3xx",
  "4xx": "4xx",
  "5xx": "5xx",
  "no-answer": "No answer",
};

/**
 * The class of the handler's answer to one forward attempt. `null` is a
 * timeout or a connection that failed (ForwardAttempt in
 * lib/webhook-store.ts). A fetch response status is always 200 to 599, so
 * the last branch is exactly 5xx.
 */
export function handlerOutcome(status: number | null): HandlerOutcome {
  if (status === null) return "no-answer";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  return "5xx";
}

/**
 * Upper bounds of the latency histogram, in milliseconds. A call slower than
 * the last bound lands in "over"; the proxy gives up at 30 seconds
 * (UPSTREAM_TIMEOUT_MS in lib/paypal-http.ts), so "over" is rare by design.
 */
export const LATENCY_BOUNDS_MS = [
  10, 25, 50, 75, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000,
  5000, 7500, 10000, 15000, 20000, 30000,
] as const;

const OVER = "over";

/** The histogram bin a round trip falls in, as stored. */
export function latencyBin(durationMs: number): string {
  const bound = LATENCY_BOUNDS_MS.find((upper) => durationMs <= upper);
  return bound === undefined ? OVER : String(bound);
}

export type HealthMetric =
  "api" | "api-latency" | "verification" | "forward-policy" | "handler";

/** One increment of one bucket. */
export interface HealthSample {
  metric: HealthMetric;
  outcome: string;
  /** ISO instant the sample belongs to; the store floors it to a bucket. */
  at: string;
}

/**
 * What one proxied call adds. `targetMs` is the target's round trip when the
 * proxy made one and got an answer, and absent otherwise.
 */
export function apiHealthSamples(call: {
  at: string;
  status: number;
  responseBody: string;
  targetMs?: number;
}): HealthSample[] {
  const samples: HealthSample[] = [
    {
      metric: "api",
      outcome: callOutcome(call.status, call.responseBody),
      at: call.at,
    },
  ];
  if (call.targetMs !== undefined) {
    samples.push({
      metric: "api-latency",
      outcome: latencyBin(call.targetMs),
      at: call.at,
    });
  }
  return samples;
}

/**
 * What a delivery's settled verdict adds: its verification, and whether the
 * default policy let it through. Nothing while it is still held.
 */
export function deliveryHealthSamples(delivery: {
  verification: EventVerification;
  blocked: boolean;
  receivedAt: string;
}): HealthSample[] {
  if (delivery.verification === "verification-pending") return [];
  return [
    {
      metric: "verification",
      outcome: delivery.verification,
      at: delivery.receivedAt,
    },
    {
      metric: "forward-policy",
      outcome: delivery.blocked ? "refused" : "allowed",
      at: delivery.receivedAt,
    },
  ];
}

/** What one forward attempt adds. */
export function attemptHealthSample(attempt: {
  status: number | null;
  timestamp: string;
}): HealthSample {
  return {
    metric: "handler",
    outcome: handlerOutcome(attempt.status),
    at: attempt.timestamp,
  };
}

// ─── Reading it back ─────────────────────────────────────────────────────────

/** Counts per outcome in the selected window and in the one before it. */
export interface WindowCounts {
  current: Record<string, number>;
  previous: Record<string, number>;
}

export interface HealthHistory {
  window: HealthWindow;
  ranges: { current: TimeRange; previous: TimeRange };
  metrics: Record<HealthMetric, WindowCounts>;
}

export function sumCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((total, count) => total + count, 0);
}

/**
 * Below this many samples in a window, a rate or a percentile is shown with
 * its count and is never compared: three calls, one of them failed, is not
 * a 33% failure rate worth calling a regression.
 */
export const MIN_HEALTH_SAMPLES = 20;

/** A rate has to move this many percentage points to count as a change. */
export const RATE_CHANGE_POINTS = 5;

/** p95 has to grow or shrink by this factor to count as a change. */
export const LATENCY_CHANGE_RATIO = 1.25;

export type Verdict = "insufficient" | "worse" | "better" | "steady";

export interface RateComparison {
  good: number;
  total: number;
  /** Whole percent; null with nothing to measure. */
  rate: number | null;
  previousGood: number;
  previousTotal: number;
  previousRate: number | null;
  verdict: Verdict;
}

/**
 * A share of good outcomes, compared with the window before. Higher is
 * better. The verdict is read off the counts, not the rounded percentages,
 * and in integers: as floats, 90 of 100 against 95 of 100 is a change of
 * 4.999… points, and a drop of exactly the threshold read as no change.
 */
export function compareRates(
  current: { good: number; total: number },
  previous: { good: number; total: number },
): RateComparison {
  const comparable =
    current.total >= MIN_HEALTH_SAMPLES && previous.total >= MIN_HEALTH_SAMPLES;
  let verdict: Verdict = "insufficient";
  if (comparable) {
    // (cg/ct - pg/pt) * 100 against ±RATE_CHANGE_POINTS, both sides
    // multiplied by ct * pt, which is positive here.
    const change =
      100 * (current.good * previous.total - previous.good * current.total);
    const threshold = RATE_CHANGE_POINTS * current.total * previous.total;
    verdict =
      change <= -threshold
        ? "worse"
        : change >= threshold
          ? "better"
          : "steady";
  }
  return {
    good: current.good,
    total: current.total,
    rate:
      current.total > 0
        ? Math.round((current.good / current.total) * 100)
        : null,
    previousGood: previous.good,
    previousTotal: previous.total,
    previousRate:
      previous.total > 0
        ? Math.round((previous.good / previous.total) * 100)
        : null,
    verdict,
  };
}

/** A percentile read from the histogram. `over` means past the last bound. */
export interface Percentile {
  ms: number;
  over: boolean;
}

/**
 * The q-th percentile of a stored histogram, interpolated linearly inside the
 * bin it falls in (the estimate Prometheus' histogram_quantile makes). Exact
 * to the bin, approximate within it: the page says so.
 */
export function latencyPercentile(
  histogram: Record<string, number>,
  q: number,
): Percentile | null {
  const total = sumCounts(histogram);
  if (total === 0) return null;
  const rank = q * total;
  let seen = 0;
  let lower = 0;
  for (const upper of LATENCY_BOUNDS_MS) {
    const count = histogram[String(upper)] ?? 0;
    if (count > 0 && seen + count >= rank) {
      const share = (rank - seen) / count;
      return { ms: Math.round(lower + (upper - lower) * share), over: false };
    }
    seen += count;
    lower = upper;
  }
  return { ms: lower, over: true };
}

export interface LatencyComparison {
  samples: number;
  p50: Percentile | null;
  p95: Percentile | null;
  previousSamples: number;
  previousP50: Percentile | null;
  previousP95: Percentile | null;
  /** Read off p95: "worse" is slower. */
  verdict: Verdict;
}

export function compareLatency(counts: WindowCounts): LatencyComparison {
  const samples = sumCounts(counts.current);
  const previousSamples = sumCounts(counts.previous);
  const p95 = latencyPercentile(counts.current, 0.95);
  const previousP95 = latencyPercentile(counts.previous, 0.95);
  let verdict: Verdict = "insufficient";
  if (
    samples >= MIN_HEALTH_SAMPLES &&
    previousSamples >= MIN_HEALTH_SAMPLES &&
    p95 &&
    previousP95
  ) {
    // A floor of 1ms keeps a zero-latency window from dividing by zero.
    const ratio = Math.max(p95.ms, 1) / Math.max(previousP95.ms, 1);
    verdict =
      ratio >= LATENCY_CHANGE_RATIO
        ? "worse"
        : ratio <= 1 / LATENCY_CHANGE_RATIO
          ? "better"
          : "steady";
  }
  return {
    samples,
    p50: latencyPercentile(counts.current, 0.5),
    p95,
    previousSamples,
    previousP50: latencyPercentile(counts.previous, 0.5),
    previousP95,
    verdict,
  };
}

/** API calls that succeeded, of every call counted. */
export function apiSuccess(counts: WindowCounts): RateComparison {
  return compareRates(
    { good: counts.current.success ?? 0, total: sumCounts(counts.current) },
    { good: counts.previous.success ?? 0, total: sumCounts(counts.previous) },
  );
}

/** Deliveries with a trustworthy verdict, of every settled delivery. */
export function trustedDeliveries(counts: WindowCounts): RateComparison {
  const trusted = (window: Record<string, number>) =>
    VERIFICATION_OUTCOMES.filter((outcome) => TRUSTED[outcome]).reduce(
      (total, outcome) => total + (window[outcome] ?? 0),
      0,
    );
  return compareRates(
    { good: trusted(counts.current), total: sumCounts(counts.current) },
    { good: trusted(counts.previous), total: sumCounts(counts.previous) },
  );
}

/**
 * Forward attempts the handler answered 2xx, of every attempt: the same
 * acceptance rule lib/webhook-health.ts applies, where an attempt that got no
 * answer is not an acceptance.
 */
export function handlerAcceptance(counts: WindowCounts): RateComparison {
  return compareRates(
    { good: counts.current["2xx"] ?? 0, total: sumCounts(counts.current) },
    { good: counts.previous["2xx"] ?? 0, total: sumCounts(counts.previous) },
  );
}

// ─── Links to the contributing rows ──────────────────────────────────────────

/**
 * Which recorded rows one counted outcome came from. The API Requests page
 * answers `api`; the Webhooks page answers the other three.
 */
export type HealthFilter =
  | { metric: "api"; outcome: ApiOutcome | "all"; range: TimeRange }
  | { metric: "verification"; outcome: VerificationOutcome; range: TimeRange }
  | {
      metric: "forward-policy";
      outcome: ForwardPolicyOutcome;
      range: TimeRange;
    }
  | { metric: "handler"; outcome: HandlerOutcome; range: TimeRange };

export type WebhookHealthFilter = Exclude<HealthFilter, { metric: "api" }>;

/** The query parameters a filtered list is addressed by. */
export function healthFilterParams(
  filter: HealthFilter,
): Record<string, string> {
  return {
    health: `${filter.metric}:${filter.outcome}`,
    from: filter.range.from,
    to: filter.range.to,
  };
}

export function healthFilterHref(filter: HealthFilter): string {
  const path =
    filter.metric === "api" ? "/dashboard/requests" : "/dashboard/webhooks";
  return `${path}?${new URLSearchParams(healthFilterParams(filter)).toString()}`;
}

/** An instant exactly as PayPal Emulator writes it, or null. */
function isoInstant(value: string | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso === value ? iso : null;
}

function oneOf<T extends string>(
  values: readonly T[],
  value: string,
): T | undefined {
  return values.find((candidate) => candidate === value);
}

/**
 * The filter a URL names, or null for anything that is not exactly one.
 * Everything here arrived in a query string, so an unknown metric, an
 * outcome that metric does not have, a timestamp in any other shape, or a
 * range that runs backwards is ignored rather than trusted.
 */
export function parseHealthFilter(params: {
  health?: string;
  from?: string;
  to?: string;
}): HealthFilter | null {
  const from = isoInstant(params.from);
  const to = isoInstant(params.to);
  if (!params.health || !from || !to || from >= to) return null;
  const range = { from, to };
  const split = params.health.indexOf(":");
  if (split < 0) return null;
  const metric = params.health.slice(0, split);
  const value = params.health.slice(split + 1);
  switch (metric) {
    case "api": {
      const outcome = value === "all" ? "all" : oneOf(API_OUTCOMES, value);
      return outcome ? { metric, outcome, range } : null;
    }
    case "verification": {
      const outcome = oneOf(VERIFICATION_OUTCOMES, value);
      return outcome ? { metric, outcome, range } : null;
    }
    case "forward-policy": {
      const outcome = oneOf(FORWARD_POLICY_OUTCOMES, value);
      return outcome ? { metric, outcome, range } : null;
    }
    case "handler": {
      const outcome = oneOf(HANDLER_OUTCOMES, value);
      return outcome ? { metric, outcome, range } : null;
    }
    default:
      return null;
  }
}

/** "Not found" | "5xx answers from your handler", for a filtered list header. */
export function healthFilterLabel(filter: HealthFilter): string {
  switch (filter.metric) {
    case "api":
      return filter.outcome === "all"
        ? "Every call"
        : API_OUTCOME_LABELS[filter.outcome];
    case "verification":
      return VERIFICATION_LABELS[filter.outcome];
    case "forward-policy":
      return FORWARD_POLICY_LABELS[filter.outcome];
    case "handler":
      return filter.outcome === "no-answer"
        ? "Forward attempts your handler did not answer"
        : `Forward attempts your handler answered ${HANDLER_LABELS[filter.outcome]}`;
  }
}
