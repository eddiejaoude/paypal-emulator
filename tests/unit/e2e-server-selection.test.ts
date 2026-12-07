import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import { program } from "playwright/lib/program";
import config, { CROSS_SERVER_SPECS } from "@/playwright.config";
import * as ports from "@/e2e/support/ports";
import {
  TEST_OPTION_ARITY,
  fileSelected,
  readTestSelection,
  selectWebServers,
  webServersOf,
} from "@/e2e/support/server-selection";

/**
 * A focused `playwright test` boots only the servers its specs can reach
 * (#539). The way that goes wrong is a server missing from a run that needed
 * it, and it surfaces late, as a refused connection halfway through a spec.
 * So the checks here are the ones that stop a server going missing: every
 * project has a server, every port a spec imports is in the set a focused run
 * of that spec starts, and the command line is read the way Playwright reads
 * it.
 */

const CLI = "/repo/node_modules/.bin/playwright";
const REPO_ROOT = path.resolve(__dirname, "../..");
const all = webServersOf(config);
const portOf = (url: string | undefined) => Number(new URL(url ?? "").port);
const boundPorts = new Set(all.map((server) => portOf(server.url)));
const urlsFor = (...args: string[]) =>
  selectWebServers(
    config,
    REPO_ROOT,
    CROSS_SERVER_SPECS,
    readTestSelection(["node", CLI, "test", ...args]),
  ).map((server) => server.url);
const allUrls = all.map((server) => server.url);
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("e2e web server selection", () => {
  it("starts all seventeen servers for a bare run, which is what the gate runs", () => {
    expect(all).toHaveLength(17);
    expect(urlsFor()).toEqual(allUrls);
    // Not the Playwright CLI (this Vitest run, a Playwright test worker)
    // selects nothing, so the config it loads keeps every server.
    expect(config.webServer).toEqual(all);
    expect(
      readTestSelection([
        "node",
        "/repo/node_modules/vitest/vitest.mjs",
        "run",
      ]),
    ).toBeUndefined();
  });

  it("starts only the offline server for one chromium spec", () => {
    expect(urlsFor("e2e/disputes.spec.ts", "--project=chromium")).toEqual([
      `http://localhost:${ports.BASE_PORT}`,
    ]);
    // The same file named without --project: only chromium owns it.
    expect(urlsFor("disputes.spec.ts:12")).toEqual([
      `http://localhost:${ports.BASE_PORT}`,
    ]);
  });

  it("gives every project the server on its baseURL port", () => {
    // A project added without a webServer entry on its port fails here, not
    // as a refused connection in its first test.
    for (const project of config.projects ?? []) {
      const port = portOf(project.use?.baseURL);
      expect(
        boundPorts.has(port),
        `project "${project.name}" points at ${project.use?.baseURL}, which no webServer entry binds`,
      ).toBe(true);
      expect(urlsFor(`--project=${project.name ?? ""}`)).toContain(
        all.find((server) => portOf(server.url) === port)?.url,
      );
    }
  });

  it("starts every server a spec imports a port for, when run on its own", () => {
    // Every spec Playwright would find, subdirectories included.
    const e2eDir = path.join(REPO_ROOT, "e2e");
    const specs = readdirSync(e2eDir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".spec.ts"))
      .map((f) => f.split(path.sep).join("/"));
    expect(specs.length).toBeGreaterThan(0);
    const values: Record<string, unknown> = ports;
    for (const spec of specs) {
      const source = readFileSync(path.join(e2eDir, spec), "utf8");
      const imported = [
        ...source.matchAll(
          /import\s*\{([^}]*)\}\s*from\s*["'](?:\.{1,2}\/)+support\/ports["']/g,
        ),
      ].flatMap((m) => (m[1] ?? "").split(",").map((name) => name.trim()));
      // Anchored, so a sibling whose name ends the same way
      // (old-disputes.spec.ts) cannot lend this spec its servers.
      const started = new Set(
        urlsFor(`/${escapeRegExp(spec)}$`).map((url) => portOf(url)),
      );
      for (const name of imported.filter(Boolean)) {
        const value = values[name];
        const port =
          typeof value === "number"
            ? value
            : typeof value === "string"
              ? portOf(value)
              : NaN;
        // BASE_PORT-style constants that bind nothing (DEAD_FORWARD_PORT)
        // have no server to start.
        if (!boundPorts.has(port)) continue;
        expect(
          started.has(port),
          `${spec} imports ${name} (port ${port}), but a focused run of it does not start that server: add it to CROSS_SERVER_SPECS["${path.basename(spec)}"] in playwright.config.ts`,
        ).toBe(true);
      }
    }
  });

  it("follows a server's environment to the fakes and sink it dials", () => {
    // tunnel's own server, plus the fake PayPal and forward sink its env
    // points at: nothing in the project table names either.
    expect(urlsFor("--project=tunnel").map(portOf).sort()).toEqual(
      [ports.TUNNEL_PORT, ports.FAKE_PAYPAL_PORT, ports.SINK_PORT].sort(),
    );
    // destructive dials a port nothing binds, on purpose; that adds nothing.
    expect(urlsFor("--project=destructive").map(portOf)).toEqual([
      ports.DESTRUCTIVE_PORT,
    ]);
  });

  it("matches --project the way Playwright does: any case, * wildcard", () => {
    expect(urlsFor("--project=FORWARD*").map(portOf).sort()).toEqual(
      [ports.FORWARD_PORT, ports.BYPASS_PORT, ports.SINK_PORT].sort(),
    );
    // A name Playwright will refuse ("Project(s) ... not found") before any
    // server boots: never an empty list.
    expect(urlsFor("--project=nope")).toEqual(allUrls);
  });

  it("starts everything in UI mode, where other projects can be ticked later", () => {
    expect(urlsFor("--ui", "--project=chromium")).toEqual(allUrls);
    expect(urlsFor("--project=chromium", "--ui-port=0")).toEqual(allUrls);
  });

  it("reads testDir from the config's directory, not the working directory", () => {
    // `cd e2e && playwright test -c ..` gives the config a different cwd.
    const cwd = vi
      .spyOn(process, "cwd")
      .mockReturnValue(path.join(REPO_ROOT, "e2e"));
    try {
      expect(urlsFor("e2e/disputes.spec.ts", "--project=chromium")).toEqual([
        `http://localhost:${ports.BASE_PORT}`,
      ]);
    } finally {
      cwd.mockRestore();
    }
  });

  it("matches a /-separated filter on Windows paths, as Playwright does", async () => {
    expect(
      fileSelected(["e2e/disputes.spec.ts"], "/repo/e2e/disputes.spec.ts"),
    ).toBe(true);
    // Re-imported under a Windows `node:path`, the platform the second pass
    // exists for: a static import is bound to this host's path module.
    vi.resetModules();
    vi.doMock("node:path", async (importOriginal) => {
      const { win32 } = await importOriginal<typeof path>();
      return { ...win32, default: win32 };
    });
    try {
      const windows = await import("@/e2e/support/server-selection");
      const file = "C:\\repo\\e2e\\disputes.spec.ts";
      expect(windows.fileSelected(["e2e/disputes.spec.ts"], file)).toBe(true);
      expect(windows.fileSelected(["e2e\\\\disputes"], file)).toBe(true);
      expect(windows.fileSelected(["e2e/refunds.spec.ts"], file)).toBe(false);
    } finally {
      vi.doUnmock("node:path");
      vi.resetModules();
    }
  });
});

describe("readTestSelection", () => {
  const test = program.commands.find((c) => c.name() === "test");
  if (!test) throw new Error("playwright/lib/program has no test command");
  test.exitOverride();
  let parsed: { projects: string[] | undefined; testFilters: string[] } = {
    projects: undefined,
    testFilters: [],
  };
  test.action((testFilters, opts) => {
    parsed = { projects: opts.project, testFilters };
  });

  /** What Playwright's own parser makes of `args` (program.js, test action). */
  function playwrightReads(args: string[]) {
    for (const option of test?.options ?? []) {
      test?.setOptionValue(option.attributeName(), undefined);
    }
    program.parse(["node", CLI, "test", ...args]);
    const dash = args.indexOf("--");
    const postDash = dash >= 0 ? args.length - 1 - dash : 0;
    return {
      projects: parsed.projects,
      testFilters: parsed.testFilters.slice(
        0,
        parsed.testFilters.length - postDash,
      ),
    };
  }

  it.each([
    ["the --project=value form", ["e2e/a.spec.ts", "--project=chromium"]],
    ["a variadic --project", ["--project", "chromium", "switch", "-x"]],
    ["--project=value does not continue", ["--project=a", "b.spec.ts"]],
    ["a repeated --project", ["--project=a", "--project", "b"]],
    ["a value option's value", ["--reporter", "dot", "a.spec.ts"]],
    ["an optional value taken", ["-u", "all", "a.spec.ts"]],
    ["an optional value not taken", ["--only-changed", "--project=x"]],
    ["a shuffle seed taken", ["--shuffle", "42", "--project=x", "a.spec.ts"]],
    ["a bare --shuffle", ["a.spec.ts", "--shuffle", "--project=x"]],
    ["a --shuffle=seed", ["--shuffle=7", "a.spec.ts"]],
    ["a short value glued on", ["-j1", "a.spec.ts", "-g", "refund"]],
    ["a short cluster", ["-xj", "1", "a.spec.ts"]],
    ["filters after --", ["--project=x", "--", "a.spec.ts"]],
    ["a filter with a line", ["a.spec.ts:42", "b.spec.ts:1:7"]],
  ])("reads %s as Playwright does", (_name, args) => {
    expect(readTestSelection(["node", CLI, "test", ...args])).toEqual(
      playwrightReads(args),
    );
  });

  it("knows every Playwright test option that takes a value, with its arity", () => {
    // An option missing here would have its value read as a test filter,
    // which narrows the servers: the one mistake that starts too few.
    const expected: Record<string, string> = {};
    for (const option of test.options) {
      if (!option.required && !option.optional) continue;
      const arity = option.variadic
        ? "variadic"
        : option.optional
          ? "optional"
          : "one";
      for (const flag of [option.short, option.long]) {
        if (flag) expected[flag] = arity;
      }
    }
    expect(TEST_OPTION_ARITY).toEqual(expected);
  });
});
