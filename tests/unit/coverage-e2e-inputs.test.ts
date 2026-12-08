/**
 * The e2e coverage half refuses to report over missing inputs (#1007).
 *
 * One run of an unchanged tree read 62.45% e2e lines against the usual 85%,
 * and the `app/**` line floor failed on that alone (#976). Nothing said why:
 * scripts/coverage-e2e.mjs generated from whatever had arrived. It now checks
 * both halves first, and these tests hold the two checks to it:
 *
 *   • every PayPal Emulator server left a dump written by `next start` itself, not
 *     only the three its boot helpers write into the same directory;
 *   • every page the coverage fixture measured reached monocart's cache, with
 *     no snapshot lost on the way, unless a later retry of the same test in
 *     the same project measured it again.
 *
 * And that the list of servers it expects is the list the config boots,
 * read from the config under COVERAGE=1, so the check cannot drift from it;
 * and that a run starts without the previous run's inputs, so neither check
 * can pass on files another run wrote.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CoverageReport,
  type CoverageReportOptions,
} from "monocart-coverage-reports";
import path from "node:path";
import CoverageInputsReset from "@/e2e/support/coverage-inputs-reset";
import {
  E2E_BROWSER_LEDGER_DIR,
  E2E_COVERAGE_CACHE_DIR,
  E2E_COVERAGE_INPUT_DIRS,
  E2E_COVERAGE_REPORT_DIR,
  E2E_V8_COVERAGE_ROOT,
  resetE2eCoverageInputs,
  serverCoverageDir,
} from "@/e2e/support/data-dirs.mjs";
import { webServersOf } from "@/e2e/support/server-selection";
import {
  EXPECTED_SERVERS,
  browserFlushProblems,
  isNextServerDump,
  serverDumpProblems,
} from "../../scripts/coverage-e2e.mjs";
import coverageOptions from "../../mcr.config.mjs";
import type {
  LedgerOutcome,
  LedgerRecord,
} from "../../scripts/coverage-e2e.mjs";

const REPO_ROOT = path.resolve(__dirname, "../..");

/** A V8 dump listing scripts at these urls. */
const dump = (...urls: string[]) =>
  JSON.stringify({ result: urls.map((url) => ({ url, functions: [] })) });

/** What the three boot helpers leave in every server's directory. */
const HELPER_DUMPS = {
  "coverage-1-1-0.json": dump(
    "node:internal/main/run_main_module",
    "file:///repo/e2e/support/reset-data-dir.mjs",
  ),
  "coverage-2-1-0.json": dump("node:internal/main/eval_string"),
  "coverage-3-9-0.json": dump(
    "file:///repo/node_modules/npm/bin/npx-cli.js",
    "file:///repo/node_modules/npm/lib/cli.js",
  ),
};

/** What `next start` leaves: its own server output among the scripts. */
const NEXT_DUMP_TEXT = dump(
  "file:///repo/node_modules/next/dist/bin/next",
  "file:///repo/.next/server/chunks/ssr/app_page_abc123.js",
);
const NEXT_DUMP = { "coverage-4-8-0.json": NEXT_DUMP_TEXT };

/**
 * An in-memory tree in the shape the checks read: directory to file name to
 * contents. A directory that is not a key does not exist.
 */
function reader(tree: Record<string, Record<string, string>>) {
  return {
    list: (dir: string) => {
      const files = tree[dir];
      return files ? Object.keys(files) : null;
    },
    read: (file: string) => {
      const contents = tree[path.dirname(file)]?.[path.basename(file)];
      if (contents === undefined) throw new Error(`no such file: ${file}`);
      return contents;
    },
  };
}

/** Every expected server with both its helpers' dumps and `next start`'s. */
function completeServers(): Record<string, Record<string, string>> {
  return Object.fromEntries(
    EXPECTED_SERVERS.map((server) => [
      serverCoverageDir(server),
      { ...HELPER_DUMPS, ...NEXT_DUMP },
    ]),
  );
}

const checkServers = (tree: Record<string, Record<string, string>>) =>
  serverDumpProblems(EXPECTED_SERVERS, serverCoverageDir, reader(tree));

describe("isNextServerDump", () => {
  it("tells `next start`'s dump from the boot helpers'", () => {
    expect(isNextServerDump(JSON.parse(NEXT_DUMP_TEXT))).toBe(true);
    for (const helper of Object.values(HELPER_DUMPS)) {
      expect(isNextServerDump(JSON.parse(helper))).toBe(false);
    }
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["an object with no result", {}],
    ["a result that is not a list", { result: "file:///repo/.next/server/x" }],
    ["an empty result", { result: [] }],
    ["entries with no url", { result: [{}, null, { url: 7 }] }],
    [
      "a .next/server path that is not a file: url",
      { result: [{ url: "http://localhost:3999/.next/server/x.js" }] },
    ],
  ])("answers false for %s", (_label, value) => {
    expect(isNextServerDump(value)).toBe(false);
  });
});

describe("serverDumpProblems", () => {
  it("passes a run in which every server wrote its `next start` dump", () => {
    const { problems, dumps } = checkServers(completeServers());
    expect(problems).toEqual([]);
    expect(dumps).toHaveLength(EXPECTED_SERVERS.length);
  });

  it("reports a server whose directory holds only its boot helpers' dumps", () => {
    const tree = completeServers();
    tree[serverCoverageDir("offline")] = { ...HELPER_DUMPS };

    const { problems, dumps } = checkServers(tree);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^server "offline": none of the 3 dump\(s\)/);
    expect(dumps).toHaveLength(EXPECTED_SERVERS.length - 1);
  });

  it("reports a server that was never started, as a focused run leaves it", () => {
    const tree = completeServers();
    delete tree[serverCoverageDir("visual")];

    const { problems } = checkServers(tree);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^server "visual": .* does not exist/);
  });

  it("reports an empty directory as zero dumps", () => {
    const tree = completeServers();
    tree[serverCoverageDir("switch")] = {};

    expect(checkServers(tree).problems).toEqual([
      expect.stringMatching(/^server "switch": none of the 0 dump\(s\)/),
    ]);
  });

  it("names a dump cut short mid-write instead of throwing on it", () => {
    const tree = completeServers();
    tree[serverCoverageDir("tunnel")] = {
      ...HELPER_DUMPS,
      "coverage-4-8-0.json": NEXT_DUMP_TEXT.slice(0, 40),
    };

    expect(checkServers(tree).problems).toEqual([
      expect.stringMatching(
        /^server "tunnel": .*coverage-4-8-0\.json is not valid JSON/,
      ),
    ]);
  });

  it("ignores files that are not V8 dumps", () => {
    const tree = completeServers();
    tree[serverCoverageDir("setup")] = {
      ...HELPER_DUMPS,
      "notes.json": NEXT_DUMP_TEXT,
    };

    expect(checkServers(tree).problems).toEqual([
      expect.stringMatching(/^server "setup": none of the 3 dump\(s\)/),
    ]);
  });

  it("reports every missing server, not only the first", () => {
    expect(checkServers({}).problems).toHaveLength(EXPECTED_SERVERS.length);
  });
});

describe("the servers the check expects", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("are exactly the PayPal Emulator servers a COVERAGE=1 run boots, in the directories they dump to", async () => {
    // Dynamic, after resetModules: the config reads COVERAGE once at load.
    vi.resetModules();
    vi.stubEnv("COVERAGE", "1");
    const { default: config } = await import("@/playwright.config");

    const dumpDirs = webServersOf(config)
      .map((server) => server.env?.NODE_V8_COVERAGE)
      .filter((dir) => dir !== undefined);

    expect(EXPECTED_SERVERS.length).toBeGreaterThan(0);
    expect([...dumpDirs].sort()).toEqual(
      EXPECTED_SERVERS.map(serverCoverageDir).sort(),
    );
    for (const dir of dumpDirs) {
      expect(path.dirname(dir)).toBe(E2E_V8_COVERAGE_ROOT);
    }
  });
});

const LEDGER = E2E_BROWSER_LEDGER_DIR;
const CACHE = E2E_COVERAGE_CACHE_DIR;

const TITLE = "dashboard.spec.ts › Dashboard › renders";

type Attempt = Pick<LedgerRecord, "test" | "project" | "retry" | "lostFlushes">;

/** A ledger record as the fixture writes it: `outcome`, for one attempt. */
const recordOf = (
  outcome: LedgerOutcome,
  attempt: Partial<Attempt> = {},
): LedgerRecord => ({
  test: TITLE,
  project: "chromium",
  retry: 0,
  lostFlushes: [],
  ...attempt,
  ...outcome,
});

const record = (outcome: LedgerOutcome, attempt: Partial<Attempt> = {}) =>
  JSON.stringify(recordOf(outcome, attempt));

const cachedAs = (cacheId: string): LedgerOutcome => ({
  status: "cached",
  cacheId,
});

const checkBrowser = (tree: Record<string, Record<string, string>>) =>
  browserFlushProblems(LEDGER, CACHE, reader(tree));

describe("browserFlushProblems", () => {
  it("passes a run in which every page reached monocart's cache", () => {
    const result = checkBrowser({
      [LEDGER]: {
        "a.json": record(cachedAs("abc")),
        "b.json": record(cachedAs("def")),
      },
      [CACHE]: {
        "coverage-abc.json": "{}",
        "coverage-def.json": "{}",
        "source-xyz.json": "{}",
      },
    });

    expect(result).toEqual({
      problems: [],
      pages: 2,
      noScript: 0,
      superseded: 0,
    });
  });

  // The case the first full gate run of this branch met: mcp.spec.ts's
  // afterEach asks for `page`, probes over the API and returns, so the page
  // runs no script and monocart's add() refuses the empty list.
  it("passes a page that ran no script, counted apart from the measured ones", () => {
    const result = checkBrowser({
      [LEDGER]: {
        "a.json": record(cachedAs("abc")),
        "b.json": record({ status: "no-script" }),
      },
      [CACHE]: { "coverage-abc.json": "{}" },
    });

    expect(result).toEqual({
      problems: [],
      pages: 1,
      noScript: 1,
      superseded: 0,
    });
  });

  it("reports a page whose teardown never finished, naming its project", () => {
    const result = checkBrowser({
      [LEDGER]: {
        "a.json": record(cachedAs("abc")),
        "b.json": record(
          { status: "started" },
          { test: "approve.spec.ts › approves", project: "mobile" },
        ),
      },
      [CACHE]: { "coverage-abc.json": "{}" },
    });

    expect(result.problems).toEqual([
      expect.stringMatching(
        /^"\[mobile\] approve\.spec\.ts › approves": coverage started but the page's teardown never finished/,
      ),
    ]);
    expect(result.pages).toBe(1);
  });

  describe("with retries", () => {
    // CI runs retries: 2. A failing attempt is retried, and its coverage can
    // be short in any of the ways the check reports: its worker died before
    // teardown, or its page crashed mid-navigation and took an interim
    // snapshot with it. The retry measured the same test, so the population
    // is whole and the run must pass.
    it.each([
      ["never finished", record({ status: "started" })],
      [
        "lost a snapshot before a navigation",
        record(cachedAs("abc"), {
          lostFlushes: ["Target page, context or browser has been closed"],
        }),
      ],
      ["is missing from the cache", record(cachedAs("gone"))],
      ["was refused by monocart", record({ status: "refused" })],
    ])(
      "passes an attempt that %s when a later retry finished cleanly",
      (_label, first) => {
        const result = checkBrowser({
          [LEDGER]: {
            "a.json": first,
            "b.json": record(cachedAs("def"), { retry: 1 }),
          },
          [CACHE]: { "coverage-abc.json": "{}", "coverage-def.json": "{}" },
        });

        expect(result).toEqual({
          problems: [],
          pages: 1,
          noScript: 0,
          superseded: 1,
        });
      },
    );

    it("passes an attempt that never finished when a later retry ran no script", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record({ status: "started" }),
          "b.json": record({ status: "no-script" }, { retry: 1 }),
        },
      });

      expect(result).toEqual({
        problems: [],
        pages: 0,
        noScript: 1,
        superseded: 1,
      });
    });

    it("still counts a clean earlier attempt as a page, since its coverage is in the cache", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record(cachedAs("abc")),
          "b.json": record(cachedAs("def"), { retry: 1 }),
        },
        [CACHE]: { "coverage-abc.json": "{}", "coverage-def.json": "{}" },
      });

      expect(result).toEqual({
        problems: [],
        pages: 2,
        noScript: 0,
        superseded: 0,
      });
    });

    it("does not count a later attempt monocart refused as finished", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record({ status: "started" }),
          "b.json": record({ status: "refused" }, { retry: 1 }),
        },
      });

      expect(result.problems).toEqual([
        expect.stringMatching(/^"\[chromium\] [^"]*renders": coverage started/),
        expect.stringMatching(/\(retry #1\)": monocart's add\(\) answered/),
      ]);
      expect(result.superseded).toBe(0);
    });

    it("reports the later attempt's own problem while forgiving the earlier one", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record({ status: "started" }),
          "b.json": record(cachedAs("abc"), {
            retry: 1,
            lostFlushes: ["Session closed"],
          }),
        },
        [CACHE]: { "coverage-abc.json": "{}" },
      });

      expect(result.problems).toEqual([
        expect.stringMatching(/\(retry #1\)": 1 snapshot\(s\).*Session closed/),
      ]);
      expect(result.superseded).toBe(1);
    });

    it("reports the last attempt when it is the one that never finished", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record(cachedAs("abc"), { retry: 0 }),
          "b.json": record({ status: "started" }, { retry: 1 }),
        },
        [CACHE]: { "coverage-abc.json": "{}" },
      });

      expect(result.problems).toEqual([
        expect.stringMatching(
          /^"\[chromium\] dashboard\.spec\.ts › Dashboard › renders \(retry #1\)": coverage started/,
        ),
      ]);
      expect(result.superseded).toBe(0);
    });

    it("reports every attempt when none of them finished", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record({ status: "started" }, { retry: 0 }),
          "b.json": record({ status: "started" }, { retry: 1 }),
        },
      });

      expect(result.problems).toHaveLength(2);
      expect(result.superseded).toBe(0);
    });

    it("does not let another project's attempt stand in for this one", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record({ status: "started" }, { project: "chromium" }),
          "b.json": record(cachedAs("abc"), { project: "a11y", retry: 1 }),
        },
        [CACHE]: { "coverage-abc.json": "{}" },
      });

      expect(result.problems).toEqual([
        expect.stringMatching(/^"\[chromium\] dashboard\.spec\.ts/),
      ]);
    });

    it("does not let another test's attempt stand in for this one", () => {
      const result = checkBrowser({
        [LEDGER]: {
          "a.json": record({ status: "started" }),
          "b.json": record(cachedAs("abc"), {
            test: "dashboard.spec.ts › Dashboard › renders twice",
            retry: 1,
          }),
        },
        [CACHE]: { "coverage-abc.json": "{}" },
      });

      expect(result.problems).toHaveLength(1);
    });
  });

  it("reports a page whose coverage monocart refused", () => {
    const result = checkBrowser({
      [LEDGER]: { "a.json": record({ status: "refused" }) },
      [CACHE]: {},
    });

    expect(result.problems).toEqual([
      expect.stringMatching(/monocart's add\(\) answered nothing/),
    ]);
  });

  it("reports a snapshot lost before a navigation, even when the rest arrived", () => {
    const result = checkBrowser({
      [LEDGER]: {
        "a.json": record(cachedAs("abc"), {
          lostFlushes: ["Target page, context or browser has been closed"],
        }),
      },
      [CACHE]: { "coverage-abc.json": "{}" },
    });

    expect(result.problems).toEqual([
      expect.stringMatching(
        /1 snapshot\(s\) failed, at a navigation.*has been closed/,
      ),
    ]);
    expect(result.pages).toBe(0);
  });

  it("reports a lost snapshot on a page that otherwise ran no script", () => {
    const result = checkBrowser({
      [LEDGER]: {
        "a.json": record(
          { status: "no-script" },
          { lostFlushes: ["Session closed"] },
        ),
      },
    });

    expect(result).toEqual({
      problems: [expect.stringMatching(/1 snapshot\(s\).*Session closed/)],
      pages: 0,
      noScript: 0,
      superseded: 0,
    });
  });

  it("reports coverage handed over but missing from the cache", () => {
    const result = checkBrowser({
      [LEDGER]: { "a.json": record(cachedAs("gone")) },
      [CACHE]: { "coverage-abc.json": "{}" },
    });

    expect(result.problems).toEqual([
      expect.stringMatching(/as gone, but .* holds no coverage-gone\.json/),
    ]);
  });

  it.each([
    ["absent", {}],
    ["empty", { [LEDGER]: {} }],
  ])(
    "reports a run whose ledger is %s as missing the browser half",
    (_label, tree) => {
      const result = checkBrowser(tree);
      expect(result.problems).toEqual([
        expect.stringMatching(/^no page recorded browser coverage/),
      ]);
      expect(result.pages).toBe(0);
    },
  );

  /** A valid record with one field replaced or removed. */
  const withField = (name: string, value?: unknown) => {
    const fields: Record<string, unknown> = {
      ...recordOf({ status: "no-script" }),
    };
    if (value === undefined) delete fields[name];
    else fields[name] = value;
    return JSON.stringify(fields);
  };

  it.each([
    ["cut short mid-write", '{"test":"x","stat'],
    ["missing its status", withField("status")],
    ["missing its project", withField("project")],
    ["missing its retry", withField("retry")],
    ["holding a status the fixture never writes", withField("status", "done")],
    ["cached with no cache id", withField("status", "cached")],
    [
      "cached with an empty cache id",
      JSON.stringify({ ...recordOf(cachedAs("abc")), cacheId: "" }),
    ],
    [
      "holding a lost flush that is not a message",
      withField("lostFlushes", [1]),
    ],
    ["with a title that is not a string", withField("test", 7)],
    ["with a project that is not a string", withField("project", 7)],
    ["with a negative retry", withField("retry", -1)],
    ["with a fractional retry", withField("retry", 0.5)],
    ["with a retry that is not a number", withField("retry", "1")],
  ])("reports a record %s as one it cannot account for", (_label, text) => {
    const result = checkBrowser({
      [LEDGER]: { "a.json": text },
      [CACHE]: { "coverage-abc.json": "{}" },
    });

    expect(result.problems).toEqual([
      expect.stringMatching(/a\.json is not a ledger record/),
    ]);
  });
});

/**
 * The stale-input case. Only `pretest:e2e:coverage` used to wipe these
 * directories, so any other COVERAGE=1 run read the previous run's dumps and
 * ledger as its own. Each test below starts from a tree holding a whole
 * previous run's inputs, real files under a temporary root.
 */
describe("a previous run's inputs", () => {
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "paypal-emulator-coverage-inputs-"));
    for (const server of EXPECTED_SERVERS) {
      const dir = path.join(root, serverCoverageDir(server));
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries({
        ...HELPER_DUMPS,
        ...NEXT_DUMP,
      })) {
        writeFileSync(path.join(dir, name), text);
      }
    }
    mkdirSync(path.join(root, LEDGER), { recursive: true });
    writeFileSync(path.join(root, LEDGER, "a.json"), record(cachedAs("abc")));
    mkdirSync(path.join(root, CACHE), { recursive: true });
    writeFileSync(path.join(root, CACHE, "coverage-abc.json"), "{}");
    // The previous run's report, which is the merge's input and not this
    // script's: it stays.
    writeFileSync(path.join(root, "coverage/e2e/lcov.info"), "TN:\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const check = () => ({
    servers: serverDumpProblems(EXPECTED_SERVERS, (server) =>
      path.join(root, serverCoverageDir(server)),
    ),
    browser: browserFlushProblems(
      path.join(root, LEDGER),
      path.join(root, CACHE),
    ),
  });

  it("would pass both checks as if this run had written them", () => {
    const { servers, browser } = check();
    expect(servers.problems).toEqual([]);
    expect(browser.problems).toEqual([]);
  });

  it("are gone after the reset, so a run that wrote none fails both checks", () => {
    resetE2eCoverageInputs(root);

    const { servers, browser } = check();
    expect(servers.problems).toHaveLength(EXPECTED_SERVERS.length);
    expect(servers.problems[0]).toMatch(/does not exist/);
    expect(browser.problems).toEqual([
      expect.stringMatching(/^no page recorded browser coverage/),
    ]);
    expect(existsSync(path.join(root, "coverage/e2e/lcov.info"))).toBe(true);
  });

  it("are reset by the reporter on a COVERAGE=1 run", () => {
    vi.stubEnv("COVERAGE", "1");
    new CoverageInputsReset({ root });

    for (const dir of E2E_COVERAGE_INPUT_DIRS) {
      expect(existsSync(path.join(root, dir)), dir).toBe(false);
    }
  });

  it.each([undefined, "", "0", "true"])(
    "are left alone by the reporter when COVERAGE is %j",
    (value) => {
      vi.stubEnv("COVERAGE", value);
      new CoverageInputsReset({ root });

      for (const dir of E2E_COVERAGE_INPUT_DIRS) {
        expect(existsSync(path.join(root, dir)), dir).toBe(true);
      }
    },
  );

  it("make the reporter refuse a config that gives it no root", () => {
    vi.stubEnv("COVERAGE", "1");
    expect(() => new CoverageInputsReset({})).toThrow(/needs `\{ root \}`/);
  });
});

describe("the cache directory the reset removes", () => {
  // monocart names its cache from its own `cacheDirName`, not from this
  // repository's E2E_COVERAGE_CACHE_DIR. A monocart that renamed it would
  // leave the real cache in place for the next run to mix in, and the ledger
  // check would look for every page in a directory monocart never wrote.
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "paypal-emulator-coverage-cache-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("is the one monocart keeps under the e2e report directory", () => {
    expect(coverageOptions.outputDir).toBe(E2E_COVERAGE_REPORT_DIR);
    const report = new CoverageReport({
      ...coverageOptions,
      outputDir: path.join(root, E2E_COVERAGE_REPORT_DIR),
    });

    expect(report.hasCache()).toBe(false);
    mkdirSync(path.join(root, E2E_COVERAGE_CACHE_DIR), { recursive: true });
    expect(report.hasCache()).toBe(true);
  });
});

describe("the reset reporter's place in the config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The orphan reaper SIGTERMs a previous run's servers, which write their
  // dump into these directories as they exit; a reset before it would leave
  // those dumps for this run to read.
  it.each([
    ["locally", ""],
    ["on CI", "1"],
  ])(
    "runs after the orphan reaper and points at the repository root %s",
    async (_label, ci) => {
      // Dynamic, after resetModules: the config reads CI once at load.
      vi.resetModules();
      vi.stubEnv("CI", ci);
      const { default: config } = await import("@/playwright.config");

      const reporters = Array.isArray(config.reporter) ? config.reporter : [];
      const names = reporters.map(([name]) => name);
      const reset = names.indexOf("./e2e/support/coverage-inputs-reset.ts");
      expect(reset).toBeGreaterThan(
        names.indexOf("./e2e/support/orphan-reaper.ts"),
      );
      expect(reporters[reset]?.[1]).toEqual({ root: REPO_ROOT });
    },
  );
});

describe("a Next 16.5 index map", () => {
  // Every input can arrive whole and the report still miss our sources. Next
  // 16.5 writes index maps: a top-level `sources: []` beside `sections`, with
  // a sourceless gap section between modules. A filter reading only the top
  // level dropped every chunk, and monocart refused every map holding a gap
  // section, so 1022 tests passed and lcov.info named no source file (#1496).
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "paypal-emulator-coverage-maps-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A server chunk with `map` beside it, as the file url V8 reports it by. */
  const serverChunk = (
    name: string,
    map: object,
    code = "module.exports = 1;\n",
  ) => {
    const dir = path.join(root, ".next", "server", "chunks");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.js`);
    writeFileSync(file, code);
    writeFileSync(`${file}.map`, JSON.stringify(map));
    return pathToFileURL(file).href;
  };

  const keeps = (url: string) => {
    const filter = coverageOptions.entryFilter;
    if (typeof filter !== "function") {
      throw new Error("mcr.config.mjs's entryFilter is not a function");
    }
    return filter({ url });
  };

  /** A sourceless section's map as Next 16.5 writes it: one unmapped segment. */
  const GAP = { version: 3, sources: [], names: [], mappings: "A" };

  /** One section of an index map, at `column` of the chunk's first line. */
  const section = (column: number, map: object) => ({
    offset: { line: 0, column },
    map,
  });

  /** One module's map, naming `sources`. */
  const moduleMap = (sources: string[]) => ({
    version: 3,
    sources,
    names: [],
    mappings: "AAAA",
  });

  const THEIRS = "../../../node_modules/next/dist/server/base.js";

  it("keeps a chunk whose index map names our source only inside a section", () => {
    const url = serverChunk("index-ours", {
      version: 3,
      sources: [],
      sections: [
        section(0, moduleMap([THEIRS])),
        section(20, GAP),
        section(27, moduleMap(["../../../lib/api-error.ts"])),
      ],
    });

    expect(keeps(url)).toBe(true);
  });

  it("drops a chunk whose index map names only third-party sources", () => {
    const url = serverChunk("index-theirs", {
      version: 3,
      sources: [],
      sections: [section(0, moduleMap([THEIRS])), section(20, GAP)],
    });

    expect(keeps(url)).toBe(false);
  });

  it("still keeps a chunk whose flat map names our source, as Next 16.4 wrote it", () => {
    const url = serverChunk("flat-ours", {
      version: 3,
      sources: ["../../../app/api/health/route.ts"],
      names: [],
      mappings: "AAAA",
    });

    expect(keeps(url)).toBe(true);
  });

  const PROBE = "export const probe = () => 1;\n";
  const OTHER = "export const other = 2;\n";

  /**
   * Two modules and the glue around them, on one line, as Next 16.5 writes a
   * server chunk: `module.exports=[<id>,<factory>,<id>,<factory>];`.
   */
  const CHUNK =
    "module.exports=[7,a=>{a.v(()=>1)},8,b=>{b.v(2)}];\n" +
    "//# sourceMappingURL=gap.js.map\n";

  /** What V8 reports for CHUNK: both factories ran, `()=>1` never did. */
  const CHUNK_FUNCTIONS = (
    [
      [0, 49, 1], // the chunk
      [18, 33, 1], // a=>{…}
      [26, 31, 0], // ()=>1
      [36, 47, 1], // b=>{…}
    ] as const
  ).map(([startOffset, endOffset, count]) => ({
    functionName: "",
    isBlockCoverage: true,
    ranges: [{ startOffset, endOffset, count }],
  }));

  /**
   * CHUNK and its index map: a section per module and, with `gaps`, the gap
   * section Next 16.5 puts after each. gap-probe's map ends with a segment
   * at column 36, past its gap at 33, as a module's map did in 81 of the 858
   * chunks of a 16.5.0 run.
   */
  const gapChunk = (gaps = true) =>
    serverChunk(
      "gap",
      {
        version: 3,
        sources: [],
        sections: [
          section(0, {
            version: 3,
            sources: ["../../../lib/gap-probe.ts"],
            sourcesContent: [PROBE],
            names: [],
            // Columns 18, 26 and 36 to 1:0, 1:21 and 1:28 of gap-probe.ts.
            mappings: "kBAAA,QAAqB,UAAO",
          }),
          ...(gaps ? [section(33, GAP)] : []),
          section(40, {
            version: 3,
            sources: ["../../../lib/gap-other.ts"],
            sourcesContent: [OTHER],
            names: [],
            mappings: "AAAA",
          }),
          ...(gaps ? [section(47, GAP)] : []),
        ],
      },
      CHUNK,
    );

  /**
   * The `FN`, `FNDA` and `DA` records of each file in an lcov written from
   * one run of `url` under `options`.
   */
  async function reported(options: CoverageReportOptions, url: string) {
    const outputDir = path.join(root, "report");
    const report = new CoverageReport({
      ...options,
      // The config's own baseDir, the repository: monocart resolves the
      // chunk's `../../../lib/…` sources against it, as the real run does.
      outputDir,
      logging: "error",
      reports: ["lcovonly"],
    });
    await report.add([
      {
        url,
        // `add` needs the text; `addFromDir` reads it for a server dump.
        source: readFileSync(fileURLToPath(url), "utf8"),
        functions: CHUNK_FUNCTIONS,
      },
    ]);
    await report.generate();
    const lcov = readFileSync(path.join(outputDir, "lcov.info"), "utf8");
    const records: Record<string, string[]> = {};
    let file: string[] = [];
    for (const line of lcov.split("\n")) {
      if (line.startsWith("SF:")) {
        file = [];
        records[line.slice(3)] = file;
      } else if (/^(FN|FNDA|DA):/.test(line)) {
        file.push(line);
      }
    }
    return records;
  }

  it("reports every module of a chunk with gap sections", async () => {
    // The function records pin how the config accepts gap sections. Naming
    // a placeholder source loses `b=>{…}`, which ends after gap-other's last
    // mapping; dropping the sections lets gap-probe's segment at column 36
    // claim its start. Either way gap-other.ts reports no function.
    expect(await reported(coverageOptions, gapChunk())).toEqual({
      "lib/gap-other.ts": [
        "FN:1,(anonymous_0)",
        "FNDA:1,(anonymous_0)",
        "DA:1,1",
      ],
      "lib/gap-probe.ts": [
        "FN:1,(anonymous_0)",
        "FN:1,(anonymous_1)",
        "FNDA:1,(anonymous_0)",
        "FNDA:0,(anonymous_1)",
        "DA:1,1",
      ],
    });
  });

  // monocart's own resolver, without the config's.
  const { sourceMapResolver: _ours, ...monocartOwn } = coverageOptions;

  it("boundary: monocart's own resolver reports a chunk with gap sections as the chunk itself", async () => {
    // What the e2e report did on Next 16.5 before the config's resolver
    // accepted gap sections. Should monocart ever accept them itself, this
    // fails, and `acceptGapSections` in mcr.config.mjs can go.
    // The chunk sits outside the repository, so its key keeps the temp path.
    expect(Object.keys(await reported(monocartOwn, gapChunk()))).toEqual([
      expect.stringMatching(/\/\.next\/server\/chunks\/gap\.js$/),
    ]);
  });

  it("control: monocart's own resolver reports the same chunk's modules once its gap sections are gone", async () => {
    // The boundary above also goes green when monocart cannot read the map
    // at all. Here the same map path and loader produce our modules, so the
    // gap sections are what it refuses.
    expect(Object.keys(await reported(monocartOwn, gapChunk(false)))).toEqual([
      "lib/gap-other.ts",
      "lib/gap-probe.ts",
    ]);
  });
});
