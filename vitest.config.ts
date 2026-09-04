import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import type { CoverageReportOptions } from "monocart-coverage-reports";
import {
  isMeasuredSource,
  parseLcov,
  linesPct,
} from "./scripts/coverage-common.mjs";
import floors from "./coverage-floors.json" with { type: "json" };

// Unit coverage measures the files the unit tests actually load. Never-loaded
// files are injected at 0% once, in the merged report (see scripts/coverage-common.mjs)
// — doing it here would corrupt the cross-suite merge.
const coverageReportOptions: CoverageReportOptions = {
  name: "Studio unit coverage",
  outputDir: "coverage/unit",
  // Raw V8 for the cross-suite merge, lcov for the gate, text-summary for humans.
  reports: [
    ["raw", { outputDir: "raw" }],
    "lcovonly",
    "text-summary",
    "console-summary",
  ],
  sourceFilter: isMeasuredSource,
  clean: true,
  cleanCache: true,
  // The unit suite alone must not regress below its measured floor. The merged
  // (unit+e2e) floors are enforced by coverage-gate.mjs; this guards the fast
  // local / pre-commit run so a unit-coverage drop is caught before CI.
  onEnd: () => {
    // Read the lcov we just wrote so the unit floor uses the exact same
    // line metric as the merged gate (coverage-gate.mjs) — monocart's own
    // summary counts physical V8 lines, which don't match lcov DA lines.
    const floor = floors.unit.lines;
    const pct = linesPct(
      parseLcov(readFileSync("coverage/unit/lcov.info", "utf8")),
    );
    if (pct < floor) {
      // Thrown after the reports are written, so lcov/summary are still produced.
      console.error(
        `\n\u2717 Unit line coverage ${pct}% is below the floor ${floor}%.\n` +
          `  Add tests. Floors only ratchet up — never lower one.\n`,
      );
      process.exitCode = 1;
      throw new Error(`unit coverage ${pct}% < floor ${floor}%`);
    }
    if (pct > floor + 1) {
      console.log(
        `\n\u2191 Unit line coverage ${pct}% is >1 point above the floor ${floor}% — bump coverage-floors.json (unit.lines).\n`,
      );
    }
  },
};

export default defineConfig({
  test: {
    // Two projects, one coverage report. Coverage is configured here, at the
    // root, because a project-level provider would produce two unrelated
    // reports and two floors (#80).
    projects: [
      {
        // `extends: true` inherits the resolve aliases below; without it the
        // "@/…" imports every test uses would not resolve in the project.
        extends: true,
        test: {
          name: "unit",
          // Unit tests only — the Playwright e2e suite owns e2e/.
          include: ["tests/unit/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        extends: true,
        test: {
          name: "component",
          // React component tests: .tsx, jsdom, testing-library. Kept in their
          // own directory (and their own project) because they need a DOM,
          // which the node project must NOT have — a lib module that reaches
          // for `document` has to fail in the unit suite, not silently work.
          include: ["tests/component/**/*.test.tsx"],
          environment: "jsdom",
          setupFiles: ["tests/component/setup.ts"],
        },
      },
    ],
    coverage: {
      enabled: true,
      provider: "custom",
      customProviderModule: "vitest-monocart-coverage",
      // Scope vitest's own pre-run clean to the unit dir; without this it wipes
      // the whole default `coverage/` reportsDirectory, deleting coverage/e2e
      // and coverage/merged when the unit suite runs after them locally.
      reportsDirectory: "coverage/unit",
      // monocart options are passed inline (not via a shared mcr.config.js) so
      // the unit report stays isolated from the e2e report's config.
      coverageReportOptions,
    } as never,
  },
  resolve: {
    alias: {
      // server-only throws outside a React Server context; unit tests run in
      // plain Node, so stub it out.
      "server-only": resolve(__dirname, "tests/stubs/server-only.ts"),
      "@": resolve(__dirname),
    },
  },
});
