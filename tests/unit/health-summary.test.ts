import { describe, expect, it } from "vitest";
import {
  healthBadgeLabel,
  healthSummaryText,
  isHealthSummary,
  summarizeHealthChecks,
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
    expect(healthSummaryText(summary)).toBe("3 passing, 0 warnings, 0 failing");
  });

  it("shows warnings only when no check fails", () => {
    const summary = summarizeHealthChecks(checks("pass", "warn", "pass"));

    expect(summary.overallStatus).toBe("warn");
    expect(healthBadgeLabel(summary)).toBe("1 warn");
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
    expect(healthSummaryText(summary)).toBe("Health status unavailable");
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

  it("rejects malformed counts and a verdict that contradicts them", () => {
    expect(
      isHealthSummary({ pass: 7, warn: 0, fail: 1, overallStatus: "pass" }),
    ).toBe(false);
    expect(
      isHealthSummary({ pass: -1, warn: 0, fail: 0, overallStatus: "pass" }),
    ).toBe(false);
    expect(isHealthSummary(null)).toBe(false);
  });
});
