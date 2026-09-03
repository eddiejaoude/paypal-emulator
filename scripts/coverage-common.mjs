// Shared coverage configuration used by the unit provider (vitest.config.ts),
// the e2e report (mcr.config.js) and the merge step (coverage-merge.mjs).
//
// Design note — where "all" (untested-file injection at 0%) lives:
// It runs ONCE, in the merged report (coverage-merge.mjs), never per-suite.
// A per-suite `all` injects a 0% placeholder with no usable source map; when
// merged, that placeholder overrides the real coverage the *other* suite
// measured for the same file (e.g. a component covered only by e2e, or a lib
// module covered only by unit), silently zeroing it. The merge builds its
// tested-file map from the real unit+e2e data first, so injecting the
// never-covered remainder there is the only place it can't clobber anything.

import ts from "typescript";

/** The three product dirs that carry runtime logic worth measuring. */
export const SOURCE_DIRS = ["lib", "app", "components"];

/**
 * Normalizes a source path that monocart derived from a Turbopack source map
 * back to a repo-relative one.
 *
 * Server chunks carry `file:///abs/path/components/x.tsx` sources, which
 * monocart makes relative to baseDir — `components/x.tsx`. CLIENT chunks carry
 * `turbopack:///[project]/components/x.tsx`: a non-file URL, so monocart keeps
 * its pathname verbatim and the source lands under `[project]/components/x.tsx`.
 * That single prefix is why the whole browser half was collected and then
 * thrown away — `isMeasuredSource` (anchored at `lib|app|components`) rejected
 * it, and the SSR entry for the same file, which normalized correctly, was the
 * only one left to report. Stripping the prefix makes both halves agree on one
 * key, so monocart merges their ranges instead of dropping one (#93).
 *
 * Passed as monocart's `sourcePath` option wherever Turbopack output is read
 * (the e2e report and the merge, which re-reads the same raw source maps).
 */
export const normalizeTurbopackSourcePath = (sourcePath) =>
  String(sourcePath).replace(/^\[project\]\//, "");

/**
 * Which unpacked source paths count toward coverage. Every exclusion is
 * justified inline — no silent exemptions (see #73 §1.5).
 */
export const isMeasuredSource = (sourcePath) => {
  const p = String(sourcePath).replace(/\\/g, "/");
  // Only real product source files (.ts/.tsx under lib/app/components). This
  // one gate also rejects the noise Turbopack unpacks into the V8 data:
  //   • .next/**/*.js chunks that couldn't be remapped to a source,
  //   • server-action shims named "app/actions/data<hash> text/javascript",
  //   • "<file>.tsx/__nextjs-internal-proxy.mjs" RSC proxies,
  //   • .mdx doc pages (prose, not logic).
  // tests/** and e2e/** (the suites) and node_modules (third-party) fall out too.
  if (!/^(lib|app|components)\/[^ ]*\.(ts|tsx)$/.test(p)) return false;
  // Belt and braces: any generated Next internal proxy that still matched.
  if (p.includes("__nextjs-internal")) return false;
  // *.d.ts are type declarations — no executable lines to cover.
  if (p.endsWith(".d.ts")) return false;
  // lib/mock.ts (~20KB) is pure seed-fixture data with no branches; counting it
  // would dilute the number without measuring any behaviour.
  if (p === "lib/mock.ts") return false;
  // lib/sample-events.ts / lib/sample-requests.ts are likewise static fixtures.
  if (/^lib\/sample-.*\.ts$/.test(p)) return false;
  return true;
};

/**
 * monocart's `all` walks SOURCE_DIRS and injects any never-covered file at 0%,
 * so an untested module can't hide simply by never being loaded. The raw source
 * is TS/TSX, which acorn can't parse, so each file is transpiled to plain JS
 * first. No source map is emitted on purpose: a source map makes monocart treat
 * these as dist files and unpack them, which collapses the injected set — and
 * for a wholly-uncovered file the transpiled line span is an honest stand-in.
 */
export const untestedTransformer = async (entry) => {
  const out = ts.transpileModule(entry.source, {
    fileName: entry.sourcePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.React,
    },
  });
  entry.source = out.outputText;
};

/** `all` option for the merged report only. */
export const untestedAll = {
  dir: SOURCE_DIRS,
  // Only the extensions we ship logic in; assets/styles carry no coverage.
  filter: (filePath) => {
    const p = String(filePath).replace(/\\/g, "/");
    if (p.endsWith(".d.ts")) return false;
    return /\.(ts|tsx)$/.test(p) ? "js" : false;
  },
  transformer: untestedTransformer,
};

/**
 * Parse an lcov.info into per-file line data. Returns a Map keyed by the
 * normalized (forward-slash) source path, each value `{ da: Map<line, hits> }`
 * built from the `DA:` records — the authoritative per-line hit counts every
 * coverage gate in this repo agrees on.
 */
export const parseLcov = (text) => {
  const files = new Map();
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const sourcePath = line.slice(3).replace(/\\/g, "/");
      current = { da: new Map() };
      files.set(sourcePath, current);
    } else if (line === "end_of_record") {
      current = null;
    } else if (current && line.startsWith("DA:")) {
      const [ln, hits] = line.slice(3).split(",");
      current.da.set(Number(ln), Number(hits));
    }
  }
  return files;
};

/**
 * Line coverage percentage over the files whose path satisfies `predicate`
 * (defaults to all). Rounded to two decimals to match monocart's own output.
 */
export const linesPct = (files, predicate = () => true) => {
  let found = 0;
  let hit = 0;
  for (const [sourcePath, data] of files) {
    if (!predicate(sourcePath)) continue;
    for (const hits of data.da.values()) {
      found += 1;
      if (hits > 0) hit += 1;
    }
  }
  if (found === 0) return 100;
  return Math.round((hit / found) * 10000) / 100;
};
