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

  // Longest common subsequence lengths, computed bottom-up.
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        aLines[i] === bLines[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aLines[i] === bLines[j]) {
      out.push({ type: "context", text: aLines[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: "del", text: aLines[i] });
      i++;
    } else {
      out.push({ type: "add", text: bLines[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: "del", text: aLines[i++] });
  while (j < m) out.push({ type: "add", text: bLines[j++] });
  return out;
}
