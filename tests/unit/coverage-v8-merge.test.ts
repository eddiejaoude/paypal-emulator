/**
 * The arithmetic behind #115's fix.
 *
 * `Profiler.takePreciseCoverage` resets the isolate's counters, so the flush
 * e2e/support/coverage-fixture.ts takes before every document swap and
 * Playwright's own stopJSCoverage at teardown are DELTAS of one another. Get
 * the merge wrong and the fix reports fiction — either the same click counted
 * twice, or (worse, because it looks like the bug it fixes) a click dropped on
 * the floor. It is pure arithmetic over two snapshots, so it is tested here
 * rather than inferred from an lcov number at the end of an 8-server run.
 */
import { describe, expect, it } from "vitest";
import { mergeV8Coverage } from "../../scripts/coverage-common.mjs";
import type { MergedV8Entry } from "../../scripts/coverage-common.mjs";
import { at } from "../support/at";

type Range = { startOffset: number; endOffset: number; count: number };

/** A one-function entry, the shape both V8 sources hand back. */
const entry = (
  url: string,
  source: string,
  functions: {
    functionName: string;
    isBlockCoverage?: boolean;
    ranges: Range[];
  }[],
  extra: { scriptId?: string; withSource?: boolean } = {},
) => ({
  url,
  scriptId: extra.scriptId ?? "1",
  ...(extra.withSource === false ? {} : { source }),
  functions: functions.map((fn) => ({
    isBlockCoverage: false,
    ...fn,
  })),
});

const CHUNK = "http://localhost:3998/_next/static/chunks/toggle.js";
const SOURCE = "function onClick(){}\nfunction never(){}\n";
const ranges = (out: MergedV8Entry[], name: string) =>
  out
    .flatMap((e) => e.functions)
    .filter((fn) => fn.functionName === name)
    .flatMap((fn) => fn.ranges);

describe("mergeV8Coverage", () => {
  it("sums the counts of one function across snapshots", () => {
    // The #115 case: the click ran in the document that was navigated away
    // from (flushed, count 1) and the fresh copy of the same chunk in the new
    // document never ran it (count 0). One entry, count 1 — not two entries,
    // and not the 0 that the surviving document alone reports.
    const flushed = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          ranges: [{ startOffset: 0, endOffset: 20, count: 1 }],
        },
      ]),
    ];
    const final = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          ranges: [{ startOffset: 0, endOffset: 20, count: 0 }],
        },
      ]),
    ];

    const merged = mergeV8Coverage([flushed, final]);

    expect(merged).toHaveLength(1);
    expect(at(merged, 0).url).toBe(CHUNK);
    expect(ranges(merged, "onClick")).toEqual([
      { startOffset: 0, endOffset: 20, count: 1 },
    ]);
  });

  it("keeps a function that only one snapshot reported", () => {
    // V8 omits functions it has not compiled yet, so the union matters as much
    // as the sum: `never` exists only in the later snapshot.
    const first = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          ranges: [{ startOffset: 0, endOffset: 20, count: 2 }],
        },
      ]),
    ];
    const second = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          ranges: [{ startOffset: 0, endOffset: 20, count: 3 }],
        },
        {
          functionName: "never",
          ranges: [{ startOffset: 21, endOffset: 40, count: 0 }],
        },
      ]),
    ];

    const merged = mergeV8Coverage([first, second]);

    expect(merged).toHaveLength(1);
    expect(at(merged, 0).functions.map((fn) => fn.functionName)).toEqual([
      "onClick",
      "never",
    ]);
    expect(at(ranges(merged, "onClick"), 0).count).toBe(5);
    expect(at(ranges(merged, "never"), 0).count).toBe(0);
  });

  it("merges block ranges by offset and keeps the outermost first", () => {
    // A function reported flat (never called) in one snapshot and
    // block-instrumented in another: the inner range survives, the outer sums,
    // and isBlockCoverage sticks once any snapshot has it.
    const flat = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          ranges: [{ startOffset: 0, endOffset: 20, count: 0 }],
        },
      ]),
    ];
    const detailed = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          isBlockCoverage: true,
          ranges: [
            { startOffset: 8, endOffset: 14, count: 0 },
            { startOffset: 0, endOffset: 20, count: 4 },
          ],
        },
      ]),
    ];

    const merged = mergeV8Coverage([flat, detailed]);

    expect(at(at(merged, 0).functions, 0).isBlockCoverage).toBe(true);
    expect(at(at(merged, 0).functions, 0).ranges).toEqual([
      { startOffset: 0, endOffset: 20, count: 4 },
      { startOffset: 8, endOffset: 14, count: 0 },
    ]);
  });

  it("keeps distinct scripts apart", () => {
    const other = "http://localhost:3998/_next/static/chunks/toast.js";
    const merged = mergeV8Coverage([
      [
        entry(CHUNK, SOURCE, [
          {
            functionName: "onClick",
            ranges: [{ startOffset: 0, endOffset: 20, count: 1 }],
          },
        ]),
      ],
      [
        entry(
          other,
          "function show(){}\n",
          [
            {
              functionName: "show",
              ranges: [{ startOffset: 0, endOffset: 17, count: 2 }],
            },
          ],
          { scriptId: "9" },
        ),
      ],
    ]);

    expect(merged.map((e) => e.url).sort()).toEqual([CHUNK, other].sort());
    expect(at(ranges(merged, "onClick"), 0).count).toBe(1);
    expect(at(ranges(merged, "show"), 0).count).toBe(2);
  });

  it("keeps two entries when one url served two different texts", () => {
    // Same address, different bytes: a rebuild between runs, or a route that
    // answers differently. Summing them would attribute one script's counts to
    // the other's offsets; monocart merges by source, so hand it both.
    const merged = mergeV8Coverage([
      [
        entry(CHUNK, SOURCE, [
          {
            functionName: "onClick",
            ranges: [{ startOffset: 0, endOffset: 20, count: 1 }],
          },
        ]),
      ],
      [
        entry(CHUNK, "function onClick(){/* v2 */}\n", [
          {
            functionName: "onClick",
            ranges: [{ startOffset: 0, endOffset: 28, count: 1 }],
          },
        ]),
      ],
    ]);

    expect(merged).toHaveLength(2);
    expect(new Set(merged.map((e) => e.url))).toEqual(new Set([CHUNK]));
  });

  it("gives a sourceless flushed entry the text the wire reported", () => {
    // takePreciseCoverage never carries source. When the chunk is still alive
    // at teardown, Playwright's snapshot has the exact bytes — borrow those,
    // so the flush lands on the same entry instead of forking a copy.
    const flushed = [
      entry(
        CHUNK,
        SOURCE,
        [
          {
            functionName: "onClick",
            ranges: [{ startOffset: 0, endOffset: 20, count: 1 }],
          },
        ],
        { withSource: false },
      ),
    ];
    const final = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          ranges: [{ startOffset: 0, endOffset: 20, count: 0 }],
        },
      ]),
    ];

    const merged = mergeV8Coverage([flushed, final]);

    expect(merged).toHaveLength(1);
    expect(at(merged, 0).source).toBe(SOURCE);
    expect(at(ranges(merged, "onClick"), 0).count).toBe(1);
  });

  it("falls back to disk for a chunk that never came back", () => {
    // The document died and the new one never loaded that chunk, so no
    // snapshot carries its text: the built file on disk is the only source.
    const asked: string[] = [];
    const merged = mergeV8Coverage(
      [
        [
          entry(
            CHUNK,
            SOURCE,
            [
              {
                functionName: "onClick",
                ranges: [{ startOffset: 0, endOffset: 20, count: 3 }],
              },
            ],
            { withSource: false },
          ),
        ],
        [],
      ],
      (url) => {
        asked.push(url);
        return SOURCE;
      },
    );

    expect(asked).toEqual([CHUNK]);
    expect(at(merged, 0).source).toBe(SOURCE);
    expect(at(ranges(merged, "onClick"), 0).count).toBe(3);
  });

  it("drops an entry whose text is nowhere to be found", () => {
    // An inline or eval'd script: the offsets index into nothing, and a
    // sourceless entry would reach monocart as an unmappable file.
    const merged = mergeV8Coverage([
      [
        entry(
          "http://localhost:3998/dashboard",
          "",
          [
            {
              functionName: "inline",
              ranges: [{ startOffset: 0, endOffset: 5, count: 1 }],
            },
          ],
          { withSource: false },
        ),
      ],
    ]);

    expect(merged).toEqual([]);
  });

  it("is a no-op on a single snapshot", () => {
    // The API-only and never-navigating specs must come out exactly as
    // Playwright reported them.
    const only = [
      entry(CHUNK, SOURCE, [
        {
          functionName: "onClick",
          isBlockCoverage: true,
          ranges: [{ startOffset: 0, endOffset: 20, count: 7 }],
        },
      ]),
    ];

    expect(mergeV8Coverage([only])).toEqual(only);
  });
});
