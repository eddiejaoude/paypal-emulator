/**
 * The rules behind the Health page's behavior history (lib/health-history.ts,
 * #353), without a database: which bucket and window a sample belongs to,
 * which class an answer is, when a rate or a percentile is allowed to be
 * called a change, and which URLs are trusted as a filter.
 *
 * The failures these are shaped against: a window a bucket short or a bucket
 * long, so a call made a minute ago is missing from "Last hour"; a 2xx or a
 * 499 filed in the wrong class at the edge of a range; three calls with one
 * failure reported as a regression; and a hand-edited link answered as
 * though PayPal Emulator had written it.
 */
import { describe, expect, it } from "vitest";
import {
  apiHealthSamples,
  bucketStart,
  compareLatency,
  compareRates,
  deliveryHealthSamples,
  handlerOutcome,
  healthFilterHref,
  healthWindowRanges,
  HEALTH_BUCKET_MS,
  latencyBin,
  latencyPercentile,
  MIN_HEALTH_SAMPLES,
  parseHealthFilter,
} from "@/lib/health-history";

const NOW = Date.parse("2026-10-01T12:34:56.789Z");

describe("buckets and windows", () => {
  it("floors an instant to the start of its ten-minute bucket", () => {
    expect(bucketStart(NOW)).toBe("2026-10-01T12:30:00.000Z");
    expect(bucketStart(Date.parse("2026-10-01T12:30:00.000Z"))).toBe(
      "2026-10-01T12:30:00.000Z",
    );
    expect(bucketStart(Date.parse("2026-10-01T12:29:59.999Z"))).toBe(
      "2026-10-01T12:20:00.000Z",
    );
  });

  it("ends the window with the bucket now is in, and puts the previous one flush against it", () => {
    const { current, previous } = healthWindowRanges("1h", NOW);
    expect(current).toEqual({
      from: "2026-10-01T11:40:00.000Z",
      to: "2026-10-01T12:40:00.000Z",
    });
    expect(previous).toEqual({
      from: "2026-10-01T10:40:00.000Z",
      to: "2026-10-01T11:40:00.000Z",
    });
    // A call made this second is inside the current window.
    expect(bucketStart(NOW) >= current.from).toBe(true);
    expect(bucketStart(NOW) < current.to).toBe(true);
  });

  it("gives every window the same span as the one before it", () => {
    for (const window of ["1h", "24h", "7d"] as const) {
      const { current, previous } = healthWindowRanges(window, NOW);
      const span = (range: { from: string; to: string }) =>
        Date.parse(range.to) - Date.parse(range.from);
      expect(span(current)).toBe(span(previous));
      expect(span(current) % HEALTH_BUCKET_MS).toBe(0);
    }
  });
});

describe("classes", () => {
  it.each([
    [null, "no-answer"],
    [200, "2xx"],
    [299, "2xx"],
    [300, "3xx"],
    [399, "3xx"],
    [400, "4xx"],
    [499, "4xx"],
    [500, "5xx"],
    [599, "5xx"],
  ] as const)("files a handler answer of %s as %s", (status, outcome) => {
    expect(handlerOutcome(status)).toBe(outcome);
  });

  it.each([
    [0, "10"],
    [10, "10"],
    [11, "25"],
    [30_000, "30000"],
    [30_001, "over"],
  ] as const)("puts a %sms round trip in the %s bin", (ms, bin) => {
    expect(latencyBin(ms)).toBe(bin);
  });

  it("classes a failed call the way the error inbox does, from its stored body", () => {
    const at = "2026-10-01T12:00:00.000Z";
    const outcome = (status: number, responseBody = "{}") =>
      apiHealthSamples({ at, status, responseBody })[0]?.outcome;
    expect(outcome(201)).toBe("success");
    expect(outcome(399)).toBe("success");
    expect(outcome(404)).toBe("not-found");
    expect(outcome(422, JSON.stringify({ name: "UNPROCESSABLE_ENTITY" }))).toBe(
      "validation",
    );
    expect(outcome(404, JSON.stringify({ name: "RATE_LIMIT_REACHED" }))).toBe(
      "rate-limit",
    );
    expect(outcome(503)).toBe("server");
    expect(outcome(0, "Target did not answer within 30s")).toBe("network");
  });

  it("adds a latency sample only for a call with a target round trip", () => {
    const at = "2026-10-01T12:00:00.000Z";
    expect(
      apiHealthSamples({ at, status: 200, responseBody: "{}" }).map(
        (sample) => sample.metric,
      ),
    ).toEqual(["api"]);
    expect(
      apiHealthSamples({ at, status: 200, responseBody: "{}", targetMs: 0 }),
    ).toContainEqual({ metric: "api-latency", outcome: "10", at });
  });

  it("counts nothing for a delivery still held, and a refusal as the policy's", () => {
    const receivedAt = "2026-10-01T12:00:00.000Z";
    expect(
      deliveryHealthSamples({
        verification: "verification-pending",
        blocked: true,
        receivedAt,
      }),
    ).toEqual([]);
    expect(
      deliveryHealthSamples({
        verification: "failed",
        blocked: true,
        receivedAt,
      }),
    ).toEqual([
      { metric: "verification", outcome: "failed", at: receivedAt },
      { metric: "forward-policy", outcome: "refused", at: receivedAt },
    ]);
  });
});

describe("comparisons", () => {
  const steady = { good: 95, total: 100 };

  it("will not compare a window holding fewer than the minimum samples", () => {
    const thin = {
      good: MIN_HEALTH_SAMPLES - 2,
      total: MIN_HEALTH_SAMPLES - 1,
    };
    expect(compareRates(thin, steady).verdict).toBe("insufficient");
    expect(compareRates(steady, thin).verdict).toBe("insufficient");
    // The rate is still stated, with its count, just never compared.
    expect(compareRates(thin, steady).rate).toBe(95);
    const enough = { good: MIN_HEALTH_SAMPLES, total: MIN_HEALTH_SAMPLES };
    expect(compareRates(enough, steady).verdict).not.toBe("insufficient");
  });

  it("calls a drop of five points worse and anything smaller steady", () => {
    expect(compareRates({ good: 90, total: 100 }, steady).verdict).toBe(
      "worse",
    );
    expect(compareRates({ good: 901, total: 1000 }, steady).verdict).toBe(
      "steady",
    );
    expect(compareRates({ good: 100, total: 100 }, steady).verdict).toBe(
      "better",
    );
  });

  it("has no rate at all for an empty window", () => {
    const empty = compareRates({ good: 0, total: 0 }, steady);
    expect(empty.rate).toBeNull();
    expect(empty.verdict).toBe("insufficient");
  });

  it("interpolates a percentile inside its bin and says when it is past the last", () => {
    expect(latencyPercentile({}, 0.5)).toBeNull();
    // Forty calls between 100 and 150ms: the median is halfway through.
    expect(latencyPercentile({ "150": 40 }, 0.5)).toEqual({
      ms: 125,
      over: false,
    });
    expect(latencyPercentile({ "10": 19, over: 1 }, 0.99)).toEqual({
      ms: 30_000,
      over: true,
    });
  });

  it("reads a change off p95 by the change ratio, both ways", () => {
    // p95 of forty calls in the 75 to 100ms bin is 99ms.
    const before = { "100": 40 };
    // 148ms is more than 1.25 times 99ms: slower.
    const slower = compareLatency({ current: { "150": 40 }, previous: before });
    expect(slower.p95).toEqual({ ms: 148, over: false });
    expect(slower.previousP95).toEqual({ ms: 99, over: false });
    expect(slower.verdict).toBe("worse");
    // 74ms is under 99ms divided by 1.25: faster.
    expect(
      compareLatency({ current: { "75": 40 }, previous: before }).verdict,
    ).toBe("better");
    expect(
      compareLatency({ current: { "100": 40 }, previous: before }).verdict,
    ).toBe("steady");
    expect(
      compareLatency({ current: { "150": 3 }, previous: before }).verdict,
    ).toBe("insufficient");
  });
});

describe("filters from a URL", () => {
  const range = {
    from: "2026-10-01T11:40:00.000Z",
    to: "2026-10-01T12:40:00.000Z",
  };

  it("reads back exactly the filter a link was written from", () => {
    const filter = { metric: "handler", outcome: "5xx", range } as const;
    const href = healthFilterHref(filter);
    expect(href.startsWith("/dashboard/webhooks?")).toBe(true);
    const params = Object.fromEntries(new URL(href, "http://x").searchParams);
    expect(parseHealthFilter(params)).toEqual(filter);
    expect(
      healthFilterHref({ metric: "api", outcome: "all", range }).startsWith(
        "/dashboard/requests?",
      ),
    ).toBe(true);
  });

  it.each([
    ["an unknown metric", { health: "billing:5xx", ...range }],
    [
      "an outcome the metric does not have",
      { health: "handler:404", ...range },
    ],
    ["a missing outcome", { health: "api", ...range }],
    [
      "a date in another shape",
      { health: "api:all", from: "2026-10-01", to: range.to },
    ],
    [
      "a range that runs backwards",
      { health: "api:all", from: range.to, to: range.from },
    ],
    ["an empty range", { health: "api:all", from: range.from, to: range.from }],
  ])("ignores %s", (_, params) => {
    expect(parseHealthFilter(params)).toBeNull();
  });
});
