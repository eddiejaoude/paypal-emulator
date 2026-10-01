// Shared coverage configuration used by the unit provider (vitest.config.ts),
// the e2e report (mcr.config.mjs), the browser fixture
// (e2e/support/coverage-fixture.ts) and the merge step (coverage-merge.mjs).
//
// Design note — where "all" (untested-file injection at 0%) lives:
// It runs ONCE, in the merged report (coverage-merge.mjs), never per-suite.
// A per-suite `all` injects a 0% placeholder with no usable source map; when
// merged, that placeholder overrides the real coverage the *other* suite
// measured for the same file (e.g. a component covered only by e2e, or a lib
// module covered only by unit), silently zeroing it. The merge builds its
// tested-file map from the real unit+e2e data first, so injecting the
// never-covered remainder there is the only place it can't clobber anything.

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** The three product dirs that carry runtime logic worth measuring. */
export const SOURCE_DIRS = ["lib", "app", "components"];

/**
 * The metrics the merged gate enforces per scope, and therefore the exact key
 * set `coverage-floors.json` must carry for `total` and every SOURCE_DIRS
 * entry.
 *
 * Exported so the gate and the unit test read the same list: with the gate
 * holding it privately, dropping `branches` from it left the gate at four
 * rows, exit 0, and the floors test still green, which is a gate that stopped
 * gating in silence (found in review of #316). Functions are absent
 * deliberately, with the reason in CONTRIBUTING.
 */
export const GATED_METRICS = ["lines", "branches"];

/**
 * Finishes the decoding monocart starts, so a source path names a real file.
 *
 * Turbopack percent-encodes every character App Router file conventions put in
 * a path segment — `@` of a parallel route, the parens of an intercepting
 * route or a route group, the brackets of a dynamic segment. Monocart then
 * runs the whole path through `decodeURI()` before this hook sees it
 * (`normalizePathDir`, node_modules/monocart-coverage-reports/lib/utils/
 * source-path.js:35), and `decodeURI` decodes `%5B %5D %28 %29` but leaves the
 * RFC 2396 reserved set — `; / ? : @ & = + $ , #` — encoded. `@` is the only
 * one of those App Router uses, which is why `[...path]` and `(...)approve`
 * arrive decoded and `@modal` alone arrives as `%40modal`: not because the
 * maps treat them differently (they carry `%5B...path%5D` too) but because
 * `decodeURI` does.
 *
 * The consequence is not a cosmetic key. `app/dashboard/%40modal/…/page.tsx`
 * still passes `isMeasuredSource`, so its lines are reported — under a name no
 * file has, while the merge's `all` walk, which keys off DISK paths, cannot
 * see that file as tested and injects the REAL path at 0% beside it. One file,
 * counted twice (#223).
 *
 * Decoded per escape rather than with `decodeURIComponent`, which throws on a
 * lone `%`; and an escape that would decode to a separator or whitespace is
 * left alone, because inventing a path segment is worse than keeping the
 * escape.
 */
const decodeSourceEscapes = (p) =>
  p.replace(/%[0-9A-Fa-f]{2}/g, (escape) => {
    const char = String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    return /[/\\\s]/.test(char) ? escape : char;
  });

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
  decodeSourceEscapes(String(sourcePath).replace(/^\[project\]\//, ""));

/**
 * Which unpacked source paths count toward coverage. Every exclusion is
 * justified inline — no silent exemptions (see #73 §1.5).
 *
 * Takes exactly one argument on purpose: it is handed to monocart as
 * `sourceFilter` and to Array#filter in the gate, both of which pass extra
 * arguments that a second parameter would silently swallow.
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
  // Turbopack names the compiled module of an MDX page `<name>.mdx.tsx` when
  // it lands in a shared SSR chunk; every other docs page keeps the `.mdx`
  // name the line above rejects, which is how seventeen of eighteen docs pages
  // were excluded and app/docs/features was measured, at 0%, for six lines of
  // prose (#223). Whether prose counts must not depend on which chunk it was
  // bundled into. Matched only when the `.mdx` beside it is a real file, so a
  // hand-written `x.mdx.tsx` — code, whatever it is called — stays measured.
  if (p.endsWith(".mdx.tsx") && fs.existsSync(p.slice(0, -".tsx".length)))
    return false;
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
 * Parse an lcov.info into per-file coverage data. Returns a Map keyed by the
 * normalized (forward-slash) source path, each value
 * `{ da: Map<line, hits>, brda: string[] }`:
 *
 *   • `da`   — the `DA:` records, the authoritative per-line hit counts every
 *              coverage gate in this repo agrees on.
 *   • `brda` — the `taken` column of each `BRDA:` record, in file order: a
 *              count, or `"-"` for a branch the run never reached at all.
 *              One entry per branch outcome, which is what a branch floor is
 *              a percentage of. `BRF:`/`BRH:` are the same numbers
 *              pre-summed, and are deliberately not read: taking the records
 *              keeps lines and branches computed the same way, over the same
 *              population, from the same file (#309).
 */
export const parseLcov = (text) => {
  const files = new Map();
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const sourcePath = line.slice(3).replace(/\\/g, "/");
      current = { da: new Map(), brda: [] };
      files.set(sourcePath, current);
    } else if (line === "end_of_record") {
      current = null;
    } else if (current && line.startsWith("DA:")) {
      const [ln, hits] = line.slice(3).split(",");
      current.da.set(Number(ln), Number(hits));
    } else if (current && line.startsWith("BRDA:")) {
      // `BRDA:<line>,<block>,<branch>,<taken>`
      current.brda.push(line.slice(5).split(",")[3] ?? "-");
    }
  }
  return files;
};

/**
 * The measured keys of a parsed report that name no file on disk.
 *
 * Every key comes from a source map, so one that resolves to nothing is worse
 * than a missing row: the lines it carries are charged to a phantom, and the
 * merge's `all` walk, which keys off DISK paths, cannot see that file as
 * tested and injects the real path at 0% beside it. That is how one
 * intercepted route (its coverage under `%40modal`) and one compiled MDX page
 * were both counted twice and took `app/**` below its floor, with nothing in
 * the report saying so (#223).
 *
 * Two causes, and the caller has to name both: a source path the normalizer
 * did not bring back to a repo-relative one, or a report generated against a
 * stale build — rename or delete a measured file, re-merge without rebuilding
 * `.next` and re-running the e2e half, and its old path is still in the raw
 * data. Both are real defects; only the first is the normalizer's.
 *
 * Asserts existence, NOT uniqueness: `fs.existsSync` is case-insensitive on
 * macOS (`App/page.tsx` resolves) and true for directories, so a key passing
 * this check names *a* file, not necessarily the right one.
 *
 * `exists` is injectable so the rule can be tested without a fixture tree.
 */
export const unresolvedSources = (files, exists = fs.existsSync) =>
  [...files.keys()].filter((sourcePath) => !exists(sourcePath));

/**
 * The raw-input directories that carry no V8 dumps, one row each.
 *
 * The merge is only as honest as the halves it is given, and monocart does not
 * insist on them: a missing `inputDir` is skipped with a `logInfo` line and the
 * report is generated from whatever is left, so `coverage:merge` answered a
 * wiped `coverage/unit/raw` with a percentage over the e2e half alone — exit 0,
 * a plausible number over the wrong population, which is the precise class
 * #231 exists to close. `if (!results)` cannot catch it: the combined dataList
 * is non-empty as long as ONE half survives.
 *
 * A missing directory and a present-but-empty one are the same fact, so an
 * unreadable dir counts as empty rather than throwing. `json` is reported
 * beside `dumps` so the refusal can tell "no coverage has been run" apart from
 * "the raw directory holds files this check does not recognise" — the second
 * would mean monocart's `coverage-*.json` naming moved, and a guard that
 * cannot say so is a guard that turns into a false refusal on a healthy run.
 *
 * This is an existence check per half, NOT a comparison of one half's key set
 * against the other's or against the `all` walk: that walk injects every
 * measured source, including the population only e2e exercises, so such a
 * check fires on correct runs (#231).
 *
 * `list` is injectable so the rule can be tested without a fixture tree, and
 * declared as the narrow `(dir) => string[]` it is used as — `readdirSync`'s
 * own overloads also answer Buffer[] and Dirent[], which a caller passing a
 * plain stub should not have to satisfy.
 *
 * @param {string[]} dirs
 * @param {(dir: string) => string[]} [list]
 * @returns {{dir: string, dumps: number, json: number}[]}
 */
export const emptyRawInputs = (dirs, list = (dir) => fs.readdirSync(dir)) =>
  dirs
    .map((dir) => {
      let names;
      try {
        names = list(dir);
      } catch {
        names = [];
      }
      return {
        dir,
        dumps: names.filter((name) => /^coverage-.*\.json$/.test(name)).length,
        json: names.filter((name) => name.endsWith(".json")).length,
      };
    })
    .filter((half) => half.dumps === 0);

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

/**
 * Branch coverage percentage over the files whose path satisfies `predicate`
 * (defaults to all), on the same scale and rounding as `linesPct`.
 *
 * A branch OUTCOME is the unit, not a branch point: `if (a && b)` contributes
 * one entry per arm, which is what makes the number lower than the line one
 * and is the whole reason for gating it. `"-"` — the outcome the run never
 * reached, because the line holding it never ran — counts as found and not
 * hit, exactly as an unexecuted line does; treating it as absent would let a
 * file with no tests at all report 100%.
 *
 * Empty population answers 100 rather than 0, matching `linesPct`: a scope
 * with no branches has no branches to miss, and a floor is a minimum.
 *
 * Annotated because a unit test calls it with a predicate: inferred from the
 * default alone the parameter reads as `() => boolean` and a `(path) => …`
 * argument is rejected.
 *
 * @param {Map<string, {da: Map<number, number>, brda: string[]}>} files
 * @param {(sourcePath: string) => boolean} [predicate]
 * @returns {number}
 */
export const branchesPct = (files, predicate = () => true) => {
  let found = 0;
  let hit = 0;
  for (const [sourcePath, data] of files) {
    if (!predicate(sourcePath)) continue;
    for (const taken of data.brda) {
      found += 1;
      if (taken !== "-" && Number(taken) > 0) hit += 1;
    }
  }
  if (found === 0) return 100;
  return Math.round((hit / found) * 10000) / 100;
};

// ------------------------------------------------------------ floor headroom
// A passing figure is three states, not one, on both floors this repository
// enforces. `ok` used to cover everything from "0.00 points clear" to "1.00
// points clear", and a floor equal to the figure that just set it does not
// gate its own branch: the patch's own lines join the population on merge, so
// the deficit lands on whoever pushes (or, for `unit.lines`, commits) next.
// That is #427, where `lib/**` branches passed at 77.00 against a floor of 77
// in #423 and the same code measured 76.98 once merged, with `.husky/pre-push`
// refusing every developer's push.
//
// The states and their wording live here rather than in either caller so the
// merged gate's table and the unit provider's line cannot drift into two
// sentences for one state (#442). #428 kept the note local to the gate while
// it had one reader; the unit floor is the second.
//
// Advisory by construction (#428): every caller decides pass or refuse from
// `pct >= floor` alone and passes that in, and no band below is an input to
// that decision, so no state here can change an exit code.

/**
 * The merged gate's band: a row within this many points of its floor is named
 * as having no headroom. 0.25 is the margin #428 chose against the merged
 * report, where every line margin in the repository was under one point.
 */
export const MERGED_HEADROOM_POINTS = 0.25;

/**
 * The unit floor's band, measured rather than inherited (#442). `unit.lines`
 * was measured at the last 21 first-parent commits on main that touched
 * lib/, app/ or components/ (0a7f82e0 to ec29e868): 20 merges, 13 of them
 * moving it by 0.00, the largest single move a 0.15 drop (#594), and the
 * deepest run of drops 0.17 (94.63 to 94.46 over three merges). So the unit
 * figure moves in smaller steps than a fresh integer floor's fractional part,
 * not bigger ones, and a band has to outlast the worst drawdown seen: 0.25 is
 * the smallest quarter point that does, with 0.08 to spare. It equals the
 * merged band by measurement, not by inheritance, and is its own constant so
 * the next measurement can move one without the other.
 */
export const UNIT_HEADROOM_POINTS = 0.25;

/** What each state says, in the gate's table and on the unit run's last line. */
export const FLOOR_NOTES = {
  below: "below floor, add tests",
  noHeadroom: "no headroom for the next merge, add tests",
  bump: "bump the floor",
  ok: "ok",
};

/**
 * Percentage points as whole hundredths, which is what the headroom
 * comparisons below are made in. Not a fix for a bug the 0.25 band has: it is
 * dyadic, a percentage arrives rounded to two decimals from
 * `linesPct`/`branchesPct`, and every `x.25` subtracts exactly (`77.25 - 77`
 * answers 0.25), so the raw subtraction would decide 0.25 correctly. It is
 * what keeps that true of a band that is NOT dyadic: `77.1 - 77` answers
 * 0.09999999999999432, so a 0.1 or 0.3 band compared by subtraction would sit
 * on the wrong side of its own boundary, and the next person to pick a band
 * should not have to know which fractions are safe.
 *
 * @param {number} points
 * @returns {number}
 */
const hundredths = (points) => Math.round(points * 100);

/**
 * The greatest integer floor that leaves at least `band` points clear of
 * `pct`: its integer part when the fractional part is at least `band`, and one
 * less otherwise. This is the figure CONTRIBUTING's ratchet rule tells a
 * developer to take, so a bump the note invites is never one the next run
 * names as having no headroom.
 *
 * @param {number} pct
 * @param {number} band
 * @returns {number}
 */
export const safeFloorFor = (pct, band) => {
  const integer = Math.floor(pct);
  return hundredths(pct) - hundredths(integer) >= hundredths(band)
    ? integer
    : integer - 1;
};

/**
 * Which of the four states a figure is in. Every state names its own boundary
 * rather than inheriting whatever is left over from the state before it, so
 * the three passing ones cannot silently collapse into two. `pass` is passed
 * in rather than recomputed, so the state can never disagree with the tick or
 * the exit code the caller derived from the same comparison.
 *
 * @param {number} pct
 * @param {number} floor
 * @param {boolean} pass
 * @param {number} band
 * @returns {keyof typeof FLOOR_NOTES}
 */
export const floorState = (pct, floor, pass, band) => {
  if (!pass) return "below";
  if (hundredths(pct) - hundredths(floor) < hundredths(band))
    return "noHeadroom";
  if (safeFloorFor(pct, band) > floor) return "bump";
  return "ok";
};

/**
 * Points and figures as the unit line prints them: two decimals, the way the
 * gate's table prints the same number (`coverage-gate.mjs`'s `pct`), so a
 * `linesPct` of 94.1 reads 94.10% beside a headroom of 0.10, not 94.1%.
 */
const points = (n) => (hundredths(n) / 100).toFixed(2);

/**
 * The unit floor's verdict on one run, called from `vitest.config.ts`'s
 * `onEnd` with the lcov line figure that run just wrote. Here rather than
 * inline in the config so a unit test can hold what it does for every input
 * without a coverage run.
 *
 * The refusal is the only path that sets `process.exitCode` or throws, and it
 * is reached from `pct < floor` alone, exactly as before #442, with the raw
 * figure in its text (#460 swapped its dash for a semicolon): the other two lines are
 * advisory, printed where the old "bump" nudge printed, so neither can refuse
 * a commit. Thrown after the reports are written, so lcov and the summary are
 * still produced.
 *
 * @param {number} pct
 * @param {number} floor
 */
export const enforceUnitFloor = (pct, floor) => {
  const pass = pct >= floor;
  const state = floorState(pct, floor, pass, UNIT_HEADROOM_POINTS);
  if (state === "below") {
    console.error(
      `\n\u2717 Unit line coverage ${pct}% is below the floor ${floor}%.\n` +
        `  Add tests. Floors only ratchet up; never lower one.\n`,
    );
    process.exitCode = 1;
    throw new Error(`unit coverage ${pct}% < floor ${floor}%`);
  }
  if (state === "noHeadroom") {
    console.log(
      `\n\u26a0 Unit line coverage ${points(pct)}% is ${points(pct - floor)} points above the floor ${floor}%: ` +
        `${FLOOR_NOTES.noHeadroom}.\n` +
        `  Under ${points(UNIT_HEADROOM_POINTS)} points clear, the next change that lands untested lines can be refused at commit.\n`,
    );
  }
  if (state === "bump") {
    console.log(
      `\n\u2191 Unit line coverage ${points(pct)}% clears the floor ${floor}% by enough to raise it: ` +
        `${FLOOR_NOTES.bump} to ${safeFloorFor(pct, UNIT_HEADROOM_POINTS)} in coverage-floors.json (unit.lines).\n`,
    );
  }
};

/**
 * Disk path of an asset the coverage servers serve, for both server (file://)
 * and client (http://host/_next/…) urls. Client assets live under `.next/`
 * where the route serves them from `/_next/`.
 */
export const diskPathFor = (url) => {
  if (url.startsWith("file://")) return fileURLToPath(url);
  return url.replace(/^https?:\/\/[^/]+\/_next\//, ".next/").split("?")[0];
};

/** File contents, or null when the path isn't there (or isn't readable). */
export const readIfExists = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/**
 * A V8 coverage entry as Playwright's `stopJSCoverage` and CDP's
 * `Profiler.takePreciseCoverage` hand it over — the latter without `source`.
 *
 * @typedef {{startOffset: number, endOffset: number, count: number}} V8Range
 * @typedef {{functionName: string, isBlockCoverage: boolean, ranges: V8Range[]}} V8Function
 * @typedef {{url: string, scriptId?: string, source?: string, functions?: V8Function[]}} V8Entry
 *
 * What `mergeV8Coverage` answers with: the same shape, with the text every
 * entry's offsets index into resolved and its functions in source order.
 *
 * @typedef {{url: string, scriptId?: string, source: string, functions: V8Function[]}} MergedV8Entry
 */

/** Outermost range first — V8's own order, restored after merging. */
const byOffset = (a, b) =>
  a.startOffset - b.startOffset || b.endOffset - a.endOffset;

/**
 * The source text an entry's offsets index into. `Profiler.takePreciseCoverage`
 * answers without one (only Playwright's stopJSCoverage attaches it), so a
 * flushed entry borrows the text another snapshot reported for the same url,
 * and falls back to the built chunk on disk when the script died with the
 * document that loaded it and never came back.
 */
const sourceFor = (entry, wireSources, resolveSource, resolved) => {
  if (typeof entry.source === "string") return entry.source;
  const seen = wireSources.get(entry.url);
  // Exactly one text on the wire: use it, so the flushed counts land on the
  // same entry as the live ones instead of forking a near-identical copy.
  if (seen?.size === 1) return [...seen][0];
  // Every snapshot that lost this chunk asks for the same file, so the answer
  // (a synchronous read of a ~100KB chunk) is remembered, misses included.
  if (!resolved.has(entry.url)) {
    const fromDisk = resolveSource(entry.url);
    resolved.set(entry.url, typeof fromDisk === "string" ? fromDisk : null);
  }
  return resolved.get(entry.url);
};

/**
 * Merge V8 coverage snapshots of ONE page into a single entry list.
 *
 * `Profiler.takePreciseCoverage` resets the isolate's counters, so each
 * snapshot holds the counts accumulated since the previous one and the truth
 * is their sum — including across a document swap, which is the only way the
 * counts of a document that has been navigated away from survive at all
 * (#115). Ranges are keyed by their offsets, so a function that was lazily
 * compiled (or block-instrumented) in only some snapshots still merges.
 *
 * Two entries share an output entry when they share BOTH url and source text.
 * A url whose text differs between snapshots is a different script that
 * happens to answer at the same address; both are kept, and monocart's own
 * merge — which keys on source — sorts them out.
 *
 * @param {V8Entry[][]} snapshots oldest first
 * @param {(url: string) => string | null} resolveSource source of last resort
 * @returns {MergedV8Entry[]}
 */
export const mergeV8Coverage = (snapshots, resolveSource = () => null) => {
  const entries = snapshots.flat().filter((entry) => entry?.url);

  /** @type {Map<string, Set<string>>} */
  const wireSources = new Map();
  for (const entry of entries) {
    if (typeof entry.source !== "string") continue;
    const seen = wireSources.get(entry.url) ?? new Set();
    seen.add(entry.source);
    wireSources.set(entry.url, seen);
  }

  /** @type {Map<string, {url: string, scriptId?: string, source: string, functions: Map<string, {functionName: string, isBlockCoverage: boolean, ranges: Map<string, V8Range>}>}>} */
  const merged = new Map();
  /** @type {Map<string, string | null>} */
  const resolved = new Map();
  for (const entry of entries) {
    const source = sourceFor(entry, wireSources, resolveSource, resolved);
    // No text anywhere: the offsets index into nothing, so there is no honest
    // way to report them (an inline or eval'd script, never one of our chunks).
    if (source === null) continue;

    const key = `${entry.url}\u0000${source}`;
    let target = merged.get(key);
    if (!target) {
      target = {
        url: entry.url,
        scriptId: entry.scriptId,
        source,
        functions: new Map(),
      };
      merged.set(key, target);
    }

    for (const fn of entry.functions ?? []) {
      // A function's identity within its script is its own span: the range
      // enclosing every other range V8 reported for it. V8 lists that one
      // first, but deriving it costs nothing and never depends on the order.
      let start = Infinity;
      let end = -Infinity;
      for (const range of fn.ranges ?? []) {
        if (range.startOffset < start) start = range.startOffset;
        if (range.endOffset > end) end = range.endOffset;
      }
      const id = fn.ranges?.length
        ? `${start}:${end}`
        : `name:${fn.functionName}`;
      let acc = target.functions.get(id);
      if (!acc) {
        acc = {
          functionName: fn.functionName,
          isBlockCoverage: false,
          ranges: new Map(),
        };
        target.functions.set(id, acc);
      }
      // A snapshot taken before the function was ever called names it "";
      // keep whichever snapshot knew the name.
      if (!acc.functionName && fn.functionName) {
        acc.functionName = fn.functionName;
      }
      acc.isBlockCoverage = acc.isBlockCoverage || Boolean(fn.isBlockCoverage);
      for (const range of fn.ranges ?? []) {
        const span = `${range.startOffset}:${range.endOffset}`;
        const previous = acc.ranges.get(span);
        if (previous) previous.count += range.count;
        else acc.ranges.set(span, { ...range });
      }
    }
  }

  return [...merged.values()].map((entry) => ({
    url: entry.url,
    ...(entry.scriptId === undefined ? {} : { scriptId: entry.scriptId }),
    source: entry.source,
    functions: [...entry.functions.values()]
      .map((fn) => ({
        functionName: fn.functionName,
        isBlockCoverage: fn.isBlockCoverage,
        ranges: [...fn.ranges.values()].sort(byOffset),
      }))
      .sort((a, b) => byOffset(a.ranges[0], b.ranges[0])),
  }));
};
