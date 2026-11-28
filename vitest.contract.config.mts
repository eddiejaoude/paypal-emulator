import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

/**
 * The opt-in PayPal sandbox contract suite — `npm run test:contract`.
 *
 * Its own config file, not a third project in vitest.config.mts, for three
 * reasons:
 *
 *   • `npm run test:unit` and the pre-commit hook run `COVERAGE=1 vitest run`,
 *     which executes EVERY project in the default config. A contract project
 *     there would put a network suite (and a credential read) in the offline
 *     path, which is the one thing this suite must never be in.
 *   • under that flag the default config enables V8 coverage and enforces a
 *     line floor; the contract suite loads a slice of the app on purpose and
 *     would drag that number around for reasons that have nothing to do with
 *     test coverage.
 *   • the file glob is `*.contract.ts`, so even a `vitest run tests/` typed by
 *     hand cannot pick these up: the unit project matches `*.test.ts` under
 *     tests/unit and the component project `*.test.tsx` under
 *     tests/component. tests/unit/contract-suite-isolation.test.ts asserts
 *     that separation, in both directions, against these two files.
 *
 * Sequential, single-threaded, no retries: the scenarios share state on a real
 * PayPal account (a plan needs its product, a subscription needs its plan) and
 * a retried create against sandbox is a duplicate resource, not a second
 * chance.
 */
export default defineConfig({
  test: {
    name: "contract",
    include: ["tests/contract/**/*.contract.ts"],
    environment: "node",
    globalSetup: ["tests/contract/global-setup.ts"],
    // PayPal's sandbox is slow, and a scenario is a chain of round trips.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    retry: 0,
    // With no reporters set, Vitest 5 picks the `minimal` reporter when it
    // detects an AI coding agent, and that one prints console output from
    // FAILING tests only, while everything this suite RECORDS rather than
    // fails — a `knownDrift` entry, a `sandboxOnly` skip, a cleanup that could
    // not undo itself — is a console.warn from a passing one. Naming the
    // verbose reporter keeps a recorded difference on screen whoever runs the
    // suite, on exactly the run where it matters: the green one.
    //
    // Beside it, the run's own record: tests/contract/support/report.ts
    // writes contract-report.txt from these same task results, so a GREEN
    // run keeps its evidence too (#283). A module path rather than an
    // imported instance, because this config is also imported by the offline
    // unit suite (tests/unit/contract-suite-isolation.test.ts) and a reporter
    // that loaded there would be a writer loaded into the one place it must
    // never run.
    reporters: [
      "verbose",
      resolve(import.meta.dirname, "tests/contract/support/report.ts"),
    ],
    // One worker, one file at a time: Vitest's top-level pool options.
    fileParallelism: false,
    maxWorkers: 1,
    // The same process-wide policy the offline projects run under
    // (tests/setup.ts): the quarantined `PAYPAL_EMULATOR_DATA_DIR`, the node:fs guard
    // over the repository's real `.paypal-emulator`, and the child-process guard.
    //
    // This runner needs it MORE than they do, not less: it is the only suite
    // that carries real sandbox credentials, and `state.json` in the real
    // data directory holds credential profiles in plaintext, which
    // `readState()` renames aside when it cannot parse one. The suite's own
    // `tempDataDir("contract", …)` call pointed it somewhere safe by
    // convention; nothing enforced that, so a second contract file, or a
    // helper reaching a store before that call, resolved the real directory
    // and no guard said a word (#304).
    setupFiles: ["tests/setup.ts"],
  },
  resolve: {
    // An array, not the object form, and the guard entries are the ones from
    // vitest.config.mts: they are anchored regexes, because a broad
    // package-prefix match would send each guard's own import of the real
    // implementation back into the guard. Keep the two lists identical;
    // tests/unit/contract-suite-isolation.test.ts fails when they drift, and
    // tests/contract/data-dir-guards.contract.ts fails when one of them is
    // wired but inert.
    alias: [
      // Every database open through an entrypoint that can reach a local
      // file, checked against the temp data dir the test file asked for.
      {
        find: /^@libsql\/client(?:\/(?:node|sqlite3))?$/,
        replacement: resolve(
          import.meta.dirname,
          "tests/stubs/libsql-guard.ts",
        ),
      },
      // And the resolution of the data directory itself, which is the half
      // the open-side guard cannot see: a `state.json` read opens no
      // database.
      {
        find: /^@\/lib\/env-flags$/,
        replacement: resolve(
          import.meta.dirname,
          "tests/stubs/env-flags-guard.ts",
        ),
      },
      // server-only throws outside a React Server context; the emulator
      // surface is PayPal Emulator's own route, loaded here in plain Node.
      {
        find: "server-only",
        replacement: resolve(import.meta.dirname, "tests/stubs/server-only.ts"),
      },
      { find: "@", replacement: resolve(import.meta.dirname) },
    ],
  },
});
