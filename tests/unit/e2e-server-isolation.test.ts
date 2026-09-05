import { describe, it, expect } from "vitest";
import config from "@/playwright.config";

/**
 * The two isolation guarantees the e2e suite states, asserted against the
 * config that has to keep them (#229).
 *
 * Both were false for a year and nothing noticed, because both are claims
 * about environment variables in a 600-line config: `STUDIO_CATALOG_LOCKFILE`
 * was set on no server, so every one of them resolved the working tree's
 * `paypal.catalog.lock.json`; and the `switch` server had credentials with no
 * `STUDIO_PAYPAL_API_BASE`, so it dialled `api-m.sandbox.paypal.com` for real.
 * A prose comment is what propagated the first claim into `.env.example`.
 *
 * These are structural, so they cost no server and cannot rot: a 13th server
 * that forgets either one fails here rather than on a developer's machine.
 * The behavioural half — that a whole run really does leave the tree alone —
 * is e2e/support/clean-tree-reporter.ts.
 */

const servers = (
  Array.isArray(config.webServer)
    ? config.webServer
    : config.webServer
      ? [config.webServer]
      : []
).map((server) => ({
  ...server,
  env: (server.env ?? {}) as Record<string, string>,
}));

/** The Studio servers: the support processes (fakes, sink) have no data dir. */
const studioServers = servers.filter((server) => server.env.STUDIO_DATA_DIR);

describe("e2e Studio servers", () => {
  it("are the 12 the config and README describe", () => {
    // A 13th is fine — but playwright.config.ts's header, README's e2e
    // paragraph and e2e/support/ports.ts's map all count them, so adding one
    // is a documentation change too.
    expect(studioServers).toHaveLength(12);
  });

  // Both catalog paths, together: the source file was isolated and the
  // lockfile beside it was not, which is the whole of #229's first half.
  it.each(["STUDIO_CATALOG_FILE", "STUDIO_CATALOG_LOCKFILE"])(
    "each keep %s inside their own throwaway data dir",
    (variable) => {
      for (const server of studioServers) {
        const dataDir = server.env.STUDIO_DATA_DIR;
        expect(
          server.env[variable],
          `${server.url}: ${variable} must be set, or lib/catalog resolves the committed file`,
        ).toBeDefined();
        expect(
          server.env[variable]?.startsWith(`${dataDir}/`),
          `${server.url}: ${variable} is ${server.env[variable]}, outside ${dataDir}`,
        ).toBe(true);
      }
    },
  );

  it("never let a credentialed server resolve the real PayPal API", () => {
    // lib/env.ts resolves api-m.sandbox.paypal.com for any non-offline server
    // with credentials unless STUDIO_PAYPAL_API_BASE says otherwise, and it
    // accepts nothing but a loopback host. So "has credentials" must imply
    // "has a loopback base": that is the check the switch server escaped.
    const credentialed = studioServers.filter(
      (server) => (server.env.PAYPAL_CLIENT_ID ?? "") !== "",
    );
    expect(credentialed.length).toBeGreaterThan(0);
    for (const server of credentialed) {
      const base = server.env.STUDIO_PAYPAL_API_BASE ?? "";
      expect(
        base === "" ? "" : new URL(base).hostname,
        `${server.url} has credentials, so its PayPal base must be loopback`,
      ).toMatch(/^(127\.0\.0\.1|localhost|\[::1\])$/);
    }
  });
});
