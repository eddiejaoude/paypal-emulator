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
import path from "node:path";
import {
  diskPathFor,
  isMeasuredSource,
  normalizeTurbopackSourcePath,
  readIfExists,
} from "./scripts/coverage-common.mjs";
import { E2E_COVERAGE_REPORT_DIR } from "./e2e/support/data-dirs.mjs";

/** Turbopack emits helper chunks we never author — drop them from the entry set. */
const isInternalChunk = (url) => /_next-internal_|\[externals\]/.test(url);

/** Parsed JSON at `file`, or null when it's missing or malformed. */
const readJsonIfExists = (file) => {
  const text = readIfExists(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Disk path of a chunk's source map.
 *
 * Server chunks get a sibling `<chunk>.js.map` (223/223 in a COVERAGE=1 build),
 * so the sibling guess holds. Client chunks DO NOT: Turbopack hashes the map's
 * name independently of the chunk's, so `<chunk>.js.map` exists for 0 of the 31
 * client chunks and the only way to the map is the chunk's own
 * `sourceMappingURL` comment (#93). Read it and resolve relative to the chunk.
 */
const mapPathFor = (url) => {
  const dist = diskPathFor(url);
  const sibling = `${dist}.map`;
  if (fs.existsSync(sibling)) return sibling;
  const source = readIfExists(dist);
  const named = source && /\/\/#\s*sourceMappingURL=(\S+)/.exec(source);
  if (!named) return sibling;
  return path.join(path.dirname(dist), decodeURIComponent(named[1]));
};

/**
 * Every source a map names, its index-map sections included. Next 16.5 writes
 * an index map for nearly every chunk (907 of 911 in a COVERAGE=1 build): a
 * top-level `sources: []` beside `sections[].map`, which hold the real
 * sources. Reading the top level alone matched no chunk, so the entry filter
 * dropped all of them and the e2e report came out empty (#1496). monocart
 * flattens the sections of a map it accepts, but only after the filter has
 * run, so the filter reads them for itself; `acceptGapSections` below handles
 * the maps monocart would refuse.
 */
const mapSources = (map) => [
  ...(Array.isArray(map?.sources) ? map.sources : []),
  ...(Array.isArray(map?.sections)
    ? map.sections.flatMap((section) => mapSources(section?.map))
    : []),
];

/**
 * True when a chunk's source map names at least one of our own files. Turbopack
 * emits barrel/stub chunks whose map names no source (or only externals); with
 * nothing to unpack, monocart would otherwise keep the minified dist chunk as a
 * bogus ".next/server/chunks/*.js" entry. Reading the map here (sync, at filter
 * time) drops exactly those without losing any real chunk. #73 §1.6 spike.
 */
const touchesOurSource = (url) => {
  const map = readJsonIfExists(mapPathFor(url));
  if (!map) {
    // No readable map: let monocart try — better a rare stray entry than a
    // dropped real one.
    return true;
  }
  return mapSources(map).some((s) =>
    /(^|\/|\[project\]\/)(lib|app|components)\//.test(String(s)),
  );
};

/**
 * Make Next 16.5's gap sections acceptable to monocart, in place.
 *
 * Between two modules, an index map has a section with no sources whose
 * mappings are a single unmapped segment, `"A"` (3526 of the 4534 sourceless
 * sections in a COVERAGE=1 build). monocart 3.3.1 refuses a map with no
 * sources and a non-empty `mappings` (`isValidBasicMap` in
 * node_modules/monocart-coverage-reports/lib/converter/collect-source-maps.js),
 * and one refused section refuses the whole index map. 783 of 907 maps were
 * refused, so their chunks reached lcov.info as `.next/…` files instead of our
 * sources (#1496).
 *
 * An empty `mappings` is the sourceless shape monocart accepts, and emptying
 * it loses nothing monocart reads: `decodeSourceMappings` (in
 * node_modules/monocart-coverage-reports/lib/converter/converter.js) skips a
 * segment with no source. Kept, the segment's one effect is to count as the
 * last on its line, so the module that ends a line gets no end-of-line
 * mapping, and the last module of a chunk loses every function that ends after
 * its last mapping. Naming a placeholder source instead keeps the segment: on
 * one 16.5.0 run that reported 40 fewer functions and 63 fewer lines. The
 * cost: the end-of-line mapping also covers the glue after the last module of
 * a line, so that run reported 37 more lines holding only closing brackets and
 * 34 fewer branches than the placeholder.
 *
 * The section stays, because monocart stops each section's mappings at the
 * next section's offset (`flatten` in the same package's
 * lib/converter/flatten-source-maps.js), and a module's map can run past the
 * gap into the glue after it (81 of that run's 858 chunks). Dropping the
 * section would map that glue to the module. "reports every module of a chunk
 * with gap sections" in tests/unit/coverage-e2e-inputs.test.ts pins both.
 */
const acceptGapSections = (map) => {
  if (!Array.isArray(map?.sections)) return map;
  for (const { map: section } of map.sections) {
    if (Array.isArray(section?.sources) && section.sources.length === 0) {
      section.mappings = "";
    }
  }
  return map;
};

/**
 * Resolve a chunk's source map from disk instead of over HTTP.
 *
 * monocart's default resolver reads the `sourceMappingURL` comment and, for a
 * client chunk, requests `http://host/_next/static/chunks/<hash>.js.map` from
 * the PayPal Emulator server that happens to still be running. The build that produced
 * the chunk is right there on disk, so read it there: no request per chunk per
 * test, and the browser half no longer depends on Next choosing to serve
 * `.map` files (#93).
 */
const sourceMapResolver = async (url, defaultResolver) =>
  acceptGapSections(
    readJsonIfExists(diskPathFor(url)) ?? (await defaultResolver(url)),
  );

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
  name: "PayPal Emulator e2e coverage",
  // Repo root — source paths are normalized relative to it.
  baseDir: process.cwd(),
  outputDir: E2E_COVERAGE_REPORT_DIR,
  entryFilter,
  sourceMapResolver,
  // Client chunks name their sources `turbopack:///[project]/…`; strip the
  // prefix so they land on the same key as the server half (#93).
  sourcePath: normalizeTurbopackSourcePath,
  // Only our own product source survives after the chunks are unpacked.
  sourceFilter: isMeasuredSource,
  // v8 html for humans, console-details in the CI log, lcov for the gate, raw
  // for the cross-suite merge.
  reports: ["v8", "console-details", "lcovonly", ["raw", { outputDir: "raw" }]],
  lcov: true,
};

export default config;
