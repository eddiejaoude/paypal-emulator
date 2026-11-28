import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import type { CoverageReportOptions } from "vitest-monocart-coverage";
import {
  enforceUnitFloor,
  isMeasuredEntry,
  isMeasuredSource,
  parseLcov,
  linesPct,
} from "./scripts/coverage-common.mjs";
import floors from "./coverage-floors.json" with { type: "json" };

/**
 * Coverage is opt-in through COVERAGE=1, mirroring the e2e half
 * (`test:e2e:coverage` already keys off the same variable). The `test:unit`
 * npm script sets it, so every path that is meant to measure still does:
 * `npm run test:unit`, `.husky/pre-commit`, and `.husky/pre-push` step 6
 * (`npm run test:unit -- --allowOnly=false` — npm appends the flag to the
 * script's own command, so the assignment stays in front of `vitest`). Those
 * write the full `coverage/unit` and enforce the unit floor in `onEnd` below.
 *
 * What it buys: a scoped `npx vitest run <file>` loads no provider, so it
 * neither cleans nor rewrites `coverage/unit`. Until now monocart rewrote
 * raw/ and lcov.info with a report of just the files you ran, and
 * `coverage:merge` trusts whatever is sitting in that directory — so a
 * hand-run gate merged a subset unit half against a full e2e one and printed
 * a percentage computed from the wrong population as a plausible number.
 * The denominator comes from the merge's disk walk, so the damage was a false
 * red and a bogus "bump the floor" nudge rather than a false pass; a check
 * that answers confidently from the wrong data is the failure mode either way
 * (#231).
 *
 * Not fixed by a completeness check in the gate, deliberately: the merge's
 * `all` walk injects every source, including the large population only the
 * e2e half exercises, so comparing the unit half's key set against it fires
 * on a healthy run — and a gate that fires on correct runs is a gate people
 * delete.
 */
const coverageEnabled = process.env.COVERAGE === "1";

/**
 * A run with no coverage is a run with no unit floor: the floor is checked in
 * `onEnd` below, which is monocart's hook and never fires without a provider.
 * That is the point of the change — a scoped run should be fast and must not
 * touch the artefact — but it must not be SILENT, because the way this rots is
 * a script, or a future hook, invoking vitest directly and losing the floor
 * with no symptom at all (#231).
 *
 * So the notice reports what HAPPENED rather than predicting it from the
 * environment: `onEnd` records that the floor was compared, and a process-exit
 * handler speaks up when nothing did. Predicting from `coverageEnabled` would
 * print a lie whenever the CLI overrides the config — `vitest run --coverage
 * <file>` measures and checks the floor with COVERAGE unset — and a message
 * that can be false is exactly the kind of check this repo is trying to stop
 * shipping. It also covers the other direction (COVERAGE=1 with
 * `--coverage.enabled=false`), which no env test would.
 *
 * On stderr, so a run piping stdout into a machine-readable reporter still
 * shows it. Latched on the realm, not in module scope, because every load of
 * this config is a fresh module instance and one process can load it more
 * than once: once under Vitest 5 while both projects share the root's Vite
 * server (`sharedViteServer`), and three times when they do not, which is
 * what Vitest 4 always did (the root resolve plus each project; measured with
 * `--sharedViteServer=false`). A project that sets its own `plugins`,
 * `resolve` or `alias`, among others, stops sharing. Not armed inside a
 * worker: a test that imports this config
 * (tests/unit/contract-suite-isolation.test.ts) would otherwise arm a handler
 * in a process that generates no report and print the notice during a
 * perfectly healthy full run.
 *
 * Silent when the run already failed. Vitest cleans the report directory at
 * startup and skips report generation when a test fails, so a failing
 * `npm run test:unit` leaves coverage/unit holding nothing but its `.cache`
 * (measured, not assumed) — and a notice beside real failures is noise. A
 * failing suite has already told the developer everything, and
 * `coverage:merge` refuses a half with no dumps rather than reporting over the
 * survivor (scripts/coverage-merge.mjs).
 *
 * What it says is scoped to THIS run — no coverage, no floor, nothing written
 * — and never to the state of the directory. "coverage/unit still holds the
 * last full run's report" would be a prediction, and a false one after an
 * explicit `--coverage <file>` subset write or a failing full run. The rule
 * this message exists to serve applies to the message itself.
 */
const realm = globalThis as {
  __paypalEmulatorUnitFloorArmed?: boolean;
  __paypalEmulatorUnitFloorChecked?: boolean;
};

if (!realm.__paypalEmulatorUnitFloorArmed && !process.env.VITEST_WORKER_ID) {
  realm.__paypalEmulatorUnitFloorArmed = true;
  process.on("exit", (code) => {
    if (code !== 0 || realm.__paypalEmulatorUnitFloorChecked) return;
    console.warn(
      `\n[vitest] No coverage was generated, so the ${floors.unit.lines}% unit line floor ` +
        "was NOT checked by this run, and this run did not touch coverage/unit.\n" +
        "          Coverage is opt-in (COVERAGE=1). `npm run test:unit` sets it, " +
        "and its report is the one `npm run coverage:merge` reads.\n",
    );
  });
}

// Unit coverage measures the files the unit tests actually load. Never-loaded
// files are injected at 0% once, in the merged report (see scripts/coverage-common.mjs)
// — doing it here would corrupt the cross-suite merge.
const coverageReportOptions: CoverageReportOptions = {
  name: "PayPal Emulator unit coverage",
  outputDir: "coverage/unit",
  // Raw V8 for the cross-suite merge, lcov for the gate, text-summary for humans.
  reports: [
    ["raw", { outputDir: "raw" }],
    "lcovonly",
    "text-summary",
    "console-summary",
  ],
  // One rule, twice, because monocart applies each filter to different input:
  // sourceFilter to the sources a usable map unpacks, entryFilter to every
  // entry, including one whose map it discards and sourceFilter never sees
  // (isMeasuredEntry, #1002).
  entryFilter: isMeasuredEntry,
  sourceFilter: isMeasuredSource,
  clean: true,
  cleanCache: true,
  // The unit suite alone must not regress below its measured floor. The merged
  // (unit+e2e) floors are enforced by coverage-gate.mjs; this guards the fast
  // local / pre-commit run so a unit-coverage drop is caught before CI.
  onEnd: () => {
    // Reaching here means a report was written and the floor is about to be
    // compared, which is what the exit notice above asks about. Set before the
    // comparison so a FAILING floor still counts as a floor that ran.
    realm.__paypalEmulatorUnitFloorChecked = true;
    // Read the lcov we just wrote so the unit floor uses the exact same
    // line metric as the merged gate (coverage-gate.mjs) — monocart's own
    // summary counts physical V8 lines, which don't match lcov DA lines.
    // The refusal, the no-headroom line and the bump line are all decided in
    // enforceUnitFloor, against the same states the merged gate prints (#442).
    enforceUnitFloor(
      linesPct(parseLcov(readFileSync("coverage/unit/lcov.info", "utf8"))),
      floors.unit.lines,
    );
  },
};

export default defineConfig({
  test: {
    // Two projects, one coverage report. Coverage is configured here, at the
    // root, because a project-level provider would produce two unrelated
    // reports and two floors (#80).
    projects: [
      {
        // `extends: true` inherits the resolve aliases below, guards included.
        // It is Vitest 5's default for an inline project, and stays spelled
        // out because both projects depend on it: with `extends: false` the
        // "@/…" imports every test uses would not resolve in the project.
        extends: true,
        test: {
          name: "unit",
          // Unit tests only — the Playwright e2e suite owns e2e/.
          include: ["tests/unit/**/*.test.ts"],
          environment: "node",
          setupFiles: ["tests/setup.ts"],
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
          setupFiles: ["tests/setup.ts", "tests/component/setup.ts"],
        },
      },
    ],
    coverage: {
      enabled: coverageEnabled,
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
    // An array, not the object form, because the guard aliases are anchored:
    // broad package-prefix matches would send each guard's import of the real
    // implementation back into the guard.
    alias: [
      // Every database open through a public entrypoint that can reach a
      // local file, checked against the temp data dir the test file asked
      // for. The suite used to reach the developer's real .paypal-emulator whenever a
      // static import froze the path (#285). `/sqlite3` is in the list
      // because it is the entrypoint `.` and `/node` delegate a `file:` url
      // to: it opens the database through libSQL's native handle, which no
      // node:fs guard can see, so an import of it would have been the one
      // local open nothing checked. The remaining entrypoints (`/web`,
      // `/http`, `/ws`) speak to a server and cannot open a file at all.
      //
      // `import.meta.dirname`, not `__dirname`: this file is `.mts` so Vite
      // loads it as ESM, and Vite's `configLoader: 'native'` check reports
      // a CommonJS global in an ESM config (#1391).
      {
        find: /^@libsql\/client(?:\/(?:node|sqlite3))?$/,
        replacement: resolve(
          import.meta.dirname,
          "tests/stubs/libsql-guard.ts",
        ),
      },
      // And every resolution of the data directory itself, which is the half
      // the open-side guard cannot see: a test that only READS `state.json`
      // opens no database, and two unit files were renaming the developer's
      // real credential file aside on a green run (#285). Anchored so the
      // stub's own import of the real module is not sent back into the stub.
      {
        find: /^@\/lib\/env-flags$/,
        replacement: resolve(
          import.meta.dirname,
          "tests/stubs/env-flags-guard.ts",
        ),
      },
      // server-only throws outside a React Server context; unit tests run in
      // plain Node, so stub it out.
      {
        find: "server-only",
        replacement: resolve(import.meta.dirname, "tests/stubs/server-only.ts"),
      },
      { find: "@", replacement: resolve(import.meta.dirname) },
    ],
  },
});
