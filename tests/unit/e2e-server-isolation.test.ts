import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { E2E_DATA_DIRS, E2E_DATA_ROOT } from "@/e2e/support/data-dirs.mjs";
import { checkResetTarget } from "@/e2e/support/reset-data-dir.mjs";
import config from "@/playwright.config";

/**
 * The isolation guarantees the e2e suite states, asserted against the config
 * that has to keep them (#229, #274).
 *
 * Two of them were false for a year and nothing noticed, because both are
 * claims about environment variables in a 600-line config:
 * `PAYPAL_EMULATOR_CATALOG_LOCKFILE` was set on no server, so every one of them
 * resolved the working tree's `paypal.catalog.lock.json`; and the `switch`
 * server had credentials with no `PAYPAL_EMULATOR_PAYPAL_API_BASE`, so it dialled
 * `api-m.sandbox.paypal.com` for real. A prose comment is what propagated the
 * first claim into `.env.example`.
 *
 * These are structural, so they cost no server and cannot rot: a 12th server
 * that forgets any of them fails here rather than on a developer's machine.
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
/**
 * The two support processes, named exactly. Everything else in `webServer` is
 * treated as a PayPal Emulator server and has to prove its isolation.
 *
 * An ALLOWLIST because the alternative is fail-open, twice over now: matching
 * `next start` would exclude an entry spelled `npm start` or
 * `node .next/standalone/server.js` from every check below, exactly as
 * matching on PAYPAL_EMULATOR_DATA_DIR excluded the entry that forgot it. An unknown
 * command must be caught by this test, not waved through by it.
 */
const SUPPORT_SCRIPTS = [
  "e2e/support/fake-paypal.mjs",
  "e2e/support/forward-sink.mjs",
];

const paypalEmulatorServers = servers.filter(
  (server) =>
    !SUPPORT_SCRIPTS.some((script) => server.command.includes(script)),
);

describe("e2e PayPal Emulator servers", () => {
  /**
   * The throwaway dir each server wipes on boot, taken from its own command.
   * That is the only definition of "its own dir" that cannot be out of step
   * with what the server actually uses.
   */
  function resetArgs(command: string): string[] | undefined {
    const call = /reset-data-dir\.mjs ([^&]+)/.exec(command)?.[1];
    return call?.trim().split(/\s+/);
  }

  it("are the 12 the config and CONTRIBUTING describe", () => {
    // A 13th is fine — but playwright.config.ts's header, CONTRIBUTING's e2e
    // paragraph, e2e/support/ports.ts's map and e2e/support/data-dirs.mjs
    // all count them, so adding one is a documentation change too.
    expect(paypalEmulatorServers).toHaveLength(12);
  });

  it("each wipe a distinct strict child of the one .paypal-emulator-e2e root", () => {
    // One child per server and no two the same, because two servers on one
    // directory share a database; and every one of them beneath .paypal-emulator-e2e,
    // because a 13th server that typed `.paypal-emulator-thirteen` would be back to
    // a root-level directory nothing lists (#830).
    const wiped = paypalEmulatorServers.map(
      (server) => resetArgs(server.command)?.[0] ?? "",
    );
    expect(new Set(wiped).size, wiped.join(", ")).toBe(
      paypalEmulatorServers.length,
    );
    expect([...wiped].sort()).toEqual(Object.values(E2E_DATA_DIRS).sort());
    for (const dir of wiped) {
      const [root, child, ...deeper] = dir.split("/");
      expect({ root, child, deeper }, dir).toEqual({
        root: E2E_DATA_ROOT,
        child: expect.stringMatching(/^[a-z][a-z-]*$/),
        deeper: [],
      });
    }
  });

  it("each wipe a directory the reset helper accepts", () => {
    // The helper refuses anything it was not assigned. A server whose command
    // named a directory it refuses would fail to boot rather than reset, so
    // the config and the guard are checked against each other here, where
    // it costs no server. Against an empty throwaway root, not the checkout:
    // the helper also lstats `.paypal-emulator-e2e` and the child, and this test is
    // about the config's twelve names, not about whatever this machine's
    // `.paypal-emulator-e2e` happens to be (a symlink to a RAM disk would fail it).
    // The on-disk refusals are tests/unit/e2e-reset-data-dir.test.ts's.
    const root = mkdtempSync(join(tmpdir(), "paypal-emulator-isolation-"));
    try {
      for (const server of paypalEmulatorServers) {
        const dir = resetArgs(server.command)?.[0];
        expect(checkResetTarget(dir, root), server.url).toEqual({
          ok: true,
          dir: resolve(root, dir ?? ""),
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("each run from the config's directory, where the wipe and the server agree on paths", () => {
    // The wipe resolves its directory against the repository, `next start`
    // resolves PAYPAL_EMULATOR_DATA_DIR against its working directory. They are the
    // same directory only while no entry sets `cwd` (Playwright's default is
    // the config file's directory, the repository root), so an entry that
    // set one would wipe one directory and boot on another.
    for (const server of paypalEmulatorServers) {
      expect(server.cwd, server.url).toBeUndefined();
    }
  });

  it("never declare live intent", () => {
    // One server used to: the live-refused project ran
    // PAYPAL_ENVIRONMENT=live to exercise the gates PayPal Emulator put in front of
    // it. Those gates are gone and the variable now refuses the boot
    // outright (lib/env-flags.ts), so an entry that reintroduced either
    // variable would not fail as "live mode misbehaved" — it would fail as a
    // webServer that never came up, with the reason buried in its log.
    for (const server of servers) {
      expect(
        server.env.PAYPAL_ENVIRONMENT,
        `${server.url} declares live intent`,
      ).not.toBe("live");
      expect(
        server.env.PAYPAL_EMULATOR_ALLOW_LIVE,
        `${server.url} sets PAYPAL_EMULATOR_ALLOW_LIVE`,
      ).toBeUndefined();
    }
  });

  it("blanks PAYPAL_ENVIRONMENT on every PayPal Emulator server, rather than leaving it unset", () => {
    // Not because nothing reads it — the live-intent boot refusal in
    // lib/env-flags.ts does, and that is exactly the problem. The
    // requirement is NOT that the config leaves the variable out; that is
    // the bug. `npx next start` loads .env.local, and Next's loadEnvConfig
    // only fills variables that are ABSENT from process.env, so "unset
    // here" means "whatever the contributor has in .env.local". A
    // contributor whose file declares PAYPAL_ENVIRONMENT=live would have
    // every webServer in this config refuse to start, each one failing as a
    // server that never came up with the real reason buried in its log.
    // Only a value present and falsy shuts that door. (Credentials need no
    // entry of their own: they come from a stored profile in the data dir
    // the command wipes, and no environment variable can supply one.)
    for (const server of paypalEmulatorServers) {
      expect(
        server.env.PAYPAL_ENVIRONMENT,
        `${server.url} leaves PAYPAL_ENVIRONMENT to .env.local`,
      ).toBe("");
    }
    // The support scripts are plain node, not Next: they read no .env file
    // and not this variable, so for them the rule is the simple one — it is
    // never handed to them at all.
    for (const server of servers.filter(
      (s) => !paypalEmulatorServers.includes(s),
    )) {
      expect(
        server.env.PAYPAL_ENVIRONMENT,
        `${server.url} is handed PAYPAL_ENVIRONMENT`,
      ).toBeUndefined();
    }
  });

  // All three throwaway paths together: the data dir the command wipes, the
  // catalog source that was already isolated, and the lockfile beside it that
  // was not — which is the whole of #229's first half.
  it.each([
    "PAYPAL_EMULATOR_DATA_DIR",
    "PAYPAL_EMULATOR_CATALOG_FILE",
    "PAYPAL_EMULATOR_CATALOG_LOCKFILE",
  ])("each keep %s inside their own throwaway data dir", (variable) => {
    for (const server of paypalEmulatorServers) {
      const wiped = resetArgs(server.command)?.[0];
      expect(
        wiped,
        `${server.url}: no wiped data dir in its command`,
      ).toBeDefined();
      const value = server.env[variable];
      expect(
        value,
        `${server.url}: ${variable} must be set, or PayPal Emulator falls back to a path in the developer's tree`,
      ).toBeDefined();
      expect(
        value === wiped || value?.startsWith(`${wiped}/`),
        `${server.url}: ${variable} is ${value}, outside ${wiped}`,
      ).toBe(true);
    }
  });

  it("never let a credentialed server resolve the real PayPal API", () => {
    // lib/env.ts resolves api-m.sandbox.paypal.com for any non-offline server
    // that can authenticate, unless PAYPAL_EMULATOR_PAYPAL_API_BASE says otherwise,
    // and it accepts nothing but a loopback host. So "has a seeded profile"
    // must imply "has a loopback base": that is the check the switch server
    // escaped. The pair is read off the seeding command now, because that is
    // where a credential is given to a server (e2e/support/reset-data-dir.mjs).
    const credentialed = paypalEmulatorServers.filter((server) => {
      const args = resetArgs(server.command)?.filter(
        (a) => !a.startsWith("--"),
      );
      return (args?.length ?? 0) >= 3;
    });
    expect(credentialed.length).toBeGreaterThan(0);
    for (const server of credentialed) {
      const base = server.env.PAYPAL_EMULATOR_PAYPAL_API_BASE ?? "";
      expect(
        base === "" ? "" : new URL(base).hostname,
        `${server.url} can authenticate, so its PayPal base must be loopback`,
      ).toMatch(/^(127\.0\.0\.1|localhost|\[::1\])$/);
    }
  });

  it("only leaves the first-run gate armed on the setup server", () => {
    // The gate fires when there are zero stored profiles AND no data source
    // chosen AND nothing pinning offline. Any other server in that state
    // boots into the wizard and every spec on it fails on an unexpected
    // redirect, so this is the check that keeps a new entry honest.
    const armed = paypalEmulatorServers.filter((server) => {
      const args = resetArgs(server.command)?.filter(
        (a) => !a.startsWith("--"),
      );
      const seeded = (args?.length ?? 0) >= 3;
      return !seeded && server.env.PAYPAL_EMULATOR_OFFLINE !== "1";
    });
    expect(armed).toHaveLength(1);
    expect(armed[0]?.env.PAYPAL_EMULATOR_DATA_DIR).toBe(E2E_DATA_DIRS.setup);
  });
});
