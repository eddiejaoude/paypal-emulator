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
              // @/lib/mcp/* siblings, plus lib/sync-data-types — a proven pure
              // leaf (a string tuple + its derived type, zero `@/` imports) the
              // registry shares with lib/sync-store so the `sync` tool's enum
              // can't drift from the store's SyncDataType union.
              regex: "^@/(?!lib/(mcp(/|$)|sync-data-types$))",
              allowTypeImports: true,
              message:
                "Static @/ imports are banned in the pure lib/mcp modules (only @/lib/mcp/* is allowed) — lazy-import via `await import(...)` so the tool registry stays loadable without a database or Next server.",
            },
          ],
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
  ]),
]);

export default eslintConfig;
