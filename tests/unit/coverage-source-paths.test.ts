/**
 * The path rules that decide WHICH file a measured line is charged to (#223).
 * They are invisible in a coverage percentage and expensive to find: a wrong
 * key only shows up as a per-file row in a 6-minute merged report.
 *
 * `app/dashboard/@modal/(...)approve/page.tsx` reached the source map as
 * `app/dashboard/%40modal/(...)approve/page.tsx`. That key passes
 * `isMeasuredSource`, so its real 3/3 coverage was reported — under a name no
 * file has. The merge's `all` walk keys off DISK paths, could not match it,
 * and injected the true path at 0% beside it: one file, counted twice, and
 * `app/**` charged five uncovered lines for a route the e2e suite drives.
 *
 * Turbopack encodes App Router segment syntax generally — parallel routes
 * (`@slot`), intercepting routes (`(.)`, `(..)`, `(...)`), route groups
 * `(name)`, dynamic segments `[id]`, `[...path]`, `[[...slug]]` — and monocart
 * runs the path through `decodeURI()` before the `sourcePath` hook, which
 * decodes `%5B %5D %28 %29` but leaves the RFC 2396 reserved set
 * (`; / ? : @ & = + $ , #`) alone. `@` is the only one of those App Router
 * uses, so `@modal` was the sole casualty — a property of `decodeURI`, not of
 * the maps, which carry `%5B...path%5D` too. Hence a decode over escapes
 * rather than a rule about `@`: the reserved set is the trap, and the next
 * convention to land in it must not need this bug found again.
 *
 * The MDX rule is the same failure from the other side: `isMeasuredSource`
 * documents that .mdx doc pages are prose, not logic, but Turbopack names the
 * compiled module of an MDX page in a shared SSR chunk `page.mdx.tsx`, which
 * is not `.mdx` — so one of eighteen docs pages was measured and seventeen
 * were not.
 *
 * And the guard that would have caught all of it on day one: a measured key
 * must name a file that exists.
 *
 * `isMeasuredEntry` asks the same question of a whole V8 entry (#1002).
 * monocart only runs `sourceFilter` over what a usable source map unpacks,
 * and it discards a map with no mappings, which is what Vite 8.4 gives a
 * JSON module. So every JSON file a unit test loaded reached the unit report
 * unfiltered, at 100%, until the entry's own path was judged too.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CoverageReport } from "monocart-coverage-reports";
import type {
  CoverageReportOptions,
  V8CoverageEntry,
} from "monocart-coverage-reports";
import {
  isMeasuredEntry,
  isMeasuredSource,
  normalizeTurbopackSourcePath,
  parseLcov,
  unresolvedSources,
} from "../../scripts/coverage-common.mjs";
import defaultConfig from "@/vitest.config.mjs";
import { isRecord } from "@/lib/type-guards";

/** The App Router path shapes Turbopack percent-encodes, one per convention. */
const APP_ROUTER_PATHS = [
  "app/dashboard/@modal/(...)approve/page.tsx",
  "app/dashboard/@feed/default.tsx",
  "app/(marketing)/pricing/page.tsx",
  "app/photos/(.)view/[id]/page.tsx",
  "app/feed/(..)profile/page.tsx",
  "app/api/mock/[...path]/route.ts",
  "app/docs/[[...slug]]/page.tsx",
];

/**
 * What Turbopack does to those paths: percent-encode the segment syntax. The
 * fix has to hold for all of it, not just the escapes `decodeURI` leaves.
 */
const encode = (path: string) =>
  path.replace(
    /[@()[\]]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

describe("normalizeTurbopackSourcePath", () => {
  it.each(APP_ROUTER_PATHS)(
    "resolves the encoded and decoded forms of %s to one key",
    (path) => {
      // Two keys for one file is the bug: the phantom carries the coverage and
      // the real path gets injected at 0% beside it.
      expect(normalizeTurbopackSourcePath(encode(path))).toBe(path);
      expect(normalizeTurbopackSourcePath(path)).toBe(path);
    },
  );

  it("still strips the client chunks' [project]/ prefix (#93)", () => {
    // The browser half's whole contribution used to be dropped on this.
    expect(
      normalizeTurbopackSourcePath("[project]/components/ui/route-modal.tsx"),
    ).toBe("components/ui/route-modal.tsx");
  });

  it("strips the prefix and decodes in one pass", () => {
    expect(normalizeTurbopackSourcePath("[project]/app/%40feed/page.tsx")).toBe(
      "app/@feed/page.tsx",
    );
  });

  it("never invents a path segment out of an escape", () => {
    // A decoded `%2F` would fabricate a directory boundary, which can move a
    // file into a scope (`lib/**`, `app/**`) it does not belong to.
    expect(normalizeTurbopackSourcePath("app/a%2Fb/page.tsx")).toBe(
      "app/a%2Fb/page.tsx",
    );
    expect(normalizeTurbopackSourcePath("app/a%20b/page.tsx")).toBe(
      "app/a%20b/page.tsx",
    );
  });

  it("survives a path that is not valid percent-encoding", () => {
    // `decodeURIComponent` throws on a lone `%`, which would abort the whole
    // report rather than mis-name one file.
    expect(normalizeTurbopackSourcePath("app/100%/page.tsx")).toBe(
      "app/100%/page.tsx",
    );
  });
});

describe("isMeasuredSource", () => {
  it.each(APP_ROUTER_PATHS)("measures %s under its decoded path", (path) => {
    expect(isMeasuredSource(path)).toBe(true);
  });

  it("rejects an MDX doc page under either name Turbopack gives it", () => {
    // app/docs/features/page.mdx is the real file; the `.tsx` name is the
    // compiled module of that same prose.
    expect(isMeasuredSource("app/docs/modes/page.mdx")).toBe(false);
    expect(isMeasuredSource("app/docs/features/page.mdx.tsx")).toBe(false);
  });

  it("measures a .tsx file that merely looks like a compiled MDX module", () => {
    // The rule keys off the `.mdx` beside it, so code named `x.mdx.tsx` — with
    // no prose behind it — is never excluded by the widened pattern.
    expect(isMeasuredSource("components/docs/render.mdx.tsx")).toBe(true);
  });

  it("still measures the .tsx pages either exclusion could swallow", () => {
    expect(isMeasuredSource("app/docs/layout.tsx")).toBe(true);
    expect(isMeasuredSource("app/page.tsx")).toBe(true);
  });
});

describe("isMeasuredEntry", () => {
  /** The file url V8 names a module in the repo by, percent-encoded. */
  const urlOf = (path: string) => pathToFileURL(join(process.cwd(), path)).href;

  it.each([
    "lib/type-guards.ts",
    "components/ui/button.tsx",
    ...APP_ROUTER_PATHS,
  ])("keeps %s, judged by the module's own path", (path) => {
    expect(isMeasuredEntry({ url: urlOf(path) })).toBe(true);
  });

  it("keeps an App Router file by the decoded url the provider hands monocart", () => {
    // vitest-monocart-coverage decodes every url before monocart sees it
    // (`decodeUrl` in its lib/provider.js), so the segment syntax arrives
    // literal rather than as the %5B escapes `urlOf` builds.
    const url = decodeURIComponent(urlOf("app/docs/[[...slug]]/page.tsx"));
    expect(url).toContain("/app/docs/[[...slug]]/page.tsx");
    expect(isMeasuredEntry({ url })).toBe(true);
  });

  it("judges the path, not a query string after it", () => {
    expect(
      isMeasuredEntry({ url: `${urlOf("lib/type-guards.ts")}?v=1a2b3c` }),
    ).toBe(true);
  });

  it.each([
    "coverage-floors.json",
    "package.json",
    "lib/explorer/catalog/index.json",
    "lib/emulator/openapi/specs/checkout_orders_v2.json",
  ])("boundary: drops %s, a JSON module the unit tests load", (path) => {
    expect(isMeasuredEntry({ url: urlOf(path) })).toBe(false);
  });

  it.each([
    "tests/unit/coverage-source-paths.test.ts",
    "scripts/coverage-common.mjs",
    "node_modules/vitest/dist/index.js",
  ])("boundary: drops %s, as sourceFilter always did", (path) => {
    expect(isMeasuredEntry({ url: urlOf(path) })).toBe(false);
  });

  it("boundary: drops a lib/ file outside the working directory", () => {
    // Judged from the working directory, as the provider judges each map's
    // source: another checkout's lib/ is not this one's.
    const elsewhere = pathToFileURL(join(tmpdir(), "lib", "x.ts")).href;
    expect(isMeasuredEntry({ url: elsewhere })).toBe(false);
  });

  it.each(["node:fs", "http://127.0.0.1:3000/_next/static/chunks/app.js"])(
    "boundary: drops %s, which is not a file",
    (url) => {
      expect(isMeasuredEntry({ url })).toBe(false);
    },
  );
});

/**
 * The unit report's filters (vitest.config.mts), run through monocart over the
 * two kinds of entry the unit suite hands it: a product module with a usable
 * map, and a JSON module as Vite 8.4 transforms it, whose map has empty
 * `mappings`. Each map has the module's own path as its one source, the way
 * the provider (`addSources` in vitest-monocart-coverage's lib/provider.js)
 * gives every map, so monocart unpacks the product module and runs
 * `sourceFilter` on it, and discards the JSON module's map.
 */
describe("the unit report's filters", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "unit-report-filters-"));
  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  /** A module that ran once, top to bottom. */
  const ran = (
    path: string,
    source: string,
    sourceMap?: object,
  ): V8CoverageEntry => ({
    url: pathToFileURL(join(process.cwd(), path)).href,
    scriptId: path,
    source,
    ...(sourceMap ? { sourceMap } : {}),
    functions: [
      {
        functionName: "",
        isBlockCoverage: true,
        ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }],
      },
    ],
  });

  const PROBE = "export const probe = () => 1;\n";

  // Fresh objects for every report: monocart moves `source` and `sourceMap`
  // off the entries it is given.
  const entries = () => [
    ran("lib/report-filter-probe.ts", PROBE, {
      version: 3,
      mappings: "AAAA",
      names: [],
      sources: ["lib/report-filter-probe.ts"],
      sourcesContent: [PROBE],
    }),
    ran("coverage-floors.json", "export default { unit: { lines: 94 } };\n", {
      version: 3,
      mappings: "",
      names: [],
      sources: ["coverage-floors.json"],
    }),
  ];

  /** The files an lcov written from `entries()` under `filters` names. */
  async function reported(
    filters: Pick<CoverageReportOptions, "entryFilter" | "sourceFilter">,
    name: string,
  ) {
    const outputDir = join(sandbox, name);
    const report = new CoverageReport({
      ...filters,
      logging: "error",
      outputDir,
      reports: ["lcovonly"],
    });
    await report.add(entries());
    await report.generate();
    const lcov = readFileSync(join(outputDir, "lcov.info"), "utf8");
    return [...parseLcov(lcov).keys()];
  }

  it("are the two path rules, so the cases below speak for the real report", () => {
    // The provider's options are not part of Vitest's coverage type (the
    // config hands them over `as never`), so they are read back as data.
    const coverage: unknown = defaultConfig.test?.coverage;
    const options = isRecord(coverage) ? coverage.coverageReportOptions : null;
    // Without options, the identity checks would compare against nothing.
    if (!isRecord(options))
      throw new Error("the default config passes monocart no options");
    expect(options.entryFilter).toBe(isMeasuredEntry);
    expect(options.sourceFilter).toBe(isMeasuredSource);
  });

  it("report the product module and not the JSON one", async () => {
    const filters = {
      entryFilter: isMeasuredEntry,
      sourceFilter: isMeasuredSource,
    };
    expect(await reported(filters, "unit")).toEqual([
      "lib/report-filter-probe.ts",
    ]);
  });

  it("boundary: sourceFilter alone reports the JSON module (#1002)", async () => {
    // What the unit report did from the move to Vitest 5 until
    // isMeasuredEntry. Should monocart ever filter such an entry itself, this
    // fails, and the entry filter can be reconsidered rather than kept on
    // trust.
    const unfiltered = await reported(
      { sourceFilter: isMeasuredSource },
      "source-filter-only",
    );
    expect(unfiltered).toEqual(
      expect.arrayContaining([
        "coverage-floors.json",
        "lib/report-filter-probe.ts",
      ]),
    );
  });
});

describe("unresolvedSources", () => {
  const report = (...paths: string[]) =>
    parseLcov(
      paths.map((p) => `SF:${p}\nDA:1,1\nend_of_record`).join("\n") + "\n",
    );

  it("names the keys that resolve to no file", () => {
    const files = report(
      "app/dashboard/%40modal/(...)approve/page.tsx",
      "app/docs/features/page.mdx.tsx",
      "app/page.tsx",
    );

    expect(unresolvedSources(files, (p) => p === "app/page.tsx")).toEqual([
      "app/dashboard/%40modal/(...)approve/page.tsx",
      "app/docs/features/page.mdx.tsx",
    ]);
  });

  it("is silent when every key names a file", () => {
    expect(unresolvedSources(report("app/page.tsx"), () => true)).toEqual([]);
  });

  it("resolves against the real tree by default", () => {
    // The gate calls it with one argument, so the default `fs.existsSync` seam
    // is the one that has to work: a phantom key must be caught without a
    // caller remembering to pass anything.
    expect(
      unresolvedSources(report("app/page.tsx", "app/never-existed.tsx")),
    ).toEqual(["app/never-existed.tsx"]);
  });
});
