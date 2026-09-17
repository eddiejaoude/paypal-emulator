import type { HealthCheck, HealthStatus } from "@/types";

/** The aggregate status shown by both the Health page and its navigation row. */
export type HealthOverallStatus = HealthStatus | "unknown";

export interface HealthSummary {
  pass: number;
  warn: number;
  fail: number;
  /** Unknown means no check result exists, never that zero checks failed. */
  overallStatus: HealthOverallStatus;
}

/**
 * Reduce the checks once. Empty input is unknown rather than healthy: no result
 * cannot honestly make the same claim as a completed set of passing checks.
 */
export function summarizeHealthChecks(
  checks: readonly Pick<HealthCheck, "status">[],
): HealthSummary {
  let pass = 0;
  let warn = 0;
  let fail = 0;

  for (const check of checks) {
    if (check.status === "pass") pass += 1;
    else if (check.status === "warn") warn += 1;
    else fail += 1;
  }

  return {
    pass,
    warn,
    fail,
    overallStatus:
      checks.length === 0
        ? "unknown"
        : fail > 0
          ? "fail"
          : warn > 0
            ? "warn"
            : "pass",
  };
}

/** Complete status sentence for assistive text and the badge tooltip. */
export function healthSummaryText(summary: HealthSummary): string {
  if (summary.overallStatus === "unknown") return "Health status unavailable";
  return `${summary.pass} passing, ${summary.warn} warnings, ${summary.fail} failing`;
}

/** Compact visible label that fits beside Health in the 14rem rail. */
export function healthBadgeLabel(summary: HealthSummary): string {
  switch (summary.overallStatus) {
    case "fail":
      return `${summary.fail} fail`;
    case "warn":
      return `${summary.warn} warn`;
    case "pass":
      return `${summary.pass} pass`;
    case "unknown":
      return "Unknown";
  }
}

/** Validate the browser boundary and reject counts that contradict the verdict. */
export function isHealthSummary(value: unknown): value is HealthSummary {
  if (typeof value !== "object" || value === null) return false;

  const candidate = value as Record<string, unknown>;
  if (
    !Number.isInteger(candidate.pass) ||
    Number(candidate.pass) < 0 ||
    !Number.isInteger(candidate.warn) ||
    Number(candidate.warn) < 0 ||
    !Number.isInteger(candidate.fail) ||
    Number(candidate.fail) < 0
  ) {
    return false;
  }

  const pass = Number(candidate.pass);
  const warn = Number(candidate.warn);
  const fail = Number(candidate.fail);
  const expected: HealthOverallStatus =
    pass + warn + fail === 0
      ? "unknown"
      : fail > 0
        ? "fail"
        : warn > 0
          ? "warn"
          : "pass";

  return candidate.overallStatus === expected;
}
