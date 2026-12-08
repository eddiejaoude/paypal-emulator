import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // CommonJS scripts (e.g. postinstall) legitimately use `require()`.
  {
    files: ["**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  // A leading underscore marks a deliberately unused binding — mock function
  // signatures that document the real shape (see tests/unit/poller.test.ts),
  // required-but-ignored callback params, and destructuring rest patterns.
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
    },
  },
  // The unit suite reaches lib/env-flags through a GUARD, aliased in
  // vitest.config.mts by the exact specifier `@/lib/env-flags`: it is what
  // refuses a `dataDir()` outside the throwaway directory a test asked for,
  // and so what turns a forgotten `tempDataDir()` into a named failure
  // instead of a read of the developer's real `.paypal-emulator` (#285, #286).
  //
  // A relative import of the same module resolves straight past the alias.
  // Nothing does that today, and this is why it stays that way: the symptom
  // would be silence, which is the one thing that guard exists to remove.
  // Found in review of #305.
  {
    files: [
      "lib/**/*.{ts,tsx}",
      "app/**/*.{ts,tsx}",
      "components/**/*.{ts,tsx}",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^\\.{1,2}/(.*/)?env-flags$",
              allowTypeImports: true,
              message:
                "Import lib/env-flags as `@/lib/env-flags`: the unit suite aliases that exact specifier to the data-dir guard, and a relative path bypasses it silently.",
            },
          ],
        },
      ],
    },
  },
  // The MCP tool registry MUST stay free of heavy/app imports so the unit
  // tests can load it without a database or Next server. Handlers reach their
  // dependencies via `await import(...)` (dynamic imports are not restricted);
  // a STATIC import of these modules is the mistake this guards against.
  // Scoped to the pure modules the tests import — NOT lib/mcp/enabled.ts,
  // which is the flag reader and legitimately imports state-store.
  {
    files: ["lib/mcp/tools.ts", "lib/mcp/server.ts", "lib/mcp/validate.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // Allowlist, not denylist: a denylist of "heavy" modules is
              // trivially bypassed transitively (e.g. @/lib/env pulls
              // state-store, @/lib/tunnel-webhook pulls paypal-api). The only
              // legitimate STATIC imports here are the sibling pure modules;
              // everything else must go through `await import(...)`. A regex
              // (not a glob group) because gitignore-style `!` negations
              // cannot re-include children of a blanket-excluded directory.
              // @/lib/mcp/* siblings, plus four proven pure leaves (zero
              // runtime `@/` imports): lib/sync-data-types, a string tuple +
              // its derived type the registry shares with lib/sync-store so
              // the `sync` tool's enum can't drift from the store's
              // SyncDataType union; lib/money, whose CURRENCY_CODE the tools
              // enforce and advertise so they can't drift from the rest of
              // PayPal Emulator (#545); lib/data-reset, whose seed enum and
              // reset wording the reset_data tool shares with the reset route
              // and the Settings card (#1258); and lib/mock-fire, whose
              // delivery modes and resource kinds fire_mock_webhook
              // advertises and the Test Lab action and lib/webhook-fire read
              // (#1263). Plus package.json, which is data, whose `version`
              // the server reports as serverInfo.version so it can't drift
              // from the release (#1361).
              regex:
                "^@/(?!lib/(mcp(/|$)|sync-data-types$|money$|data-reset$|mock-fire$)|package\\.json$)",
              allowTypeImports: true,
              message:
                "Static @/ imports are banned in the pure lib/mcp modules (only @/lib/mcp/*, @/lib/sync-data-types, @/lib/money, @/lib/data-reset, @/lib/mock-fire and @/package.json are allowed). Lazy-import via `await import(...)` so the tool registry stays loadable without a database or Next server.",
            },
          ],
        },
      ],
    },
  },
  // A click, tap or keypress that soft-navigates moves the URL only once the
  // router has the target's RSC payload, a server round trip that
  // `expect(page).toHaveURL` holds to the 5s meant for DOM state; under a
  // loaded full gate that lost (#816). The wait for it is
  // `waitForSoftNavigation` in e2e/support/navigation.ts, and a URL change
  // that never leaves the document says so with `expectSameDocumentURL`
  // there, so this shape has no legitimate use left (#930).
  {
    files: ["e2e/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ExpressionStatement[expression.argument.callee.property.name=/^(click|tap|press)$/] + ExpressionStatement[expression.argument.callee.property.name='toHaveURL']",
          message:
            "A URL asserted straight after a click, tap or press waits on a navigation with the 5s expect budget. Use waitForSoftNavigation (e2e/support/navigation.ts), or expectSameDocumentURL when the URL never leaves the document, including when it must not move at all (#930).",
        },
      ],
    },
  },
  // Node's console reads the first argument as a `util.format` string, so a
  // `%s` in a path, name or id interpolated there consumes the error passed
  // after it, and the terminal line splices the stack into the value (#1485).
  // `console.warn(...args)` hands its first element over as the format string
  // too. Only the formatting methods are matched: `table`, `dir` and `assert`
  // never read a format string from their first argument.
  // A multi-argument call starts with a string literal, `"%s"` when the
  // message is built from values, so a value is only ever an argument.
  {
    files: ["{app,lib}/**/*.{ts,tsx,mjs}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='console'][callee.property.name=/^(log|info|warn|error|debug|trace)$/]:matches([arguments.length>1]:not([arguments.0.type='Literal']), [arguments.0.type='SpreadElement'])",
          message:
            'Start a multi-argument console call with a string literal, "%s" when the message is built from values, so a value in the message is never read as a format directive (#1485).',
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Generated coverage reports (monocart HTML app bundles) — not our source.
    "coverage/**",
    ".coverage/**",
    // Playwright's own output. Step 12 of the pre-push gate writes it and
    // step 3 of the NEXT run linted it: the HTML reporter ships a bundled
    // trace viewer, which is 257 eslint errors of somebody else's minified
    // JavaScript and a gate that fails on its second consecutive run (#245).
    // Both directories are gitignored, so nothing here is ours to lint.
    "playwright-report/**",
    "test-results/**",
    // The example apps are independent projects with their own lint configs.
    "examples/nextjs-checkout/**",
    "examples/nextjs-login/**",
    "examples/nextjs-subscriptions/**",
    // PayPal's v6 sample pages, copied for e2e/sdk-shim.spec.ts with only the
    // SDK script src changed and a comment saying so (#620, #1424): PayPal's
    // code, held to PayPal's own lint, not ours.
    "e2e/fixtures/paypal-v6-sample/**",
  ]),
]);

export default eslintConfig;
