import { describe, expect, it } from "vitest";
import {
  healthBadgeLabel,
  healthStatusSentence,
  isHealthSummary,
  summarizeHealthChecks,
  HEALTH_UNAVAILABLE_SENTENCE,
} from "@/lib/health-summary";
import type { HealthStatus } from "@/types";

const checks = (...statuses: HealthStatus[]) =>
  statuses.map((status) => ({ status }));

describe("health summary", () => {
  it("reports an all-passing check set as healthy", () => {
    const summary = summarizeHealthChecks(checks("pass", "pass", "pass"));

    expect(summary).toEqual({
      pass: 3,
      warn: 0,
      fail: 0,
      overallStatus: "pass",
    });
    expect(healthBadgeLabel(summary)).toBe("3 pass");
    expect(healthStatusSentence(summary)).toBe(
      "Health status: 3 passing, 0 warnings, 0 failing",
    );
  });

  it("shows warnings only when no check fails, and says warning once", () => {
    const summary = summarizeHealthChecks(checks("pass", "warn", "pass"));

    expect(summary.overallStatus).toBe("warn");
    expect(healthBadgeLabel(summary)).toBe("1 warn");
    expect(healthStatusSentence(summary)).toBe(
      "Health status: 2 passing, 1 warning, 0 failing",
    );
  });

  it("says warnings for none and for more than one", () => {
    expect(healthStatusSentence(summarizeHealthChecks(checks("pass")))).toBe(
      "Health status: 1 passing, 0 warnings, 0 failing",
    );
    expect(
      healthStatusSentence(summarizeHealthChecks(checks("warn", "warn"))),
    ).toBe("Health status: 0 passing, 2 warnings, 0 failing");
  });

  it("gives a failure precedence over passing checks and warnings", () => {
    const summary = summarizeHealthChecks(
      checks("pass", "fail", "warn", "pass"),
    );

    expect(summary).toEqual({
      pass: 2,
      warn: 1,
      fail: 1,
      overallStatus: "fail",
    });
    expect(healthBadgeLabel(summary)).toBe("1 fail");
  });

  it("treats an empty result as unavailable rather than healthy", () => {
    const summary = summarizeHealthChecks([]);

    expect(summary.overallStatus).toBe("unknown");
    expect(healthBadgeLabel(summary)).toBe("Unknown");
    expect(healthStatusSentence(summary)).toBe(HEALTH_UNAVAILABLE_SENTENCE);
  });
});

describe("health summary response validation", () => {
  it("accepts counts whose verdict follows failure and warning precedence", () => {
    expect(
      isHealthSummary({ pass: 7, warn: 0, fail: 1, overallStatus: "fail" }),
    ).toBe(true);
    expect(
      isHealthSummary({ pass: 7, warn: 1, fail: 0, overallStatus: "warn" }),
    ).toBe(true);
  });

  it.each([
    {
      boundary: "a verdict that contradicts the counts",
      value: { pass: 7, warn: 0, fail: 1, overallStatus: "pass" },
    },
    {
      boundary: "no checks at all reported as passing",
      value: { pass: 0, warn: 0, fail: 0, overallStatus: "pass" },
    },
    {
      boundary: "a negative count",
      value: { pass: -1, warn: 0, fail: 0, overallStatus: "pass" },
    },
    {
      boundary: "a fractional count",
      value: { pass: 1.5, warn: 0, fail: 0, overallStatus: "pass" },
    },
    {
      boundary: "a missing count",
      value: { pass: 7, fail: 0, overallStatus: "pass" },
    },
    { boundary: "null", value: null },
    { boundary: "a JSON string", value: "3 passing" },
  ])("rejects $boundary", ({ value }) => {
    expect(isHealthSummary(value)).toBe(false);
  });

  it("accepts no checks at all only as unknown", () => {
    // The rule that stops a server answering "nothing ran" from rendering a
    // green `0 pass` in the rail.
    expect(
      isHealthSummary({ pass: 0, warn: 0, fail: 0, overallStatus: "unknown" }),
    ).toBe(true);
  });
});
