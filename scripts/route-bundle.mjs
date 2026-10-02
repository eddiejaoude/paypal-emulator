#!/usr/bin/env node
/**
 * route-bundle — prints a route's First Load JS from an existing build.
 *
 *   npm run build
 *   npm run bundle:routes                           # the two journeys routes
 *   npm run bundle:routes -- /dashboard/webhooks /  # any app/ page paths
 *
 * Next 16 no longer prints the number: "Next.js 16 removes the `size` and
 * `First Load JS` metrics from the `next build` output"
 * (node_modules/next/dist/docs/01-app/02-guides/upgrading/version-16.md,
 * Performance Improvements). The build's own manifests still hold it, so this
 * reads them rather than adding a bundle analyzer dependency (#638).
 *
 * The method is the one PR #637 measured the journeys routes with:
 *
 *   First Load JS  the root main files from `.next/build-manifest.json`, plus
 *                  every JS file the route's
 *                  `page_client-reference-manifest.js` lists for its segments
 *                  (root layout, boundaries, nested layouts, the page),
 *                  each file counted once.
 *   Page only      the page segment's files that no root file and no other
 *                  segment also loads: what navigating to this page costs
 *                  on top of what its layouts already paid for.
 *
 * Sizes are summed raw and gzipped (level 9, node:zlib). A kB here is 1024
 * bytes: that is the unit PR #637's before and after table was measured in
 * (its 632.3 kB raw is 647,484 bytes), so numbers stay comparable with it.
 *
 * It never builds. It measures whatever `.next/` in the current directory
 * holds, so a stale build gives stale numbers. A missing manifest or chunk is
 * an error naming the file, never a zero.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/** What `npm run bundle:routes` measures with no arguments. */
export const DEFAULT_ROUTES = [
  "/dashboard/journeys",
  "/dashboard/journeys/[id]",
];

/** A build file the measurement needs is missing or unreadable. */
export class BuildOutputError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "BuildOutputError";
  }
}

/**
 * @typedef {{ files: number, raw: number, gzip: number }} Size
 * @typedef {{ route: string, firstLoad: Size, pageOnly: Size }} RouteBundle
 */

/**
 * @param {string} path
 * @param {string} why  what the file is, for the error when it is missing
 * @returns {string}
 */
function readBuildFile(path, why) {
  if (!existsSync(path)) {
    throw new BuildOutputError(`${path} is missing: ${why}`);
  }
  return readFileSync(path, "utf8");
}

/**
 * Parses build output as JSON, failing with an error that names the file
 * rather than a bare SyntaxError, so a truncated or reshaped file says which
 * one it is.
 *
 * @param {string} path
 * @param {string} text
 * @param {string} why  what is wrong, for the error when it does not parse
 * @returns {any}
 */
function parseBuildJson(path, text, why) {
  try {
    return JSON.parse(text);
  } catch {
    throw new BuildOutputError(`${path} ${why}`);
  }
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isFileList(value) {
  return (
    Array.isArray(value) && value.every((file) => typeof file === "string")
  );
}

/**
 * The root main files every App Router page loads.
 *
 * @param {string} nextDir
 * @returns {string[]}
 */
function rootMainFiles(nextDir) {
  const path = join(nextDir, "build-manifest.json");
  const manifest = parseBuildJson(
    path,
    readBuildFile(
      path,
      "run `npm run build` first. This script measures an existing build and never builds one.",
    ),
    "is not valid JSON: rerun `npm run build`, it may have stopped part way.",
  );
  if (!isFileList(manifest?.rootMainFiles)) {
    throw new BuildOutputError(`${path} has no rootMainFiles list.`);
  }
  return manifest.rootMainFiles;
}

/**
 * The JS files per segment that the route's client reference manifest lists.
 * The file is a script assigning one JSON object
 * (`globalThis.__RSC_MANIFEST["/x/page"] = {...};`), so the object is parsed
 * as JSON rather than the build output being executed.
 *
 * @param {string} nextDir
 * @param {string} route
 * @returns {Record<string, string[]>}
 */
function segmentFiles(nextDir, route) {
  const path = join(
    nextDir,
    "server",
    "app",
    route,
    "page_client-reference-manifest.js",
  );
  const text = readBuildFile(
    path,
    `${route} has no client reference manifest in this build. Pass the route as its app/ page path (for example /dashboard/journeys/[id]) and rebuild if the page is new.`,
  );
  const match =
    /^globalThis\.__RSC_MANIFEST\["(?:[^"\\]|\\.)*"\]\s*=\s*(\{.*\});?$/m.exec(
      text,
    );
  if (!match?.[1]) {
    throw new BuildOutputError(
      `${path} does not assign a manifest object in the shape this script reads.`,
    );
  }
  const entries = parseBuildJson(
    path,
    match[1],
    "does not assign a JSON manifest object in the shape this script reads.",
  ).entryJSFiles;
  if (!entries || typeof entries !== "object") {
    throw new BuildOutputError(`${path} has no entryJSFiles map.`);
  }
  for (const [key, files] of Object.entries(entries)) {
    if (!isFileList(files)) {
      throw new BuildOutputError(
        `${path} has a ${key} segment that is not a list of file names.`,
      );
    }
  }
  return entries;
}

/**
 * Raw and gzip bytes of each file, read once however many routes share it.
 *
 * @param {string} nextDir
 * @param {Map<string, { raw: number, gzip: number }>} cache
 * @param {Iterable<string>} files  paths relative to `.next/`
 * @returns {Size}
 */
function sizeOf(nextDir, cache, files) {
  const size = { files: 0, raw: 0, gzip: 0 };
  for (const file of files) {
    let bytes = cache.get(file);
    if (!bytes) {
      const path = join(nextDir, file);
      if (!existsSync(path)) {
        throw new BuildOutputError(
          `${path} is missing: a manifest lists it, so .next/ is incomplete. Run \`npm run build\` again.`,
        );
      }
      const buffer = readFileSync(path);
      bytes = {
        raw: buffer.length,
        gzip: gzipSync(buffer, { level: 9 }).length,
      };
      cache.set(file, bytes);
    }
    size.files += 1;
    size.raw += bytes.raw;
    size.gzip += bytes.gzip;
  }
  return size;
}

/**
 * Measures each route's First Load JS and page-only share in `nextDir`.
 *
 * @param {string} nextDir  the `.next/` directory of a finished build
 * @param {string[]} routes  app/ page paths such as `/dashboard/journeys/[id]`
 * @returns {RouteBundle[]}
 */
export function measureRoutes(nextDir, routes) {
  const root = rootMainFiles(nextDir);
  /** @type {Map<string, { raw: number, gzip: number }>} */
  const cache = new Map();
  return routes.map((route) => {
    if (!route.startsWith("/")) {
      throw new BuildOutputError(
        `${route} is not a route: pass an app/ page path starting with /.`,
      );
    }
    const segments = segmentFiles(nextDir, route);
    const pageKey = `[project]/app${route === "/" ? "" : route}/page`;
    const pageFiles = segments[pageKey];
    if (!pageFiles) {
      throw new BuildOutputError(
        `${join(nextDir, "server", "app", route, "page_client-reference-manifest.js")} has no ${pageKey} segment.`,
      );
    }
    const isJs = (/** @type {string} */ file) => file.endsWith(".js");
    const shared = new Set(root);
    for (const [key, files] of Object.entries(segments)) {
      if (key !== pageKey) for (const file of files) shared.add(file);
    }
    const firstLoad = new Set([...shared, ...pageFiles]);
    const pageOnly = new Set(pageFiles.filter((file) => !shared.has(file)));
    return {
      route,
      firstLoad: sizeOf(nextDir, cache, [...firstLoad].filter(isJs)),
      pageOnly: sizeOf(nextDir, cache, [...pageOnly].filter(isJs)),
    };
  });
}

/**
 * @param {Size} size
 * @returns {string}
 */
function describe(size) {
  const kB = (/** @type {number} */ bytes) => `${(bytes / 1024).toFixed(1)} kB`;
  const files = size.files === 1 ? "1 file" : `${size.files} files`;
  return `${kB(size.gzip)} gzip, ${kB(size.raw)} raw, ${files}`;
}

/**
 * @param {RouteBundle[]} bundles
 * @returns {string}
 */
export function formatReport(bundles) {
  return bundles
    .map(
      (bundle) =>
        `${bundle.route}\n` +
        `  First Load JS: ${describe(bundle.firstLoad)}\n` +
        `  Page only:     ${describe(bundle.pageOnly)}`,
    )
    .join("\n\n");
}

function main() {
  const args = process.argv.slice(2);
  const routes = (args.length > 0 ? args : DEFAULT_ROUTES).map((route) =>
    route.length > 1 ? route.replace(/\/+$/, "") : route,
  );
  try {
    console.log(formatReport(measureRoutes(".next", routes)));
  } catch (error) {
    if (!(error instanceof BuildOutputError)) throw error;
    console.error(`bundle:routes: ${error.message}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
