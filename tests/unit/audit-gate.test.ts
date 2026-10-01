/**
 * Tests for the production `npm audit` gate (`npm run audit:prod`).
 *
 * The whole point of the gate is which advisories stop a merge: one that
 * `npm audit fix` clears today must fail the run, and one upstream has not
 * patched yet must not — otherwise an advisory nobody in this repo can act on
 * blocks every unrelated PR.
 */
import { describe, expect, it } from "vitest";
import {
  BLOCKING_SEVERITY,
  classifyAdvisories,
  summarize,
  unavailableReason,
} from "../../scripts/audit-gate.mjs";
import { at } from "../support/at";

/** A slice of `npm audit --json`, one entry per package. */
const report = (
  vulnerabilities: Record<
    string,
    { severity: string; fixAvailable: unknown; range?: string }
  >,
) => ({
  vulnerabilities: Object.fromEntries(
    Object.entries(vulnerabilities).map(([name, v]) => [
      name,
      { name, range: "<1.2.3", ...v },
    ]),
  ),
});

describe("audit gate classification", () => {
  it("blocks a fixable high advisory", () => {
    const { blocking, reported } = classifyAdvisories(
      report({ tar: { severity: "high", fixAvailable: true } }),
    );
    expect(blocking.map((a) => a.name)).toEqual(["tar"]);
    expect(reported).toEqual([]);
  });

  it("only reports a high advisory with no published fix", () => {
    const { blocking, reported } = classifyAdvisories(
      report({ tar: { severity: "critical", fixAvailable: false } }),
    );
    expect(blocking).toEqual([]);
    expect(reported[0]).toMatchObject({
      name: "tar",
      fix: false,
      fixHint: "no fix published",
    });
    expect(at(reported, 0).why).toMatch(/no published fix for tar/);
  });

  it("only reports advisories below the blocking severity, fixable or not", () => {
    const { blocking, reported } = classifyAdvisories(
      report({
        a: { severity: "moderate", fixAvailable: true },
        b: { severity: "low", fixAvailable: false },
      }),
    );
    expect(blocking).toEqual([]);
    expect(reported.map((a) => a.name)).toEqual(["a", "b"]);
  });

  it("names the bump npm suggests, flagging semver-major ones", () => {
    const { blocking } = classifyAdvisories(
      report({
        next: {
          severity: "high",
          fixAvailable: {
            name: "next",
            version: "17.0.0",
            isSemVerMajor: true,
          },
        },
      }),
    );
    expect(at(blocking, 0).fixHint).toBe("next@17.0.0 (semver-major)");
  });

  it("treats an unknown severity as worse than the threshold", () => {
    const { blocking } = classifyAdvisories(
      report({ mystery: { severity: "banana", fixAvailable: true } }),
    );
    expect(blocking.map((a) => a.name)).toEqual(["mystery"]);
  });

  it("sorts worst first and handles an empty report", () => {
    const { reported } = classifyAdvisories(
      report({
        low: { severity: "low", fixAvailable: false },
        crit: { severity: "critical", fixAvailable: false },
        mod: { severity: "moderate", fixAvailable: false },
      }),
    );
    expect(reported.map((a) => a.severity)).toEqual([
      "critical",
      "moderate",
      "low",
    ]);
    expect(classifyAdvisories({})).toEqual({ blocking: [], reported: [] });
  });

  it("blocks at high and above", () => {
    expect(BLOCKING_SEVERITY).toBe("high");
  });
});

describe("audit gate step summary (#460)", () => {
  // Built directly rather than through `report`, which fills in a range.
  const summary = summarize(
    classifyAdvisories({
      vulnerabilities: {
        ranged: {
          name: "ranged",
          severity: "high",
          fixAvailable: true,
          range: "<1.2.3",
        },
        absent: { name: "absent", severity: "high", fixAvailable: true },
        narrowed: {
          name: "narrowed",
          severity: "low",
          fixAvailable: false,
          range: "",
        },
        // simplifyRange joins alternatives with ` || `.
        alternatives: {
          name: "alternatives",
          severity: "moderate",
          fixAvailable: true,
          range: "<=4.1.1 || 5.0.0 - 5.0.3",
        },
      },
    }),
  );

  /** The cells of the row for `name`, split on unescaped pipes as GFM does. */
  const cells = (name: string) =>
    summary
      .split("\n")
      .find((line) => line.startsWith(`| \`${name}\` |`))
      ?.split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((cell) => cell.trim());

  /** The Vulnerable range cell of the row for `name`. */
  const rangeCell = (name: string) => cells(name)?.[2];

  it("prints npm's range as it reports it", () => {
    expect(rangeCell("ranged")).toBe("<1.2.3");
  });

  it("names an empty range by its cause rather than printing a dash", () => {
    // No `range` field: the report did not say.
    expect(rangeCell("absent")).toBe("unknown");
    // "": npm narrowed the range over the published versions and none of
    // them fell inside it (semver's simplifyRange).
    expect(rangeCell("narrowed")).toBe("no published version");
  });

  it("escapes the pipes in an alternatives range so the row keeps its columns", () => {
    expect(cells("alternatives")).toEqual([
      "`alternatives`",
      "moderate",
      "<=4.1.1 \\|\\| 5.0.0 - 5.0.3",
      "npm audit fix",
    ]);
  });

  it("carries no em dash or en dash anywhere in the table", () => {
    expect(summary).toContain("| Vulnerable range |");
    expect(summary).not.toMatch(/[\u2014\u2013]/);
  });
});

describe("audit gate — unreachable advisory database", () => {
  it("reads npm's top-level message when error.summary is empty", () => {
    // Verbatim shape of the 503 this repo's CI hit on 2026-09-04.
    expect(
      unavailableReason({
        message:
          "503 Service Unavailable - POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk - Service Unavailable",
        error: { summary: "", detail: "" },
      }),
    ).toMatch(/503 Service Unavailable/);
  });

  it("prefers the summary, then the detail", () => {
    expect(unavailableReason({ error: { summary: "boom" } })).toBe("boom");
    expect(unavailableReason({ error: { summary: "", detail: "bang" } })).toBe(
      "bang",
    );
  });

  it("treats a missing report as unavailable and a clean report as usable", () => {
    expect(unavailableReason(null)).toMatch(/no JSON/);
    expect(unavailableReason({ vulnerabilities: {} })).toBeNull();
  });
});
