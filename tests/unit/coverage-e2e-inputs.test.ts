/**
 * The e2e coverage half refuses to report over missing inputs (#1007).
 *
 * One run of an unchanged tree read 62.45% e2e lines against the usual 85%,
 * and the `app/**` line floor failed on that alone (#976). Nothing said why:
 * scripts/coverage-e2e.mjs generated from whatever had arrived. It now checks
 * both halves first, and these tests hold the two checks to it:
 *
 *   • every Studio server left a dump written by `next start` itself, not
 *     only the three its boot helpers write into the same directory;
 *   • every page the coverage fixture measured reached monocart's cache, with
 *     no snapshot lost on the way.
 *
 * And that the list of servers it expects is the list the config boots,
 * read from the config under COVERAGE=1, so the check cannot drift from it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import {
  E2E_BROWSER_LEDGER_DIR,
  E2E_V8_COVERAGE_ROOT,
  serverCoverageDir,
} from "@/e2e/support/data-dirs.mjs";
import { webServersOf } from "@/e2e/support/server-selection";
import {
  EXPECTED_SERVERS,
  browserFlushProblems,
  isNextServerDump,
  serverDumpProblems,
} from "../../scripts/coverage-e2e.mjs";
import type {
  LedgerOutcome,
  LedgerRecord,
} from "../../scripts/coverage-e2e.mjs";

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

  it("are exactly the Studio servers a COVERAGE=1 run boots, in the directories they dump to", async () => {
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
const CACHE = "coverage/e2e/.cache";

const TITLE = "dashboard.spec.ts › Dashboard › renders";

/** A ledger record as the fixture writes it: `outcome`, under one test. */
const record = (
  outcome: LedgerOutcome,
  extra: { test?: string; lostFlushes?: string[] } = {},
) =>
  JSON.stringify({
    test: extra.test ?? TITLE,
    lostFlushes: extra.lostFlushes ?? [],
    ...outcome,
  } satisfies LedgerRecord);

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

    expect(result).toEqual({ problems: [], pages: 2, noScript: 0 });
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

    expect(result).toEqual({ problems: [], pages: 1, noScript: 1 });
  });

  it("reports a page whose teardown never finished", () => {
    const result = checkBrowser({
      [LEDGER]: {
        "a.json": record(cachedAs("abc")),
        "b.json": record(
          { status: "started" },
          { test: "approve.spec.ts › approves" },
        ),
      },
      [CACHE]: { "coverage-abc.json": "{}" },
    });

    expect(result.problems).toEqual([
      expect.stringMatching(
        /^"approve\.spec\.ts › approves": coverage started but the page's teardown never finished/,
      ),
    ]);
    expect(result.pages).toBe(1);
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
        /1 snapshot\(s\) taken before a navigation failed.*has been closed/,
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

  it.each([
    ["cut short mid-write", '{"test":"x","stat'],
    ["missing its status", JSON.stringify({ test: "x", lostFlushes: [] })],
    [
      "holding a status the fixture never writes",
      JSON.stringify({ test: "x", lostFlushes: [], status: "done" }),
    ],
    [
      "cached with no cache id",
      JSON.stringify({ test: "x", lostFlushes: [], status: "cached" }),
    ],
    [
      "cached with an empty cache id",
      JSON.stringify({
        test: "x",
        lostFlushes: [],
        status: "cached",
        cacheId: "",
      }),
    ],
    [
      "holding a lost flush that is not a message",
      JSON.stringify({ test: "x", lostFlushes: [1], status: "no-script" }),
    ],
    [
      "with a title that is not a string",
      JSON.stringify({ test: 7, lostFlushes: [], status: "no-script" }),
    ],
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
