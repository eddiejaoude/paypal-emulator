/**
 * `PW_PR_EVIDENCE=1` is opt-in, and the failure that matters is the silent
 * one (#498). A mode that leaked into a normal run would record a video of
 * every test and freeze every server's clock, and nothing would fail: the
 * suite would just get slower and quietly stop testing time. A mode that
 * stopped pinning would still write images, and the pair would differ by a
 * timezone or a date instead of by the change.
 *
 * So both directions are asserted on the config Playwright actually loads,
 * re-imported under each value of the variable: what a project resolves for
 * each option is its own `use` over the top-level `use`, the precedence
 * Playwright applies. `captureEvidence` is held here too, for the refusals
 * that keep a pair from being misleading.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlaywrightTestConfig } from "@playwright/test";
import { E2E_DATA_DIRS } from "@/e2e/support/data-dirs.mjs";
import { webServersOf } from "@/e2e/support/server-selection";

const FLAG = "PW_PR_EVIDENCE";
const PHASE = "PW_PR_EVIDENCE_PHASE";

type Project = NonNullable<PlaywrightTestConfig["projects"]>[number];
type UseKey = keyof NonNullable<Project["use"]>;

/**
 * The config and the evidence module as a fresh import sees them under `flag`.
 * Dynamic, after resetModules, because the flag is read once at module load:
 * a static import would only ever see the environment the run started with.
 */
async function loadWith(flag: string | undefined) {
  vi.resetModules();
  vi.stubEnv(FLAG, flag);
  const { default: config } = await import("@/playwright.config");
  const evidence = await import("@/e2e/support/pr-evidence");
  return { config, evidence };
}

/** What `project` resolves for `key`: its own `use` first, then the config's. */
function resolved(config: PlaywrightTestConfig, project: Project, key: UseKey) {
  return project.use?.[key] ?? config.use?.[key];
}

/** Every PayPal Emulator server: the entries that carry a throwaway data dir. */
function paypalEmulatorServers(config: PlaywrightTestConfig) {
  return webServersOf(config).filter(
    (server) => server.env?.PAYPAL_EMULATOR_DATA_DIR,
  );
}

/** The parts of a config the mode must not move, in a comparable shape. */
function runShape(config: PlaywrightTestConfig) {
  return {
    retries: config.retries,
    workers: config.workers,
    reporter: config.reporter,
    projects: config.projects?.map((p) => ({
      name: p.name,
      retries: p.retries,
      testMatch: String(p.testMatch),
      testIgnore: String(p.testIgnore),
      baseURL: p.use?.baseURL,
    })),
    webServer: webServersOf(config).map((s) => [s.command, s.url]),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("PW_PR_EVIDENCE is opt-in", () => {
  // Unset is a normal run; so is every value that is not exactly "1", because
  // a mode that turned on for "0" or "false" would be on by accident.
  it.each([undefined, "", "0", "true", "yes", " 1"])(
    "%j leaves video off, the trace on first retry and every clock real",
    async (flag) => {
      const { config, evidence } = await loadWith(flag);
      expect(evidence.PR_EVIDENCE).toBe(false);
      for (const project of config.projects ?? []) {
        expect(
          resolved(config, project, "video"),
          project.name,
        ).toBeUndefined();
        expect(resolved(config, project, "trace"), project.name).toBe(
          "on-first-retry",
        );
      }
      for (const server of paypalEmulatorServers(config)) {
        // Only the visual server freezes its clock in a normal run; that pin
        // is its baselines' contract, not the mode's.
        const frozen =
          server.env?.PAYPAL_EMULATOR_DATA_DIR === E2E_DATA_DIRS.visual;
        expect(
          Boolean(server.env?.PAYPAL_EMULATOR_FROZEN_NOW),
          server.url,
        ).toBe(frozen);
      }
    },
  );

  it("is the same config for every value that is not 1", async () => {
    const { config: unset } = await loadWith(undefined);
    for (const flag of ["0", "true"]) {
      const { config } = await loadWith(flag);
      expect(config).toEqual(unset);
    }
  });
});

describe("PW_PR_EVIDENCE=1", () => {
  it("records a video and a trace on every project", async () => {
    const { config } = await loadWith("1");
    for (const project of config.projects ?? []) {
      expect(resolved(config, project, "trace"), project.name).toBe("on");
      expect(resolved(config, project, "video"), project.name).toEqual({
        mode: "on",
        size: resolved(config, project, "viewport"),
      });
    }
  });

  it("pins the viewport, color scheme, motion and timezone on every project", async () => {
    const { config: normal } = await loadWith(undefined);
    const { config, evidence } = await loadWith("1");
    for (const project of config.projects ?? []) {
      const before = normal.projects?.find((p) => p.name === project.name);
      // The device's own viewport, else the fallback, never null: a Pixel 7
      // stays a phone.
      expect(resolved(config, project, "viewport"), project.name).toEqual(
        before?.use?.viewport ?? evidence.EVIDENCE_VIEWPORT,
      );
      expect(resolved(config, project, "viewport"), project.name).toBeTruthy();
      expect(resolved(config, project, "colorScheme"), project.name).toBe(
        "dark",
      );
      expect(resolved(config, project, "reducedMotion"), project.name).toBe(
        "reduce",
      );
      expect(resolved(config, project, "timezoneId"), project.name).toBe("UTC");
    }
  });

  it("captures a project with no device viewport at the fallback size", async () => {
    const { evidence } = await loadWith("1");
    const use = evidence.evidenceUse({ baseURL: "http://127.0.0.1:1" });
    expect(use?.viewport).toEqual(evidence.EVIDENCE_VIEWPORT);
    expect(use?.video).toEqual({
      mode: "on",
      size: evidence.EVIDENCE_VIEWPORT,
    });
  });

  it("freezes every PayPal Emulator server at EVIDENCE_NOW in UTC, except the visual server's own pins", async () => {
    const { config, evidence } = await loadWith("1");
    const servers = paypalEmulatorServers(config);
    expect(servers.length).toBeGreaterThan(1);
    for (const server of servers) {
      const visual =
        server.env?.PAYPAL_EMULATOR_DATA_DIR === E2E_DATA_DIRS.visual;
      expect(server.env?.TZ, server.url).toBe("UTC");
      expect(server.env?.NODE_OPTIONS, server.url).toBe(
        "--require ./e2e/support/frozen-clock.cjs",
      );
      if (visual) {
        expect(server.env?.PAYPAL_EMULATOR_FROZEN_NOW).not.toBe(
          evidence.EVIDENCE_NOW,
        );
      } else {
        expect(server.env?.PAYPAL_EMULATOR_FROZEN_NOW, server.url).toBe(
          evidence.EVIDENCE_NOW,
        );
      }
    }
  });

  it("leaves retries, reporters, projects and servers as a normal run has them", async () => {
    const { config: normal } = await loadWith(undefined);
    const { config } = await loadWith("1");
    expect(runShape(config)).toEqual(runShape(normal));
  });
});

describe("captureEvidence", () => {
  /** A page whose screenshot records where it was asked to write, and nothing else. */
  function fakePage() {
    const paths: (string | undefined)[] = [];
    return {
      paths,
      screenshot: async (options?: { path?: string }) => {
        paths.push(options?.path);
        return Buffer.alloc(0);
      },
    };
  }

  it("writes pr-evidence/<phase>/<name>.png in evidence mode", async () => {
    vi.stubEnv(PHASE, "after");
    const { evidence } = await loadWith("1");
    const page = fakePage();
    const path = await evidence.captureEvidence(page, "dashboard-overview");
    expect(path.endsWith("/pr-evidence/after/dashboard-overview.png")).toBe(
      true,
    );
    expect(page.paths).toEqual([path]);
  });

  it("refuses outside evidence mode, before taking a screenshot", async () => {
    vi.stubEnv(PHASE, "before");
    const { evidence } = await loadWith(undefined);
    const page = fakePage();
    await expect(
      evidence.captureEvidence(page, "dashboard-overview"),
    ).rejects.toThrow(/needs PW_PR_EVIDENCE=1/);
    expect(page.paths).toEqual([]);
  });

  it.each([undefined, "", "Before", "during"])(
    "refuses phase %j, which would write both halves to one place",
    async (phase) => {
      vi.stubEnv(PHASE, phase);
      const { evidence } = await loadWith("1");
      await expect(
        evidence.captureEvidence(fakePage(), "dashboard-overview"),
      ).rejects.toThrow(/needs PW_PR_EVIDENCE_PHASE=before/);
    },
  );

  it.each([
    "",
    "Dashboard-overview",
    "dashboard overview",
    "../escape",
    "a/b",
    "trailing-",
  ])("refuses the name %j", async (name) => {
    vi.stubEnv(PHASE, "before");
    const { evidence } = await loadWith("1");
    await expect(evidence.captureEvidence(fakePage(), name)).rejects.toThrow(
      /lowercase words joined by hyphens/,
    );
  });
});
