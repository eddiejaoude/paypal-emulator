/**
 * Tests for the production `npm audit` gate (`npm run audit:prod`).
 *
 * The whole point of the gate is which advisories stop a merge: one that
 * `npm audit fix` clears today must fail the run, and one upstream has not
 * patched yet must not — otherwise an advisory nobody in this repo can act on
 * blocks every unrelated PR.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
    "examples/nextjs-checkout",
  );

  it("heads the section with the package it audited", () => {
    expect(summary.split("\n")[0]).toBe(
      "## npm audit (production dependencies): examples/nextjs-checkout",
    );
  });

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

/**
 * The gate as `npm run audit:prod` runs it: the real script, in a throwaway
 * repository holding a root package and the three example apps, against a
 * stub `npm` on PATH that prints the `audit.json` in the directory it is run
 * from and records where it ran. No network, and never the checkout's own
 * packages. Most cases vary the checkout demo and leave the other examples
 * clean; the login and subscriptions cases prove each of those is audited
 * too.
 */
describe("audit gate run across PayPal Emulator and every example app (#833, #983, #1227)", () => {
  const SCRIPT = resolve(import.meta.dirname, "../../scripts/audit-gate.mjs");
  const DEMO = "examples/nextjs-checkout";
  const LOGIN = "examples/nextjs-login";
  const SUBSCRIPTIONS = "examples/nextjs-subscriptions";
  const CLEAN = { vulnerabilities: {} };
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  interface Pkg {
    /** What `npm audit --json` prints for this package. */
    audit: unknown;
    lockfile?: boolean;
    nodeModules?: boolean;
  }

  /** The login and subscriptions examples are clean unless a test says so. */
  function run(packages: {
    root: Pkg;
    demo: Pkg;
    login?: Pkg;
    subscriptions?: Pkg;
  }) {
    const root = mkdtempSync(join(tmpdir(), "paypal-emulator-audit-gate-"));
    roots.push(root);
    const login: Pkg = packages.login ?? { audit: CLEAN };
    const subscriptions: Pkg = packages.subscriptions ?? { audit: CLEAN };
    for (const [dir, pkg] of [
      [root, packages.root],
      [join(root, DEMO), packages.demo],
      [join(root, LOGIN), login],
      [join(root, SUBSCRIPTIONS), subscriptions],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "audit.json"), JSON.stringify(pkg.audit));
      if (pkg.lockfile ?? true)
        writeFileSync(join(dir, "package-lock.json"), "{}");
      if (pkg.nodeModules ?? true) mkdirSync(join(dir, "node_modules"));
    }
    const bin = join(root, "bin");
    const log = join(root, "npm-calls.log");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "npm"),
      '#!/bin/sh\nprintf \'%s %s\\n\' "$(pwd -P)" "$*" >> "$AUDIT_GATE_NPM_LOG"\ncat ./audit.json\n',
    );
    chmodSync(join(bin, "npm"), 0o755);
    writeFileSync(log, "");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      AUDIT_GATE_NPM_LOG: log,
    };
    delete env.GITHUB_ACTIONS;
    delete env.GITHUB_STEP_SUMMARY;
    const result = spawnSync(process.execPath, [SCRIPT], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    // The directory npm ran in, relative to the throwaway root: "" or an
    // example's directory.
    // `pwd -P` resolves symlinks (macOS's /var is /private/var), so the root
    // is resolved the same way before it is stripped.
    const realRoot = realpathSync(root);
    const calls = readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [dir = "", ...args] = line.split(" ");
        return { dir: dir.slice(realRoot.length + 1), args };
      });
    return { ...result, calls };
  }

  const fixableHigh = report({
    next: {
      severity: "high",
      fixAvailable: { name: "next", version: "16.3.8", isSemVerMajor: false },
    },
  });

  it("passes when all four packages are clean, naming each one", () => {
    const gate = run({ root: { audit: CLEAN }, demo: { audit: CLEAN } });

    expect(gate.status).toBe(0);
    expect(gate.stdout).toContain(
      "✓ repository root: no advisories in production dependencies.",
    );
    expect(gate.stdout).toContain(
      `✓ ${DEMO}: no advisories in production dependencies.`,
    );
    expect(gate.stdout).toContain(
      `✓ ${LOGIN}: no advisories in production dependencies.`,
    );
    expect(gate.stdout).toContain(
      `✓ ${SUBSCRIPTIONS}: no advisories in production dependencies.`,
    );
    expect(gate.stdout.trimEnd().split("\n").at(-1)).toBe(
      `✓ npm audit gate passed for: repository root, ${DEMO}, ${LOGIN}, ${SUBSCRIPTIONS}.`,
    );
    expect(gate.calls.map((c) => c.dir)).toEqual([
      "",
      DEMO,
      LOGIN,
      SUBSCRIPTIONS,
    ]);
    for (const call of gate.calls) expect(call.args).toContain("--omit=dev");
  });

  it("fails naming the demo when the root is clean and the demo has one fixable high advisory", () => {
    const gate = run({ root: { audit: CLEAN }, demo: { audit: fixableHigh } });

    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain(`✗ ${DEMO}: next high, fix: next@16.3.8`);
    expect(gate.stderr).toContain(
      `Run \`npm audit fix --omit=dev\` in ${DEMO}`,
    );
    expect(gate.stderr).toContain(`npm audit gate failed for: ${DEMO}.`);
    expect(gate.stdout).toContain(
      "✓ repository root: no advisories in production dependencies.",
    );
  });

  it("fails naming the login example when only it has one fixable high advisory", () => {
    const gate = run({
      root: { audit: CLEAN },
      demo: { audit: CLEAN },
      login: { audit: fixableHigh },
    });

    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain(`✗ ${LOGIN}: next high, fix: next@16.3.8`);
    expect(gate.stderr).toContain(`npm audit gate failed for: ${LOGIN}.`);
    expect(gate.stdout).toContain(
      `✓ npm audit gate passed for: repository root, ${DEMO}, ${SUBSCRIPTIONS}.`,
    );
  });

  it("fails naming the subscriptions example when only it has one fixable high advisory", () => {
    const gate = run({
      root: { audit: CLEAN },
      demo: { audit: CLEAN },
      subscriptions: { audit: fixableHigh },
    });

    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain(
      `✗ ${SUBSCRIPTIONS}: next high, fix: next@16.3.8`,
    );
    expect(gate.stderr).toContain(
      `npm audit gate failed for: ${SUBSCRIPTIONS}.`,
    );
    expect(gate.stdout).toContain(
      `✓ npm audit gate passed for: repository root, ${DEMO}, ${LOGIN}.`,
    );
  });

  it("fails without running npm there when the login example has no package-lock.json", () => {
    const gate = run({
      root: { audit: CLEAN },
      demo: { audit: CLEAN },
      login: { audit: CLEAN, lockfile: false },
    });

    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain(
      `✗ ${LOGIN} has no package-lock.json, so npm audit has nothing to read and its production dependencies were NOT audited.`,
    );
    expect(gate.calls.map((c) => c.dir)).toEqual(["", DEMO, SUBSCRIPTIONS]);
  });

  it("audits the demo after the root has already failed, so one run lists both", () => {
    const gate = run({
      root: { audit: fixableHigh },
      demo: { audit: fixableHigh },
    });

    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain(
      `npm audit gate failed for: repository root, ${DEMO}.`,
    );
  });

  it.each([
    { audit: CLEAN, status: 0 },
    { audit: fixableHigh, status: 1 },
  ])(
    "audits a demo with no node_modules from its lockfile and says so (exit $status)",
    ({ audit, status }) => {
      const gate = run({
        root: { audit: CLEAN },
        demo: { audit, nodeModules: false },
      });

      expect(gate.status).toBe(status);
      expect(gate.stdout).toContain(
        `${DEMO} has no node_modules. npm audit reads package-lock.json, so this audits what \`npm ci\` in ${DEMO} would install.`,
      );
      expect(gate.calls.map((c) => c.dir)).toEqual([
        "",
        DEMO,
        LOGIN,
        SUBSCRIPTIONS,
      ]);
    },
  );

  it("fails without running npm when the demo has no package-lock.json", () => {
    const gate = run({
      root: { audit: CLEAN },
      demo: { audit: CLEAN, lockfile: false },
    });

    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain(
      `✗ ${DEMO} has no package-lock.json, so npm audit has nothing to read and its production dependencies were NOT audited.`,
    );
    expect(gate.stderr).toContain(`npm audit gate failed for: ${DEMO}.`);
    expect(gate.calls.map((c) => c.dir)).toEqual(["", LOGIN, SUBSCRIPTIONS]);
  });

  it("warns and passes when the advisory database cannot be read for the demo, after one retry", () => {
    const gate = run({
      root: { audit: CLEAN },
      demo: {
        audit: {
          message: "503 Service Unavailable",
          error: { summary: "", detail: "" },
        },
      },
    });

    expect(gate.status).toBe(0);
    expect(gate.stdout).toContain(
      `npm audit could not read the advisory database for ${DEMO}: 503 Service Unavailable.`,
    );
    // The closing lines name the demo as unaudited, never as passed.
    const closing = gate.stdout.trimEnd().split("\n").slice(-2);
    expect(closing).toEqual([
      `✓ npm audit gate passed for: repository root, ${LOGIN}, ${SUBSCRIPTIONS}.`,
      `  ⚠ Not audited (advisory database unavailable): ${DEMO}.`,
    ]);
    expect(gate.calls.map((c) => c.dir)).toEqual([
      "",
      DEMO,
      DEMO,
      LOGIN,
      SUBSCRIPTIONS,
    ]);
  });
});
