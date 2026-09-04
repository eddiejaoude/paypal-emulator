/**
 * A minimal, dependency-free line differ (LCS) for showing unsaved catalog
 * edits in the code panel. The catalog file is tens of lines, so the O(n·m)
 * table is trivially cheap. Pure and client-safe.
 */

export type LineType = "add" | "del" | "context";

export interface DiffLine {
  type: LineType;
  text: string;
}

/**
 * Diff two texts line by line. `context` lines are unchanged, `del` lines are
 * in `a` but not `b`, `add` lines are in `b` but not `a`.
 */
export function diffLines(a: string, b: string): DiffLine[] {
  const aLines = a.split("\n");
  const bLines = b.split("\n");
  const n = aLines.length;
  const m = bLines.length;

  // Longest common subsequence lengths, computed bottom-up. The table is a
  // single flat Int32Array of (n+1)·(m+1) cells rather than an array of row
  // arrays: one allocation instead of n+1. Every read below is inside the
  // table by construction, and `?? 0` says so — an out-of-range cell would
  // read as the zero the table is initialised with anyway.
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        aLines[i] === bLines[j]
          ? (dp[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + j + 1] ?? 0);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    // Both indices are inside their array by the loop condition; the `?? ""`
    // is what says so to the compiler without asserting.
    const aLine = aLines[i] ?? "";
    const bLine = bLines[j] ?? "";
    if (aLine === bLine) {
      out.push({ type: "context", text: aLine });
      i++;
      j++;
    } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + j + 1] ?? 0)) {
      out.push({ type: "del", text: aLine });
      i++;
    } else {
      out.push({ type: "add", text: bLine });
      j++;
    }
  }
  while (i < n) out.push({ type: "del", text: aLines[i++] ?? "" });
  while (j < m) out.push({ type: "add", text: bLines[j++] ?? "" });
  return out;
}
