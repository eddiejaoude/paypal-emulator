import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  test: {
    // Unit tests only — the Playwright e2e suite owns e2e/.
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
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
