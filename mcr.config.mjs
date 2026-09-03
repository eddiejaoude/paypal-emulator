// monocart-coverage-reports config for the E2E suite (see #73 §1.2).
//
// ESM (.mjs) rather than .js: this repo is CommonJS-by-default (no
// "type":"module"), and this config imports the shared source filter from
// scripts/coverage-common.mjs, which a plain CJS .js could not do. It is not
// auto-loaded by vitest-monocart (the unit provider passes its options inline),
// so only coverage-e2e.mjs and e2e/support/coverage-fixture.ts consume it.
//
// No `all` here: untested-file injection happens once, in the merged report
// (coverage-merge.mjs). Injecting 0% placeholders into the e2e raw would
// override the real coverage the unit suite measured for the same file when the
// two are merged (proven — a no-map 0% entry wins over mapped real data).

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { isMeasuredSource } from "./scripts/coverage-common.mjs";

/** Turbopack emits helper chunks we never author — drop them from the entry set. */
const isInternalChunk = (url) => /_next-internal_|\[externals\]/.test(url);

/** Disk path of a chunk's source map, for both server (file://) and client (http) urls. */
const mapPathFor = (url) => {
  if (url.startsWith("file://")) return `${fileURLToPath(url)}.map`;
  const rel = url.replace(/^https?:\/\/[^/]+\/_next\//, ".next/").split("?")[0];
  return `${rel}.map`;
};

/**
 * True when a chunk's source map names at least one of our own files. Turbopack
 * emits barrel/stub chunks whose map has `sources: []` (or only externals); with
 * nothing to unpack, monocart would otherwise keep the minified dist chunk as a
 * bogus ".next/server/chunks/*.js" entry. Reading the map here (sync, at filter
 * time) drops exactly those without losing any real chunk. #73 §1.6 spike.
 */
const touchesOurSource = (url) => {
  try {
    const map = JSON.parse(fs.readFileSync(mapPathFor(url), "utf8"));
    return (
      Array.isArray(map.sources) &&
      map.sources.some((s) =>
        /(^|\/|\[project\]\/)(lib|app|components)\//.test(String(s)),
      )
    );
  } catch {
    // No readable map: let monocart try — better a rare stray entry than a
    // dropped real one.
    return true;
  }
};

/**
 * Keep only the production chunks Next emits for our code:
 *   • server: file://…/.next/server/chunks/*.js  (NODE_V8_COVERAGE dumps)
 *   • client: http://host/_next/static/chunks/*.js OR …/.next/static/chunks/*.js
 * then require the chunk's map to actually reference our source, so barrel/stub
 * chunks don't leak as ".next/..." files.
 */
const entryFilter = (entry) => {
  const url = String(entry.url || "");
  if (isInternalChunk(url)) return false;
  if (
    !/\.next\/server\/chunks\//.test(url) &&
    !/(^|\/)_?next\/static\/chunks\//.test(url)
  ) {
    return false;
  }
  return touchesOurSource(url);
};

/** @type {import("monocart-coverage-reports").CoverageReportOptions} */
const config = {
  name: "Studio e2e coverage",
  // Repo root — source paths are normalized relative to it.
  baseDir: process.cwd(),
  outputDir: "coverage/e2e",
  entryFilter,
  // Only our own product source survives after the chunks are unpacked.
  sourceFilter: isMeasuredSource,
  // v8 html for humans, console-details in the CI log, lcov for the gate, raw
  // for the cross-suite merge.
  reports: ["v8", "console-details", "lcovonly", ["raw", { outputDir: "raw" }]],
  lcov: true,
};

export default config;
