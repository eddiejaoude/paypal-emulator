/**
 * Tests for `npm run bundle:routes` (scripts/route-bundle.mjs).
 *
 * The number it prints backs bundle-size claims in pull requests (#638), so
 * the contract is the arithmetic: a chunk two segments share is counted once
 * in First Load JS and never in page only, and a missing build file is an
 * error naming it rather than a zero. Each case builds a synthetic `.next/`
 * under a throwaway root, never the checkout's.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { formatReport, measureRoutes } from "../../scripts/route-bundle.mjs";

const SCRIPT = resolve(import.meta.dirname, "../../scripts/route-bundle.mjs");

/** Distinct, compressible chunk bodies, so raw and gzip totals differ. */
const CHUNKS = {
  "root.js": "self.root=" + "r".repeat(400) + ";",
  "layout.js": "self.layout=" + "l".repeat(300) + ";",
  "shared.js": "self.shared=" + "s".repeat(200) + ";",
  "page.js": "self.page=" + "p".repeat(100) + ";",
};
type Chunk = keyof typeof CHUNKS;

/** A chunk's path relative to `.next/`, as the manifests list it. */
const c = (name: string) => `static/chunks/${name}`;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function write(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

/**
 * A throwaway `.next/` holding the chunks, a build manifest whose root main
 * file is `root.js`, and one client reference manifest per route, written in
 * the two-line shape `next build` emits.
 */
function seedBuild(
  routes: Record<string, Record<string, string[]>>,
  { buildManifest = true } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "paypal-emulator-route-bundle-"));
  roots.push(root);
  const next = join(root, ".next");
  for (const [file, body] of Object.entries(CHUNKS)) {
    write(join(next, "static/chunks", file), body);
  }
  if (buildManifest) {
    write(
      join(next, "build-manifest.json"),
      JSON.stringify({
        polyfillFiles: [],
        rootMainFiles: [c("root.js")],
        pages: { "/_app": [] },
      }),
    );
  }
  for (const [route, entryJSFiles] of Object.entries(routes)) {
    const key = JSON.stringify(`${route === "/" ? "" : route}/page`);
    write(
      join(next, "server", "app", route, "page_client-reference-manifest.js"),
      "globalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};\n" +
        `globalThis.__RSC_MANIFEST[${key}] = ${JSON.stringify({ clientModules: {}, entryCSSFiles: {}, entryJSFiles })};\n\n`,
    );
  }
  return next;
}

/** The size the script must report for these chunks, computed per file. */
function sizeOf(...files: Chunk[]) {
  return {
    files: files.length,
    raw: files.reduce((sum, file) => sum + Buffer.byteLength(CHUNKS[file]), 0),
    gzip: files.reduce(
      (sum, file) => sum + gzipSync(CHUNKS[file], { level: 9 }).length,
      0,
    ),
  };
}

const ROUTE = "/dashboard/journeys/[id]";

describe("npm run bundle:routes", () => {
  it("counts a chunk two segments share once in First Load JS and leaves it out of page only", () => {
    const next = seedBuild({
      [ROUTE]: {
        "[project]/app/layout": [],
        "[project]/app/dashboard/layout": [c("layout.js"), c("shared.js")],
        [`[project]/app${ROUTE}/page`]: [c("shared.js"), c("page.js")],
      },
    });

    expect(measureRoutes(next, [ROUTE])).toEqual([
      {
        route: ROUTE,
        firstLoad: sizeOf("root.js", "layout.js", "shared.js", "page.js"),
        pageOnly: sizeOf("page.js"),
      },
    ]);
  });

  it("reports an empty page only when every page chunk is also a root or layout file", () => {
    const next = seedBuild({
      "/dashboard/journeys": {
        "[project]/app/dashboard/layout": [c("shared.js")],
        "[project]/app/dashboard/journeys/page": [c("root.js"), c("shared.js")],
      },
    });

    const [bundle] = measureRoutes(next, ["/dashboard/journeys"]);
    expect(bundle?.firstLoad).toEqual(sizeOf("root.js", "shared.js"));
    expect(bundle?.pageOnly).toEqual({ files: 0, raw: 0, gzip: 0 });
  });

  it("reads the root route's manifest from server/app itself", () => {
    const next = seedBuild({
      "/": { "[project]/app/page": [c("page.js")] },
    });

    const [bundle] = measureRoutes(next, ["/"]);
    expect(bundle?.pageOnly).toEqual(sizeOf("page.js"));
  });

  it("fails naming build-manifest.json when there is no build", () => {
    const next = seedBuild({}, { buildManifest: false });

    expect(() => measureRoutes(next, [ROUTE])).toThrow(
      `${join(next, "build-manifest.json")} is missing`,
    );
  });

  it("fails naming the client reference manifest of a route the build does not have", () => {
    const next = seedBuild({});

    expect(() => measureRoutes(next, ["/dashboard/nope"])).toThrow(
      `${join(next, "server/app/dashboard/nope/page_client-reference-manifest.js")} is missing`,
    );
  });

  it("fails naming a chunk a manifest lists but the build lacks", () => {
    const next = seedBuild({
      [ROUTE]: { [`[project]/app${ROUTE}/page`]: [c("gone.js")] },
    });

    expect(() => measureRoutes(next, [ROUTE])).toThrow(
      `${join(next, c("gone.js"))} is missing`,
    );
  });

  it("fails naming a client reference manifest whose object is not JSON", () => {
    const next = seedBuild({});
    const manifest = join(
      next,
      "server/app/x/page_client-reference-manifest.js",
    );
    write(
      manifest,
      'globalThis.__RSC_MANIFEST["/x/page"] = {entryJSFiles:{}};\n',
    );

    expect(() => measureRoutes(next, ["/x"])).toThrow(
      `${manifest} does not assign a JSON manifest object`,
    );
  });

  it("fails naming the segment when a manifest lists its files as anything but a list of names", () => {
    const next = seedBuild({});
    const manifest = join(
      next,
      "server/app/x/page_client-reference-manifest.js",
    );
    // A string here would otherwise be read character by character and
    // silently drop the layout's chunk from First Load JS.
    write(
      manifest,
      `globalThis.__RSC_MANIFEST["/x/page"] = ${JSON.stringify({
        entryJSFiles: {
          "[project]/app/layout": c("shared.js"),
          "[project]/app/x/page": [c("page.js")],
        },
      })};\n`,
    );

    expect(() => measureRoutes(next, ["/x"])).toThrow(
      `${manifest} has a [project]/app/layout segment that is not a list of file names.`,
    );
  });

  it("fails naming build-manifest.json when a build stopped part way through writing it", () => {
    const next = seedBuild({});
    write(join(next, "build-manifest.json"), '{"rootMainFiles": ["static/');

    expect(() => measureRoutes(next, [ROUTE])).toThrow(
      `${join(next, "build-manifest.json")} is not valid JSON`,
    );
  });

  it("prints the default journeys routes and exits 0 against a build", () => {
    const next = seedBuild({
      "/dashboard/journeys": {
        "[project]/app/dashboard/journeys/page": [],
      },
      [ROUTE]: { [`[project]/app${ROUTE}/page`]: [c("page.js")] },
    });

    const run = spawnSync(process.execPath, [SCRIPT], {
      cwd: dirname(next),
      encoding: "utf8",
    });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("/dashboard/journeys\n  First Load JS:");
    expect(run.stdout).toContain(`${ROUTE}\n  First Load JS:`);
  });

  it("exits non-zero naming the missing file when the directory has no build", () => {
    const empty = mkdtempSync(join(tmpdir(), "paypal-emulator-route-bundle-"));
    roots.push(empty);

    const run = spawnSync(process.execPath, [SCRIPT], {
      cwd: empty,
      encoding: "utf8",
    });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(".next/build-manifest.json is missing");
  });

  it("prints kB of 1024 bytes, the unit PR #637's table used, so numbers compare with it", () => {
    const report = formatReport([
      {
        route: ROUTE,
        firstLoad: { files: 16, raw: 698_341, gzip: 209_178 },
        pageOnly: { files: 1, raw: 1024, gzip: 0 },
      },
    ]);

    expect(report).toBe(
      `${ROUTE}\n` +
        "  First Load JS: 204.3 kB gzip, 682.0 kB raw, 16 files\n" +
        "  Page only:     0.0 kB gzip, 1.0 kB raw, 1 file",
    );
  });
});
